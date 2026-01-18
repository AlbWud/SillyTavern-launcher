/**
 * 下载 Node.js 独立运行时
 * 用于打包到 Electron 应用中，以便在没有系统 Node.js 的环境中运行 npm
 */

import fs from 'fs';
import path from 'path';
import https from 'https';
import { createWriteStream } from 'fs';
import { exec } from 'child_process';
import { promisify } from 'util';
import { fileURLToPath } from 'url';

const execAsync = promisify(exec);

// 获取当前脚本目录
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Node.js 版本和下载配置
const NODE_VERSION = '20.18.1'; // LTS 版本
const PLATFORM = 'win';
const ARCH = 'x64';

const DOWNLOAD_URL = `https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-${PLATFORM}-${ARCH}.zip`;
const OUTPUT_DIR = path.join(__dirname, '..', 'node-runtime');
const ZIP_FILE = path.join(OUTPUT_DIR, 'node.zip');

/**
 * 下载文件
 * @param {string} url 
 * @param {string} dest 
 * @returns {Promise<void>}
 */
async function downloadFile(url, dest) {
    console.log(`下载: ${url}`);
    console.log(`保存到: ${dest}`);
    
    return new Promise((resolve, reject) => {
        const file = createWriteStream(dest);
        
        /**
         * @param {import('http').IncomingMessage} response 
         */
        const handleResponse = (response) => {
            // 处理重定向
            if (response.statusCode === 302 || response.statusCode === 301) {
                const location = response.headers.location;
                if (!location) {
                    reject(new Error('重定向但没有 location 头'));
                    return;
                }
                https.get(location, handleResponse).on('error', reject);
                return;
            }
            
            const contentLength = response.headers['content-length'];
            const total = contentLength ? parseInt(contentLength, 10) : 0;
            let downloaded = 0;
            
            response.on('data', (chunk) => {
                downloaded += chunk.length;
                if (total > 0) {
                    const percent = Math.round((downloaded / total) * 100);
                    process.stdout.write(`\r下载进度: ${percent}%`);
                }
            });
            
            response.pipe(file);
            
            file.on('finish', () => {
                file.close();
                console.log('\n下载完成！');
                resolve(undefined);
            });
            
            file.on('error', reject);
        };
        
        https.get(url, handleResponse).on('error', reject);
    });
}

/**
 * 解压 ZIP 文件
 * @param {string} zipPath 
 * @param {string} destDir 
 */
async function extractZip(zipPath, destDir) {
    console.log(`解压: ${zipPath}`);
    console.log(`到: ${destDir}`);
    
    // Windows 使用 tar 解压 (更稳定，无进度条溢出问题)
    const command = `tar -xf "${zipPath}" -C "${destDir}"`;
    
    try {
        await execAsync(command);
        console.log('解压完成！');
    } catch (error) {
        console.error('解压失败:', error);
        throw error;
    }
}

async function main() {
    console.log('=== 下载 Node.js 运行时 ===');
    console.log(`版本: ${NODE_VERSION}`);
    console.log(`平台: ${PLATFORM}-${ARCH}`);
    console.log('');
    
    // 创建输出目录
    if (!fs.existsSync(OUTPUT_DIR)) {
        fs.mkdirSync(OUTPUT_DIR, { recursive: true });
    }
    
    // 检查是否已下载
    const nodeDir = path.join(OUTPUT_DIR, `node-v${NODE_VERSION}-${PLATFORM}-${ARCH}`);
    const npmModulesDir = path.join(nodeDir, 'npm_modules');
    
    if (fs.existsSync(nodeDir) && fs.existsSync(npmModulesDir)) {
        console.log('Node.js 运行时已存在，跳过下载');
        return;
    }
    
    // 如果目录存在但没有 npm_modules，需要重新处理
    if (fs.existsSync(nodeDir)) {
        console.log('清理旧目录...');
        fs.rmSync(nodeDir, { recursive: true, force: true });
    }
    
    // 下载
    await downloadFile(DOWNLOAD_URL, ZIP_FILE);
    
    // 解压
    await extractZip(ZIP_FILE, OUTPUT_DIR);
    
    // 删除 zip 文件
    fs.unlinkSync(ZIP_FILE);
    
    // 重命名 node_modules 为 npm_modules (绕过 electron-builder 的忽略规则)
    const nodeModulesDir = path.join(nodeDir, 'node_modules');
    if (fs.existsSync(nodeModulesDir)) {
        console.log('重命名 node_modules -> npm_modules (绕过 electron-builder 忽略规则)...');
        fs.renameSync(nodeModulesDir, npmModulesDir);
    }
    
    console.log('');
    console.log('=== 完成 ===');
    console.log(`Node.js 运行时已下载到: ${nodeDir}`);
    console.log('');
    console.log('下一步: 运行 npm run build 来打包应用');
}

main().catch(console.error);
