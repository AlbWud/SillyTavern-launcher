/**
 * 快捷方式管理器
 * 负责创建、删除实例桌面快捷方式
 * 
 * 快捷方式通过 --instance=<instanceId> 参数启动指定实例
 */

import { shell, app } from 'electron';
import path from 'path';
import fs from 'fs';
import { logger } from './logger.js';

/**
 * 清理文件名中的非法字符
 * @param {string} name - 原始名称
 * @returns {string} 清理后的名称
 */
function sanitizeFileName(name) {
    // Windows 文件名非法字符: \ / : * ? " < > |
    return name
        .replace(/[\\/:*?"<>|]/g, '_')
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * 快捷方式管理器类
 */
export class ShortcutManager {
    constructor() {
        // 仅在 Windows 上可用
        this.isAvailable = process.platform === 'win32';
    }

    /**
     * 获取桌面路径
     * @returns {string}
     */
    getDesktopPath() {
        return app.getPath('desktop');
    }

    /**
     * 获取快捷方式文件路径
     * @param {string} instanceName - 实例名称
     * @returns {string}
     */
    getShortcutPath(instanceName) {
        const safeName = sanitizeFileName(instanceName);
        return path.join(this.getDesktopPath(), `${safeName}.lnk`);
    }

    /**
     * 创建桌面快捷方式
     * @param {string} instanceId - 实例 ID
     * @param {string} instanceName - 实例显示名称
     * @returns {{success: boolean, message?: string, path?: string}}
     */
    createShortcut(instanceId, instanceName) {
        if (!this.isAvailable) {
            return { success: false, message: '快捷方式功能仅在 Windows 上可用' };
        }

        try {
            const shortcutPath = this.getShortcutPath(instanceName);
            
            // 获取可执行文件路径
            const exePath = process.execPath;
            
            // 构建启动参数
            // 开发模式下需要包含项目路径
            let args = `--instance=${instanceId}`;
            if (!app.isPackaged) {
                // 开发模式：electron.exe 需要项目路径作为第一个参数
                args = `"${app.getAppPath()}" --instance=${instanceId}`;
            }

            // 使用 Electron 的 shell.writeShortcutLink API
            const result = shell.writeShortcutLink(shortcutPath, {
                target: exePath,
                args: args,
                description: `启动 SillyTavern 实例: ${instanceName}`,
                // 使用应用默认图标
            });

            if (result) {
                logger.log(`[ShortcutManager] 已创建快捷方式: ${shortcutPath}`);
                return { success: true, path: shortcutPath };
            } else {
                return { success: false, message: '创建快捷方式失败' };
            }
        } catch (error) {
            logger.error('[ShortcutManager] 创建快捷方式出错:', error);
            return { success: false, message: error.message };
        }
    }

    /**
     * 删除桌面快捷方式
     * @param {string} instanceName - 实例名称
     * @returns {{success: boolean, message?: string}}
     */
    deleteShortcut(instanceName) {
        if (!this.isAvailable) {
            return { success: false, message: '快捷方式功能仅在 Windows 上可用' };
        }

        try {
            const shortcutPath = this.getShortcutPath(instanceName);
            
            if (fs.existsSync(shortcutPath)) {
                fs.unlinkSync(shortcutPath);
                logger.log(`[ShortcutManager] 已删除快捷方式: ${shortcutPath}`);
                return { success: true };
            } else {
                return { success: false, message: '快捷方式不存在' };
            }
        } catch (error) {
            logger.error('[ShortcutManager] 删除快捷方式出错:', error);
            return { success: false, message: error.message };
        }
    }

    /**
     * 检查桌面快捷方式是否存在
     * @param {string} instanceName - 实例名称
     * @returns {boolean}
     */
    shortcutExists(instanceName) {
        if (!this.isAvailable) return false;
        
        const shortcutPath = this.getShortcutPath(instanceName);
        return fs.existsSync(shortcutPath);
    }

    /**
     * 读取快捷方式信息
     * @param {string} instanceName - 实例名称
     * @returns {Electron.ShortcutDetails | null}
     */
    readShortcut(instanceName) {
        if (!this.isAvailable) return null;

        const shortcutPath = this.getShortcutPath(instanceName);
        if (!fs.existsSync(shortcutPath)) {
            return null;
        }

        try {
            return shell.readShortcutLink(shortcutPath);
        } catch (error) {
            logger.error('[ShortcutManager] 读取快捷方式出错:', error);
            return null;
        }
    }
}

// 导出单例
export const shortcutManager = new ShortcutManager();
