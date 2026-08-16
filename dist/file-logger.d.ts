/** 单文件轮转上限：1MB（R12：只留一代 .1） */
export declare const LOG_MAX_BYTES: number;
/** 日志路径派生：默认与 state 文件同目录（index.ts 用；logDir 配置可覆盖） */
export declare function defaultLogPath(statePath: string): string;
export interface FileLoggerOptions {
    filePath: string;
    /** tee 到上层 logger（写失败静默） */
    tee?: {
        info(message: string): void;
        error(message: string): void;
    };
}
export declare class FileLogger {
    #private;
    constructor(options: FileLoggerOptions);
    info(message: string): void;
    error(message: string): void;
    /** dispose 幂等：之后再写静默忽略 */
    dispose(): void;
}
