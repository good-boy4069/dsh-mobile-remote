/**
 * 登录路由（计划 D2）：webServer 前缀路由 + loopback-only + no-store + XSS 转义。
 * 架构（v0.1.2 修复）：
 *   - 腾讯登录状态轮询在【服务端后台循环】进行（每 2s 一次），HTTP 请求永不阻塞
 *   - /status 只读内存快照（毫秒级返回，页面 2s 轮询不会堆积）
 * 路由：
 *   POST /mobile-remote-weixin/start   发起登录（返回 sessionKey，启动后台轮询循环）
 *   GET  /mobile-remote-weixin/status  读登录状态快照（JSON，即时返回）
 *   POST /mobile-remote-weixin/verify  提交数字验证码
 *   GET  /mobile-remote-weixin/login   完整登录页
 */
import type { IncomingMessage, ServerResponse } from 'node:http'

import {
  getLoginSession, pollLoginSession, startLoginSession, submitVerifyCode,
  type LoginSession,
} from './login.js'
import type { GatewayHealth } from './contracts.js'

const MAX_BODY_BYTES = 8 * 1024
const BACKGROUND_POLL_INTERVAL_MS = 2_000

/** P3：/health 字段白名单（防御式：即使上游多塞字段也逐一挑出，绝不透传内部标识） */
const HEALTH_FIELDS = [
  'running', 'startedAt', 'lastPollAt', 'lastInboundAt', 'consecutivePollErrors',
  'boundChatCount', 'outboxChatCount', 'pendingCount', 'credential', 'toolsAvailable',
  'workspaceBaseSource', 'startFailure',
] as const

export function sanitizeHealth(value: unknown): GatewayHealth {
  const source = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>
  const result: Record<string, unknown> = {}
  for (const field of HEALTH_FIELDS) {
    if (source[field] !== undefined) result[field] = source[field]
  }
  if (typeof result.credential !== 'object' || result.credential === null) result.credential = { hasToken: false }
  return result as unknown as GatewayHealth
}

function isLoopback(address: string | undefined): boolean {
  if (address === undefined) return false
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

function send(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, {
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
    'x-content-type-options': 'nosniff',
  })
  response.end(JSON.stringify(value))
}

async function jsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += bytes.byteLength
    if (size > MAX_BODY_BYTES) throw new Error('请求体过大')
    chunks.push(bytes)
  }
  const parsed = JSON.parse(Buffer.concat(chunks).toString('utf-8'))
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('请求体必须是 JSON 对象')
  return parsed as Record<string, unknown>
}

const escapeHtml = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/**
 * 把值安全嵌入 <script> 的 JS 字面量。
 * JSON.stringify 天然转义引号；额外把 `<` 转义为 \u003c 防 `</script>` 提前闭合。
 * ⚠️ 切勿再套 escapeHtml：&quot; 会让 JS 语法错误（v0.1.1 事故根因）。
 */
const jsLiteral = (value: string): string =>
  JSON.stringify(String(value)).replace(/</g, '\\u003c')

interface LoginRouteOptions {
  apiBase: string
  tokenEnv: string
  onCredential: () => Promise<void> | void
  saveCredential: (credential: { token: string; accountId: string; apiBase: string; userId: string }) => Promise<void>
  /** P3：健康快照（可选；缺省时 /health 返回未启动占位） */
  getHealth?: () => GatewayHealth
}

/** #11（红队 C）：后台轮询句柄改为 createLoginRoute 闭包内实例级（防多实例串扰） */
function startBackgroundPoll(
  sessionKey: string,
  options: LoginRouteOptions,
  backgroundLoops: Map<string, AbortController>,
): void {
  const controller = new AbortController()
  backgroundLoops.set(sessionKey, controller)
  void (async () => {
    while (!controller.signal.aborted) {
      try {
        const result = await pollLoginSession(sessionKey)
        if (result.credential !== undefined) {
          await options.saveCredential(result.credential)
          await options.onCredential()
        } else if (result.phase === 'already-bound') {
          console.log('[mobile-remote-weixin] 登录会话已绑定本机既有凭据，直接接管')
          await options.onCredential()
        }
        if (['confirmed', 'already-bound', 'failed', 'expired'].includes(result.phase)) {
          break // 终态：停止后台轮询
        }
      } catch (error) {
        // 后台轮询单次失败不中断循环（登录状态机内部已把网络错误视为等待）
        console.warn(`[mobile-remote-weixin] 登录后台轮询异常（忽略）: ${String(error)}`)
      }
      await new Promise((resolve) => setTimeout(resolve, BACKGROUND_POLL_INTERVAL_MS))
    }
    backgroundLoops.delete(sessionKey)
  })()
}

function snapshotOf(session: LoginSession): Record<string, unknown> {
  const done = ['confirmed', 'already-bound', 'failed', 'expired'].includes(session.phase)
  return {
    done,
    ok: session.phase === 'confirmed' || session.phase === 'already-bound',
    phase: session.phase,
    message: session.message,
    qrcodeUrl: session.qrcodeUrl,
    ...(session.phase === 'needs-code' ? { needsCode: true } : {}),
  }
}

export function createLoginRoute(options: LoginRouteOptions): {
  kind: 'prefix'
  path: string
  handler: (request: IncomingMessage, response: ServerResponse) => Promise<void>
  dispose: () => void
} {
  const loginPath = '/mobile-remote-weixin/login'
  const apiPrefix = '/mobile-remote-weixin'

  const backgroundLoops = new Map<string, AbortController>() // 实例级（#11）
  const dispose = (): void => {
    for (const [sessionKey, controller] of backgroundLoops) {
      controller.abort()
      void sessionKey
    }
    backgroundLoops.clear()
  }

  return {
    kind: 'prefix',
    path: apiPrefix,
    dispose,
    handler: async (request, response) => {
      // 计划 D2：loopback-only（P0 实测 webServer 无 host 字段，用 remoteAddress）
      if (!isLoopback(request.socket.remoteAddress)) {
        send(response, 403, { error: '微信登录页面仅允许在本机访问' })
        return
      }
      const pathname = new URL(request.url ?? '/', 'http://localhost').pathname

      try {
        if (pathname === `${apiPrefix}/start` && request.method === 'POST') {
          const body = await jsonBody(request)
          const token = typeof body.token === 'string' && body.token !== '' ? body.token : undefined
          const { sessionKey } = startLoginSession({
            apiBase: options.apiBase,
            token,
            sessionKey: typeof body.sessionKey === 'string' ? body.sessionKey : undefined,
          })
          startBackgroundPoll(sessionKey, options, backgroundLoops)
          send(response, 200, { sessionKey })
          return
        }

        if (pathname === `${apiPrefix}/status` && request.method === 'GET') {
          const url = new URL(request.url ?? '/', 'http://localhost')
          const sessionKey = url.searchParams.get('sessionKey') ?? ''
          if (sessionKey === '') { send(response, 400, { error: '缺少 sessionKey' }); return }
          const session = getLoginSession(sessionKey)
          if (session === undefined) {
            send(response, 200, { done: true, ok: false, message: '登录会话不存在或已结束' })
            return
          }
          // 只读快照，绝不阻塞 HTTP（v0.1.1 修复：此前同步等待腾讯 45s 长轮询导致页面请求堆积）
          const snapshot = snapshotOf(session)
          if (session.phase === 'confirmed' || session.phase === 'already-bound') {
            snapshot.connected = true
          }
          send(response, 200, snapshot)
          return
        }

        if (pathname === `${apiPrefix}/verify` && request.method === 'POST') {
          const body = await jsonBody(request)
          const sessionKey = typeof body.sessionKey === 'string' ? body.sessionKey : ''
          const code = typeof body.code === 'string' ? body.code : ''
          if (sessionKey === '') { send(response, 400, { error: '缺少 sessionKey' }); return }
          const result = submitVerifyCode(sessionKey, code)
          send(response, result.ok ? 200 : 400, result)
          return
        }

        if (pathname === `${apiPrefix}/health` && request.method === 'GET') {
          // P3：健康端点（loopback 强制在上方统一校验；no-store 由 send 保证）
          const health = options.getHealth?.() ?? { running: false }
          send(response, 200, sanitizeHealth(health))
          return
        }

        if (pathname === loginPath && request.method === 'GET') {
          const html = loginPageHtml(options)
          response.writeHead(200, { 'cache-control': 'no-store', 'content-type': 'text/html; charset=utf-8', 'x-content-type-options': 'nosniff' })
          response.end(html)
          return
        }

        send(response, 404, { error: '路由不存在' })
      } catch (error) {
        send(response, 400, { error: error instanceof Error ? error.message.slice(0, 300) : '请求失败' })
      }
    },
  }
}

function loginPageHtml(options: LoginRouteOptions): string {
  const statusPath = '/mobile-remote-weixin/status'
  const verifyPath = '/mobile-remote-weixin/verify'
  const startPath = '/mobile-remote-weixin/start'
  const healthPath = '/mobile-remote-weixin/health'
  const tokenEnvValue = process.env[options.tokenEnv] ?? ''
  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>微信扫码登录</title>
<style>body{font-family:system-ui,sans-serif;background:#111;color:#eee;display:flex;flex-direction:column;align-items:center;padding:40px 16px;margin:0}
.card{background:#1c1c1e;border:1px solid #333;border-radius:12px;padding:24px;max-width:420px;width:100%;box-sizing:border-box;text-align:center}
img.qr{width:220px;height:220px;background:#fff;border-radius:8px;margin:12px auto;display:block}
input[type=text]{width:100%;box-sizing:border-box;padding:10px;border-radius:8px;border:1px solid #444;background:#000;color:#eee;margin:8px 0}
button{width:100%;padding:10px;border-radius:8px;border:none;background:#2b6cb0;color:#fff;cursor:pointer;margin:6px 0}
a{color:#7cb3ff;word-break:break-all}
.bar{padding:10px;border-radius:8px;margin-bottom:12px;font-weight:600}
.bar.ok{background:#0c3a1d;color:#7ee2a8;border:1px solid #1d6b3c}
.bar.warn{background:#3a320c;color:#f2e07e;border:1px solid #6b611d}
.bar.bad{background:#3a0c0c;color:#f29b9b;border:1px solid #6b1d1d}
</style></head><body>
<div class="card"><h2>微信扫码登录</h2>
<div id="healthbar" class="bar" style="display:none"></div>
<p id="msg">正在发起登录…</p><div id="qrbox"></div>
<div id="codebox" style="display:none"><p>手机微信显示数字验证码后，输入以下框：</p><input type="text" id="code" placeholder="4-8 位数字"><button onclick="submitCode()">提交验证码</button></div>
<p id="link" style="display:none"><a id="linkA" target="_blank" rel="noopener">二维码无法显示？点此打开链接</a></p>
<button id="restart" style="display:none" onclick="location.reload()">重新开始</button>
</div>
<script>
const S={start:${jsLiteral(startPath)},status:${jsLiteral(statusPath)},verify:${jsLiteral(verifyPath)},health:${jsLiteral(healthPath)},token:${jsLiteral(tokenEnvValue)}}
let sessionKey=null, timer=null, lastQr=''
async function post(path,body){const r=await fetch(path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});return r.json()}
function showQr(url){if(!url||url===lastQr)return;lastQr=url;const box=document.getElementById('qrbox');box.innerHTML='';const img=document.createElement('img');img.className='qr';img.src=url;img.alt='微信登录二维码';box.appendChild(img);const linkA=document.getElementById('linkA');linkA.href=url;document.getElementById('link').style.display=''}
function renderHealth(h){const bar=document.getElementById('healthbar');bar.style.display='';bar.className='bar';bar.textContent='';
if(h.running){bar.classList.add('ok');bar.textContent='✅ 微信网关运行中（绑定 '+h.boundChatCount+' 个聊天窗口）'}
else if(h.credential&&!h.credential.hasToken){bar.classList.add('warn');bar.textContent='⚠️ 未配置凭据——请在下方扫码登录'}
else{bar.classList.add('bad');bar.textContent='❌ 网关未启动：'+(h.startFailure||'未知原因')}}
async function refreshHealth(){try{renderHealth(await fetch(S.health).then(x=>x.json()))}catch(e){}}
async function start(){const r=await post(S.start,{token:S.token||undefined});sessionKey=r.sessionKey;document.getElementById('msg').textContent='正在获取二维码…';await poll()}
async function poll(){const r=await fetch(S.status+'?sessionKey='+encodeURIComponent(sessionKey)).then(x=>x.json())
const msg=document.getElementById('msg');msg.textContent=r.message||''
if(r.qrcodeUrl)showQr(r.qrcodeUrl)
if(r.needsCode){document.getElementById('codebox').style.display='';return}
if(r.done){clearInterval(timer);msg.textContent=r.ok?'✅ 登录成功，可关闭本页。':'❌ '+r.message;document.getElementById('restart').style.display='';return}
}
async function submitCode(){const code=document.getElementById('code').value.trim();document.getElementById('codebox').style.display='none';const r=await post(S.verify,{sessionKey,code});document.getElementById('msg').textContent=r.message||''}
refreshHealth()
start().catch(e=>{document.getElementById('msg').textContent='发起登录失败: '+String(e)})
timer=setInterval(poll,2000)
setInterval(refreshHealth,3000)
</script></body></html>`
}
