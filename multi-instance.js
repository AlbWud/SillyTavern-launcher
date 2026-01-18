/**
 * SillyTavern 多实例管理模块
 * 
 * 这个模块导出了实现多实例管理所需的核心类:
 * - InstanceManager: 实例配置和生命周期管理
 * - InstanceRunner: 实例运行时管理
 * - VersionProvider: 版本和更新管理
 */

export { InstanceManager, getDefaultInstancesDir } from './instance-manager.js';
export { InstanceRunner } from './instance-runner.js';
export { VersionProvider } from './version-provider.js';
