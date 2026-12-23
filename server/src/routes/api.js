const { readFilters } = require('../tags');
const express = require('express');
const { ApiError } = require('../errors');
const { sanitizeMachine, sanitizeKey, getDatePath, isUnixSecond } = require('../files');
const manifestManager = require('../manifest');
const cleaner = require('../cleaner');
const { queryItems } = require('../gallery');
const { withUpload } = require('../upload');

const router = express.Router();

/**
 * POST /api/check - 轻量探测接口 (Fast-Path 核心基础)
 */
router.post('/check', async (req, res, next) => {
  try {
    const machine = sanitizeMachine(req.body.machine || req.query.machine);
    const meta = await manifestManager.getMeta(machine);
    res.json({
      success: true,
      ...meta,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/manifest - 获取完整清单 (分支 C 降级对齐使用)
 */
router.get('/manifest', async (req, res, next) => {
  try {
    const machine = sanitizeMachine(req.query.machine);
    const data = await manifestManager.getManifest(machine);
    if (!isUnixSecond(data.latestMtime)) data.latestMtime = 0;
    if (!isUnixSecond(data.oldestMtime)) data.oldestMtime = 0;
    // 画廊标签和预览缓存版本不参与桌面端同步。
    for (const [key, item] of Object.entries(data.items)) {
      if (!item) {
        delete data.items[key];
        continue;
      }
      delete item.tags;
      delete item.mediaVersion;
      delete item.trashPath;
      delete item.trashThumbPath;
      if (item.origName != null && typeof item.origName !== 'string') item.origName = item.key;
      if (!isUnixSecond(item.mtime)) delete item.mtime;
      if (!isUnixSecond(item.origMtime)) delete item.origMtime;
      if (!Number.isSafeInteger(item.origSize)) delete item.origSize;
    }
    res.json({
      success: true,
      ...data,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/machines - 列出所有机器列表
 */
router.get('/machines', async (req, res, next) => {
  try {
    const machines = await manifestManager.listMachines();
    res.json({
      success: true,
      machines,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/upload - 上传原图与缩略图
 * 字段: machine, key, origName, origSize, origMtime
 * 文件: file (原图), thumb (缩略图)
 */
router.post('/upload', withUpload(async (req, res) => {
  const machine = sanitizeMachine(req.body.machine);
  const key = sanitizeKey(req.body.key);
  const origName = req.body.origName ?? key;
  if (typeof origName !== 'string' || !origName.trim()) throw new ApiError(400, 'Invalid origName');
  const origSize = readInteger(req.body.origSize, 'origSize', 0);
  const origMtime = readInteger(req.body.origMtime, 'origMtime', Math.floor(Date.now() / 1000));
  if (origSize < 0) throw new ApiError(400, 'Invalid origSize');
  if (!isUnixSecond(origMtime)) throw new ApiError(400, 'Invalid origMtime');

  const fileObj = req.files && req.files.file ? req.files.file[0] : null;
  const thumbObj = req.files && req.files.thumb ? req.files.thumb[0] : null;

  if (!fileObj) {
    return res.status(400).json({ success: false, error: 'Missing main image file (field: file)' });
  }

  const datePath = getDatePath(origMtime);
  const relative = `${machine}/${datePath.year}/${datePath.month}/${datePath.day}/${key}`;

  const item = {
    key,
    origName,
    origSize,
    origMtime,
    mtime: origMtime,
    size: fileObj.size,
    thumbSize: thumbObj?.size || 0,
    path: `uploads/${relative}`,
    thumbPath: thumbObj ? `thumbs/${relative}` : null,
    uploadedAt: Math.floor(Date.now() / 1000),
    deletedAt: null,
  };
  if (req.body.origMtime === undefined) item.versionUnknown = true;

  await manifestManager.addOrUpdateItem(machine, item, fileObj.buffer, thumbObj?.buffer);

  res.json({
    success: true,
    machine,
    key,
    item,
  });
}));

function readInteger(value, name, fallback) {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !/^[-+]?\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new ApiError(400, `Invalid ${name}`);
  }
  return Number(value);
}

/**
 * DELETE /api/file - 删除单张截图 (软删除移入回收站)
 */
router.delete('/file', async (req, res, next) => {
  try {
    const machine = sanitizeMachine(req.body.machine || req.query.machine);
    const key = sanitizeKey(req.body.key || req.query.key);

    const { failed, skipped } = await manifestManager.markDeletedBatch(machine, [key]);
    if (failed.length) throw new ApiError(failed[0].status, failed[0].error);
    if (skipped[0]?.reason === 'missing') {
      return res.status(404).json({ success: false, error: 'File key not found in manifest' });
    }

    res.json({
      success: true,
      machine,
      key,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * 批量删除截图处理逻辑
 */
async function handleBatchDelete(req, res, next) {
  try {
    const rawItems = Array.isArray(req.body.items) ? req.body.items : [];
    const grouped = new Map();

    // 支持 items: [{ machine, key }] 格式
    for (const item of rawItems) {
      if (!item || !item.machine || !item.key) continue;
      try {
        const m = sanitizeMachine(item.machine);
        const k = sanitizeKey(item.key);
        if (!grouped.has(m)) grouped.set(m, new Set());
        grouped.get(m).add(k);
      } catch (_) {}
    }

    // 也支持同一机器批量 keys: { machine, keys: [...] } 格式
    if (req.body.machine && Array.isArray(req.body.keys)) {
      try {
        const m = sanitizeMachine(req.body.machine);
        if (!grouped.has(m)) grouped.set(m, new Set());
        for (const k of req.body.keys) {
          try {
            grouped.get(m).add(sanitizeKey(k));
          } catch (_) {}
        }
      } catch (_) {}
    }

    if (grouped.size === 0) {
      return res.status(400).json({ success: false, error: 'No valid items provided for deletion' });
    }

    const deleted = [];
    const skipped = [];
    const failed = [];

    for (const [machine, keysSet] of grouped.entries()) {
      const keys = [...keysSet];
      try {
        const result = await manifestManager.markDeletedBatch(machine, keys);
        deleted.push(...result.deleted.map(key => ({ machine, key })));
        skipped.push(...result.skipped.map(item => ({ machine, ...item })));
        failed.push(...result.failed.map(item => ({ machine, ...item })));
      } catch (err) {
        console.error(`[Delete] ${machine}:`, err.message);
        failed.push(...keys.map(key => ({ machine, key, status: 500, error: 'Storage operation failed' })));
      }
    }

    res.status(operationStatus(failed)).json({
      success: !failed.length,
      count: deleted.length,
      deleted,
      skipped,
      failed,
      ...(failed.length ? { error: 'Some files could not be deleted' } : {}),
    });
  } catch (err) {
    next(err);
  }
}

router.post('/files/batch-delete', handleBatchDelete);
router.delete('/files', handleBatchDelete);

/**
 * DELETE /api/machine - 清理指定计算机下所有图片与清单
 */
router.delete('/machine', async (req, res, next) => {
  try {
    const rawMachine = req.body.machine || req.query.machine;
    const dryRun = req.body.dryRun === true || req.body.dryRun === 'true' || req.query.dryRun === 'true';

    if (!rawMachine) {
      return res.status(400).json({ success: false, error: 'Missing machine parameter' });
    }

    const machine = sanitizeMachine(rawMachine);
    const result = await cleaner.cleanMachineData(machine, { dryRun });

    res.status(result.failed?.length ? 500 : 200).json({
      success: !result.failed?.length,
      ...(result.failed?.length ? { error: 'Machine cleanup incomplete' } : {}),
      ...result,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/tombstones/ack - 客户端确认墓碑已在本地同步删除
 * 服务端永久清除对应清单条目并清理回收站文件，防止清单与回收站无限膨胀
 * 注: 仅清除已软删除的墓碑；有效条目与无效 key 一律忽略 (幂等)
 */
router.post('/tombstones/ack', async (req, res, next) => {
  try {
    const machine = sanitizeMachine(req.body.machine);
    const requests = readAckRequests(req.body);
    const { purgedKeys, trashCleaned, failed } = await manifestManager.purgeTombstones(machine, requests);
    res.status(operationStatus(failed)).json({
      success: !failed.length,
      machine,
      purged: purgedKeys.length,
      purgedKeys,
      trashCleaned,
      failed,
      ...(failed.length ? { error: 'Some tombstones could not be confirmed' } : {}),
    });
  } catch (err) {
    next(err);
  }
});

function readAckRequests(body) {
  const requests = new Map();
  if (body.tombstones !== undefined) {
    if (!Array.isArray(body.tombstones)) throw new ApiError(400, 'Invalid tombstones');
    for (const request of body.tombstones) {
      if (!request || !isUnixSecond(request.deletedAt) || !request.deletedAt
        || (request.deletionId !== undefined && typeof request.deletionId !== 'string')
        || (request.origMtime !== undefined && !isUnixSecond(request.origMtime))
        || (request.origSize !== undefined && (!Number.isSafeInteger(request.origSize) || request.origSize <= 0))) {
        throw new ApiError(400, 'Invalid tombstone reference');
      }
      const key = sanitizeKey(request.key);
      requests.set(key, { ...request, key });
    }
  } else if (Array.isArray(body.keys)) {
    for (const raw of body.keys) {
      try {
        const key = sanitizeKey(raw);
        requests.set(key, { key });
      } catch (_) {
        // 旧客户端可提交不存在或无效的 Key。
      }
    }
  }
  return [...requests.values()];
}

function operationStatus(failed) {
  if (!failed.length) return 200;
  return failed.some(item => item.status === 500) ? 500 : 409;
}

/**
 * GET /api/list - 分页查询接口 (供画廊展示)
 */
router.get('/list', async (req, res, next) => {
  try {
    const { machine, date, startDate, endDate, sort, page, cursor, cursorVersion, limit } = req.query;
    const cleanMachine = machine ? sanitizeMachine(machine) : null;
    const requestedLimit = parseInt(limit || '50', 10);
    if (Number.isNaN(requestedLimit)) throw new ApiError(400, 'Invalid limit');
    const startMtime = readInteger(req.query.startMtime, 'startMtime');
    const endMtime = readInteger(req.query.endMtime, 'endMtime');
    if ((startMtime !== undefined || endMtime !== undefined) && [date, startDate, endDate].some(value => value !== undefined)) {
      throw new ApiError(400, 'Use either Unix timestamp boundaries or UTC date parameters');
    }
    if ((startMtime !== undefined && !isUnixSecond(startMtime))
      || (endMtime !== undefined && !isUnixSecond(endMtime)) || startMtime > endMtime) {
      throw new ApiError(400, 'Invalid Unix timestamp range');
    }
    if (cursorVersion !== undefined && cursorVersion !== '1' && cursorVersion !== '2') {
      throw new ApiError(400, 'Unsupported cursorVersion');
    }
    if (cursorVersion === '2' && page !== undefined) throw new ApiError(400, 'Use either cursorVersion=2 or page');
    if (cursorVersion !== '2' && typeof cursor === 'string' && cursor.startsWith('v2.')) {
      throw new ApiError(400, 'Set cursorVersion=2 for this cursor');
    }

    const result = await queryItems({
      machine: cleanMachine,
      date,
      startDate,
      endDate,
      startMtime,
      endMtime,
      sort,
      page,
      cursor,
      cursorVersion,
      limit: Math.min(Math.max(requestedLimit, 1), 200),
      filters: readFilters(req.query.tags),
    });

    res.json({
      success: true,
      ...result,
    });
  } catch (err) {
    next(err);
  }
});

router.get('/tag-categories', async (req, res, next) => {
  try {
    res.json({ success: true, ...await queryItems({ categoriesOnly: true }) });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
