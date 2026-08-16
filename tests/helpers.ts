/** 测试共享 helper（防屎山：收敛三个文件重复的 waitUntil；vitest 测试专用） */

/** 轮询等待条件成立（超时抛错）；默认 3000ms */
export async function waitUntil(cond: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitUntil 超时')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/** 短延时（微任务/定时器让渡） */
export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
