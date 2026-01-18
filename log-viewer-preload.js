/**
 * 日志查看器预加载脚本
 * 为日志查看器提供安全的 IPC API
 */

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('logViewerAPI', {
    /**
     * 获取运行中的实例列表
     * @returns {Promise<Array<{id: string, name: string, port: number}>>}
     */
    getRunningInstances: () => ipcRenderer.invoke('log-viewer:get-running'),

    /**
     * 获取指定实例的日志
     * @param {string} instanceId - 实例 ID
     * @returns {Promise<Array<{time: string, level: string, message: string}>>}
     */
    getInstanceLogs: (instanceId) => ipcRenderer.invoke('log-viewer:get-logs', instanceId),

    /**
     * 导出日志到文件
     * @param {Object} options
     * @param {string} options.content - 日志内容
     * @param {string} options.defaultName - 默认文件名
     */
    exportLog: (options) => ipcRenderer.invoke('log-viewer:export', options),

    /**
     * 清除指定实例的日志
     * @param {string} instanceId - 实例 ID
     */
    clearLogs: (instanceId) => ipcRenderer.invoke('log-viewer:clear', instanceId),

    /**
     * 监听新日志条目
     * @param {(data: {instanceId: string, entry: Object}) => void} callback
     */
    onLogEntry: (callback) => {
        ipcRenderer.on('log-viewer:log-entry', (_, data) => callback(data));
    },

    /**
     * 监听运行实例变化
     * @param {() => void} callback
     */
    onInstancesChange: (callback) => {
        ipcRenderer.on('log-viewer:instances-change', () => callback());
    },
});
