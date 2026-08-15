/**
 * 扫码登录状态机（计划 D2）。
 * 状态：wait/scaned/need_verifycode/verify_code_blocked/scaned_but_redirect/confirmed/expired/binded_redirect
 * 关键坑位（官方 openclaw + 社区 dsh-weixin 双重经验）：
 *   - 45s 客户端轮询超时/网络错误 = 「等待」，绝不当作失败
 *   - region redirect host 白名单 *.qq.com（IDC 分片），HTTPS 强制
 *   - QR 过期自动刷新，上限 3 次
 *   - binded_redirect = 已绑定本机既有凭据，视为成功（接管，不报错）
 *   - 总超时 8 分钟
 */
import { randomUUID } from 'node:crypto';
import { ILinkClient } from './protocol.js';
export const LOGIN_TOTAL_TIMEOUT_MS = 8 * 60_000;
export const MAX_QR_REFRESH_COUNT = 3;
export const VERIFY_CODE_PATTERN = /^\d{4,8}$/;
/** 校验并归一化 redirect host（计划 D2/S6：*.qq.com + HTTPS） */
export function resolveRedirectHost(host) {
    const trimmed = host.trim().toLowerCase();
    if (!trimmed)
        return undefined;
    // 仅允许 qq.com 及其子域；拒绝带用户信息/端口的形态
    if (!/^[a-z0-9.-]+\.qq\.com$/.test(trimmed))
        return undefined;
    return `https://${trimmed}`;
}
const activeLogins = new Map();
const defaultClientFactory = (apiBase) => new ILinkClient({ token: 'login-flow', apiBase });
function purgeExpired() {
    const now = Date.now();
    for (const [key, session] of activeLogins) {
        if (now - session.startedAt > LOGIN_TOTAL_TIMEOUT_MS)
            activeLogins.delete(key);
    }
}
export function startLoginSession(input) {
    purgeExpired();
    const sessionKey = input.sessionKey ?? randomUUID();
    const factory = input.clientFactory ?? defaultClientFactory;
    const session = {
        sessionKey,
        qrcode: '',
        qrcodeUrl: '',
        apiBase: input.apiBase,
        startedAt: Date.now(),
        refreshCount: 0,
        phase: 'waiting',
        message: '正在获取二维码…',
    };
    activeLogins.set(sessionKey, session);
    // 异步取码（调用方轮询 session 状态）
    void (async () => {
        try {
            const client = factory(input.apiBase);
            const qr = await client.fetchQRCode(input.localTokenList ?? []);
            session.qrcode = qr.qrcode;
            session.qrcodeUrl = qr.qrcode_img_content;
            session.message = '请用手机微信扫码';
        }
        catch (error) {
            session.phase = 'failed';
            session.message = `获取二维码失败: ${error instanceof Error ? error.message : String(error)}`;
        }
    })();
    return { sessionKey };
}
export function getLoginSession(sessionKey) {
    return activeLogins.get(sessionKey);
}
export async function pollLoginSession(sessionKey, input = {}) {
    const session = activeLogins.get(sessionKey);
    if (session === undefined)
        return { phase: 'failed', message: '没有进行中的登录，请重新发起' };
    if (Date.now() - session.startedAt > LOGIN_TOTAL_TIMEOUT_MS) {
        activeLogins.delete(sessionKey);
        return { phase: 'expired', message: '登录超时，请重新发起' };
    }
    if (session.qrcode === '')
        return { phase: session.phase, message: session.message };
    if (session.phase === 'failed')
        return { phase: 'failed', message: session.message };
    const client = (input.clientFactory ?? defaultClientFactory)(session.apiBase);
    let response;
    try {
        response = await client.pollQRStatus(session.qrcode, session.verifyCode ?? input.verifyCode);
    }
    catch (error) {
        // 网络错误视为等待（45s 超时已在 client 层转为 wait）
        session.phase = 'waiting';
        session.message = '等待扫码…';
        return { phase: 'waiting', message: session.message };
    }
    switch (response.status) {
        case 'wait': {
            session.phase = 'waiting';
            session.message = '等待扫码…';
            return { phase: 'waiting', message: session.message };
        }
        case 'scaned': {
            // 验证码被接受：清除暂存
            if (session.verifyCode !== undefined)
                session.verifyCode = undefined;
            session.phase = 'scanned';
            session.message = '已扫码，请在手机上确认';
            return { phase: 'scanned', message: session.message };
        }
        case 'need_verifycode': {
            session.phase = 'needs-code';
            const repeated = session.verifyCode !== undefined;
            session.verifyCode = undefined;
            session.message = repeated ? '数字不匹配，请重新输入手机微信显示的数字' : '请输入手机微信显示的数字';
            return { phase: 'needs-code', message: session.message };
        }
        case 'verify_code_blocked': {
            session.phase = 'code-blocked';
            session.verifyCode = undefined;
            const refreshed = await refreshQR(session, client);
            if (!refreshed.ok) {
                session.phase = 'failed';
                session.message = refreshed.message;
            }
            return { phase: session.phase, message: session.message };
        }
        case 'expired': {
            const refreshed = await refreshQR(session, client);
            if (!refreshed.ok) {
                session.phase = 'failed';
                session.message = refreshed.message;
            }
            return { phase: session.phase, message: session.message };
        }
        case 'scaned_but_redirect': {
            const host = response.redirect_host ?? '';
            const next = resolveRedirectHost(host);
            if (next === undefined) {
                session.phase = 'failed';
                session.message = `服务器返回了不受信任的跳转地址`;
                return { phase: 'failed', message: session.message };
            }
            session.apiBase = next;
            session.phase = 'redirected';
            session.message = '正在切换服务器…';
            return { phase: 'redirected', message: session.message };
        }
        case 'binded_redirect': {
            // 计划 D2：已绑定本机既有凭据 = 接管，视为成功
            activeLogins.delete(sessionKey);
            return { phase: 'already-bound', message: '该机器人已绑定过本机，直接使用既有凭据' };
        }
        case 'confirmed': {
            if (!response.ilink_bot_id) {
                activeLogins.delete(sessionKey);
                return { phase: 'failed', message: '登录失败：服务器未返回 bot id' };
            }
            const credential = {
                token: response.bot_token ?? '',
                accountId: response.ilink_bot_id,
                apiBase: response.baseurl ?? session.apiBase,
                userId: response.ilink_user_id ?? '',
            };
            if (credential.token === '') {
                activeLogins.delete(sessionKey);
                return { phase: 'failed', message: '登录失败：服务器未返回 token' };
            }
            activeLogins.delete(sessionKey);
            return { phase: 'confirmed', message: '登录成功', credential };
        }
        default: {
            session.phase = 'waiting';
            session.message = '等待扫码…';
            return { phase: 'waiting', message: session.message };
        }
    }
}
export function submitVerifyCode(sessionKey, code) {
    const session = activeLogins.get(sessionKey);
    if (session === undefined)
        return { ok: false, message: '没有进行中的登录' };
    if (!VERIFY_CODE_PATTERN.test(code))
        return { ok: false, message: '验证码应为 4-8 位数字' };
    session.verifyCode = code;
    session.message = '验证码已提交，等待确认…';
    return { ok: true, message: session.message };
}
async function refreshQR(session, client) {
    session.refreshCount += 1;
    if (session.refreshCount > MAX_QR_REFRESH_COUNT) {
        activeLogins.delete(session.sessionKey);
        return { ok: false, message: '二维码多次失效，请稍后重试' };
    }
    try {
        const qr = await client.fetchQRCode([]);
        session.qrcode = qr.qrcode;
        session.qrcodeUrl = qr.qrcode_img_content;
        session.phase = 'refreshing';
        session.message = `二维码已更新（${session.refreshCount}/${MAX_QR_REFRESH_COUNT}），请重新扫码`;
        return { ok: true, message: session.message };
    }
    catch (error) {
        activeLogins.delete(session.sessionKey);
        return { ok: false, message: `刷新二维码失败: ${error instanceof Error ? error.message : String(error)}` };
    }
}
export function cancelLoginSession(sessionKey) {
    activeLogins.delete(sessionKey);
}
//# sourceMappingURL=login.js.map