# SillyTavern Multi-Instance Launcher

这是一个为 SillyTavern 设计的现代化、多实例管理启动器。基于 Electron 构建，支持同时运行多个独立的 SillyTavern 实例。

![SillyTavern Launcher Screenshot](https://raw.githubusercontent.com/AlbWud/SillyTavern-launcher/main/assets/screenshot.png)

## ✨ 主要特性

### 多实例管理
- **实例 CRUD**：创建、删除、复制多个 SillyTavern 实例
- **独立进程**：每个实例运行在独立的 Node.js 进程中
- **自动端口分配**：从 8000 端口开始，自动为每个实例分配不同端口
- **Session 隔离**：使用 Electron partition 实现 cookies、缓存和 localStorage 完全隔离

### 版本控制
- **分支选择**：支持 release（稳定版）和 staging（开发版）分支
- **版本信息显示**：显示 commit hash 和提交时间
- **自动更新检测**：支持手动检查和自动更新实例到最新版本
- **国内镜像加速**：支持使用 GitHub 代理和 npm 淘宝镜像

### 用户界面
- **现代化深色主题**：精美的 Ethereal Dark UI 设计
- **实时状态显示**：运行状态、端口、最后启动时间等信息实时更新
- **系统托盘集成**：最小化到托盘运行，托盘菜单支持快速访问所有实例
- **自定义对话框**：统一风格的确认、警告、错误对话框

### 日志与调试
- **集成日志查看器**：实时查看多实例日志，支持搜索、导出和清理
- **主进程日志记录**：日志文件保存在 `%APPDATA%/sillytavern-launcher/logs/`
- **ANSI 颜色支持**：日志查看器正确渲染带颜色的控制台输出

### 便捷功能
- **桌面快捷方式**：为实例创建桌面快捷方式，双击可快速启动指定实例
- **窗口记忆**：自动保存和恢复每个实例窗口的大小、位置和最大化状态
- **窗口置顶**：支持通过右键菜单或托盘菜单固定实例窗口在最上层
- **Web 全屏**：右键菜单支持触发 SillyTavern 的 Web 全屏功能 (F10)

## 🏗️ 架构设计

采用 **"启动器 + 独立进程"** 架构：

```
┌─────────────────────────────────────────────────────────┐
│                 Launcher (管理器)                        │
│  ┌─────────┐  ┌─────────┐  ┌─────────┐  ┌─────────┐    │
│  │ 主实例  │  │ 测试版  │  │ 旧版   │  │  ➕    │    │
│  │ 🟢运行中│  │ [启动]  │  │ [启动] │  │ 新建   │    │
│  └─────────┘  └─────────┘  └─────────┘  └─────────┘    │
└─────────────────────────────────────────────────────────┘
        ↓ 每个实例是独立 Node.js 进程 + 独立 Session
┌─────────────────────┐    ┌─────────────────────┐
│ 实例A (端口 8000)   │    │ 实例B (端口 8001)   │
│ server.js           │    │ server.js           │
│ Session: instance-A │    │ Session: instance-B │
└─────────────────────┘    └─────────────────────┘
```

## 📁 项目结构

```
SillyTavern-launcher/
├── main.js                    # 主进程入口，窗口管理、IPC 处理、系统托盘
├── instance-manager.js        # 实例管理模块（CRUD、配置、目录结构）
├── instance-runner.js         # 实例运行模块（进程管理、日志缓冲）
├── version-provider.js        # 版本管理模块（Git 克隆、更新、npm 安装）
├── shortcut-manager.js        # 快捷方式管理模块（Windows 桌面快捷方式）
├── logger.js                  # 文件日志记录模块
├── multi-instance.js          # 模块聚合导出
│
├── launcher.html              # 启动器主界面
├── launcher-preload.js        # 启动器 IPC 预加载脚本
├── create-instance.html       # 实例创建向导
├── create-preload.js          # 创建向导 IPC 预加载脚本
├── log-viewer.html            # 日志查看器
├── log-viewer-preload.js      # 日志查看器 IPC 预加载脚本
├── custom-dialog.html         # 自定义对话框
├── custom-dialog-preload.js   # 对话框 IPC 预加载脚本
│
├── package.json               # 项目配置
├── electron-builder.json      # Electron 打包配置
├── scripts/
│   └── download-node.js       # 下载独立 Node.js 运行时脚本
└── node-runtime/              # 打包时使用的独立 Node.js
```

### 实例数据目录

```
instances/
├── my-instance/
│   ├── instance.json   # 实例配置（名称、端口、颜色、版本信息等）
│   ├── app/            # SillyTavern 源码（Git 仓库）
│   └── data/           # 用户数据（角色卡、设置、config.yaml）
└── another-instance/
    └── ...
```

## 🔧 核心模块

### main.js - 主进程协调器

- **窗口管理**：启动器窗口、实例窗口、创建向导、日志查看器、自定义对话框
- **单实例锁定**：使用 `app.requestSingleInstanceLock()` 确保只有一个启动器实例
- **命令行参数**：支持 `--instance=<id>` 参数直接启动或聚焦指定实例
- **系统托盘**：动态更新托盘菜单，显示所有实例及其状态
- **IPC 处理**：实现所有渲染进程通信接口

### instance-manager.js - 实例元数据管理

- **目录结构**：管理实例根目录和各实例的子目录布局
- **配置管理**：读写 `instance.json` 配置文件
- **实例操作**：创建、删除、复制实例，自动分配端口
- **版本同步**：从 `app/package.json` 读取语义化版本号

### instance-runner.js - 进程运行管理

- **进程启动**：使用 `spawn()` 启动独立的 Node.js 服务器进程
- **端口管理**：检测端口占用，自动寻找可用端口
- **日志缓冲**：维护每个实例的日志循环缓冲区（默认 500 条）
- **实时日志**：通过监听器推送日志到日志查看器
- **URL 检测**：解析服务器输出，检测服务就绪 URL

### version-provider.js - 版本与依赖管理

- **Git 操作**：使用 isomorphic-git 实现 clone、fetch、checkout
- **版本检查**：比较本地和远程 commit，计算落后提交数
- **依赖安装**：使用打包的独立 Node.js 运行 `npm install --omit=dev`
- **镜像支持**：可选使用 `gh-proxy.org` (Git) 和 `npmmirror.com` (npm)
- **进度回调**：克隆、拉取、安装过程中实时报告进度

### shortcut-manager.js - 桌面快捷方式

- **快捷方式创建**：使用 Electron `shell.writeShortcutLink` API
- **启动参数**：快捷方式携带 `--instance=<id>` 参数
- **文件名处理**：自动过滤 Windows 非法字符

## 📦 构建指南

### 环境要求

- Windows 10/11
- Node.js 18+ (用于开发环境)
- npm 或 yarn

### 开发

```bash
# 安装依赖
# 注意：安装后会自动触发 postinstall 脚本下载独立的 Node.js 运行时 (用于打包环境)
# 如果下载因网络原因失败，请手动运行：npm run download:node
npm install

# 运行开发模式
npm start
```

### 构建发布

| 命令 | 描述 |
|------|------|
| `npm run build` | 默认构建（NSIS + ZIP + Portable） |
| `npm run build:nsis` | 生成 Windows 安装程序 |
| `npm run build:zip` | 生成 ZIP 压缩包 |
| `npm run build:all` | 生成所有格式 |
| `npm run build:dir` | 生成未打包目录（用于调试） |

> 构建前会自动执行 `prebuild` 脚本下载独立的 Node.js 运行时。

