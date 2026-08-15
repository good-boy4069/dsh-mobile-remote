/** 白名单判定（计划 W2：群聊双条件；默认拒绝）——导出纯函数以便单测 */
export function isAllowedMessage(config, message) {
    if (message.group) {
        return config.allowedGroups.includes(message.chatId) && config.allowedUsers.includes(message.userId);
    }
    return config.allowedUsers.includes(message.userId);
}
/** 通用信号量（P1：全局处理限额器(8) 与下载信号量(3) 共用语义；finally 恒释放由调用方保证） */
export class Semaphore {
    limit;
    #active = 0;
    #waiters = [];
    constructor(limit) {
        this.limit = limit;
    }
    async acquire() {
        if (this.#active < this.limit) {
            this.#active += 1;
            return () => this.#release();
        }
        await new Promise((resolve) => this.#waiters.push(resolve));
        this.#active += 1;
        return () => this.#release();
    }
    #release() {
        this.#active -= 1;
        this.#waiters.shift()?.();
    }
}
/** 统一 sleep（abort 安全） */
export function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, ms);
        signal.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('aborted')); }, { once: true });
    });
}
//# sourceMappingURL=contracts.js.map