const express = require('express');
const path = require('path');
const fs = require('fs');
const config = require('../config');
const { sanitizeMachine, safeResolve } = require('../files');

const router = express.Router();

function imageNotFound(res) {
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

    res.setHeader('Content-Type', 'image/jpeg');
    res.sendFile(filePath, { cacheControl: false }, err => {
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
    if (fs.existsSync(thumbPath)) {
      res.setHeader('Content-Type', 'image/jpeg');
      return res.sendFile(thumbPath, { cacheControl: false });
    }

    // 回退到原图
    const origPath = safeResolve(config.uploadsDir, path.join(machine, subPath));
    if (fs.existsSync(origPath)) {
      res.setHeader('Content-Type', 'image/jpeg');
      return res.sendFile(origPath, { cacheControl: false });
    }

    res.status(404).send('Thumbnail Not Found');
  } catch (err) {
    next(err);
  }
});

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
