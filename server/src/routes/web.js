const express = require('express');
const path = require('path');
const fs = require('fs');
const config = require('../config');
const { sanitizeMachine, safeResolve } = require('../files');

const router = express.Router();
const thumbnailMaxAge = 7 * 24 * 60 * 60;
const originalMaxAge = 3 * 24 * 60 * 60;

function imageNotFound(res) {
  res.set('Cache-Control', 'private, no-store');
  return res.set('X-SnapVault-Error', 'IMAGE_NOT_FOUND').status(404).send('Image Not Found');
}

/**
 * 分发原图 /img/:machine/*
 */
router.get('/img/:machine/*', (req, res, next) => {
  try {
    const machine = sanitizeMachine(req.params.machine);
    const subPath = req.params[0];
    if (!subPath) return res.status(404).send('Not Found');

    const filePath = safeResolve(config.uploadsDir, path.join(machine, subPath));
    if (!fs.existsSync(filePath)) {
      return imageNotFound(res);
    }

    sendPreview(req, res, filePath, originalMaxAge, err => {
      if (!err || err.code === 'ECONNABORTED') return;
      if (err.status === 404 && !res.headersSent) return imageNotFound(res);
      next(err);
    });
  } catch (err) {
    next(err);
  }
});

/**
 * 分发缩略图 /thumb/:machine/*
 * 若缩略图不存在，自动平滑回退到原图
 */
router.get('/thumb/:machine/*', (req, res, next) => {
  try {
    const machine = sanitizeMachine(req.params.machine);
    const subPath = req.params[0];
    if (!subPath) return res.status(404).send('Not Found');

    const thumbPath = safeResolve(config.thumbsDir, path.join(machine, subPath));
    if (fs.existsSync(thumbPath)) return sendPreview(req, res, thumbPath, thumbnailMaxAge);

    // 回退到原图
    const origPath = safeResolve(config.uploadsDir, path.join(machine, subPath));
    if (fs.existsSync(origPath)) return sendPreview(req, res, origPath, originalMaxAge);

    res.status(404).send('Thumbnail Not Found');
  } catch (err) {
    next(err);
  }
});

function sendPreview(req, res, filePath, maxAge, callback) {
  const headers = { 'Content-Type': 'image/jpeg' };
  const { v, key, apiKey } = req.query;
  // 无版本的直链和含密钥的 URL 沿用默认的 no-store。
  if (typeof v === 'string' && v && key === undefined && apiKey === undefined) {
    headers['Cache-Control'] = `private, max-age=${maxAge}`;
    res.vary(['X-API-Key', 'Authorization']);
  }
  return res.sendFile(filePath, { cacheControl: false, headers }, callback);
}

/**
 * 下载原图 /download/:machine/*
 */
router.get('/download/:machine/*', (req, res, next) => {
  try {
    const machine = sanitizeMachine(req.params.machine);
    const subPath = req.params[0];
    if (!subPath) return res.status(404).send('Not Found');

    const filePath = safeResolve(config.uploadsDir, path.join(machine, subPath));
    if (!fs.existsSync(filePath)) {
      return res.status(404).send('File Not Found');
    }

    const filename = path.basename(filePath);
    res.download(filePath, filename, { cacheControl: false });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
