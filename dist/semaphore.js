/**
 * 通用信号量（防屎山收敛：原 contracts.Semaphore 与 media.DownloadLimiter 为同构重复实现，
 * 现统一为唯一实现；中立模块零依赖，contracts 与 media 均可安全引用）。
 * 使用纪律：acquire 返回的 release 必须 try/finally 恒释放（调用方保证）。
 */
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
//# sourceMappingURL=semaphore.js.map