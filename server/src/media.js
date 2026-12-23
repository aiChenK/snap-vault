const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const config = require('./config');
const { ApiError } = require('./errors');
const { ensureDir, safeResolve } = require('./files');

async function publishMedia(machine, item, previous, file, thumb, commit) {
  const writes = [[item.path, file]];
  const obsolete = new Set([previous?.path, previous && thumbnailPath(previous)]);
  if (thumb) writes.push([item.thumbPath, thumb]);
  else obsolete.add(thumbnailPath(item));
  for (const [relative] of writes) obsolete.delete(relative);

  const id = randomUUID();
  const files = [];
  try {
    for (const [relative, data] of writes) {
      const target = safeResolve(config.dataDir, relative);
      const prefix = path.join(path.dirname(target), `.snapvault-${id}-${files.length}`);
      const entry = { target, staged: `${prefix}.tmp`, backup: null, changed: false };
      files.push(entry);
      await ensureDir(path.dirname(target));
      await fs.promises.writeFile(entry.staged, data, { flag: 'wx' });
      if (await fileExists(target)) {
        entry.backup = `${prefix}.bak`;
        await fs.promises.copyFile(target, entry.backup, fs.constants.COPYFILE_FICLONE);
      }
    }
    for (const entry of files) {
      await fs.promises.rename(entry.staged, entry.target);
      entry.changed = true;
    }
    item.mediaVersion = id;
    await commit();
  } catch (err) {
    for (const entry of files.reverse()) {
      if (!entry.changed) continue;
      try {
        if (entry.backup) await fs.promises.rename(entry.backup, entry.target);
        else await unlinkIfPresent(entry.target);
      } catch (restoreErr) {
        console.error(`[Upload] ${machine}/${item.key} restore failed, target=${entry.target} backup=${entry.backup}:`, restoreErr.message);
        entry.backup = null; // 保留恢复失败的备份。
      }
    }
    throw err;
  } finally {
    for (const entry of files) {
      for (const temporary of [entry.staged, entry.backup]) {
        if (!temporary) continue;
        try {
          await unlinkIfPresent(temporary);
        } catch (err) {
          console.warn(`[Upload] ${machine}/${item.key} cleanup failed, path=${temporary}:`, err.message);
        }
      }
    }
  }

  for (const relative of obsolete) {
    if (!relative) continue;
    try {
      await unlinkIfPresent(safeResolve(config.dataDir, relative));
    } catch (err) {
      console.warn(`[Upload] ${machine}/${item.key} obsolete media cleanup failed, path=${relative}:`, err.message);
    }
  }
}

function startTrashRecord(machine, item) {
  const at = Math.floor(Date.now() / 1000);
  const id = randomUUID();
  const dir = `trash/${machine}/${trashDay(at)}/${id}`;
  item.deleteStartedAt = at;
  item.deletionId = id;
  item.trashPath = item.path ? `${dir}/original/${item.key}` : null;
  item.trashThumbPath = thumbnailPath(item) ? `${dir}/thumbnail/${item.key}` : null;
}

async function moveToTrash(machine, item, items) {
  await moveTrashFiles(await trashFiles(machine, item, items));
}

async function moveTrashFiles(files) {
  for (const { source, target, expectedSize } of files) {
    if (!await fileExists(source, expectedSize)) continue;
    if (await fileExists(target)) {
      throw new ApiError(409, `Both source and trash file exist: ${source}, ${target}`);
    }
    await ensureDir(path.dirname(target));
    await fs.promises.rename(source, target);
  }
}

async function clearTrash(machine, item, items) {
  const files = await trashFiles(machine, item, items);
  if (!item.deletionId) await moveTrashFiles(files);
  const dirs = new Set();
  let count = 0;
  for (const { target } of files) {
    if (await unlinkIfPresent(target)) count++;
    if (item.deletionId) dirs.add(path.dirname(target));
  }
  for (const dir of dirs) await removeEmptyDir(dir);
  if (dirs.size) {
    const [dir] = dirs;
    await removeEmptyDir(path.dirname(dir));
  }
  return count;
}

async function trashFiles(machine, item, items) {
  const sources = [item.deletionId ? thumbnailPath(item) : item.thumbPath, item.path];
  const targets = item.deletionId
    ? [item.trashThumbPath, item.trashPath]
    : await legacyTrashTargets(machine, item, items);
  const sizes = [item.thumbSize, item.size];
  return sources.flatMap((source, index) => source ? [{
    source: safeResolve(config.dataDir, source),
    target: safeResolve(config.dataDir, targets[index]),
    expectedSize: item.deletionId ? null : sizes[index],
  }] : []);
}

async function legacyTrashTargets(machine, item, items) {
  const day = trashDay(item.deletedAt);
  const names = [item.thumbPath ? `thumb_${item.key}` : null, item.path ? item.key : null];
  const others = Object.values(items).filter(other => other && other !== item && other.deletedAt && !other.deletionId);

  for (const name of names) {
    if (!name) continue;
    // 旧版重试可能改写日期，另一条墓碑上的日期无法证明文件归属。
    const sharesName = others.some(other => (other.path && other.key === name)
      || (other.thumbPath && `thumb_${other.key}` === name));
    if (sharesName) throw new ApiError(409, `Ambiguous legacy trash path: trash/${machine}/${day}/${name}`);
  }

  const targets = names.map(name => name ? `trash/${machine}/${day}/${name}` : null);
  const missing = [];
  const sizes = [item.thumbSize, item.size];
  for (const [index, target] of targets.entries()) {
    if (target && !await fileExists(safeResolve(config.dataDir, target), sizes[index])) missing.push(path.basename(target));
  }
  if (missing.length) {
    let dirs;
    try {
      dirs = await fs.promises.readdir(path.join(config.trashDir, machine), { withFileTypes: true });
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      dirs = [];
    }
    for (const dir of dirs) {
      if (!dir.isDirectory() || !/^\d{8}$/.test(dir.name) || dir.name === day) continue;
      for (const name of missing) {
        const candidate = `trash/${machine}/${dir.name}/${name}`;
        if (await fileExists(safeResolve(config.dataDir, candidate))) {
          throw new ApiError(409, `Legacy trash date needs review: ${candidate}`);
        }
      }
    }
  }
  return targets;
}

function trashDay(timestamp) {
  return new Date(timestamp * 1000).toISOString().slice(0, 10).replace(/-/g, '');
}

function thumbnailPath(item) {
  return item.thumbPath || (item.path?.startsWith('uploads/') ? `thumbs/${item.path.slice('uploads/'.length)}` : null);
}

async function fileExists(file, expectedSize) {
  try {
    const entry = await fs.promises.lstat(file);
    if (!entry.isFile()) throw new Error(`Expected a file: ${file}`);
    if (expectedSize > 0 && entry.size !== expectedSize) {
      throw new ApiError(409, `Legacy file size does not match its tombstone: ${file}`);
    }
    return true;
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
}

async function unlinkIfPresent(file) {
  try {
    await fs.promises.unlink(file);
    return true;
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
}

async function removeEmptyDir(dir) {
  try {
    await fs.promises.rmdir(dir);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

module.exports = { publishMedia, startTrashRecord, moveToTrash, clearTrash };
