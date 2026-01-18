import { app } from 'electron';
import path from 'path';
import fs from 'fs';

class Logger {
    constructor() {
        this.logFile = null;
        this.initialized = false;
    }

    init() {
        if (this.initialized) return;

        try {
            const userDataPath = app.getPath('userData');
            const logDir = path.join(userDataPath, 'logs');
            
            if (!fs.existsSync(logDir)) {
                fs.mkdirSync(logDir, { recursive: true });
            }

            // 使用固定的日志文件名
            this.logFile = path.join(logDir, 'launcher.log');
            
            // 每次启动时清空旧日志，写入新的会话开始标记
            const separator = `=== Log Session Started at ${this.formatLocalTime(new Date())} ===\n`;
            fs.writeFileSync(this.logFile, separator); // 使用 writeFileSync 替代 appendFileSync，清空旧日志
            
            this.initialized = true;
            console.log(`[Logger] Log file initialized at: ${this.logFile}`);
        } catch (error) {
            console.error('[Logger] Failed to initialize logger:', error);
        }
    }

    /**
     * 格式化为本地时间字符串
     * @param {Date} date - 日期对象
     * @returns {string} 格式化的本地时间字符串
     */
    formatLocalTime(date) {
        const year = date.getFullYear();
        const month = String(date.getMonth() + 1).padStart(2, '0');
        const day = String(date.getDate()).padStart(2, '0');
        const hours = String(date.getHours()).padStart(2, '0');
        const minutes = String(date.getMinutes()).padStart(2, '0');
        const seconds = String(date.getSeconds()).padStart(2, '0');
        const milliseconds = String(date.getMilliseconds()).padStart(3, '0');
        
        return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}.${milliseconds}`;
    }

    formatMessage(level, message, ...args) {
        const timestamp = this.formatLocalTime(new Date());
        const formattedArgs = args.map(arg => {
            if (arg instanceof Error) {
                return arg.stack || arg.message;
            }
            if (typeof arg === 'object') {
                try {
                    return JSON.stringify(arg);
                } catch {
                    return String(arg);
                }
            }
            return String(arg);
        }).join(' ');
        
        return `[${timestamp}] [${level}] ${message} ${formattedArgs}\n`;
    }

    write(level, message, ...args) {
        // 始终输出到控制台
        if (level === 'ERROR') {
            console.error(message, ...args);
        } else {
            console.log(message, ...args);
        }

        // 如果初始化了，写入文件
        if (this.initialized && this.logFile) {
            try {
                const logEntry = this.formatMessage(level, message, ...args);
                fs.appendFileSync(this.logFile, logEntry);
            } catch (error) {
                console.error('[Logger] Failed to write to log file:', error);
            }
        }
    }

    log(message, ...args) {
        this.write('INFO', message, ...args);
    }

    warn(message, ...args) {
        this.write('WARN', message, ...args);
    }

    error(message, ...args) {
        this.write('ERROR', message, ...args);
    }
}

export const logger = new Logger();
