const { Transform } = require('stream');
const multer = require('multer');
const config = require('./config');
const { ApiError } = require('./errors');

const uploadFields = new Set(['machine', 'key', 'origName', 'origSize', 'origMtime']);
// 多解析一个字段，区分第六个字段是重复值还是确实超出字段上限。
const parsedFieldLimit = uploadFields.size + 1;
const maxRequestBytes = 2 * config.maxFileSize + 64 * 1024;
const uploadByteBudget = Math.max(maxRequestBytes, 128 * 1024 * 1024);
const maxInFlight = 8;
let inFlight = 0;
let reservedBytes = 0;

const parseUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: config.maxFileSize,
    files: 2,
    fields: parsedFieldLimit,
    parts: parsedFieldLimit + 2,
    fieldSize: 4096,
    fieldNameSize: 32,
    fieldNestingDepth: 0,
  },
  streamHandler: limitBody,
}).fields([{ name: 'file', maxCount: 1 }, { name: 'thumb', maxCount: 1 }]);

function withUpload(handler) {
  return async (req, res, next) => {
    const bytes = Number(req.headers['content-length'] ?? maxRequestBytes);
    if (bytes > maxRequestBytes) return next(new ApiError(413, 'Upload body too large'));
    if (inFlight >= maxInFlight || reservedBytes + bytes > uploadByteBudget) {
      res.setHeader('Retry-After', '2');
      return next(new ApiError(429, 'Upload capacity busy; retry later'));
    }
    inFlight++;
    reservedBytes += bytes;
    try {
      const error = await new Promise(resolve => parseUpload(req, res, resolve));
      const fields = Object.entries(req.body ?? {});
      if ((!error || error.code === 'LIMIT_FIELD_COUNT' || error.code === 'LIMIT_PART_COUNT')
        && fields.some(([, value]) => Array.isArray(value))) {
        throw new ApiError(400, 'Duplicate upload field');
      }
      if (error) throw error;
      if (fields.length > uploadFields.size) throw new ApiError(413, 'Too many upload fields');
      if (fields.some(([field]) => !uploadFields.has(field))) {
        throw new ApiError(400, 'Unexpected upload field');
      }
      await handler(req, res);
    } catch (err) {
      next(err);
    } finally {
      reservedBytes -= bytes;
      inFlight--;
    }
  };
}

function limitBody(req, busboy) {
  let bytes = 0;
  const limiter = new Transform({
    transform(chunk, encoding, callback) {
      bytes += chunk.length;
      if (bytes > maxRequestBytes) callback(new ApiError(413, 'Upload body too large'));
      else callback(null, chunk);
    },
  });
  limiter.on('error', err => busboy.destroy(err));
  busboy.once('close', () => {
    req.unpipe(limiter);
    limiter.destroy();
  });
  req.pipe(limiter).pipe(busboy);
}

module.exports = { withUpload };
