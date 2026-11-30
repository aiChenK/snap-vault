const fs = require('fs');
const path = require('path');
const config = require('./config');
const { atomicWriteFile, sanitizeMachine, safeResolve } = require('./files');
const manifestManager = require('./manifest');

/**
 * 格式化字节大小为人性化字符串
 */
function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return (bytes / Math.pow(k, i)).toFixed(2) + ' ' + sizes[i];
}

/**
 * 递归统计目录下的文件数量与总字节大小
 */
async function getDirStats(dirPath) {
  let count = 0;
  let totalBytes = 0;

  if (!await pathPresent(dirPath)) {
    return { exists: false, count, totalBytes };
  }

  async function walk(currentPath) {
    let entries = [];
    try {
      entries = await fs.promises.readdir(currentPath, { withFileTypes: true });
    } catch (_) {
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(currentPath, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        try {
          const stat = await fs.promises.stat(fullPath);
          count++;
          totalBytes += stat.size;
        } catch (_) {}
      }
    }
  }

  await walk(dirPath);
  return { exists: true, count, totalBytes };
}

/**
 * 统计单个文件（清单文件）状态与包含条目数
 */
async function getFileStats(filePath) {
  if (!await pathPresent(filePath)) {
    return { exists: false, count: 0, totalBytes: 0, itemsCount: 0 };
  }
  try {
    const stat = await fs.promises.stat(filePath);
    let itemsCount = 0;
    try {
      const content = await fs.promises.readFile(filePath, 'utf8');
      const json = JSON.parse(content);
      itemsCount = Object.keys(json.items || {}).length;
    } catch (_) {}
    return { exists: true, count: 1, totalBytes: stat.size, itemsCount };
  } catch (_) {
    return { exists: true, count: 0, totalBytes: 0, itemsCount: 0 };
  }
}

async function pathPresent(target) {
  try {
    await fs.promises.lstat(target);
    return true;
  } catch (err) {
    // 权限不足时仍让实际清理尝试删除，由该操作报告失败。
    return err.code !== 'ENOENT';
  }
}

/**
 * 获取指定计算机的所有关联路径
 */
function getMachinePaths(machine) {
  const clean = sanitizeMachine(machine);
  return {
    machine: clean,
    uploadsDir: safeResolve(config.uploadsDir, clean),
    thumbsDir: safeResolve(config.thumbsDir, clean),
    trashDir: safeResolve(config.trashDir, clean),
    manifestFile: safeResolve(config.manifestsDir, `${clean}.json`),
    cleanupMarker: manifestManager.getCleanupMarkerPath(clean),
  };
}

/**
 * 检查并统计指定计算机的数据占用情况（只读探测）
 */
async function inspectMachine(machine) {
  const paths = getMachinePaths(machine);

  const [uploadsStats, thumbsStats, trashStats, manifestStats, cleanupPending] = await Promise.all([
    getDirStats(paths.uploadsDir),
    getDirStats(paths.thumbsDir),
    getDirStats(paths.trashDir),
    getFileStats(paths.manifestFile),
    pathPresent(paths.cleanupMarker),
  ]);

  const totalFiles = uploadsStats.count + thumbsStats.count + trashStats.count + (manifestStats.exists ? 1 : 0);
  const totalBytes = uploadsStats.totalBytes + thumbsStats.totalBytes + trashStats.totalBytes + manifestStats.totalBytes;
  const existsAny = uploadsStats.exists || thumbsStats.exists || trashStats.exists || manifestStats.exists || cleanupPending;

  return {
    machine: paths.machine,
    exists: existsAny,
    uploads: { ...uploadsStats, path: paths.uploadsDir },
    thumbs: { ...thumbsStats, path: paths.thumbsDir },
    trash: { ...trashStats, path: paths.trashDir },
    manifest: { ...manifestStats, path: paths.manifestFile },
    totalFiles,
    totalBytes,
  };
}

/**
 * 清理指定计算机的所有图片及清单数据
 * @param {string} machine 计算机标识符
 * @param {object} options 选项，包含 dryRun
 */
async function cleanMachineData(machine, options = {}) {
  const { dryRun = false } = options;
  const paths = getMachinePaths(machine);
  const clean = paths.machine;

  // 使用清单锁，确保清理过程与并发写入/更新排队互斥
  return manifestManager.withMachineLock(clean, async () => {
    // 1. 探测统计现有文件与大小
    const stats = await inspectMachine(clean);

    if (dryRun) {
      return {
        ...stats,
        dryRun: true,
        cleaned: false,
      };
    }

    const removed = [];
    const failed = [];
    if (stats.exists) {
      try {
        // 部分清理留下的清单仍用于重试，停机重启后也不能用它判定同步完成。
        await atomicWriteFile(paths.cleanupMarker, '');
        for (const part of ['uploads', 'thumbs', 'trash']) await remove(part, true);
        if (!failed.length) await remove('manifest', false);
        if (!failed.length) await fs.promises.rm(paths.cleanupMarker, { force: true });
      } catch (err) {
        console.warn(`[Clean] ${clean}/cleanupMarker:`, err.message);
        failed.push('cleanupMarker');
      }
    }

    return {
      ...stats,
      dryRun: false,
      cleaned: failed.length === 0,
      removed,
      failed,
    };

    async function remove(part, recursive) {
      try {
        await fs.promises.rm(stats[part].path, { recursive, force: true });
        if (stats[part].exists) removed.push(part);
      } catch (err) {
        console.warn(`[Clean] ${clean}/${part}:`, err.message);
        failed.push(part);
      }
    }
  });
}

/**
 * 列出当前服务端所有计算机及其存储统计
 */
async function listAllMachinesWithStats() {
  const machineNames = await manifestManager.listMachines();
  const results = [];

  for (const name of machineNames) {
    try {
      const stats = await inspectMachine(name);
      results.push(stats);
    } catch (_) {}
  }

  return results;
}

module.exports = {
  formatBytes,
  inspectMachine,
  cleanMachineData,
  listAllMachinesWithStats,
};
