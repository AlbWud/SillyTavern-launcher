/**
 * Create Instance Preload Script
 * 提供创建实例向导所需的 IPC 桥接
 */

const { contextBridge, ipcRenderer } = require('electron');

// 暴露安全的 API 给渲染进程
contextBridge.exposeInMainWorld('createAPI', {
    /**
     * 获取可用分支列表
     * @returns {Promise<string[]>}
     */
    getBranches: () => ipcRenderer.invoke('launcher:get-branches'),

    /**
     * 获取 Release 列表
     * @returns {Promise<Array<{tagName: string, name: string, publishedAt: string, prerelease: boolean}>>}
     */
    getReleases: () => ipcRenderer.invoke('launcher:get-releases'),

    /**
     * 获取下一个可用端口
     * @returns {Promise<number>}
     */
    getNextPort: () => ipcRenderer.invoke('launcher:get-next-port'),

    /**
     * 获取分支的最新 commit
     * @param {string} branch - 分支名
     * @returns {Promise<{commit: string, date: string}>}
     */
    getLatestCommit: (branch) => ipcRenderer.invoke('launcher:get-latest-commit', branch),

    /**
     * 执行创建实例
     * @param {Object} options - 创建选项
     * @param {string} options.name - 实例名称
     * @param {string} options.branch - 分支名
     * @param {string} [options.tag] - 版本标签
     * @param {number} options.port - 端口号
     * @param {boolean} options.autoUpdate - 是否自动更新
     * @param {boolean} [options.useMirror=false] - 是否使用国内镜像加速
     * @returns {Promise<{success: boolean, instance?: Object, message?: string}>}
     */
    createInstance: (options) => ipcRenderer.invoke('launcher:do-create-instance', options),

    /**
     * 监听安装进度
     * @param {Function} callback - 回调函数 ({stage, message, percent})
     */
    onProgress: (callback) => {
        ipcRenderer.on('create:progress', (event, data) => {
            callback(data);
        });
    },

    /**
     * 获取现有实例列表（用于导入数据）
     * @returns {Promise<Array<{id: string, name: string}>>}
     */
    getInstances: () => ipcRenderer.invoke('launcher:get-instances'),

    /**
     * 取消正在进行的创建操作
     * @returns {Promise<{success: boolean, message?: string}>}
     */
    cancelCreate: () => ipcRenderer.invoke('launcher:cancel-create-instance'),

    /**
     * 关闭创建窗口
     */
    close: () => ipcRenderer.invoke('launcher:close-create-window'),
});
