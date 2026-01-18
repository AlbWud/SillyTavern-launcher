/**
 * SillyTavern Multi-Instance Launcher 主进程
 * 
 * 这是多实例管理器的主进程入口，支持：
 * - 多实例管理（创建、删除、复制）
 * - 多实例同时运行
 * - 启动器 UI
 */

import { app, BrowserWindow, dialog, Tray, Menu, ipcMain, shell, session } from 'electron';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';
import { InstanceManager, getDefaultInstancesDir } from './instance-manager.js';
import { InstanceRunner } from './instance-runner.js';
import { VersionProvider } from './version-provider.js';
import { shortcutManager } from './shortcut-manager.js';

import { logger } from './logger.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// 初始化日志系统
logger.init();

// 判断是否在打包环境
const isPackaged = app.isPackaged;

// ============ 单实例锁 ============
// 确保应用只运行一个实例，第二次启动时聚焦已有窗口

const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
    // 已有实例运行，退出当前实例
    // 启动参数会通过 second-instance 事件传递给第一个实例
    app.quit();
}

// 初始化核心模块
const instancesDir = getDefaultInstancesDir();
const instanceManager = new InstanceManager(instancesDir);
const instanceRunner = new InstanceRunner();
const versionProvider = new VersionProvider();


/** @type {BrowserWindow|null} */
let launcherWindow = null;
/** @type {BrowserWindow|null} */
let createWizardWindow = null;
/** @type {Tray|null} */
let tray = null;
/** @type {BrowserWindow|null} */
let logViewerWindow = null;

// 实例窗口映射：instanceId -> BrowserWindow
const instanceWindows = new Map();
// 记录正在执行更新检查或更新过程的实例 ID，防止并发冲突
const updatingInstances = new Set();
// 记录应用是否正在退出
let isAppQuitting = false;
// 记录是否有实例正在启动过程中，防止并发竞态
let isAnyInstanceStarting = false;

// ============ 创建实例会话管理 ============
/**
 * 当前创建会话信息
 * @type {{abortController: AbortController, instanceId: string} | null}
 */
let createSession = null;

// ============ 自定义对话框 ============
/** @type {Object|null} 当前对话框配置 */
let currentDialogConfig = null;

// IPC: 获取对话框配置
ipcMain.handle('custom-dialog:get-config', () => {
    return currentDialogConfig;
});

/**
 * 显示自定义对话框
 * @param {Object} options - 对话框配置
 * @param {string} options.type - 类型: 'info' | 'warning' | 'error' | 'question'
 * @param {string} options.title - 标题
 * @param {string} options.message - 主消息
 * @param {string} [options.detail] - 详细信息
 * @param {string[]} options.buttons - 按钮文本数组
 * @param {number} [options.defaultId=0] - 默认按钮索引
 * @param {number} [options.cancelId] - 取消按钮索引 (ESC 触发)
 * @param {string} [options.checkboxLabel] - 复选框标签
 * @param {BrowserWindow} [options.parent] - 父窗口
 * @returns {Promise<{response: number, checkboxChecked: boolean}>}
 */
function showCustomDialog(options) {
    const dialogId = Math.random().toString(36).substring(2, 9);
    return new Promise((resolve) => {
        const {
            type = 'info',
            title = '',
            message = '',
            detail = '',
            buttons = ['确定'],
            defaultId = 0,
            cancelId,
            checkboxLabel = '',
            parent,
        } = options;

        // 保存配置供对话框窗口读取
        currentDialogConfig = {
            dialogId,
            type,
            title,
            message,
            detail,
            buttons,
            defaultId,
            cancelId,
            checkboxLabel,
        };

        // 设置初始宽度，高度设为较小值，稍后由渲染进程根据内容自动撑开
        const width = 450;
        const initialHeight = 150;

        const dialogWindow = new BrowserWindow({
            width,
            height: initialHeight,
            resizable: false,
            minimizable: false,
            maximizable: false,
            fullscreenable: false,
            frame: false,
            transparent: true,
            modal: true,
            parent: parent || launcherWindow || undefined,
            show: false,
            webPreferences: {
                preload: path.join(__dirname, 'custom-dialog-preload.js'),
                contextIsolation: true,
                nodeIntegration: false,
            },
        });

        dialogWindow.setMenuBarVisibility(false);
        dialogWindow.loadFile(path.join(__dirname, 'custom-dialog.html'));

        dialogWindow.once('ready-to-show', () => {
            dialogWindow.show();
        });

        // 监听结果
        const resultHandler = (event, result) => {
            // 校验是否是当前窗口发出的结果，且 ID 匹配
            if (event.sender === dialogWindow.webContents && result.dialogId === dialogId) {
                ipcMain.removeListener('custom-dialog:result', resultHandler);
                if (!dialogWindow.isDestroyed()) {
                    dialogWindow.close();
                }
                resolve(result);
            }
        };

        ipcMain.on('custom-dialog:result', resultHandler);

        // 监听高度调整请求
        const heightHandler = (event, height) => {
            if (event.sender === dialogWindow.webContents && !dialogWindow.isDestroyed()) {
                // 增加少量边距确保不出现轴线
                dialogWindow.setSize(width, Math.ceil(height) + 1);
            }
        };
        ipcMain.on('custom-dialog:update-height', heightHandler);

        // 窗口被关闭时清理所有监听
        dialogWindow.once('closed', () => {
            ipcMain.removeListener('custom-dialog:result', resultHandler);
            ipcMain.removeListener('custom-dialog:update-height', heightHandler);
        });
    });
}

/**
 * 显示自定义错误对话框 (替代 dialog.showErrorBox)
 * @param {string} title - 标题
 * @param {string} message - 错误消息
 * @param {BrowserWindow} [parent] - 父窗口
 */
async function showCustomErrorBox(title, message, parent) {
    await showCustomDialog({
        type: 'error',
        title,
        message: title,
        detail: message,
        buttons: ['确定'],
        defaultId: 0,
        parent,
    });
}

/**
 * 解析启动参数，获取目标实例 ID
 * @returns {string|null} 实例 ID 或 null
 */
function parseStartupInstanceArg() {
    const args = process.argv.slice(1);
    const instanceArg = args.find(arg => arg.startsWith('--instance='));
    
    if (instanceArg) {
        return instanceArg.split('=')[1];
    }
    return null;
}

/**
 * 获取图标路径
 */
function getIconPath() {
    return isPackaged 
        ? path.join(process.resourcesPath, 'icon.ico')
        : path.join(__dirname, 'assets', 'icon.ico');
}

/**
 * 创建启动器窗口
 */
function createLauncherWindow() {
    if (launcherWindow && !launcherWindow.isDestroyed()) {
        launcherWindow.show();
        launcherWindow.focus();
        return launcherWindow;
    }

    launcherWindow = new BrowserWindow({
        width: 1000,
        height: 650,
        minWidth: 700,
        minHeight: 500,
        frame: true,
        titleBarStyle: 'hidden',
        titleBarOverlay: {
            color: 'rgba(0, 0, 0, 0)', // 透明背景，让 CSS 头部背景透出来
            symbolColor: '#c0caf5',
            height: 40,
        },
        backgroundColor: '#0f111a',
        show: false,
        webPreferences: {
            preload: path.join(__dirname, 'launcher-preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
        },
    });

    launcherWindow.setMenuBarVisibility(false);
    launcherWindow.loadFile(path.join(__dirname, 'launcher.html'));

    launcherWindow.once('ready-to-show', () => {
        launcherWindow?.show();
    });

    // 关闭窗口只隐藏，不退出应用
    launcherWindow.on('close', (event) => {
        if (!isAppQuitting) {
            event.preventDefault();
            launcherWindow?.hide();
        }
    });

    launcherWindow.on('closed', () => {
        launcherWindow = null;
    });

    return launcherWindow;
}

/**
 * 打开创建向导窗口
 */
function openCreateWizard() {
    if (createWizardWindow && !createWizardWindow.isDestroyed()) {
        createWizardWindow.focus();
        return createWizardWindow;
    }

    createWizardWindow = new BrowserWindow({
        width: 550,
        height: 650,
        minWidth: 500,
        minHeight: 600,
        parent: launcherWindow || undefined,
        modal: true,
        frame: false,
        backgroundColor: '#0f111a',
        show: false,
        resizable: false,
        webPreferences: {
            preload: path.join(__dirname, 'create-preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
        },
    });

    createWizardWindow.setMenuBarVisibility(false);
    createWizardWindow.loadFile(path.join(__dirname, 'create-instance.html'));

    createWizardWindow.once('ready-to-show', () => {
        createWizardWindow?.show();
    });

    createWizardWindow.on('closed', () => {
        // 如果正在创建中，取消操作
        if (createSession) {
            
logger.log('[Main] 创建向导窗口已关闭，取消创建操作');
            const { abortController, instanceId } = createSession;
            createSession = null;
            abortController.abort();
            
            // 清理半成品实例
            if (instanceId) {
                instanceManager.deleteInstance(instanceId).catch(err => {
                    logger.error('[Main] 清理半成品实例失败:', err);
                });
            }
        }
        createWizardWindow = null;
    });

    return createWizardWindow;
}

/**
 * 过滤窗口标题中的非法/不安全字符
 * Windows 窗口标题可能对某些字符处理不当
 * @param {string} name - 原始名称
 * @returns {string} 过滤后的安全标题
 */
function sanitizeTitleName(name) {
    if (!name) return 'SillyTavern';
    // 移除可能导致问题的字符：< > : " / \ | ? * 以及控制字符
    return name
        .replace(/[<>:"/\\|?*]/g, '')
        .replace(/[\x00-\x1f]/g, '')
        .trim() || 'SillyTavern';
}

/**
 * 创建实例窗口
 * @param {string} instanceId - 实例 ID
 * @param {string} url - 实例 URL
 * @param {object} instance - 实例配置对象
 */
function createInstanceWindow(instanceId, url, instance) {
    // 检查是否已存在窗口
    const existingWindow = instanceWindows.get(instanceId);
    if (existingWindow && !existingWindow.isDestroyed()) {
        existingWindow.show();
        existingWindow.focus();
        return existingWindow;
    }

    // 过滤窗口标题中的非法字符
    const safeTitle = sanitizeTitleName(instance.name);

    // 默认窗口大小
    const defaultBounds = { width: 1280, height: 800 };
    // 使用保存的窗口状态或默认值
    const savedBounds = instance.windowBounds || {};
    const windowOptions = {
        width: savedBounds.width || defaultBounds.width,
        height: savedBounds.height || defaultBounds.height,
        minWidth: 160,
        minHeight: 90,
        title: safeTitle,
        show: false,
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            // 为每个实例创建独立的 session partition
            // 这样 cookies、缓存、localStorage 等都完全隔离
            partition: `persist:instance-${instanceId}`,
        },
    };

    // 如果有保存的位置，应用它
    if (savedBounds.x !== undefined && savedBounds.y !== undefined) {
        windowOptions.x = savedBounds.x;
        windowOptions.y = savedBounds.y;
    }

    const window = new BrowserWindow(windowOptions);

    window.setMenuBarVisibility(false);
    window.loadURL(url);

    // 阻止网页的 <title> 标签覆盖窗口标题
    window.on('page-title-updated', (event) => {
        event.preventDefault();
    });

    // 创建右键上下文菜单（用于置顶功能）
    // 使用变量存储当前菜单，避免重复绑定监听器
    let currentContextMenu = null;
    
    const buildContextMenu = () => {
        const isOnTop = window.isAlwaysOnTop();
        currentContextMenu = Menu.buildFromTemplate([
            {
                label: isOnTop ? '✓ 置顶窗口' : '置顶窗口',
                click: () => {
                    window.setAlwaysOnTop(!isOnTop);
                    updateTrayMenu();
                },
            },
            {
                label: '网页全屏 (F10)',
                click: () => {
                    // 使用浏览器 Fullscreen API 切换网页全屏
                    window.webContents.executeJavaScript(`
                        if (document.fullscreenElement) {
                            document.exitFullscreen();
                        } else {
                            document.documentElement.requestFullscreen();
                        }
                    `);
                },
            },
            { type: 'separator' },
            {
                label: '刷新 (F5)',
                click: () => window.webContents.reload(),
            },
            {
                label: '开发者工具 (F12)',
                click: () => window.webContents.toggleDevTools(),
            },
        ]);
    };
    
    // 初始化菜单
    buildContextMenu();
    
    // 绑定右键菜单事件（只绑定一次）
    window.webContents.on('context-menu', (e, params) => {
        // 仅在非输入框区域且没有选中文本时显示自定义菜单
        if (!params.isEditable && !params.selectionText) {
            e.preventDefault();
            // 每次弹出前重新构建菜单以获取最新状态
            buildContextMenu();
            currentContextMenu.popup({ window });
        }
    });

    window.once('ready-to-show', () => {
        // 如果之前是最大化状态，恢复最大化
        if (savedBounds.isMaximized) {
            window.maximize();
        }
        window.show();
    });

    // 标记是否正在关闭，防止重复触发对话框
    let isClosing = false;

    // 关闭窗口时询问是否停止实例
    window.on('close', async (event) => {
        if (isAppQuitting || isClosing) return;

        event.preventDefault();
        
        const result = await showCustomDialog({
            type: 'question',
            title: '关闭实例',
            message: `确定要关闭"${instance.name}"吗？`,
            detail: '关闭窗口将停止该实例的服务器。',
            buttons: ['停止并关闭', '仅隐藏窗口', '取消'],
            defaultId: 0,
            cancelId: 2,
            parent: window,
        });

        if (result.response === 0) {
            // 标记正在关闭
            isClosing = true;
            
            // 保存窗口状态
            const isMaximized = window.isMaximized();
            // 如果窗口最大化，先恢复正常以获取正确的边界值
            if (isMaximized) {
                window.unmaximize();
            }
            const bounds = window.getBounds();
            await instanceManager.updateInstanceConfig(instanceId, {
                windowBounds: {
                    x: bounds.x,
                    y: bounds.y,
                    width: bounds.width,
                    height: bounds.height,
                    isMaximized: isMaximized,
                },
            });
            
            // 移除日志监听器
            instanceRunner.removeLogListener(instanceId);
            // 停止实例
            await instanceRunner.stopInstance(instanceId);
            instanceWindows.delete(instanceId);
            window.destroy();
            notifyStatusChange(instanceId, 'stopped');
            // 通知日志查看器实例列表变化
            if (logViewerWindow && !logViewerWindow.isDestroyed()) {
                logViewerWindow.webContents.send('log-viewer:instances-change');
            }
        } else if (result.response === 1) {
            // 仅隐藏
            window.hide();
        }
    });

    window.on('closed', () => {
        instanceWindows.delete(instanceId);
    });

    instanceWindows.set(instanceId, window);
    instanceRunner.setInstanceWindow(instanceId, window);

    return window;
}

/**
 * 创建系统托盘
 */
function createTray() {
    const iconPath = getIconPath();
    
    // 回退到默认图标如果找不到
    if (!fs.existsSync(iconPath)) {
        logger.warn('托盘图标未找到:', iconPath);
    }
    
    try {
        tray = new Tray(iconPath);
        tray.setToolTip('SillyTavern Launcher');
        updateTrayMenu();

        tray.on('click', () => {
            createLauncherWindow();
        });
    } catch (error) {
        logger.error('创建托盘失败:', error);
    }
}

/**
 * 打开日志查看器窗口
 */
function openLogViewer() {
    if (logViewerWindow && !logViewerWindow.isDestroyed()) {
        logViewerWindow.show();
        logViewerWindow.focus();
        return logViewerWindow;
    }

    logViewerWindow = new BrowserWindow({
        width: 900,
        height: 600,
        minWidth: 700,
        minHeight: 400,
        title: 'SillyTavern 日志',
        backgroundColor: '#0c0c0c',
        show: false,
        webPreferences: {
            preload: path.join(__dirname, 'log-viewer-preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
        },
    });

    logViewerWindow.setMenuBarVisibility(false);
    logViewerWindow.loadFile(path.join(__dirname, 'log-viewer.html'));

    logViewerWindow.once('ready-to-show', () => {
        logViewerWindow?.show();
    });

    logViewerWindow.on('closed', () => {
        logViewerWindow = null;
    });

    return logViewerWindow;
}

/**
 * 更新托盘菜单
 */
async function updateTrayMenu() {
    if (!tray) return;

    const runningInstances = instanceRunner.getRunningInstances();
    const instances = await instanceManager.listInstances();

    const instanceMenuItems = instances.map(instance => {
        const isRunning = runningInstances.some(r => r.id === instance.id);
        const instanceWindow = instanceWindows.get(instance.id);
        const isOnTop = instanceWindow && !instanceWindow.isDestroyed() && instanceWindow.isAlwaysOnTop();
        
        return {
            label: `${instance.name} ${isRunning ? '(运行中)' : ''}`,
            submenu: [
                {
                    label: isRunning ? '停止' : '启动',
                    click: () => isRunning 
                        ? handleStopInstance(instance.id)
                        : handleStartInstance(instance.id),
                },
                {
                    label: '打开窗口',
                    enabled: isRunning,
                    click: () => {
                        if (instanceWindow && !instanceWindow.isDestroyed()) {
                            instanceWindow.show();
                            instanceWindow.focus();
                        }
                    },
                },
                {
                    label: isOnTop ? '✓ 置顶窗口' : '置顶窗口',
                    enabled: isRunning && instanceWindow && !instanceWindow.isDestroyed(),
                    click: () => {
                        if (instanceWindow && !instanceWindow.isDestroyed()) {
                            instanceWindow.setAlwaysOnTop(!isOnTop);
                            updateTrayMenu();
                        }
                    },
                },
            ],
        };
    });

    const contextMenu = Menu.buildFromTemplate([
        {
            label: '打开启动器',
            click: () => createLauncherWindow(),
        },
        {
            label: '查看日志',
            click: () => openLogViewer(),
        },
        { type: 'separator' },
        ...instanceMenuItems,
        { type: 'separator' },
        {
            label: `实例: ${instances.length} 个 | 运行中: ${runningInstances.length} 个`,
            enabled: false,
        },
        { type: 'separator' },
        {
            label: '退出',
            click: async () => {
                isAppQuitting = true;
                await instanceRunner.stopAllInstances();
                app.quit();
            },
        },
    ]);

    tray.setContextMenu(contextMenu);
}

/**
 * 通知状态变化
 */
function notifyStatusChange(instanceId, status) {
    if (launcherWindow && !launcherWindow.isDestroyed()) {
        launcherWindow.webContents.send('launcher:instance-status-change', {
            id: instanceId,
            status,
        });
    }
    updateTrayMenu();
}

/**
 * 通知实例列表变化（新增、删除、配置更新后调用）
 */
function notifyInstanceListChange() {
    if (launcherWindow && !launcherWindow.isDestroyed()) {
        launcherWindow.webContents.send('launcher:instance-list-change');
    }
    // 通知日志查看器实例列表变化
    if (logViewerWindow && !logViewerWindow.isDestroyed()) {
        logViewerWindow.webContents.send('log-viewer:instances-change');
    }
    updateTrayMenu();
}

/**
 * 推送日志条目到日志查看器
 */
function pushLogEntry(instanceId, entry) {
    if (logViewerWindow && !logViewerWindow.isDestroyed()) {
        logViewerWindow.webContents.send('log-viewer:log-entry', {
            instanceId,
            entry,
        });
    }
}

/**
 * 执行实例更新逻辑
 * @param {string} instanceId 
 * @param {boolean} isManual 是否手动触发（决定是否显示交互对话框）
 * @param {boolean} silentIfNoUpdate 如果没有更新是否保持静默（用于后台自动检查）
 * @returns {Promise<{success: boolean, message?: string, updated?: boolean}>}
 */
async function performInstanceUpdate(instanceId, isManual = false, silentIfNoUpdate = false) {
    // 防止对同一个实例并发执行更新任务
    if (updatingInstances.has(instanceId)) {
        if (isManual && !silentIfNoUpdate) {
            await showCustomDialog({
                type: 'info',
                title: '检查中',
                message: '该实例正在执行更新任务，请稍后再试。',
                buttons: ['确定'],
            });
        }
        return { success: false, message: '更新任务正在运行中' };
    }

    const instance = await instanceManager.getInstanceInfo(instanceId);
    if (!instance) return { success: false, message: '实例不存在' };

    // 检查应用目录
    const appDir = instanceManager.getAppDir(instanceId);
    if (!fs.existsSync(path.join(appDir, '.git'))) {
        return { success: false, message: '实例未包含 Git 仓库，无法更新' };
    }

    updatingInstances.add(instanceId);
    notifyStatusChange(instanceId, 'updating');

    try {
        // 1. 检查更新
        if (isManual && !silentIfNoUpdate) {
            
logger.log(`[Main] 正在检查更新: ${instance.name}`);
        }
        
        let checkResult;
        try {
            checkResult = await versionProvider.checkForUpdates(appDir);
        } catch (e) {
            logger.error(`[Main] 检查更新失败: ${e.message}`);
            // 后台检查失败不显示错误弹窗，以免干扰用户
            if (isManual && !silentIfNoUpdate) {
                await showCustomErrorBox('检查更新失败', `无法检查更新: ${e.message}\n请检查网络连接。`);
            }
            return { success: false, message: e.message };
        }

        if (!checkResult.hasUpdate) {
            
logger.log(`[Main] 实例已是最新: ${instance.name}`);
            if (isManual && !silentIfNoUpdate && launcherWindow && !launcherWindow.isDestroyed()) {
                await showCustomDialog({
                    type: 'info',
                    title: '检查更新',
                    message: `实例 "${instance.name}" 已是最新版本`,
                    detail: `当前分支: ${instance.version.branch}\n当前 Commit: ${checkResult.currentCommit}`,
                    buttons: ['确定'],
                });
            }
            return { success: true, updated: false };
        }

        // 2. 发现更新，询问是否更新（如果是手动）
        if (isManual && launcherWindow && !launcherWindow.isDestroyed()) {
            const formattedDate = checkResult.remoteDate !== 'unknown' 
                ? new Date(checkResult.remoteDate).toLocaleString('zh-CN', { hour12: false }) 
                : '未知';
            
            let detail = `实例: ${instance.name}\n` +
                         `当前版本: ${checkResult.currentCommit}\n` +
                         `最新版本: ${checkResult.remoteCommit}\n` +
                         `发布日期: ${formattedDate}\n` +
                         `落后提交: ${checkResult.behind} 个\n`;
            
            if (checkResult.remoteMessage) {
                detail += `更新内容: ${checkResult.remoteMessage}\n`;
            }

            detail += `\n`;

            if (instanceRunner.isRunning(instanceId)) {
                detail += `提示: 确认更新将自动停止正在运行的实例进程。`;
            } else {
                detail += `确认立即更新吗？`;
            }

            const { response, checkboxChecked } = await showCustomDialog({
                type: 'info',
                title: '发现更新',
                message: `实例 "${instance.name}" 有新版本可用`,
                detail: detail,
                buttons: ['立即更新', '取消'],
                defaultId: 0,
                cancelId: 1,
                checkboxLabel: silentIfNoUpdate ? '不再提醒 (关闭此实例的自动更新)' : '',
            });

            if (response !== 0) {
                // 如果用户勾选了不再提醒且点击了取消
                if (checkboxChecked && silentIfNoUpdate) {
                    await instanceManager.updateInstanceConfig(instanceId, { autoUpdate: false });
                    notifyInstanceListChange();
                    await showCustomDialog({
                        type: 'info',
                        title: '自动更新已关闭',
                        message: '自动更新已关闭',
                        detail: '您可以随时在实例设置中重新开启。',
                        buttons: ['确定']
                    });
                }
                return { success: true, updated: false, message: '用户取消更新' };
            }

            // --- 关键修改：点击更新后的二次风险提示 ---
            if (checkResult.behind >= 100) {
                const secondConfirm = await showCustomDialog({
                    type: 'warning',
                    title: '大版本更新风险提示',
                    message: '检测到版本落后较多',
                    detail: `您的版本已落后 ${checkResult.behind} 个提交。强制更新可能导致 SillyTavern 的配置文件或插件数据因版本跨度过大而不兼容甚至丢失。\n\n建议您在继续之前先备份 data 文件夹。\n\n确定要继续更新吗？`,
                    buttons: ['确定更新 (风险自担)', '暂不更新'],
                    defaultId: 1,
                    cancelId: 1,
                });

                if (secondConfirm.response !== 0) {
                    return { success: true, updated: false, message: '用户取消了大版本风险更新' };
                }
            }

            // 处理自动更新关闭逻辑（如果用户勾选了勾选框并由于点击了更新而运行到这里）
            if (checkboxChecked && silentIfNoUpdate) {
                await instanceManager.updateInstanceConfig(instanceId, { autoUpdate: false });
                notifyInstanceListChange();
            }
        }

        // 如果实例正在运行，更新前必须停止
        if (instanceRunner.isRunning(instanceId)) {
            
logger.log(`[Main] 实例运行中，更新前停止实例: ${instance.name}`);
            await handleStopInstance(instanceId);
            // 确保状态为更新中
            notifyStatusChange(instanceId, 'updating');
        }

        
logger.log(`[Main] 开始更新实例: ${instance.name}`);

        // 3. 执行更新
        const updateResult = await versionProvider.updateInstance(appDir, (msg, pct) => {
            // 这里可以添加详细进度反馈，目前 UI 只支持 'updating' 状态
            
logger.log(`[Update] ${msg}`);
        });

        if (!updateResult.success) {
            throw new Error(updateResult.message);
        }

        // 4. 如果需要，安装依赖
        if (updateResult.needsNpmInstall) {
            
logger.log('[Main] 检测到依赖变更，正在安装依赖...');
            const depsResult = await versionProvider.installDependencies(appDir);
            if (!depsResult.success) {
                throw new Error(`依赖安装失败: ${depsResult.message}`);
            }
        }

        // 5. 更新配置中的版本信息
        if (updateResult.version) {
            await instanceManager.updateInstanceConfig(instanceId, {
                version: updateResult.version,
            });
        }

        notifyInstanceListChange();

        if (isManual && launcherWindow && !launcherWindow.isDestroyed()) {
            const versionDetail = updateResult.version 
                ? `分支: ${updateResult.version.branch}\nCommit: ${updateResult.version.commit}` 
                : '版本信息未知';
            
            await showCustomDialog({
                type: 'info',
                title: '更新成功',
                message: '实例已更新到最新版本',
                detail: versionDetail,
                buttons: ['确定'],
            });
        }

        return { success: true, updated: true };

    } catch (error) {
        logger.error(`[Main] 更新失败:`, error);
        if (isManual) {
            await showCustomErrorBox('更新失败', `无法更新实例: ${error.message}`);
        }
        return { success: false, message: error.message };
    } finally {
        updatingInstances.delete(instanceId);
        // 恢复状态（如果之后不立即启动）
        // 如果实例仍在运行（例如检查更新失败），则恢复为 running
        if (instanceRunner.isRunning(instanceId)) {
            notifyStatusChange(instanceId, 'running');
        } else {
            notifyStatusChange(instanceId, 'stopped');
        }
    }
}

// 更新实例
ipcMain.handle('launcher:update-instance', async (event, instanceId) => {
    return await performInstanceUpdate(instanceId, true);
});

/**
 * 处理后台自动更新检查
 */
async function handleBackgroundUpdateCheck(instanceId) {
    const instance = await instanceManager.getInstanceInfo(instanceId);
    if (!instance || !instance.autoUpdate) return;

    // 稍微延迟一下检查，等系统平稳
    await new Promise(resolve => setTimeout(resolve, 4000));

    // 检查实例是否还在运行（可能刚启动就被关了）
    if (!instanceRunner.isRunning(instanceId)) return;

    
logger.log(`[Main] 开始后台更新检查: ${instance.name}`);
    
    // 这里使用 isManual = true，这样如果发现更新，会弹出提示窗口
    // 增加 silentIfNoUpdate = true，这样如果没有更新则不弹出提示
    // 且 performInstanceUpdate 已经修改为更新前停止实例
    await performInstanceUpdate(instanceId, true, true);
}

/**
 * 处理启动实例
 */
async function handleStartInstance(instanceId) {
    // 检查是否有其它实例正在启动中，防止并发冲突
    if (isAnyInstanceStarting) {
        return { success: false, message: '已有实例正在启动中，请稍候' };
    }

    const instance = await instanceManager.getInstanceInfo(instanceId);
    if (!instance) {
        return { success: false, message: '实例不存在' };
    }

    // 检查应用是否已安装
    if (!instanceManager.isAppInstalled(instanceId)) {
        return { success: false, message: '应用未安装，请先下载 SillyTavern' };
    }

    // 检查依赖是否已安装 (如果缺依赖，必须先手动检查更新或修复)
    if (!instanceManager.isDependenciesInstalled(instanceId)) {
        return { success: false, message: '依赖未安装，请先手动检查更新或修复' };
    }

    const appDir = instanceManager.getAppDir(instanceId);
    const dataDir = instanceManager.getDataDir(instanceId);

    // 设置启动锁状态
    isAnyInstanceStarting = true;
    // 先通知前端显示"启动中"状态，提升用户体验
    notifyStatusChange(instanceId, 'starting');

    try {
        const result = await instanceRunner.startInstance(instanceId, {
            appDir,
            dataDir,
            port: instance.port,
            name: instance.name,
            onProgress: (status, percent) => {
                
logger.log(`[${instance.name}] ${status} (${percent}%)`);
            },
        });

        if (result.success && result.url) {
            // 创建实例窗口
            createInstanceWindow(instanceId, result.url, instance);
            
            // 更新最后启动时间
            await instanceManager.updateLastLaunched(instanceId);
            
            // 注册日志监听器，实时推送日志到日志查看器
            instanceRunner.addLogListener(instanceId, (entry) => {
                pushLogEntry(instanceId, entry);
            });
            
            notifyStatusChange(instanceId, 'running');
            
            // 关键：通知前端刷新列表，以便更新 UI 上显示的“上次启动时间”
            notifyInstanceListChange();
            
            // 通知日志查看器实例列表变化
            if (logViewerWindow && !logViewerWindow.isDestroyed()) {
                logViewerWindow.webContents.send('log-viewer:instances-change');
            }

            // --- NEW: 启动成功后，后台检查更新 (如果是自动更新) ---
            if (instance.autoUpdate) {
                // 注意：不 await，在后台运行
                handleBackgroundUpdateCheck(instanceId).catch(err => {
                    logger.error(`[Main] 后台更新检查出错: ${err.message}`);
                });
            }
        } else {
            // 启动失败，恢复 stopped 状态
            notifyStatusChange(instanceId, 'stopped');
        }

        return result;
    } finally {
        // 释放启动锁
        isAnyInstanceStarting = false;
    }
}

async function handleStopInstance(instanceId) {
    const result = await instanceRunner.stopInstance(instanceId);
    
    if (result.success) {
        // 移除日志监听器
        instanceRunner.removeLogListener(instanceId);
        
        // 窗口已在 instanceRunner.stopInstance 中销毁
        instanceWindows.delete(instanceId);
        
        notifyStatusChange(instanceId, 'stopped');
        
        // 关键：通知前端刷新列表
        notifyInstanceListChange();
        
        // 通知日志查看器实例列表变化
        if (logViewerWindow && !logViewerWindow.isDestroyed()) {
            logViewerWindow.webContents.send('log-viewer:instances-change');
        }
    }
    
    return result;
}

// ============ IPC 处理器 ============

// 获取实例列表
ipcMain.handle('launcher:get-instances', async () => {
    return await instanceManager.listInstances();
});

// 启动实例
ipcMain.handle('launcher:start-instance', async (event, instanceId) => {
    return await handleStartInstance(instanceId);
});

// 停止实例（显示确认对话框）
ipcMain.handle('launcher:stop-instance', async (event, instanceId) => {
    const instance = await instanceManager.getInstanceInfo(instanceId);
    if (!instance) {
        return { success: false, message: '实例不存在' };
    }
    
    // 显示确认对话框
    const confirmResult = await showCustomDialog({
        type: 'question',
        title: '停止实例',
        message: `确定要停止"${instance.name}"吗？`,
        detail: '停止后该实例的服务器将关闭。',
        buttons: ['停止', '取消'],
        defaultId: 0,
        cancelId: 1,
    });
    
    if (confirmResult.response !== 0) {
        return { success: false, message: '已取消' };
    }
    
    return await handleStopInstance(instanceId);
});

// 获取运行中实例
ipcMain.handle('launcher:get-running', () => {
    return instanceRunner.getRunningInstances();
});

// 打开文件夹
ipcMain.handle('launcher:open-folder', async (event, type, instanceId) => {
    let folderPath;
    
    switch (type) {
        case 'instance':
            folderPath = instanceManager.getInstanceDir(instanceId);
            break;
        case 'app':
            folderPath = instanceManager.getAppDir(instanceId);
            break;
        case 'data':
            folderPath = instanceManager.getDataDir(instanceId);
            break;
        default:
            folderPath = instanceManager.getInstanceDir(instanceId);
    }
    
    if (fs.existsSync(folderPath)) {
        shell.openPath(folderPath);
    }
});

// 更新实例设置（从前端模态对话框调用）
ipcMain.handle('launcher:update-instance-settings', async (event, instanceId, updates) => {
    const result = await instanceManager.updateInstanceConfig(instanceId, updates);
    if (result.success) {
        notifyInstanceListChange();
    }
    return result;
});

// 删除实例（使用 Electron 原生对话框确认）
ipcMain.handle('launcher:delete-instance', async (event, instanceId, skipConfirm = false) => {
    const instance = await instanceManager.getInstanceInfo(instanceId);
    if (!instance) {
        return { success: false, message: '实例不存在' };
    }

    // 检查实例是否正在运行
    const isRunning = instanceRunner.isRunning(instanceId);

    // 显示确认对话框（除非明确跳过）
    if (!skipConfirm) {
        const confirmResult = await showCustomDialog({
            type: 'warning',
            title: '删除实例',
            message: `确定要删除实例"${instance.name}"吗？`,
            detail: isRunning 
                ? '⚠️ 该实例正在运行中，将会自动停止。\n\n此操作将删除实例的所有数据，无法恢复！'
                : '此操作将删除实例的所有数据，无法恢复！',
            buttons: ['删除', '取消'],
            defaultId: 1,
            cancelId: 1,
        });

        if (confirmResult.response !== 0) {
            return { success: false, message: '已取消' };
        }
    }

    // 停止运行中的实例
    if (isRunning) {
        await instanceRunner.stopInstance(instanceId);
        // 关闭实例窗口
        const window = instanceWindows.get(instanceId);
        if (window && !window.isDestroyed()) {
            window.destroy();
        }
        instanceWindows.delete(instanceId);
    }
    
    // 清理实例对应的 session partition 数据
    try {
        const partitionName = `persist:instance-${instanceId}`;
        const instanceSession = session.fromPartition(partitionName);
        
        // 清除所有存储数据（cookies、缓存、localStorage、indexedDB 等）
        await instanceSession.clearStorageData();
        await instanceSession.clearCache();
        
        
logger.log(`[Main] 已清理实例 ${instanceId} 的 session 数据`);
    } catch (error) {
        logger.error(`[Main] 清理 session 数据失败:`, error);
    }
    
    const result = await instanceManager.deleteInstance(instanceId);
    
    if (result.success) {
        notifyInstanceListChange();
    }
    
    return result;
});

// 复制实例
ipcMain.handle('launcher:duplicate-instance', async (event, instanceId) => {
    const instance = await instanceManager.getInstanceInfo(instanceId);
    if (!instance) {
        return { success: false, message: '实例不存在' };
    }

    // 显示复制确认对话框
    const confirmResult = await showCustomDialog({
        type: 'question',
        title: '复制实例',
        message: `复制实例"${instance.name}"`,
        detail: '将创建一个完整副本，包括：\n• 应用代码\n• 用户数据（角色、聊天记录等）\n• 配置文件\n\n副本将使用新的端口和独立的会话数据。',
        buttons: ['开始复制', '取消'],
        defaultId: 0,
        cancelId: 1,
    });

    if (confirmResult.response !== 0) {
        return { success: false, message: '已取消' };
    }

    // 生成新名称
    const newName = `${instance.name} (副本)`;
    
    // 执行复制
    
logger.log(`[Main] 开始复制实例 ${instanceId} -> ${newName}`);
    const result = await instanceManager.duplicateInstance(instanceId, newName, true);
    
    if (result.success) {
        notifyInstanceListChange();
        
        await showCustomDialog({
            type: 'info',
            title: '复制完成',
            message: `实例"${newName}"已创建`,
            detail: `端口: ${result.instance?.port || '未知'}`,
            buttons: ['确定'],
        });
    } else {
        await showCustomDialog({
            type: 'error',
            title: '复制失败',
            message: '复制实例失败',
            detail: result.message || '未知错误',
            buttons: ['确定'],
        });
    }
    
    return result;
});

// 创建新实例
ipcMain.handle('launcher:create-instance', async () => {
    openCreateWizard();
});

// 获取分支列表
ipcMain.handle('launcher:get-branches', async () => {
    return await versionProvider.fetchBranches();
});

// 获取 Release 列表
ipcMain.handle('launcher:get-releases', async () => {
    return await versionProvider.fetchReleases();
});

// 获取下一个可用端口
ipcMain.handle('launcher:get-next-port', async () => {
    return await instanceManager.getNextAvailablePort();
});

// 获取分支的最新 commit
ipcMain.handle('launcher:get-latest-commit', async (event, branch) => {
    return await versionProvider.getLatestCommit(branch || 'release');
});

// 执行创建实例
ipcMain.handle('launcher:do-create-instance', async (event, options) => {
    const { name, branch, tag, port, autoUpdate, importData, importSourceId, useMirror } = options;
    
    
logger.log('[Main] 创建实例:', { name, branch, tag, port, autoUpdate, importData, importSourceId, useMirror });
    
    // 初始化创建会话
    const abortController = new AbortController();
    createSession = { abortController, instanceId: '' };
    
    try {
        // 1. 创建实例配置
        const result = await instanceManager.createInstance({
            name,
            branch: branch || 'release',
            tag: tag || undefined,
            port,
            autoUpdate: !!autoUpdate,
        });
        
        if (!result.success) {
            createSession = null;
            return result;
        }
        
        const instanceId = result.instance.id;
        createSession.instanceId = instanceId;
        const appDir = instanceManager.getAppDir(instanceId);
        
        // 检查是否已取消
        if (abortController.signal.aborted) {
            
logger.log('[Main] 创建已取消（在开始安装前）');
            await instanceManager.deleteInstance(instanceId);
            createSession = null;
            return { success: false, message: '操作已取消', cancelled: true };
        }
        
        // 2. 安装版本
        
logger.log('[Main] 开始安装版本...');
        const installResult = await versionProvider.installVersion(
            appDir,
            { branch: branch || 'release', tag: tag || undefined },
            (progressData, mappedPercent) => {
                // 使用 setImmediate 确保 IPC 消息能在事件循环中被发送
                // 否则 isomorphic-git 的同步回调会阻塞消息传递
                setImmediate(() => {
                    if (createWizardWindow && !createWizardWindow.isDestroyed()) {
                        createWizardWindow.webContents.send('create:progress', {
                            stage: 'clone',
                            message: progressData.message,
                            percent: Math.floor(mappedPercent * 0.6), // 60% 给克隆（如果有导入需要预留空间）
                            // 扩展字段：对象进度
                            loaded: progressData.loaded,
                            total: progressData.total,
                            phase: progressData.phase,
                            phaseLabel: progressData.phaseLabel,
                        });
                    }
                });
            },
            abortController.signal, // 传递取消信号
            useMirror // 传递镜像配置
        );
        
        if (!installResult.success) {
            logger.error('[Main] 安装版本失败:', installResult.message);
            // 删除失败的实例
            await instanceManager.deleteInstance(instanceId);
            createSession = null;
            return installResult;
        }
        
        // 检查是否已取消
        if (abortController.signal.aborted) {
            
logger.log('[Main] 创建已取消（在安装依赖前）');
            await instanceManager.deleteInstance(instanceId);
            createSession = null;
            return { success: false, message: '操作已取消', cancelled: true };
        }
        
        
logger.log('[Main] 开始安装依赖...');
        createWizardWindow?.webContents.send('create:progress', {
            stage: 'deps',
            message: '正在安装依赖...',
            percent: 60,
        });
        
        const depsResult = await versionProvider.installDependencies(
            appDir,
            (message, percent) => {
                createWizardWindow?.webContents.send('create:progress', {
                    stage: 'deps',
                    message,
                    percent: 60 + Math.floor(percent * 0.25), // 25% 给依赖安装
                });
            },
            abortController.signal, // 传递取消信号
            useMirror // 传递镜像配置
        );
        
        if (!depsResult.success) {
            logger.error('[Main] 安装依赖失败:', depsResult.message);
            // 如果是取消操作，需要清理实例
            if (depsResult.cancelled) {
                await instanceManager.deleteInstance(instanceId);
            }
            createSession = null;
            return depsResult;
        }
        
        // 3. 如果需要导入数据
        if (importData && importSourceId) {
            
logger.log('[Main] 开始导入数据...');
            createWizardWindow?.webContents.send('create:progress', {
                stage: 'import',
                message: '正在导入数据...',
                percent: 85,
            });
            
            try {
                const sourceDataDir = instanceManager.getDataDir(importSourceId);
                const targetDataDir = instanceManager.getDataDir(instanceId);
                
                if (fs.existsSync(sourceDataDir)) {
                    await instanceManager.copyDirectory(sourceDataDir, targetDataDir);
                    
                    // 删除 cookie-secret.txt，让新实例启动时生成新的
                    const cookieSecretPath = path.join(targetDataDir, 'cookie-secret.txt');
                    if (fs.existsSync(cookieSecretPath)) {
                        fs.unlinkSync(cookieSecretPath);
                        
logger.log('[Main] 已删除导入数据的 cookie-secret.txt');
                    }
                    
                    
logger.log('[Main] 数据导入成功');
                } else {
                    logger.warn('[Main] 源实例数据目录不存在，跳过导入');
                }
            } catch (importError) {
                logger.error('[Main] 导入数据失败:', importError.message);
                // 导入失败不阻止实例创建，只记录警告
            }
        }
        
        // 4. 更新实例版本信息
        await instanceManager.updateInstanceConfig(instanceId, {
            version: installResult.version,
        });
        
        
logger.log('[Main] 实例创建成功:', instanceId);
        createSession = null;
        
        // 通知启动器刷新列表
        if (launcherWindow && !launcherWindow.isDestroyed()) {
            launcherWindow.webContents.send('launcher:instance-created', {
                id: instanceId,
                name: result.instance.name,
            });
        }
        
        return { success: true, instance: result.instance };
    } catch (error) {
        logger.error('[Main] 创建实例异常:', error);
        // 清理可能创建的半成品实例
        if (createSession?.instanceId) {
            try {
                await instanceManager.deleteInstance(createSession.instanceId);
                
logger.log('[Main] 已清理失败的实例目录');
            } catch (cleanupError) {
                logger.error('[Main] 清理失败实例目录出错:', cleanupError);
            }
        }
        createSession = null;
        return { success: false, message: error.message };
    }
});

// 取消创建实例
ipcMain.handle('launcher:cancel-create-instance', async () => {
    if (!createSession) {
        return { success: false, message: '没有正在进行的创建操作' };
    }
    
    
logger.log('[Main] 收到取消创建请求');
    
    // 保存引用，因为我们需要立即清空 createSession
    const { abortController, instanceId } = createSession;
    
    // 立即清空 createSession，防止重新安装时检测到旧的取消状态
    createSession = null;
    
    // 触发取消信号
    abortController.abort();
    
    // 如果已经创建了实例目录，需要清理
    if (instanceId) {
        try {
            await instanceManager.deleteInstance(instanceId);
            
logger.log('[Main] 已清理取消创建的实例目录:', instanceId);
        } catch (error) {
            logger.error('[Main] 清理取消实例目录失败:', error);
        }
    }
    
    return { success: true, message: '已取消创建' };
});

// 关闭创建窗口
ipcMain.handle('launcher:close-create-window', () => {
    // 如果正在创建中，先取消
    if (createSession) {
        createSession.abortController.abort();
    }
    if (createWizardWindow && !createWizardWindow.isDestroyed()) {
        createWizardWindow.close();
    }
});

// 获取实例日志
ipcMain.handle('launcher:get-logs', (event, instanceId) => {
    return instanceRunner.getInstanceLogs(instanceId);
});

// 检查更新
ipcMain.handle('launcher:check-update', async (event, instanceId) => {
    const appDir = instanceManager.getAppDir(instanceId);
    return await versionProvider.checkForUpdates(appDir);
});



// ============ 快捷方式 IPC 处理器 ============

// 创建桌面快捷方式
ipcMain.handle('launcher:create-shortcut', async (event, instanceId) => {
    const instance = await instanceManager.getInstanceInfo(instanceId);
    if (!instance) {
        return { success: false, message: '实例不存在' };
    }

    const result = shortcutManager.createShortcut(instanceId, instance.name);
    
    if (result.success) {
        await showCustomDialog({
            type: 'info',
            title: '创建成功',
            message: `已在桌面创建快捷方式`,
            detail: `双击快捷方式可快速启动"${instance.name}"实例`,
            buttons: ['确定'],
        });
    } else {
        await showCustomDialog({
            type: 'error',
            title: '创建失败',
            message: '创建快捷方式失败',
            detail: result.message || '未知错误',
            buttons: ['确定'],
        });
    }
    
    return result;
});

// 检查快捷方式是否存在
ipcMain.handle('launcher:shortcut-exists', async (event, instanceId) => {
    const instance = await instanceManager.getInstanceInfo(instanceId);
    if (!instance) {
        return false;
    }
    return shortcutManager.shortcutExists(instance.name);
});

// ============ 日志查看器 IPC 处理器 ============

// 获取运行中的实例列表（用于日志查看器）
ipcMain.handle('log-viewer:get-running', () => {
    return instanceRunner.getRunningInstances().map(inst => ({
        id: inst.id,
        name: inst.name || inst.id,
        port: inst.port,
    }));
});

// 获取指定实例的日志
ipcMain.handle('log-viewer:get-logs', (event, instanceId) => {
    return instanceRunner.getInstanceLogs(instanceId);
});

// 导出日志
ipcMain.handle('log-viewer:export', async (event, { content, defaultName }) => {
    const result = await dialog.showSaveDialog({
        title: '导出日志',
        defaultPath: defaultName,
        filters: [
            { name: 'Log Files', extensions: ['log', 'txt'] },
        ],
    });

    if (!result.canceled && result.filePath) {
        fs.writeFileSync(result.filePath, content, 'utf-8');
        return { success: true, path: result.filePath };
    }
    return { success: false };
});

// 清除指定实例的日志
ipcMain.handle('log-viewer:clear', (event, instanceId) => {
    instanceRunner.clearInstanceLogs(instanceId);
    return { success: true };
});

// ============ 关于/更新 IPC 处理器 ============

// 获取应用信息
ipcMain.handle('launcher:get-app-info', () => {
    // 读取 package.json 获取版本
    const packageJsonPath = path.join(__dirname, 'package.json');
    let version = 'unknown';
    try {
        const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf-8'));
        version = packageJson.version || 'unknown';
    } catch (e) {
        logger.error('[Main] 读取 package.json 失败:', e);
    }

    return {
        name: 'SillyTavern Launcher',
        version: version,
        electronVersion: process.versions.electron,
        nodeVersion: process.versions.node,
        chromeVersion: process.versions.chrome,
        platform: process.platform,
        arch: process.arch,
    };
});

// 检查启动器更新
ipcMain.handle('launcher:check-launcher-update', async () => {
    // 读取当前版本
    const packageJsonPath = path.join(__dirname, 'package.json');
    let currentVersion = 'unknown';
    try {
        const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf-8'));
        currentVersion = packageJson.version || 'unknown';
    } catch (e) {
        logger.error('[Main] 读取 package.json 失败:', e);
        return { hasUpdate: false, currentVersion, error: '无法读取当前版本' };
    }

    try {
        // 从 GitHub API 获取最新 release
        const response = await fetch('https://api.github.com/repos/AlbWud/SillyTavern-Launcher/releases/latest', {
            headers: {
                'Accept': 'application/vnd.github.v3+json',
                'User-Agent': 'SillyTavern-Launcher'
            }
        });

        if (!response.ok) {
            throw new Error(`GitHub API 返回 ${response.status}`);
        }

        const release = await response.json();
        const latestVersion = release.tag_name?.replace(/^v/, '') || '';
        
        // 简单版本比较（假设版本格式为 x.y.z）
        const hasUpdate = latestVersion && compareVersions(latestVersion, currentVersion) > 0;

        return {
            hasUpdate,
            currentVersion,
            latestVersion,
            releaseUrl: release.html_url,
            releaseNotes: release.body || '',
            publishedAt: release.published_at,
        };
    } catch (error) {
        logger.error('[Main] 检查更新失败:', error);
        return { 
            hasUpdate: false, 
            currentVersion, 
            error: `检查更新失败: ${error.message}` 
        };
    }
});

/**
 * 简单的语义化版本比较
 * @returns {number} 1 if a > b, -1 if a < b, 0 if equal
 */
function compareVersions(a, b) {
    const partsA = a.split('.').map(Number);
    const partsB = b.split('.').map(Number);
    
    for (let i = 0; i < Math.max(partsA.length, partsB.length); i++) {
        const numA = partsA[i] || 0;
        const numB = partsB[i] || 0;
        if (numA > numB) return 1;
        if (numA < numB) return -1;
    }
    return 0;
}

// 打开外部链接
ipcMain.handle('launcher:open-external', (event, url) => {
    if (url && (url.startsWith('https://') || url.startsWith('http://'))) {
        shell.openExternal(url);
        return { success: true };
    }
    return { success: false, message: '无效的 URL' };
});

// ============ 应用生命周期 ============

app.whenReady().then(async () => {
    // 全局禁用默认菜单栏
    Menu.setApplicationMenu(null);
    
    // 创建托盘
    createTray();
    
    // 检查是否通过快捷方式启动特定实例
    const targetInstanceId = parseStartupInstanceArg();
    
    if (targetInstanceId) {
        
logger.log(`[Main] 通过快捷方式启动实例: ${targetInstanceId}`);
        
        // 检查实例是否存在
        if (instanceManager.instanceExists(targetInstanceId)) {
            // 检查实例是否已在运行
            if (instanceRunner.isRunning(targetInstanceId)) {
                // 实例已运行，聚焦窗口
                const existingWindow = instanceWindows.get(targetInstanceId);
                if (existingWindow && !existingWindow.isDestroyed()) {
                    existingWindow.show();
                    existingWindow.focus();
                    
logger.log(`[Main] 实例已运行，聚焦窗口`);
                }
            } else {
                // 实例未运行，启动它
                const result = await handleStartInstance(targetInstanceId);
                if (result.success) {
                    
logger.log(`[Main] 实例启动成功: ${result.url}`);
                } else {
                    logger.error(`[Main] 实例启动失败: ${result.message}`);
                    await showCustomErrorBox('启动失败', result.message || '无法启动实例');
                    // 启动失败时显示启动器窗口，让用户知道发生了什么
                    createLauncherWindow();
                }
            }
        } else {
            logger.error(`[Main] 实例不存在: ${targetInstanceId}`);
            await showCustomErrorBox('实例不存在', `找不到实例: ${targetInstanceId}\n\n该实例可能已被删除。`);
            // 实例不存在时显示启动器窗口
            createLauncherWindow();
        }
        // 通过快捷方式启动时不显示启动器窗口
    } else {
        // 正常启动，显示启动器窗口
        createLauncherWindow();
    }
});

// 处理第二个实例尝试启动的情况
app.on('second-instance', async (event, commandLine, workingDirectory) => {
    logger.log('[Main] 检测到第二个实例启动尝试');
    
    // 检查第二个实例是否带有 --instance 参数
    const instanceArg = commandLine.find(arg => arg.startsWith('--instance='));
    
    if (instanceArg) {
        // 通过快捷方式启动特定实例，不显示启动器窗口
        const targetInstanceId = instanceArg.split('=')[1];
        logger.log(`[Main] 第二个实例请求启动实例: ${targetInstanceId}`);
        
        if (instanceManager.instanceExists(targetInstanceId)) {
            if (instanceRunner.isRunning(targetInstanceId)) {
                // 实例已运行，聚焦窗口
                const existingWindow = instanceWindows.get(targetInstanceId);
                if (existingWindow && !existingWindow.isDestroyed()) {
                    existingWindow.show();
                    existingWindow.focus();
                    logger.log(`[Main] 实例已运行，聚焦窗口`);
                }
            } else {
                // 启动实例
                const result = await handleStartInstance(targetInstanceId);
                if (result.success) {
                    logger.log(`[Main] 实例启动成功: ${result.url}`);
                } else {
                    logger.error(`[Main] 实例启动失败: ${result.message}`);
                    await showCustomErrorBox('启动失败', result.message || '无法启动实例');
                }
            }
        } else {
            await showCustomErrorBox('实例不存在', `找不到实例: ${targetInstanceId}\n\n该实例可能已被删除。`);
        }
    } else {
        // 正常启动（无 --instance 参数），显示启动器窗口
        if (launcherWindow) {
            if (launcherWindow.isMinimized()) {
                launcherWindow.restore();
            }
            launcherWindow.show();
            launcherWindow.focus();
        } else {
            createLauncherWindow();
        }
    }
});

app.on('before-quit', () => {
    isAppQuitting = true;
});

app.on('window-all-closed', () => {
    // 不退出，保持托盘运行
});

app.on('activate', () => {
    createLauncherWindow();
});

app.on('quit', async () => {
    // 停止所有实例
    await instanceRunner.stopAllInstances();
    
    if (tray) {
        tray.destroy();
    }
});
