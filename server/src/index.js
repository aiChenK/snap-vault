const express = require('express');
const path = require('path');
const { rateLimit } = require('express-rate-limit');
const config = require('./config');
const { ApiError } = require('./errors');
const { ensureDir } = require('./files');
const createAuthMiddleware = require('./auth');
const apiRoutes = require('./routes/api');
const { mountPlugins } = require('./plugins');
const tagRoutes = require('./routes/tags');
const webRoutes = require('./routes/web');

const mediaPaths = ['/img', '/thumb', '/download'];
const limiterOptions = {
  windowMs: 15 * 60 * 1000,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { success: false, error: 'Too many requests, please try again later' },
};

async function startServer() {
  // 确保所有基础数据目录存在
  await Promise.all([
    ensureDir(config.uploadsDir),
    ensureDir(config.thumbsDir),
    ensureDir(config.manifestsDir),
    ensureDir(config.trashDir),
  ]);

  const app = express();
  if (config.trustedProxies.length) app.set('trust proxy', config.trustedProxies);

  // 跨域支持 (CORS)
  app.use((req, res, next) => {
    res.header('Access-Control-Allow-Origin', '*');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, X-API-Key, Authorization');
    res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') {
      return res.sendStatus(200);
    }
    next();
  });

  // 健康检查接口 (免鉴权)
  app.get('/health', (req, res) => {
    res.json({ status: 'ok', time: new Date().toISOString() });
  });

  const auth = createAuthMiddleware(rateLimit({ ...limiterOptions, limit: 30 }));
  app.use([...mediaPaths, '/api'], (req, res, next) => {
    res.setHeader('Cache-Control', 'private, no-store');
    next();
  });
  app.use(mediaPaths, auth);
  app.use(webRoutes);

  // 静态 Web 画廊资源 (无需鉴权即可加载静态页面，API 请求由页面端携带 Key)
  const publicDir = path.join(__dirname, '../public');
  app.use(express.static(publicDir));
  app.locals.plugins = await mountPlugins(app);

  const apiLimiter = rateLimit({ ...limiterOptions, limit: 600 });
  const uploadLimiter = rateLimit({ ...limiterOptions, limit: 10_000 });
  app.use('/api', auth, (req, res, next) => {
    const isUpload = req.method === 'POST' && /^\/upload\/?$/i.test(req.path);
    return (isUpload ? uploadLimiter : apiLimiter)(req, res, next);
  }, express.json({ limit: '10mb' }), express.urlencoded({ extended: true, limit: '10mb' }), apiRoutes, tagRoutes);

  // 统一错误处理: 校验类错误应抛出携带 status 的 ApiError; 5xx 不向客户端泄露内部错误详情
  app.use((err, req, res, next) => {
    const uploadStatus = err.name === 'MulterError'
      ? (/^LIMIT_(?!UNEXPECTED_FILE)/.test(err.code) ? 413 : 400) : 0;
    const statusCode = err.status || uploadStatus || 500;
    const pathname = req.originalUrl.split('?')[0];
    if (statusCode >= 500) console.error(`[Error] ${req.method} ${pathname}:`, err.message);
    else console.warn(`[Client Error] ${req.method} ${pathname}: HTTP ${statusCode}`);
    if (res.headersSent) return next(err);
    res.setHeader('Cache-Control', 'private, no-store');
    res.status(statusCode).json({
      success: false,
      error: statusCode >= 500 ? 'Internal Server Error' : (err.message || 'Internal Server Error'),
      ...(err instanceof ApiError && statusCode < 500 && err.code ? { code: err.code } : {}),
    });
  });

  const server = app.listen(config.port, '0.0.0.0', () => {
    console.log(`[SnapVault Server] Listening on http://0.0.0.0:${config.port}`);
    console.log(`[SnapVault Server] Data directory: ${config.dataDir}`);
  });

  // 优雅停机: PM2 stop/reload 发送 SIGINT/SIGTERM, 先排空在途请求再退出
  const shutdown = (signal) => {
    console.log(`[SnapVault] 收到 ${signal}, 正在优雅停机...`);
    server.close(() => process.exit(0));
    setTimeout(() => {
      console.warn('[SnapVault] 连接排空超时, 强制退出');
      process.exit(1);
    }, 10000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  return { app, server };
}

if (require.main === module) {
  startServer().catch((err) => {
    console.error('Failed to start SnapVault server:', err);
    process.exit(1);
  });
}

module.exports = { startServer };
