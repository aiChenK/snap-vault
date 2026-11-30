const { createHash } = require('crypto');
const { ApiError } = require('./errors');
const fs = require('fs');
const path = require('path');
const config = require('./config');
const { atomicWriteFile, ensureDir, isUnixSecond } = require('./files');
const { publishMedia, startTrashRecord, moveToTrash, clearTrash } = require('./media');

// 单机排队锁：防止同一台机器并发写入 manifest 产生竞态条件
const machineLocks = new Map();

function withMachineLock(machine, fn) {
  const currentPromise = machineLocks.get(machine) || Promise.resolve();
  const nextPromise = currentPromise
    .then(fn, fn)
    .finally(() => {
      if (machineLocks.get(machine) === nextPromise) {
        machineLocks.delete(machine);
      }
    });
  machineLocks.set(machine, nextPromise);
  return nextPromise;
}

function getManifestPath(machine) {
  return path.join(config.manifestsDir, `${machine}.json`);
}

function getCleanupMarkerPath(machine) {
  return path.join(config.manifestsDir, `${machine}.cleanup`);
}

/**
 * 计算聚合元数据
 */
function recalculateMeta(manifest) {
  let count = 0;
  let latestMtime;
  let oldestMtime;

  const items = manifest.items || {};
  for (const key of Object.keys(items)) {
    const item = items[key];
    if (item && !item.deletedAt) {
      count++;
      const mt = item.mtime ?? item.origMtime;
      if (!isUnixSecond(mt)) continue;
      if (latestMtime === undefined || mt > latestMtime) {
        latestMtime = mt;
      }
      if (oldestMtime === undefined || mt < oldestMtime) {
        oldestMtime = mt;
      }
    }
  }

  manifest.count = count;
  manifest.latestMtime = latestMtime ?? 0;
  manifest.oldestMtime = oldestMtime ?? 0;
  manifest.updatedAt = Math.floor(Date.now() / 1000);
  return manifest;
}

/**
 * 内部读取清单文件（无锁，需配合 withMachineLock 或只读使用）
 */
async function readManifestRaw(machine) {
  await assertCleanupFinished(machine);
  const filePath = getManifestPath(machine);
  try {
    const content = await fs.promises.readFile(filePath, 'utf8');
    const data = JSON.parse(content);
    if (!data.items) data.items = {};
    return data;
  } catch (err) {
    if (err.code === 'ENOENT') {
      return {
        machine,
        updatedAt: Math.floor(Date.now() / 1000),
        count: 0,
        latestMtime: 0,
        oldestMtime: 0,
        items: {},
      };
    }
    throw err;
  }
}

async function assertCleanupFinished(machine) {
  try {
    await fs.promises.lstat(getCleanupMarkerPath(machine));
  } catch (err) {
    if (err.code === 'ENOENT') return;
    throw err;
  }
  throw new ApiError(409, 'Machine cleanup incomplete; retry machine cleanup before syncing', 'MACHINE_CLEANUP_PENDING');
}

/**
 * 获取机器的聚合元数据（轻量探测）
 */
async function getMeta(machine) {
  const manifest = await readManifestRaw(machine);
  let deletedLatestMtime = 0;
  let tombstoneCount = 0;
  let comparable = true;
  const active = [];
  for (const [key, item] of Object.entries(manifest.items)) {
    if (!item) continue;
    if (item.deletedAt) {
      tombstoneCount++;
      comparable = false;
      const mt = item.mtime ?? item.origMtime;
      if (isUnixSecond(mt) && mt > deletedLatestMtime) deletedLatestMtime = mt;
    } else if (comparable) {
      if (item.deleteStartedAt || !hasOriginalVersion(item)) comparable = false;
      else active.push({ key, item, bytes: Buffer.from(key) });
    }
  }

  let syncDigest;
  if (comparable) {
    const hash = createHash('sha256');
    active.sort((a, b) => Buffer.compare(a.bytes, b.bytes));
    for (const { key, item, bytes } of active) {
      hash.update(`${bytes.length}:${key}:${item.origMtime}:${item.origSize}\n`);
    }
    syncDigest = `v1:${hash.digest('hex')}`;
  }

  return {
    machine,
    remoteCount: manifest.count || 0,
    remoteLatestMtime: isUnixSecond(manifest.latestMtime) ? manifest.latestMtime : 0,
    remoteOldestMtime: isUnixSecond(manifest.oldestMtime) ? manifest.oldestMtime : 0,
    remoteDeletedLatestMtime: deletedLatestMtime,
    remoteTombstoneCount: tombstoneCount,
    syncDigest,
  };
}

/**
 * 获取完整 Manifest
 */
async function getManifest(machine) {
  return readManifestRaw(machine);
}

async function addOrUpdateItem(machine, item, file, thumb) {
  return withMachineLock(machine, async () => {
    const manifest = await readManifestRaw(machine);
    const prev = manifest.items[item.key];
    if (prev?.deleteStartedAt || prev?.deletedAt) {
      throw new ApiError(409, 'Finish the previous deletion before uploading this key');
    }
    if (prev?.tags && (hasOriginalVersion(prev) && hasOriginalVersion(item)
      ? prev.origMtime === item.origMtime && prev.origSize === item.origSize
      : prev.size === item.size && prev.mtime === item.mtime)) item.tags = prev.tags;
    manifest.items[item.key] = item;
    if (prev || !advanceMeta(manifest, item.mtime)) recalculateMeta(manifest);
    await publishMedia(machine, item, prev, file, thumb, () => writeManifest(machine, manifest));
  });
}

function advanceMeta(manifest, timestamp) {
  const { count, latestMtime, oldestMtime } = manifest;
  if (!Number.isSafeInteger(count) || count < 0
    || !isUnixSecond(latestMtime) || !isUnixSecond(oldestMtime) || oldestMtime > latestMtime) return false;
  // 旧清单用零表示缺失的时间，首次遇到此类汇总时从条目重新派生。
  if (count ? latestMtime === 0 || oldestMtime === 0 : Object.keys(manifest.items).length !== 1) return false;
  manifest.count = count + 1;
  manifest.latestMtime = count ? Math.max(latestMtime, timestamp) : timestamp;
  manifest.oldestMtime = count ? Math.min(oldestMtime, timestamp) : timestamp;
  manifest.updatedAt = Math.floor(Date.now() / 1000);
  return true;
}

async function updateTag(machine, key, category, change) {
  return withMachineLock(machine, async () => {
    const manifest = await readManifestRaw(machine);
    const item = manifest.items[key];
    if (!item || item.deletedAt) throw new ApiError(404, '截图已删除或不存在', 'IMAGE_NOT_FOUND');
    const tags = item.tags || [];
    let tag = tags.find(entry => entry.category === category);
    if (!tag) {
      tag = { category };
      tags.push(tag);
    }
    change(tag);
    item.tags = tags.filter(entry => entry.auto || Object.hasOwn(entry, 'manual'));
    await writeManifest(machine, manifest);
    return item.tags;
  });
}

async function markDeletedBatch(machine, keys) {
  return withMachineLock(machine, async () => {
    const manifest = await readManifestRaw(machine);
    const deleted = [];
    const skipped = [];
    const failed = [];
    let started = false;
    for (const key of keys) {
      const item = manifest.items[key];
      if (item && !item.deletedAt && !item.deleteStartedAt) {
        startTrashRecord(machine, item);
        started = true;
      }
    }
    if (started) await writeManifest(machine, manifest);

    for (const key of keys) {
      const item = manifest.items[key];
      try {
        if (item && (!item.deletedAt || !item.deletionId)) await moveToTrash(machine, item, manifest.items);
        if (!item || item.deletedAt) {
          skipped.push({ key, reason: item ? 'already_deleted' : 'missing' });
          continue;
        }
        item.deletedAt = item.deleteStartedAt;
        delete item.deleteStartedAt;
        deleted.push(key);
      } catch (err) {
        failed.push(reportFailure('Delete', machine, key, err));
      }
    }
    if (deleted.length) {
      recalculateMeta(manifest);
      await writeManifest(machine, manifest);
    }
    return { deleted, skipped, failed };
  });
}

async function purgeTombstones(machine, requests) {
  return withMachineLock(machine, async () => {
    const manifest = await readManifestRaw(machine);
    const purgedKeys = [];
    const failed = [];
    let trashCleaned = 0;
    for (const request of requests) {
      const { key } = request;
      const item = manifest.items[key];
      try {
        if (!item) continue;
        if (request.deletedAt !== undefined && !matchesTombstone(item, request)) {
          throw new ApiError(409, 'Tombstone changed before confirmation');
        }
        if (item.deleteStartedAt) throw new ApiError(409, 'Deletion has not finished');
        if (!item.deletedAt) continue;
        trashCleaned += await clearTrash(machine, item, manifest.items);
        delete manifest.items[key];
        purgedKeys.push(key);
      } catch (err) {
        failed.push(reportFailure('Trash', machine, key, err));
      }
    }
    if (purgedKeys.length) {
      recalculateMeta(manifest);
      await writeManifest(machine, manifest);
    }
    return { purgedKeys, trashCleaned, failed };
  });
}

function hasOriginalVersion(item) {
  return !item.versionUnknown && isUnixSecond(item.origMtime)
    && Number.isSafeInteger(item.origSize) && item.origSize > 0;
}

function matchesTombstone(item, request) {
  return item.deletedAt === request.deletedAt
    && (item.deletionId || '') === (request.deletionId || '')
    && (request.origMtime === undefined || item.origMtime === request.origMtime)
    && (request.origSize === undefined || item.origSize === request.origSize);
}

function writeManifest(machine, manifest) {
  return atomicWriteFile(getManifestPath(machine), JSON.stringify(manifest, null, 2));
}

function reportFailure(action, machine, key, err) {
  console.warn(`[${action}] ${machine}/${key}:`, err.message);
  const status = err.status === 409 ? 409 : 500;
  return { key, status, error: status === 409 ? 'Deletion requires review or retry' : 'Storage operation failed' };
}

/**
 * 列出所有已注册的机器列表
 */
async function listMachines() {
  await ensureDir(config.manifestsDir);
  const files = await fs.promises.readdir(config.manifestsDir);
  return [...new Set(files
    .filter(file => /\.(json|cleanup)$/.test(file))
    .map(file => path.parse(file).name))];
}

module.exports = {
  withMachineLock,
  getCleanupMarkerPath,
  updateTag,
  getMeta,
  getManifest,
  addOrUpdateItem,
  markDeletedBatch,
  purgeTombstones,
  listMachines,
};

