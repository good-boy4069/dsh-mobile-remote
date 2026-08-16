/** 白名单判定（计划 W2：群聊双条件；默认拒绝）——导出纯函数以便单测 */
export function isAllowedMessage(config, message) {
    if (message.group) {
        return config.allowedGroups.includes(message.chatId) && config.allowedUsers.includes(message.userId);
    }
    return config.allowedUsers.includes(message.userId);
}
// 通用信号量（防屎山：唯一实现见 semaphore.ts；此处 re-export 保持既有引用点不变）
export { Semaphore } from './semaphore.js';
/** 统一 sleep（abort 安全） */
export function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, ms);
        signal.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('aborted')); }, { once: true });
    });
}
//# sourceMappingURL=contracts.js.map