/**
 * Launcher Preload Script
 * 提供安全的 IPC 桥接给渲染进程
 */

const { contextBridge, ipcRenderer } = require('electron');

// 暴露安全的 API 给渲染进程
contextBridge.exposeInMainWorld('launcherAPI', {
    /**
     * 获取所有实例列表
     * @returns {Promise<Array>}
     */
    getInstances: () => ipcRenderer.invoke('launcher:get-instances'),

    /**
     * 启动实例
     * @param {string} id - 实例 ID
     * @returns {Promise<{success: boolean, url?: string, message?: string}>}
     */
    startInstance: (id) => ipcRenderer.invoke('launcher:start-instance', id),

    /**
     * 停止实例
     * @param {string} id - 实例 ID
     * @returns {Promise<{success: boolean, message?: string}>}
     */
    stopInstance: (id) => ipcRenderer.invoke('launcher:stop-instance', id),

    /**
     * 获取运行中实例
     * @returns {Promise<Array<{id: string, port: number, url: string}>>}
     */
    getRunningInstances: () => ipcRenderer.invoke('launcher:get-running'),

    /**
     * 监听实例状态变化
     * @param {Function} callback - 回调函数
     */
    onInstanceStatusChange: (callback) => {
        ipcRenderer.on('launcher:instance-status-change', (event, data) => {
            callback(data);
        });
    },

    /**
     * 监听实例创建完成
     * @param {Function} callback - 回调函数
     */
    onInstanceCreated: (callback) => {
        ipcRenderer.on('launcher:instance-created', (event, data) => {
            callback(data);
        });
    },

    /**
     * 打开文件夹
     * @param {string} type - 'instance' | 'data' | 'app'
     * @param {string} id - 实例 ID
     */
    openFolder: (type, id) => ipcRenderer.invoke('launcher:open-folder', type, id),

    /**
     * 显示实例设置
     * @param {string} id - 实例 ID
     */
    showSettings: (id) => ipcRenderer.invoke('launcher:show-settings', id),

    /**
     * 删除实例
     * @param {string} id - 实例 ID
     * @returns {Promise<{success: boolean, message?: string}>}
     */
    deleteInstance: (id) => ipcRenderer.invoke('launcher:delete-instance', id),

    /**
     * 创建新实例（打开创建向导）
     */
    createInstance: () => ipcRenderer.invoke('launcher:create-instance'),

    /**
     * 获取实例日志
     * @param {string} id - 实例 ID
     * @returns {Promise<Array>}
     */
    getInstanceLogs: (id) => ipcRenderer.invoke('launcher:get-logs', id),

    /**
     * 检查实例更新
     * @param {string} id - 实例 ID
     * @returns {Promise<{hasUpdate: boolean, currentCommit: string, remoteCommit: string}>}
     */
    checkUpdate: (id) => ipcRenderer.invoke('launcher:check-update', id),

    /**
     * 更新实例
     * @param {string} id - 实例 ID
     */
    updateInstance: (id) => ipcRenderer.invoke('launcher:update-instance', id),

    /**
     * 复制实例
     * @param {string} id - 实例 ID
     * @returns {Promise<{success: boolean, instance?: Object, message?: string}>}
     */
    duplicateInstance: (id) => ipcRenderer.invoke('launcher:duplicate-instance', id),

    /**
     * 更新实例设置
     * @param {string} id - 实例 ID
     * @param {Object} updates - 要更新的设置项
     * @returns {Promise<{success: boolean, message?: string}>}
     */
    updateInstanceSettings: (id, updates) => ipcRenderer.invoke('launcher:update-instance-settings', id, updates),

    /**
     * 创建桌面快捷方式
     * @param {string} id - 实例 ID
     * @returns {Promise<{success: boolean, message?: string, path?: string}>}
     */
    createShortcut: (id) => ipcRenderer.invoke('launcher:create-shortcut', id),

    /**
     * 检查桌面快捷方式是否存在
     * @param {string} id - 实例 ID
     * @returns {Promise<boolean>}
     */
    shortcutExists: (id) => ipcRenderer.invoke('launcher:shortcut-exists', id),

    /**
     * 监听实例列表变化（新增、删除、配置更新）
     * @param {Function} callback - 回调函数
     */
    onInstanceListChange: (callback) => {
        ipcRenderer.on('launcher:instance-list-change', () => {
            callback();
        });
    },

    /**
     * 获取应用信息（版本、环境等）
     * @returns {Promise<{version: string, electronVersion: string, nodeVersion: string, platform: string}>}
     */
    getAppInfo: () => ipcRenderer.invoke('launcher:get-app-info'),

    /**
     * 检查启动器更新
     * @returns {Promise<{hasUpdate: boolean, currentVersion: string, latestVersion?: string, releaseUrl?: string, releaseNotes?: string}>}
     */
    checkLauncherUpdate: () => ipcRenderer.invoke('launcher:check-launcher-update'),

    /**
     * 打开外部链接
     * @param {string} url - 要打开的 URL
     */
    openExternalLink: (url) => ipcRenderer.invoke('launcher:open-external', url),
});
