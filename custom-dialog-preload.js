/**
 * 自定义对话框预加载脚本
 */

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('dialogApi', {
    /**
     * 获取对话框配置
     * @returns {Promise<Object>}
     */
    getConfig: () => ipcRenderer.invoke('custom-dialog:get-config'),

    /**
     * 发送用户选择结果
     * @param {number} response - 按钮索引
     * @param {boolean} checkboxChecked - 复选框状态
     */
    sendResult: (response, checkboxChecked, dialogId) => {
        ipcRenderer.send('custom-dialog:result', { response, checkboxChecked, dialogId });
    },
    /**
     * 请求主进程调整窗口高度
     * @param {number} height - 目标高度
     */
    updateHeight: (height) => {
        ipcRenderer.send('custom-dialog:update-height', height);
    }
});
