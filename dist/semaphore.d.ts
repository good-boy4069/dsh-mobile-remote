/**
 * 通用信号量（防屎山收敛：原 contracts.Semaphore 与 media.DownloadLimiter 为同构重复实现，
 * 现统一为唯一实现；中立模块零依赖，contracts 与 media 均可安全引用）。
 * 使用纪律：acquire 返回的 release 必须 try/finally 恒释放（调用方保证）。
 */
export declare class Semaphore {
    #private;
    readonly limit: number;
    constructor(limit: number);
    acquire(): Promise<() => void>;
}
