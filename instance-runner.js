/**
 * SillyTavern 实例运行器
 * 负责实例的启动、停止、状态管理等
 */

import path from 'path';
import fs from 'fs';
import { spawn } from 'child_process';
import net from 'net';
import { logger } from './logger.js';

// 动态导入 Electron（仅在 Electron 环境下可用）
let BrowserWindow = null;
try {
    const electron = await import('electron');
    BrowserWindow = electron.BrowserWindow;
} catch {
    // 非 Electron 环境
}

/**
 * 运行中实例信息
 * @typedef {Object} RunningInstance
 * @property {string} id - 实例 ID
 * @property {string} name - 实例名称
 * @property {import('child_process').ChildProcess} process - 服务器进程
 * @property {BrowserWindow|null} window - 实例窗口
 * @property {number} port - 端口号
 * @property {string} url - 服务器 URL
 * @property {Date} startedAt - 启动时间
 * @property {Array<{time: string, level: string, message: string}>} logs - 日志缓冲区
 */

const LOG_BUFFER_SIZE = 500;

/**
 * 实例运行器类
 */
export class InstanceRunner {
    constructor() {
        /** @type {Map<string, RunningInstance>} */
        this.runningInstances = new Map();
        
        /** @type {Map<string, (entry: Object) => void>} */
        this.logListeners = new Map();
    }

    /**
     * 检查端口是否可用
     * @param {number} port - 端口号
     * @returns {Promise<boolean>}
     */
    async isPortAvailable(port) {
        return new Promise((resolve) => {
            const server = net.createServer();
            
            server.once('error', (err) => {
                if (err.code === 'EADDRINUSE') {
                    resolve(false);
                } else {
                    resolve(false);
                }
            });
            
            server.once('listening', () => {
                server.close();
                resolve(true);
            });
            
            server.listen(port, '127.0.0.1');
        });
    }

    /**
     * 查找可用端口
     * @param {number} startPort - 起始端口
     * @returns {Promise<number>}
     */
    async findAvailablePort(startPort) {
        let port = startPort;
        while (!(await this.isPortAvailable(port))) {
            port++;
            if (port > startPort + 100) {
                throw new Error('无法找到可用端口');
            }
        }
        return port;
    }

    /**
     * 启动实例
     * @param {string} id - 实例 ID
     * @param {Object} options - 启动选项
     * @param {string} options.appDir - 应用目录
     * @param {string} options.dataDir - 数据目录
     * @param {number} options.port - 端口号
     * @param {string} options.name - 实例名称
     * @param {(status: string, percent: number) => void} [options.onProgress] - 进度回调
     * @returns {Promise<{success: boolean, url?: string, message?: string}>}
     */
    async startInstance(id, options) {
        const { appDir, dataDir, port, name, onProgress } = options;

        // 检查是否已在运行
        if (this.runningInstances.has(id)) {
            return { success: false, message: '实例已在运行' };
        }

        // 检查应用是否存在
        const serverJs = path.join(appDir, 'server.js');
        if (!fs.existsSync(serverJs)) {
            return { success: false, message: '应用未安装，请先下载 SillyTavern' };
        }

        // 检查并确保端口可用
        let actualPort = port;
        if (!(await this.isPortAvailable(port))) {
            onProgress?.('端口被占用，正在寻找可用端口...', 10);
            try {
                actualPort = await this.findAvailablePort(port);
            } catch (error) {
                return { success: false, message: error.message };
            }
        }

        onProgress?.('正在启动服务器...', 20);

        return new Promise((resolve) => {
            const nodePath = process.execPath;
            
            const serverArgs = [serverJs];
            
            // 设置数据目录 - 必须确保目录存在并始终传递参数
            if (dataDir) {
                if (!fs.existsSync(dataDir)) {
                    fs.mkdirSync(dataDir, { recursive: true });
                }
                serverArgs.push('--dataRoot', dataDir);
            }
            
            // 为每个实例创建独立的配置文件路径（放在数据目录中）
            // 这样可以避免多实例共享同一份 config.yaml 导致冲突
            if (dataDir) {
                const configPath = path.join(dataDir, 'config.yaml');
                serverArgs.push('--configPath', configPath);
            }
            
            // 设置端口
            serverArgs.push('--port', String(actualPort));
            
            // 禁止自动打开浏览器
            serverArgs.push('--no-browserLaunchEnabled');

            // 启动服务器进程
            const serverProcess = spawn(nodePath, serverArgs, {
                cwd: appDir,
                stdio: 'pipe',
                env: {
                    ...process.env,
                    NODE_ENV: 'production',
                    ELECTRON_RUN_AS_NODE: '1',
                },
            });

            /** @type {RunningInstance} */
            const instance = {
                id,
                name,
                process: serverProcess,
                window: null,
                port: actualPort,
                url: '',
                startedAt: new Date(),
                logs: [],
            };

            let serverUrl = null;
            let outputBuffer = '';
            let resolved = false;

            // 日志处理辅助函数
            const addLog = (level, message) => {
                const entry = {
                    time: new Date().toISOString(),
                    level,
                    // 移除 ANSI 转义码
                    message: message.replace(/\x1b\[[0-9;]*m/g, '').replace(/\r$/g, ''),
                };
                
                instance.logs.push(entry);
                if (instance.logs.length > LOG_BUFFER_SIZE) {
                    instance.logs.shift();
                }
                
                // 通知监听器
                const listener = this.logListeners.get(id);
                if (listener) {
                    listener(entry);
                }
            };

            serverProcess.stdout?.on('data', (data) => {
                const output = data.toString();
                outputBuffer += output;
                logger.log(`[${name}] ${output}`);

                // 添加到日志
                const lines = output.split('\n').filter(l => l.trim());
                lines.forEach(line => addLog('info', line));

                // 检测服务器启动完成
                const urlMatch = output.match(/https?:\/\/[^\s\x1b]+/);
                if (urlMatch && !serverUrl) {
                    serverUrl = urlMatch[0].replace(/\x1b\[[0-9;]*m/g, '').trim();
                    instance.url = serverUrl;
                    
                    this.runningInstances.set(id, instance);
                    
                    onProgress?.('服务器已启动', 100);
                    
                    if (!resolved) {
                        resolved = true;
                        resolve({ success: true, url: serverUrl });
                    }
                }
            });

            serverProcess.stderr?.on('data', (data) => {
                const errOutput = data.toString();
                logger.error(`[${name}] stderr:`, errOutput);
                outputBuffer += errOutput;

                const lines = errOutput.split('\n').filter(l => l.trim());
                lines.forEach(line => addLog('error', line));
            });

            serverProcess.on('error', (err) => {
                logger.error(`[${name}] Process error:`, err);
                if (!resolved) {
                    resolved = true;
                    resolve({ success: false, message: `启动失败: ${err.message}` });
                }
            });

            serverProcess.on('close', (code) => {
                logger.log(`[${name}] Process exited with code ${code}`);
                this.runningInstances.delete(id);
                
                if (!resolved) {
                    resolved = true;
                    resolve({
                        success: false,
                        message: `服务器异常退出 (code: ${code}). 输出: ${outputBuffer.substring(0, 500)}`,
                    });
                }
            });

            // 启动超时
            setTimeout(() => {
                if (!resolved) {
                    resolved = true;
                    serverProcess.kill();
                    resolve({ success: false, message: '服务器启动超时' });
                }
            }, 120000);
        });
    }

    /**
     * 停止实例
     * @param {string} id - 实例 ID
     * @returns {Promise<{success: boolean, message?: string}>}
     */
    async stopInstance(id) {
        const instance = this.runningInstances.get(id);
        
        if (!instance) {
            return { success: false, message: '实例未在运行' };
        }

        return new Promise((resolve) => {
            // 关闭窗口（使用 destroy 避免触发 close 事件）
            if (instance.window && !instance.window.isDestroyed()) {
                instance.window.destroy();
            }

            // 停止进程
            if (instance.process) {
                instance.process.on('close', () => {
                    this.runningInstances.delete(id);
                    resolve({ success: true });
                });
                
                instance.process.kill();
                
                // 如果进程没有响应，强制终止
                setTimeout(() => {
                    if (this.runningInstances.has(id)) {
                        instance.process.kill('SIGKILL');
                        this.runningInstances.delete(id);
                        resolve({ success: true });
                    }
                }, 5000);
            } else {
                this.runningInstances.delete(id);
                resolve({ success: true });
            }
        });
    }

    /**
     * 停止所有实例
     * @returns {Promise<void>}
     */
    async stopAllInstances() {
        const stopPromises = [];
        
        for (const id of this.runningInstances.keys()) {
            stopPromises.push(this.stopInstance(id));
        }
        
        await Promise.all(stopPromises);
    }

    /**
     * 获取所有运行中实例
     * @returns {Array<{id: string, name: string, port: number, url: string, startedAt: Date}>}
     */
    getRunningInstances() {
        const result = [];
        
        for (const [id, instance] of this.runningInstances) {
            result.push({
                id,
                name: instance.name,
                port: instance.port,
                url: instance.url,
                startedAt: instance.startedAt,
            });
        }
        
        return result;
    }

    /**
     * 检查实例是否在运行
     * @param {string} id - 实例 ID
     * @returns {boolean}
     */
    isRunning(id) {
        return this.runningInstances.has(id);
    }

    /**
     * 获取运行中实例信息
     * @param {string} id - 实例 ID
     * @returns {RunningInstance|undefined}
     */
    getRunningInstance(id) {
        return this.runningInstances.get(id);
    }

    /**
     * 设置实例窗口
     * @param {string} id - 实例 ID
     * @param {BrowserWindow} window - 窗口对象
     */
    setInstanceWindow(id, window) {
        const instance = this.runningInstances.get(id);
        if (instance) {
            instance.window = window;
        }
    }

    /**
     * 获取实例日志
     * @param {string} id - 实例 ID
     * @returns {Array<{time: string, level: string, message: string}>}
     */
    getInstanceLogs(id) {
        const instance = this.runningInstances.get(id);
        return instance?.logs || [];
    }

    /**
     * 注册日志监听器
     * @param {string} id - 实例 ID
     * @param {(entry: Object) => void} listener - 监听回调
     */
    addLogListener(id, listener) {
        this.logListeners.set(id, listener);
    }

    /**
     * 移除日志监听器
     * @param {string} id - 实例 ID
     */
    removeLogListener(id) {
        this.logListeners.delete(id);
    }

    /**
     * 清除实例日志
     * @param {string} id - 实例 ID
     */
    clearInstanceLogs(id) {
        const instance = this.runningInstances.get(id);
        if (instance) {
            instance.logs = [];
        }
    }
}
