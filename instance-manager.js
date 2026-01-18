/**
 * SillyTavern 实例管理器
 * 负责实例的创建、删除、复制、配置管理等
 */

import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { logger } from './logger.js';

// 动态导入 Electron（仅在 Electron 环境下可用）
let app = null;
try {
    const electron = await import('electron');
    app = electron.app;
} catch {
    // 非 Electron 环境，app 保持为 null
}

/**
 * 实例配置结构
 * @typedef {Object} InstanceConfig
 * @property {string} id - 实例唯一标识
 * @property {string} name - 实例显示名称
 * @property {string} icon - 图标类型或路径
 * @property {string} color - 实例主题色
 * @property {Object} version - 版本信息
 * @property {string} version.branch - Git 分支
 * @property {string} version.tag - 版本标签
 * @property {string} version.commit - Git commit
 * @property {number} port - 服务器端口
 * @property {boolean} autoUpdate - 是否自动更新
 * @property {string} createdAt - 创建时间
 * @property {string} lastLaunched - 最后启动时间
 * @property {Object} [windowBounds] - 窗口状态
 * @property {number} [windowBounds.x] - 窗口 X 坐标
 * @property {number} [windowBounds.y] - 窗口 Y 坐标
 * @property {number} [windowBounds.width] - 窗口宽度
 * @property {number} [windowBounds.height] - 窗口高度
 * @property {boolean} [windowBounds.isMaximized] - 是否最大化
 */

/**
 * 创建实例的选项
 * @typedef {Object} CreateInstanceOptions
 * @property {string} name - 实例名称
 * @property {string} [branch='release'] - Git 分支
 * @property {string} [tag] - 版本标签
 * @property {number} [port] - 服务器端口（不指定则自动分配）
 * @property {string} [color] - 主题色
 * @property {boolean} [autoUpdate=true] - 是否自动更新
 */

// 默认配置
const DEFAULT_CONFIG = {
    icon: 'default',
    color: '#4A90D9',
    autoUpdate: true,
};

const DEFAULT_BRANCH = 'release';
const BASE_PORT = 8000;

/**
 * 生成唯一的实例 ID
 * @param {string} name - 实例名称
 * @returns {string} 实例 ID（小写字母、数字和连字符）
 */
function generateInstanceId(name) {
    // 将名称转换为合法的目录名（小写字母、数字和连字符）
    const base = name
        .toLowerCase()
        .replace(/\s+/g, '-')
        .replace(/[^a-z0-9-]/g, '')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '');
    
    const timestamp = Date.now().toString(36);
    return base ? `${base}-${timestamp}` : timestamp;
}

/**
 * 实例管理器类
 */
export class InstanceManager {
    /**
     * @param {string} instancesDir - 实例存放根目录
     */
    constructor(instancesDir) {
        this.instancesDir = instancesDir;
        
        // 确保实例目录存在
        if (!fs.existsSync(this.instancesDir)) {
            fs.mkdirSync(this.instancesDir, { recursive: true });
        }
    }

    /**
     * 获取实例目录路径
     * @param {string} id - 实例 ID
     * @returns {string}
     */
    getInstanceDir(id) {
        return path.join(this.instancesDir, id);
    }

    /**
     * 获取实例配置文件路径
     * @param {string} id - 实例 ID
     * @returns {string}
     */
    getConfigPath(id) {
        return path.join(this.getInstanceDir(id), 'instance.json');
    }

    /**
     * 获取实例应用目录路径
     * @param {string} id - 实例 ID
     * @returns {string}
     */
    getAppDir(id) {
        return path.join(this.getInstanceDir(id), 'app');
    }

    /**
     * 获取实例数据目录路径
     * @param {string} id - 实例 ID
     * @returns {string}
     */
    getDataDir(id) {
        return path.join(this.getInstanceDir(id), 'data');
    }

    /**
     * 读取实例配置
     * @param {string} id - 实例 ID
     * @returns {InstanceConfig|null}
     */
    readConfig(id) {
        const configPath = this.getConfigPath(id);
        if (!fs.existsSync(configPath)) {
            return null;
        }
        
        try {
            const content = fs.readFileSync(configPath, 'utf-8');
            return JSON.parse(content);
        } catch (error) {
            logger.error(`Failed to read config for instance ${id}:`, error);
            return null;
        }
    }

    /**
     * 写入实例配置
     * @param {string} id - 实例 ID
     * @param {InstanceConfig} config - 配置对象
     * @returns {boolean}
     */
    writeConfig(id, config) {
        const configPath = this.getConfigPath(id);
        
        try {
            fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf-8');
            return true;
        } catch (error) {
            logger.error(`Failed to write config for instance ${id}:`, error);
            return false;
        }
    }

    /**
     * 获取所有实例列表
     * @returns {Promise<InstanceConfig[]>}
     */
    async listInstances() {
        const instances = [];
        
        if (!fs.existsSync(this.instancesDir)) {
            return instances;
        }
        
        const entries = fs.readdirSync(this.instancesDir, { withFileTypes: true });
        
        for (const entry of entries) {
            if (!entry.isDirectory()) continue;
            
            const config = this.readConfig(entry.name);
            if (config) {
                if ((!config.version?.tag) && this.isAppInstalled(entry.name)) {
                    try {
                        const packageJsonPath = path.join(this.getAppDir(entry.name), 'package.json');
                        if (fs.existsSync(packageJsonPath)) {
                            const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf-8'));
                            if (pkg.version) {
                                // 确保 version 对象存在且具有必需的属性，以修复 lint 错误
                                config.version = config.version || { branch: 'release', tag: '', commit: '' };
                                config.version.tag = pkg.version;
                                // 写回配置
                                this.writeConfig(entry.name, config);
                            }
                        }
                    } catch (e) {
                        // 忽略补全错误
                    }
                }
                instances.push(config);
            }
        }
        
        // 按最后启动时间排序（最近的在前）
        instances.sort((a, b) => {
            const timeA = a.lastLaunched ? new Date(a.lastLaunched).getTime() : 0;
            const timeB = b.lastLaunched ? new Date(b.lastLaunched).getTime() : 0;
            return timeB - timeA;
        });
        
        return instances;
    }

    /**
     * 获取下一个可用端口
     * @returns {Promise<number>}
     */
    async getNextAvailablePort() {
        const instances = await this.listInstances();
        const usedPorts = new Set(instances.map(i => i.port));
        
        let port = BASE_PORT;
        while (usedPorts.has(port)) {
            port++;
        }
        
        return port;
    }

    /**
     * 创建新实例
     * @param {CreateInstanceOptions} options - 创建选项
     * @returns {Promise<{success: boolean, instance?: InstanceConfig, message?: string}>}
     */
    async createInstance(options) {
        const { name, branch = DEFAULT_BRANCH, tag, port, color, autoUpdate = true } = options;

        if (!name || !name.trim()) {
            return { success: false, message: '实例名称不能为空' };
        }

        const id = generateInstanceId(name);
        const instanceDir = this.getInstanceDir(id);

        // 检查目录是否已存在
        if (fs.existsSync(instanceDir)) {
            return { success: false, message: '实例目录已存在' };
        }

        // 确定端口
        const instancePort = port || await this.getNextAvailablePort();

        // 创建目录结构
        try {
            fs.mkdirSync(instanceDir, { recursive: true });
            fs.mkdirSync(this.getAppDir(id), { recursive: true });
            fs.mkdirSync(this.getDataDir(id), { recursive: true });
        } catch (error) {
            return { success: false, message: `创建目录失败: ${error.message}` };
        }

        // 创建配置
        const now = new Date().toISOString();
        /** @type {InstanceConfig} */
        const config = {
            id,
            name: name.trim(),
            icon: DEFAULT_CONFIG.icon,
            color: color || DEFAULT_CONFIG.color,
            version: {
                branch,
                tag: tag || '',
                commit: '',
            },
            port: instancePort,
            autoUpdate,
            createdAt: now,
            lastLaunched: '',
            // 默认窗口状态
            windowBounds: {
                width: 1280,
                height: 800,
            },
        };

        // 写入配置
        if (!this.writeConfig(id, config)) {
            // 清理已创建的目录
            try {
                fs.rmSync(instanceDir, { recursive: true, force: true });
            } catch (e) { /* ignore */ }
            return { success: false, message: '写入配置失败' };
        }

        return { success: true, instance: config };
    }

    /**
     * 删除实例
     * @param {string} id - 实例 ID
     * @param {boolean} [keepData=false] - 是否保留用户数据
     * @returns {Promise<{success: boolean, message?: string}>}
     */
    async deleteInstance(id, keepData = false) {
        const instanceDir = this.getInstanceDir(id);
        
        if (!fs.existsSync(instanceDir)) {
            return { success: false, message: '实例不存在' };
        }

        try {
            if (keepData) {
                // 只删除 app 目录和配置文件，保留 data 目录
                const appDir = this.getAppDir(id);
                const configPath = this.getConfigPath(id);
                
                if (fs.existsSync(appDir)) {
                    fs.rmSync(appDir, { recursive: true, force: true });
                }
                if (fs.existsSync(configPath)) {
                    fs.unlinkSync(configPath);
                }
            } else {
                // 完全删除实例目录
                fs.rmSync(instanceDir, { recursive: true, force: true });
            }
            
            return { success: true };
        } catch (error) {
            return { success: false, message: `删除失败: ${error.message}` };
        }
    }

    /**
     * 复制实例
     * @param {string} id - 源实例 ID
     * @param {string} newName - 新实例名称
     * @param {boolean} [copyData=true] - 是否复制用户数据
     * @returns {Promise<{success: boolean, instance?: InstanceConfig, message?: string}>}
     */
    async duplicateInstance(id, newName, copyData = true) {
        const sourceConfig = this.readConfig(id);
        if (!sourceConfig) {
            return { success: false, message: '源实例不存在' };
        }

        // 创建新实例（不包含代码和数据）
        const result = await this.createInstance({
            name: newName,
            branch: sourceConfig.version.branch,
            tag: sourceConfig.version.tag,
            color: sourceConfig.color,
            autoUpdate: sourceConfig.autoUpdate,
        });

        if (!result.success || !result.instance) {
            return result;
        }

        const newId = result.instance.id;

        try {
            // 复制 app 目录
            const sourceAppDir = this.getAppDir(id);
            const targetAppDir = this.getAppDir(newId);
            
            if (fs.existsSync(sourceAppDir)) {
                await this.copyDirectory(sourceAppDir, targetAppDir);
            }

            // 如果需要复制数据
            if (copyData) {
                const sourceDataDir = this.getDataDir(id);
                const targetDataDir = this.getDataDir(newId);
                
                if (fs.existsSync(sourceDataDir)) {
                    await this.copyDirectory(sourceDataDir, targetDataDir);
                    
                    // 删除 cookie-secret.txt，让新实例启动时生成新的
                    // 这确保每个实例有独立的 cookie secret，避免安全问题
                    const cookieSecretPath = path.join(targetDataDir, 'cookie-secret.txt');
                    if (fs.existsSync(cookieSecretPath)) {
                        fs.unlinkSync(cookieSecretPath);
                        logger.log(`[InstanceManager] 已删除复制实例的 cookie-secret.txt`);
                    }
                }
            }

            // 更新新实例的版本信息
            const newConfig = this.readConfig(newId);
            if (newConfig) {
                newConfig.version = { ...sourceConfig.version };
                this.writeConfig(newId, newConfig);
            }

            return { success: true, instance: this.readConfig(newId) };
        } catch (error) {
            // 如果复制失败，删除新创建的实例
            await this.deleteInstance(newId);
            return { success: false, message: `复制失败: ${error.message}` };
        }
    }

    /**
     * 递归复制目录
     * @param {string} src - 源目录
     * @param {string} dest - 目标目录
     */
    async copyDirectory(src, dest) {
        fs.mkdirSync(dest, { recursive: true });
        const entries = fs.readdirSync(src, { withFileTypes: true });

        for (const entry of entries) {
            const srcPath = path.join(src, entry.name);
            const destPath = path.join(dest, entry.name);

            if (entry.isDirectory()) {
                await this.copyDirectory(srcPath, destPath);
            } else {
                fs.copyFileSync(srcPath, destPath);
            }
        }
    }

    /**
     * 获取实例详情
     * @param {string} id - 实例 ID
     * @returns {Promise<InstanceConfig|null>}
     */
    async getInstanceInfo(id) {
        return this.readConfig(id);
    }

    /**
     * 更新实例配置
     * @param {string} id - 实例 ID
     * @param {Partial<InstanceConfig>} updates - 要更新的配置项
     * @returns {Promise<{success: boolean, instance?: InstanceConfig, message?: string}>}
     */
    async updateInstanceConfig(id, updates) {
        const config = this.readConfig(id);
        
        if (!config) {
            return { success: false, message: '实例不存在' };
        }

        // 不允许修改 id 和 createdAt
        const { id: _, createdAt: __, ...allowedUpdates } = updates;
        
        // 合并配置
        const newConfig = { ...config, ...allowedUpdates };
        
        // 如果更新版本信息，保持完整结构
        if (updates.version) {
            newConfig.version = { ...config.version, ...updates.version };
        }

        if (!this.writeConfig(id, newConfig)) {
            return { success: false, message: '写入配置失败' };
        }

        return { success: true, instance: newConfig };
    }

    /**
     * 更新实例最后启动时间
     * @param {string} id - 实例 ID
     */
    async updateLastLaunched(id) {
        await this.updateInstanceConfig(id, {
            lastLaunched: new Date().toISOString(),
        });
    }

    /**
     * 检查实例是否存在
     * @param {string} id - 实例 ID
     * @returns {boolean}
     */
    instanceExists(id) {
        return fs.existsSync(this.getConfigPath(id));
    }

    /**
     * 检查实例应用是否已安装
     * @param {string} id - 实例 ID
     * @returns {boolean}
     */
    isAppInstalled(id) {
        const serverJs = path.join(this.getAppDir(id), 'server.js');
        return fs.existsSync(serverJs);
    }

    /**
     * 检查实例依赖是否已安装
     * @param {string} id - 实例 ID
     * @returns {boolean}
     */
    isDependenciesInstalled(id) {
        const nodeModules = path.join(this.getAppDir(id), 'node_modules');
        const express = path.join(nodeModules, 'express');
        return fs.existsSync(nodeModules) && fs.existsSync(express);
    }
}

/**
 * 获取默认的实例目录路径
 * @returns {string}
 */
export function getDefaultInstancesDir() {
    if (app?.isPackaged) {
        return path.join(process.resourcesPath, 'instances');
    }
    // 开发模式下或非 Electron 环境下放在 electron-launcher 目录
    const __filename = fileURLToPath(import.meta.url);
    const __dirname = path.dirname(__filename);
    return path.join(__dirname, 'instances');
}
