/**
 * SillyTavern 版本管理器
 * 负责版本获取、应用安装和更新等
 */

import path from 'path';
import fs from 'fs';
import git from 'isomorphic-git';
import http from 'isomorphic-git/http/node';
import { spawn } from 'child_process';
import { logger } from './logger.js';

// 仓库配置 - 默认 GitHub
const REPO_URL = 'https://github.com/SillyTavern/SillyTavern.git';
const GITHUB_API = 'https://api.github.com/repos/SillyTavern/SillyTavern';

// 国内镜像配置
const MIRROR_CONFIG = {
    // GitHub 镜像 (使用 v6.gh-proxy.org 作为代理，速度较快且稳定)
    github: {
        repoUrl: 'https://v6.gh-proxy.org/https://github.com/SillyTavern/SillyTavern.git',
        // 注意：GitHub API 无法通过简单代理，仍使用原始 API
        // 如果 API 受限，可以考虑使用本地缓存或其他方式
        api: GITHUB_API,
    },
    // npm 镜像 (淘宝镜像)
    npm: {
        registry: 'https://registry.npmmirror.com',
    },
};

/**
 * 版本信息
 * @typedef {Object} VersionInfo
 * @property {string} branch - 分支名
 * @property {string} tag - 标签
 * @property {string} commit - commit SHA
 * @property {string} commitDate - commit 日期
 */

/**
 * GitHub Release 信息
 * @typedef {Object} ReleaseInfo
 * @property {string} tagName - 标签名
 * @property {string} name - Release 名称
 * @property {string} publishedAt - 发布时间
 * @property {string} body - 描述
 * @property {boolean} prerelease - 是否预发布
 */

/**
 * 版本管理器类
 */
export class VersionProvider {
    constructor() {
        /** @type {ReleaseInfo[]} */
        this.releaseCache = [];
        this.releaseCacheTime = null;
        this.cacheDuration = 5 * 60 * 1000; // 5 分钟缓存
    }

    /**
     * 从 GitHub API 获取版本列表
     * @returns {Promise<ReleaseInfo[]>}
     */
    async fetchReleases() {
        // 检查缓存
        if (this.releaseCache && this.releaseCacheTime && 
            (Date.now() - this.releaseCacheTime) < this.cacheDuration) {
            return this.releaseCache;
        }

        try {
            // 并行获取 releases 和 tags 信息
            const [releasesRes, tagsRes] = await Promise.all([
                fetch(`${GITHUB_API}/releases`),
                fetch(`${GITHUB_API}/tags`),
            ]);
            
            if (!releasesRes.ok) {
                throw new Error(`GitHub API 响应错误: ${releasesRes.status}`);
            }

            const releases = await releasesRes.json();
            
            // 构建 tag 到 commit 的映射
            const tagCommitMap = new Map();
            if (tagsRes.ok) {
                const tags = await tagsRes.json();
                for (const tag of tags) {
                    // tag.commit.sha 是完整的 commit hash
                    tagCommitMap.set(tag.name, tag.commit?.sha?.substring(0, 7) || '');
                }
            }
            
            /** @type {ReleaseInfo[]} */
            this.releaseCache = releases.map(release => ({
                tagName: release.tag_name,
                name: release.name || release.tag_name,
                publishedAt: release.published_at,
                body: release.body || '',
                prerelease: release.prerelease,
                // 从 tags API 获取真正的 commit hash
                commit: tagCommitMap.get(release.tag_name) || '',
            }));

            this.releaseCacheTime = Date.now();
            
            return this.releaseCache;
        } catch (error) {
            logger.error('获取 releases 失败:', error);
            throw error;
        }
    }

    /**
     * 获取分支的最新 commit
     * @param {string} branch - 分支名
     * @returns {Promise<{commit: string, date: string}|null>}
     */
    async getLatestCommit(branch = 'release') {
        try {
            const response = await fetch(`${GITHUB_API}/branches/${branch}`);
            
            if (!response.ok) {
                logger.warn(`获取分支信息失败: ${response.status}${response.status === 403 ? ' (API 速率限制)' : ''}`);
                return null;
            }

            const data = await response.json();
            
            return {
                commit: data.commit.sha.substring(0, 7),
                date: data.commit.commit.author.date,
            };
        } catch (error) {
            logger.error(`获取分支 ${branch} 最新 commit 失败:`, error);
            return null;
        }
    }

    /**
     * 获取可用分支列表
     * @returns {Promise<string[]>}
     */
    async fetchBranches() {
        try {
            const response = await fetch(`${GITHUB_API}/branches`);
            
            if (!response.ok) {
                throw new Error(`获取分支列表失败: ${response.status}`);
            }

            const branches = await response.json();
            return branches.map(b => b.name);
        } catch (error) {
            logger.error('获取分支列表失败:', error);
            // 返回默认分支
            return ['release', 'staging'];
        }
    }

    /**
     * 安装指定版本到实例目录
     * @param {string} instanceDir - 实例应用目录
     * @param {Object} version - 版本配置
     * @param {string} version.branch - 分支名
     * @param {string} [version.tag] - 版本标签
     * @param {(progressData: {phase: string, message: string, loaded?: number, total?: number, percent: number, speed?: number, phaseLabel?: string}, mappedPercent: number) => void} [onProgress] - 进度回调
     * @param {AbortSignal} [signal] - 取消信号
     * @param {boolean} [useMirror=false] - 是否使用国内镜像
     * @returns {Promise<{success: boolean, version?: VersionInfo, message?: string}>}
     */
    async installVersion(instanceDir, version, onProgress, signal, useMirror = false) {
        const { branch = 'release', tag } = version;
        
        // 根据镜像配置选择仓库地址
        const repoUrl = useMirror ? MIRROR_CONFIG.github.repoUrl : REPO_URL;
        
        logger.log(`[VersionProvider] 安装版本到 ${instanceDir}`);
        logger.log(`[VersionProvider] 分支: ${branch}, 标签: ${tag || '最新'}`);
        logger.log(`[VersionProvider] 使用镜像: ${useMirror ? '是 (' + repoUrl + ')' : '否'}`);

        // 确保目录存在且为空
        if (fs.existsSync(instanceDir)) {
            const entries = fs.readdirSync(instanceDir);
            if (entries.length > 0) {
                // 目录非空，检查是否有 .git
                if (!fs.existsSync(path.join(instanceDir, '.git'))) {
                    // 清空目录
                    onProgress?.({ phase: 'prepare', message: '清理目录...', percent: 5 }, 5);
                    for (const entry of entries) {
                        fs.rmSync(path.join(instanceDir, entry), { recursive: true, force: true });
                    }
                } else {
                    // 已有仓库，使用更新而不是克隆
                    return this.updateInstance(instanceDir, onProgress);
                }
            }
        } else {
            fs.mkdirSync(instanceDir, { recursive: true });
        }

        try {
            // 检查是否已取消
            if (signal?.aborted) {
                return { success: false, message: '操作已取消' };
            }

            onProgress?.({ phase: 'prepare', message: '正在克隆仓库...', percent: 10 }, 10);

            // 节流控制：避免过于频繁的回调导致 IPC 消息积压
            let lastProgressTime = 0;
            let lastPhase = '';
            const THROTTLE_MS = 200; // 每 200ms 最多更新一次
            
            // 下载字节跟踪
            let downloadedBytes = 0;
            let totalBytes = 0;
            let isDownloading = false;
            
            // 速度计算
            let downloadStartTime = 0;
            let lastSpeedCalcTime = 0;
            let lastSpeedCalcBytes = 0;
            let currentSpeed = 0; // bytes/s
            
            // 创建自定义 HTTP 包装器来跟踪下载进度
            const httpWithProgress = {
                async request(config) {
                    // 检查是否已取消
                    if (signal?.aborted) {
                        const err = new Error('操作已取消');
                        err.name = 'AbortError';
                        throw err;
                    }
                    
                    const response = await http.request(config);
                    
                    // 从 Content-Length 获取总大小
                    const contentLength = response.headers?.['content-length'];
                    if (contentLength) {
                        totalBytes = parseInt(contentLength, 10);
                    } else {
                        // GitHub 使用 chunked 传输，没有 Content-Length
                        // 使用预估值：SillyTavern 仓库浅克隆约 40MB
                        totalBytes = 40 * 1024 * 1024; // 40MB 预估
                    }
                    
                    // 如果有响应体，包装它以跟踪下载进度
                    if (response.body) {
                        isDownloading = true;
                        downloadedBytes = 0;
                        downloadStartTime = Date.now();
                        lastSpeedCalcTime = downloadStartTime;
                        lastSpeedCalcBytes = 0;
                        
                        const originalBody = response.body;
                        
                        // 创建一个新的异步迭代器来包装原始 body
                        response.body = {
                            [Symbol.asyncIterator]: async function* () {
                                for await (const chunk of originalBody) {
                                    // 在每个 chunk 处检查取消信号，实现即时取消
                                    if (signal?.aborted) {
                                        const err = new Error('操作已取消');
                                        err.name = 'AbortError';
                                        throw err;
                                    }
                                    
                                    downloadedBytes += chunk.length;
                                    
                                    const now = Date.now();
                                    if (now - lastProgressTime >= THROTTLE_MS) {
                                        lastProgressTime = now;
                                        
                                        // 计算速度（每秒字节数）
                                        const speedTimeDelta = (now - lastSpeedCalcTime) / 1000;
                                        if (speedTimeDelta >= 0.5) { // 每 500ms 更新一次速度
                                            const bytesDelta = downloadedBytes - lastSpeedCalcBytes;
                                            currentSpeed = bytesDelta / speedTimeDelta;
                                            lastSpeedCalcTime = now;
                                            lastSpeedCalcBytes = downloadedBytes;
                                        }
                                        
                                        // 计算百分比
                                        let percent = Math.min(99, Math.round((downloadedBytes / totalBytes) * 100));
                                        const mappedPercent = 10 + Math.floor(percent * 0.5); // 10-60%
                                        
                                        // 格式化显示
                                        const downloadedMB = (downloadedBytes / 1024 / 1024).toFixed(1);
                                        const totalMB = (totalBytes / 1024 / 1024).toFixed(0);
                                        const speedMB = (currentSpeed / 1024 / 1024).toFixed(2);
                                        
                                        // 预估剩余时间
                                        let eta = '';
                                        if (currentSpeed > 0) {
                                            const remainingBytes = totalBytes - downloadedBytes;
                                            const remainingSeconds = Math.ceil(remainingBytes / currentSpeed);
                                            if (remainingSeconds < 60) {
                                                eta = `${remainingSeconds}秒`;
                                            } else {
                                                const minutes = Math.floor(remainingSeconds / 60);
                                                const seconds = remainingSeconds % 60;
                                                eta = `${minutes}分${seconds}秒`;
                                            }
                                        }
                                        
                                        const message = eta 
                                            ? `${downloadedMB}/${totalMB}MB · ${speedMB}MB/s · 剩余${eta}`
                                            : `${downloadedMB}/${totalMB}MB · ${speedMB}MB/s`;
                                        
                                        onProgress?.({
                                            phase: 'download',
                                            message: message,
                                            loaded: downloadedBytes,
                                            total: totalBytes,
                                            percent: percent,
                                            speed: currentSpeed,
                                            phaseLabel: '下载数据'
                                        }, mappedPercent);
                                    }
                                    
                                    yield chunk;
                                }
                                isDownloading = false;
                            }
                        };
                    }
                    
                    return response;
                }
            };

            // 克隆仓库
            await git.clone({
                fs,
                http: httpWithProgress,
                dir: instanceDir,
                url: repoUrl,
                ref: tag || branch,
                singleBranch: true,
                depth: 1,
                onProgress: (event) => {
                    // isomorphic-git 的 loaded/total 是对象数量，不是字节数
                    if (event.total && event.total > 0) {
                        const now = Date.now();
                        const isComplete = event.loaded === event.total;
                        const isNewPhase = event.phase !== lastPhase;
                        
                        // 节流：除非完成或切换阶段，否则每 100ms 最多更新一次
                        if (!isComplete && !isNewPhase && (now - lastProgressTime) < THROTTLE_MS) {
                            return;
                        }
                        lastProgressTime = now;
                        lastPhase = event.phase;
                        
                        const percent = Math.round((event.loaded / event.total) * 100);
                        
                        // 根据 phase 决定进度条映射和显示信息
                        let mappedPercent = 10;
                        let phaseType = 'download';
                        let message = '';
                        let phaseLabel = '';
                        
                        if (event.phase === 'Counting objects') {
                            phaseLabel = '统计对象';
                            mappedPercent = 10 + Math.floor(percent * 0.1); // 10-20%
                        } else if (event.phase === 'Compressing objects') {
                            phaseLabel = '压缩对象';
                            mappedPercent = 20 + Math.floor(percent * 0.1); // 20-30%
                        } else if (event.phase === 'Receiving objects') {
                            phaseLabel = '接收数据';
                            mappedPercent = 30 + Math.floor(percent * 0.3); // 30-60%
                        } else if (event.phase === 'Resolving deltas') {
                            phaseType = 'resolve';
                            phaseLabel = '解析增量';
                            mappedPercent = 60 + Math.floor(percent * 0.15); // 60-75%
                        } else if (event.phase === 'Updating workdir' || event.phase === 'Checking out files') {
                            phaseType = 'checkout';
                            phaseLabel = '写入文件';
                            mappedPercent = 75 + Math.floor(percent * 0.15); // 75-90%
                        } else {
                            phaseLabel = event.phase;
                            mappedPercent = 10 + Math.floor(percent * 0.6);
                        }
                        
                        message = `${phaseLabel}... ${event.loaded}/${event.total}`;
                        
                        onProgress?.({
                            phase: phaseType,
                            message: message,
                            loaded: event.loaded,
                            total: event.total,
                            percent: percent,
                            phaseLabel: phaseLabel
                        }, mappedPercent);
                    }
                },
            });

            // 创建本地分支以避免 detached HEAD 状态
            // 这确保 SillyTavern 能正确显示分支名而不是 'HEAD'
            try {
                const currentCommit = await git.resolveRef({ fs, dir: instanceDir, ref: 'HEAD' });
                
                // 创建一个名为 branch 的本地分支，指向当前 commit
                await git.branch({
                    fs,
                    dir: instanceDir,
                    ref: branch,
                    object: currentCommit,
                    checkout: true,
                    force: true,
                });
                
                logger.log(`[VersionProvider] 创建本地分支 '${branch}' 以避免 detached HEAD`);
            } catch (branchError) {
                // 分支创建失败不是致命错误，只记录警告
                logger.warn(`[VersionProvider] 创建本地分支失败: ${branchError.message}`);
            }

            onProgress?.({ phase: 'finalize', message: '获取版本信息...', percent: 90 }, 90);

            // 获取版本信息
            const versionInfo = await this.getVersionInfoFromRepo(instanceDir);

            onProgress?.({ phase: 'complete', message: '克隆完成!', percent: 100 }, 100);

            return {
                success: true,
                version: {
                    ...versionInfo,
                    branch,
                    tag: tag || '',
                },
            };
        } catch (error) {
            // 区分取消和其他错误
            if (error.name === 'AbortError' || signal?.aborted) {
                logger.log('[VersionProvider] 克隆操作已取消');
                return { success: false, message: '操作已取消', cancelled: true };
            }
            logger.error('安装版本失败:', error);
            return { success: false, message: error.message };
        }
    }

    /**
     * 更新实例到最新版本
     * @param {string} instanceDir - 实例应用目录
     * @param {(progressData: {phase: string, message: string, percent: number}, mappedPercent: number) => void} [onProgress] - 进度回调
     * @returns {Promise<{success: boolean, version?: VersionInfo, needsNpmInstall?: boolean, message?: string}>}
     */
    async updateInstance(instanceDir, onProgress) {
        const gitDir = path.join(instanceDir, '.git');
        
        if (!fs.existsSync(gitDir)) {
            return { success: false, message: '未找到 Git 仓库' };
        }

        try {
            onProgress?.({ phase: 'check', message: '检查更新...', percent: 10 }, 10);

            // 获取当前分支
            const currentBranch = await git.currentBranch({ fs, dir: instanceDir }) || 'release';

            // 保存 package.json 用于检测依赖变化
            const packageJsonPath = path.join(instanceDir, 'package.json');
            const oldPackageJson = fs.existsSync(packageJsonPath)
                ? fs.readFileSync(packageJsonPath, 'utf-8')
                : '';

            onProgress?.({ phase: 'fetch', message: '获取远程更新...', percent: 20 }, 20);

            // Fetch 远程更新
            await git.fetch({
                fs,
                http,
                dir: instanceDir,
                remote: 'origin',
                ref: currentBranch,
                singleBranch: true,
                depth: 50,
            });

            // 获取远程最新 commit
            const remoteRef = `refs/remotes/origin/${currentBranch}`;
            const remoteCommit = await git.resolveRef({ fs, dir: instanceDir, ref: remoteRef });

            onProgress?.({ phase: 'apply', message: '应用更新...', percent: 50 }, 50);

            // Checkout 到远程版本
            await git.checkout({
                fs,
                dir: instanceDir,
                ref: remoteCommit,
                force: true,
            });

            // 更新本地分支引用
            await git.writeRef({
                fs,
                dir: instanceDir,
                ref: `refs/heads/${currentBranch}`,
                value: remoteCommit,
                force: true,
            });

            // 切换回分支
            await git.checkout({
                fs,
                dir: instanceDir,
                ref: currentBranch,
            });

            onProgress?.({ phase: 'deps', message: '检查依赖...', percent: 80 }, 80);

            // 检查 package.json 是否变化
            const newPackageJson = fs.existsSync(packageJsonPath)
                ? fs.readFileSync(packageJsonPath, 'utf-8')
                : '';
            const needsNpmInstall = oldPackageJson !== newPackageJson;

            // 获取版本信息
            const versionInfo = await this.getVersionInfoFromRepo(instanceDir);

            onProgress?.({ phase: 'complete', message: '更新完成!', percent: 100 }, 100);

            return {
                success: true,
                version: versionInfo,
                needsNpmInstall,
            };
        } catch (error) {
            logger.error('更新失败:', error);
            return { success: false, message: error.message };
        }
    }

    /**
     * 从仓库获取版本信息
     * @param {string} instanceDir - 实例应用目录
     * @returns {Promise<VersionInfo>}
     */
    async getVersionInfoFromRepo(instanceDir) {
        try {
            const branch = await git.currentBranch({ fs, dir: instanceDir }) || 'release';
            const commit = await git.resolveRef({ fs, dir: instanceDir, ref: 'HEAD' });
            
            const [commitInfo] = await git.log({ fs, dir: instanceDir, depth: 1 });
            const commitDate = commitInfo
                ? new Date(commitInfo.commit.author.timestamp * 1000).toISOString()
                : 'unknown';

            // 尝试从 package.json 读取语义化版本
            let tag = '';
            const packageJsonPath = path.join(instanceDir, 'package.json');
            if (fs.existsSync(packageJsonPath)) {
                try {
                    const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf-8'));
                    if (pkg.version) {
                        tag = pkg.version;
                    }
                } catch (e) {
                    logger.warn(`[VersionProvider] 读取 package.json 失败:`, e.message);
                }
            }

            return {
                branch,
                tag,
                commit: commit.substring(0, 7),
                commitDate,
            };
        } catch (error) {
            logger.error('获取版本信息失败:', error);
            return {
                branch: 'unknown',
                tag: '',
                commit: 'unknown',
                commitDate: 'unknown',
            };
        }
    }

    /**
     * 检查是否有可用更新
     * @param {string} instanceDir - 实例应用目录
     * @returns {Promise<{hasUpdate: boolean, currentCommit: string, remoteCommit: string, remoteDate: string, remoteMessage: string, behind: number}>}
     */
    async checkForUpdates(instanceDir) {
        const gitDir = path.join(instanceDir, '.git');
        
        if (!fs.existsSync(gitDir)) {
            throw new Error('未找到 Git 仓库');
        }

        try {
            const currentBranch = await git.currentBranch({ fs, dir: instanceDir }) || 'release';
            
            // 获取当前 commit
            const currentCommit = await git.resolveRef({ fs, dir: instanceDir, ref: 'HEAD' });

            // Fetch 远程更新
            await git.fetch({
                fs,
                http,
                dir: instanceDir,
                remote: 'origin',
                ref: currentBranch,
                singleBranch: true,
                depth: 100, // 增加深度以支持更准确的 behind 计算
            });

            // 获取远程最新 commit
            const remoteCommit = await git.resolveRef({
                fs,
                dir: instanceDir,
                ref: `refs/remotes/origin/${currentBranch}`,
            });

            const hasUpdate = currentCommit !== remoteCommit;

            // 获取远程最新 commit 的信息
            let remoteDate = 'unknown';
            let remoteMessage = '';
            let behind = 0;

            if (hasUpdate) {
                try {
                    const commits = await git.log({
                        fs,
                        dir: instanceDir,
                        ref: `refs/remotes/origin/${currentBranch}`,
                        depth: 100,
                    });
                    
                    if (commits && commits.length > 0) {
                        const latestRemote = commits[0].commit;
                        remoteDate = new Date(latestRemote.author.timestamp * 1000).toISOString();
                        remoteMessage = latestRemote.message.split('\n')[0]; // 只取第一行（标题）
                        
                        // 计算落后的提交数
                        for (const commit of commits) {
                            if (commit.oid === currentCommit) break;
                            behind++;
                        }
                    }
                } catch (e) {
                    logger.warn('[VersionProvider] 获取远程信息失败:', e.message);
                    behind = 1;
                }
            }

            return {
                hasUpdate,
                currentCommit: currentCommit.substring(0, 7),
                remoteCommit: remoteCommit.substring(0, 7),
                remoteDate,
                remoteMessage,
                behind,
            };
        } catch (error) {
            logger.error('检查更新失败:', error);
            throw error;
        }
    }

    /**
     * 检测是否是打包（生产）环境
     * @returns {boolean}
     */
    isPackagedApp() {
        // Electron 打包后 app.isPackaged 为 true
        // 或者检查 process.resourcesPath 是否存在且包含 app.asar
        const resourcesPath = process.resourcesPath;
        if (resourcesPath) {
            const hasAsar = fs.existsSync(path.join(resourcesPath, 'app.asar'));
            logger.log(`[VersionProvider] 环境检测: resourcesPath=${resourcesPath}, hasAsar=${hasAsar}`);
            return hasAsar;
        }
        return false;
    }

    /**
     * 获取打包的 Node.js 运行时路径
     * 优先使用独立打包的 Node.js（包含完整 npm），回退到开发环境配置
     * @returns {{nodePath: string|null, npmCliPath: string|null, isPackaged: boolean}}
     */
    getBundledNodePaths() {
        const isPackaged = this.isPackagedApp();
        logger.log(`[VersionProvider] 运行环境: ${isPackaged ? '打包模式' : '开发模式'}`);
        
        // 获取应用目录
        const nodeDir = path.dirname(process.execPath);
        const resourcesPath = process.resourcesPath || path.join(nodeDir, 'resources');
        
        logger.log(`[VersionProvider] process.execPath: ${process.execPath}`);
        logger.log(`[VersionProvider] resourcesPath: ${resourcesPath}`);
        
        // 1. 检查打包的独立 Node.js 运行时 (来自 node-runtime 目录)
        // 注意: npm_modules 是为了绕过 electron-builder 默认忽略 node_modules 目录的行为
        const bundledNodeDir = path.join(resourcesPath, 'node-runtime');
        const bundledNodeExe = path.join(bundledNodeDir, 'node.exe');
        const bundledNpmCli = path.join(bundledNodeDir, 'npm_modules', 'npm', 'bin', 'npm-cli.js');
        
        logger.log(`[VersionProvider] 检查打包的 Node.js: ${bundledNodeExe}`);
        logger.log(`[VersionProvider] 检查打包的 npm-cli: ${bundledNpmCli}`);
        
        const nodeExists = fs.existsSync(bundledNodeExe);
        const npmExists = fs.existsSync(bundledNpmCli);
        
        logger.log(`[VersionProvider] node.exe 存在: ${nodeExists}, npm-cli.js 存在: ${npmExists}`);
        
        if (nodeExists && npmExists) {
            logger.log(`[VersionProvider] ✓ 使用打包的 Node.js 运行时: ${bundledNodeDir}`);
            return { nodePath: bundledNodeExe, npmCliPath: bundledNpmCli, isPackaged: true };
        }
        
        // 2. 开发环境：使用系统 Node.js 和全局 npm
        if (process.env.npm_execpath) {
            logger.log(`[VersionProvider] ✓ 使用开发环境系统 npm: ${process.env.npm_execpath}`);
            return { nodePath: process.execPath, npmCliPath: process.env.npm_execpath, isPackaged: false };
        }
        
        // 3. 检查项目 node_modules 中的 npm（开发环境回退）
        const devNpmCli = path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
        if (fs.existsSync(devNpmCli)) {
            logger.log(`[VersionProvider] ✓ 使用开发环境项目 npm: ${devNpmCli}`);
            return { nodePath: process.execPath, npmCliPath: devNpmCli, isPackaged: false };
        }
        
        logger.warn('[VersionProvider] ✗ 未找到可用的 Node.js/npm 运行时');
        return { nodePath: null, npmCliPath: null, isPackaged };
    }
    
    /**
     * 向后兼容的 npm-cli 路径获取方法
     * @deprecated 使用 getBundledNodePaths 代替
     * @returns {string|null}
     */
    getNpmCliPath() {
        return this.getBundledNodePaths().npmCliPath;
    }

    /**
     * 安装 npm 依赖
     * @param {string} instanceDir - 实例应用目录
     * @param {(message: string, percent: number) => void} [onProgress] - 进度回调
     * @param {AbortSignal} [signal] - 取消信号
     * @param {boolean} [useMirror=false] - 是否使用国内镜像
     * @returns {Promise<{success: boolean, message?: string, cancelled?: boolean, process?: import('child_process').ChildProcess}>}
     */
    async installDependencies(instanceDir, onProgress, signal, useMirror = false) {
        logger.log(`[VersionProvider] ========== 开始安装依赖 ==========`);
        logger.log(`[VersionProvider] 目标目录: ${instanceDir}`);
        logger.log(`[VersionProvider] 使用镜像: ${useMirror ? '是 (npm: ' + MIRROR_CONFIG.npm.registry + ')' : '否'}`);
        onProgress?.('正在安装依赖...', 0);

        // 检查是否已取消
        if (signal?.aborted) {
            return { success: false, message: '操作已取消', cancelled: true };
        }

        // 直接使用 CLI 方式安装依赖
        return this._installWithNpmCli(instanceDir, onProgress, signal, useMirror);
    }

    /**
     * 使用 npm CLI 安装依赖
     * @param {string} instanceDir - 实例应用目录
     * @param {(message: string, percent: number) => void} [onProgress] - 进度回调
     * @param {AbortSignal} [signal] - 取消信号
     * @param {boolean} [useMirror=false] - 是否使用国内镜像
     * @private
     * @returns {Promise<{success: boolean, message?: string, cancelled?: boolean}>}
     */
    async _installWithNpmCli(instanceDir, onProgress, signal, useMirror = false) {
        return new Promise((resolve) => {
            // 收集错误输出用于诊断
            let stderrOutput = '';
            let stdoutOutput = '';
            let isAborted = false;

            // 获取打包的 Node.js 运行时路径
            const { nodePath, npmCliPath, isPackaged } = this.getBundledNodePaths();
            
            logger.log(`[VersionProvider] ========== npm CLI 安装 ==========`);
            logger.log(`[VersionProvider] 打包模式: ${isPackaged}`);
            logger.log(`[VersionProvider] nodePath: ${nodePath}`);
            logger.log(`[VersionProvider] npmCliPath: ${npmCliPath}`);
            
            let npmProcess;
            if (nodePath && npmCliPath) {
                // 使用打包的独立 Node.js 运行时
                logger.log(`[VersionProvider] >>> 使用打包的 Node.js 运行时 <<<`);
                
                // 获取 Node.js 运行时目录
                const nodeRuntimeDir = path.dirname(nodePath);
                
                // 创建临时 npm cache 目录
                const tempDir = process.env.TEMP || process.env.TMP || instanceDir;
                const npmCache = path.join(tempDir, '.npm-cache');
                
                logger.log(`[VersionProvider] Node 运行时目录: ${nodeRuntimeDir}`);
                logger.log(`[VersionProvider] npm cache 目录: ${npmCache}`);
                
                const npmEnv = {
                    ...process.env,
                    // 设置 npm 配置
                    npm_config_cache: npmCache,
                    npm_config_prefix: instanceDir,
                    npm_config_userconfig: '',
                    npm_config_globalconfig: '',
                    npm_config_update_notifier: 'false',
                    npm_config_fund: 'false',
                    npm_config_audit: 'false',
                    // 如果使用镜像，设置 npm registry
                    ...(useMirror ? { npm_config_registry: MIRROR_CONFIG.npm.registry } : {}),
                    // 确保 PATH 包含打包的 Node.js 目录
                    PATH: `${nodeRuntimeDir}${path.delimiter}${process.env.PATH || ''}`,
                };
                
                const args = [npmCliPath, 'install', '--omit=dev', '--no-audit', '--no-fund'];
                logger.log(`[VersionProvider] 执行命令: ${nodePath} ${args.join(' ')}`);
                logger.log(`[VersionProvider] 工作目录: ${instanceDir}`);
                
                // 使用打包的 node.exe 运行 npm-cli.js
                npmProcess = spawn(nodePath, args, {
                    cwd: instanceDir,
                    stdio: 'pipe',
                    env: npmEnv,
                });
            } else {
                // 回退到系统 npm
                logger.log('[VersionProvider] >>> 使用系统 npm <<<');
                logger.warn('[VersionProvider] 警告: 未找到打包的 Node.js 运行时，尝试使用系统 npm');
                
                // 根据是否使用镜像构建命令参数
                const npmArgs = ['install', '--omit=dev'];
                if (useMirror) {
                    npmArgs.push(`--registry=${MIRROR_CONFIG.npm.registry}`);
                    logger.log(`[VersionProvider] 使用 npm 镜像: ${MIRROR_CONFIG.npm.registry}`);
                }
                
                npmProcess = spawn('npm', npmArgs, {
                    cwd: instanceDir,
                    shell: true,
                    stdio: 'pipe',
                });
            }

            // 监听取消信号
            const abortHandler = () => {
                if (!isAborted && npmProcess && !npmProcess.killed) {
                    isAborted = true;
                    logger.log('[VersionProvider] 收到取消信号，终止 npm 进程');
                    npmProcess.kill('SIGTERM');
                    // 如果 SIGTERM 没有生效，强制 kill
                    setTimeout(() => {
                        if (!npmProcess.killed) {
                            npmProcess.kill('SIGKILL');
                        }
                    }, 3000);
                }
            };
            
            if (signal) {
                signal.addEventListener('abort', abortHandler);
            }

            npmProcess.stdout?.on('data', (data) => {
                const output = data.toString();
                stdoutOutput += output;
                logger.log(`npm stdout: ${output}`);
            });

            npmProcess.stderr?.on('data', (data) => {
                const output = data.toString();
                stderrOutput += output;
                logger.error(`npm stderr: ${output}`);
            });

            npmProcess.on('close', (code) => {
                logger.log(`[VersionProvider] npm 进程退出，代码: ${code}`);
                // 清理信号监听器
                if (signal) {
                    signal.removeEventListener('abort', abortHandler);
                }

                if (isAborted) {
                    resolve({ success: false, message: '操作已取消', cancelled: true });
                } else if (code === 0) {
                    onProgress?.('依赖安装完成', 100);
                    resolve({ success: true });
                } else {
                    let errorDetail = `npm install 失败 (exit code: ${code})`;
                    if (stderrOutput) {
                        const lastError = stderrOutput.slice(-500).trim();
                        errorDetail += `\n错误详情: ${lastError}`;
                    }
                    logger.error(`[VersionProvider] ${errorDetail}`);
                    
                    const userMsg = nodePath 
                        ? errorDetail
                        : `${errorDetail}\n请确保已安装 Node.js 或使用完整版安装包。`;
                    resolve({ success: false, message: userMsg });
                }
            });

            npmProcess.on('error', (err) => {
                logger.error('[VersionProvider] 启动 npm 失败:', err);
                // 清理信号监听器
                if (signal) {
                    signal.removeEventListener('abort', abortHandler);
                }
                if (!isAborted) { // Only resolve if not already aborted
                    resolve({ success: false, message: `npm 进程启动失败: ${err.message}` });
                }
            });
        });
    }
}
