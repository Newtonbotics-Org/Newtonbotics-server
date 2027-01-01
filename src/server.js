const express = require('express');
const http = require('http');
const path = require('path');
const cors = require('cors');
const helmet = require('helmet');
const compression = require('compression');
const morgan = require('morgan');
const rateLimit = require('express-rate-limit');
const slowDown = require('express-slow-down');
const xss = require('xss-clean');
const hpp = require('hpp');
require('dotenv').config();

const { connectDB, getConnectionStatus } = require('./config/database');
const { scheduleUnpaidOrderExpiryCleanup } = require('./services/fabricationOrderExpiryService');
const { setupSocketIO } = require('./config/socket');
const { createCorsOptions } = require('./config/cors');
const { getClientIp } = require('./utils/turnstile');
const logger = require('./utils/logger');
const { errorHandler } = require('./middleware/errorHandler');
const notFoundHandler = require('./middleware/notFoundHandler');

// Import routes
const authRoutes = require('./routes/auth');
const userRoutes = require('./routes/users');
const projectRoutes = require('./routes/projects');
const projectComponentRoutes = require('./routes/projectComponents');
const componentRequestRoutes = require('./routes/componentRequests');
const workshopRoutes = require('./routes/workshops');
const eventRoutes = require('./routes/events');
const inventoryRoutes = require('./routes/inventory');
const projectInventoryRoutes = require('./routes/projectInventory');
const projectRequestRoutes = require('./routes/projectRequests');
const newsRoutes = require('./routes/news');
const newsletterRoutes = require('./routes/newsletter');
const mediaRoutes = require('./routes/media');
const resourceRoutes = require('./routes/resources');
const contactRoutes = require('./routes/contact');
const messageRoutes = require('./routes/messages');
const publicRoutes = require('./routes/public');
const roleApprovalRoutes = require('./routes/roleApprovals');
const researchAreaRoutes = require('./routes/researchAreas');
const pastLeaderRoutes = require('./routes/pastLeaders');
const adminDashboardRoutes = require('./routes/adminDashboard');
const subroleRoutes = require('./routes/subroles');
const attendanceRoutes = require('./routes/attendance');
const impactMetricsRoutes = require('./routes/impactMetrics');
const envVaultRoutes = require('./routes/envVault');
const reimbursementRoutes = require('./routes/reimbursements');
const budgetRoutes = require('./routes/budget');
const achievementRoutes = require('./routes/achievements');
const fabricationOrderRoutes = require('./routes/fabricationOrders');

const app = express();
app.set('trust proxy', 1);

const parsedEnvPort = Number(process.env.PORT);
const PORT = Number.isInteger(parsedEnvPort) && parsedEnvPort > 0 ? parsedEnvPort : 3006;
const HOST = '0.0.0.0';

// Security middleware
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      scriptSrc: ["'self'"],
      imgSrc: ["'self'", "data:", "https:"],
    },
  },
  crossOriginEmbedderPolicy: false,
}));

// CORS configuration using explicit origin allowlist
const corsOptions = createCorsOptions();
app.use(cors(corsOptions));
app.options('*', cors(corsOptions));

// Request context & simple console logging
app.use(require('./middleware/requestContext'));

// Ensure MongoDB connection per request — quick retry only (full retries run at startup)
app.use(async (req, res, next) => {
  try {
    await connectDB({ quick: true });
  } catch (e) {
    // Proceed even if DB is unavailable; route handlers can handle accordingly
  }
  next();
});

// Rate limiting — off locally (solo dev + HMR easily exceeds 100 req/15min)
const isRateLimitDisabled =
  process.env.DISABLE_RATE_LIMIT === 'true' ||
  (process.env.NODE_ENV === 'development' && process.env.DISABLE_RATE_LIMIT !== 'false');

const rateLimitWindowMs = parseInt(process.env.RATE_LIMIT_WINDOW_MS, 10) || (15 * 60 * 1000);
const limiter = rateLimit({
  windowMs: rateLimitWindowMs,
  max: parseInt(process.env.RATE_LIMIT_MAX_REQUESTS, 10) || 100,
  keyGenerator: (req) => getClientIp(req),
  message: {
    error: 'Too many requests from this IP, please try again later.',
    retryAfter: Math.ceil(rateLimitWindowMs / 1000 / 60),
  },
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => isRateLimitDisabled,
});

// Speed limiting (align window with rate limit unless overridden)
const speedLimitWindowMs = parseInt(process.env.SPEED_LIMIT_WINDOW_MS, 10) || rateLimitWindowMs;
const speedLimiter = slowDown({
  windowMs: speedLimitWindowMs,
  delayAfter: 50,
  delayMs: () => 500,
  keyGenerator: (req) => getClientIp(req),
  skip: () => isRateLimitDisabled,
});

app.use('/api/', limiter);
app.use('/api/', speedLimiter);

// Body parsing middleware
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Security middleware
app.use(xss());
app.use(hpp());
app.use(require('./middleware/inputSanitizer').sanitizeInput);

// Compression middleware
app.use(compression());

// Logging middleware
app.use(morgan('combined', { stream: { write: message => logger.info(message.trim()) } }));

// Root endpoint - serve the public HTML
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, '../public/index.html'));
});

let isShuttingDown = false;

// Lightweight process liveness check (no database query, exempt from rate limiting)
app.get('/health/live', (_req, res) => {
  res.status(isShuttingDown ? 503 : 200).json({
    status: isShuttingDown ? 'SHUTTING_DOWN' : 'OK',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
  });
});

// Health check endpoint (liveness)
app.get('/health', async (req, res) => {
  const db = getConnectionStatus();
  res.status(200).json({
    status: 'OK',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    environment: process.env.NODE_ENV,
    version: require('../package.json').version,
    message: 'NewtonBotics Backend API is running',
    database: db.hasMongoURI ? (db.isConnected ? 'Connected' : 'Not connected') : 'Not configured',
    databaseDetails: db,
    redis: (process.env.REDIS_HOST && process.env.REDIS_PORT) ? 'Configured' : 'Not configured'
  });
});

// Readiness check endpoint (returns 503 when database is unavailable or shutting down)
app.get('/health/ready', async (req, res) => {
  const db = getConnectionStatus();
  const ready = !isShuttingDown && Boolean(db.isConnected);
  res.status(ready ? 200 : 503).json({
    status: ready ? 'OK' : 'NOT_READY',
    timestamp: new Date().toISOString(),
    database: db.hasMongoURI ? (db.isConnected ? 'Connected' : 'Not connected') : 'Not configured',
    databaseDetails: db,
  });
});

// Bounded in-flight API concurrency protection for Render Free (health probes stay exempt)
let activeApiRequests = 0;
app.use('/api/', (req, res, next) => {
  const rawMax = parseInt(process.env.MAX_INFLIGHT_REQUESTS, 10);
  const maxInflight = Number.isFinite(rawMax) ? Math.max(0, rawMax) : 150;
  const enabled = process.env.NODE_ENV !== 'test' || process.env.TEST_INFLIGHT_LIMIT === 'true';
  if (!enabled) return next();

  if (activeApiRequests >= maxInflight) {
    res.setHeader('Retry-After', '5');
    return res.status(503).json({
      success: false,
      code: 'SERVER_BUSY',
      message: 'Server is temporarily at capacity. Please retry shortly.',
    });
  }

  activeApiRequests += 1;
  let released = false;
  const release = () => {
    if (!released) {
      released = true;
      activeApiRequests = Math.max(0, activeApiRequests - 1);
    }
  };
  res.on('finish', release);
  res.on('close', release);
  res.on('error', release);
  return next();
});

// API routes
app.use('/api/auth', authRoutes);
app.use('/api/users', userRoutes);
app.use('/api/projects', projectComponentRoutes);
app.use('/api/component-requests', componentRequestRoutes);
app.use('/api/projects', projectRoutes);
app.use('/api/workshops', workshopRoutes);
app.use('/api/events', eventRoutes);
app.use('/api/inventory', inventoryRoutes);
app.use('/api/inventory', projectInventoryRoutes);
app.use('/api/project-requests', projectRequestRoutes);
app.use('/api/news', newsRoutes);
app.use('/api/newsletter', newsletterRoutes);
app.use('/api/media', mediaRoutes);
app.use('/api/resources', resourceRoutes);
app.use('/api/contact', contactRoutes);
app.use('/api/messages', messageRoutes);
app.use('/api/public', publicRoutes);
app.use('/api/role-approvals', roleApprovalRoutes);
app.use('/api/research-areas', researchAreaRoutes);
app.use('/api/past-leaders', pastLeaderRoutes);
app.use('/api/admin/dashboard', adminDashboardRoutes);
app.use('/api/subroles', subroleRoutes);
app.use('/api/attendance', attendanceRoutes);
app.use('/api/impact-metrics', impactMetricsRoutes);
app.use('/api/env-vault', envVaultRoutes);
app.use('/api/achievements', achievementRoutes);
app.use('/api/fabrication-orders', fabricationOrderRoutes);
app.use('/api/reimbursements', reimbursementRoutes);
app.use('/api/budget', budgetRoutes);

// Error handling middleware
app.use(notFoundHandler);
app.use(errorHandler);

// // Start server
// async function startServer() {
//   try {
//     // Connect to MongoDB only if MONGODB_URI is available
//     if (process.env.MONGODB_URI) {
//       await mongoose
//         .connect(process.env.MONGODB_URI, {
//           useNewUrlParser: true,
//           useUnifiedTopology: true,
//         })

//         const submissions = await ContactSubmission.find()
//         logger.info('✅ Found contact submissions:', submissions);
//       logger.info('✅ Connected to MongoDB');
//     } else {
//       logger.warn('⚠️ MONGODB_URI not found, skipping database connection');
//     }

//     // Connect to Redis (optional in dev)
//     if (process.env.REDIS_HOST && process.env.REDIS_PORT) {
//       try {
//         await connectRedis();
//         logger.info('✅ Connected to Redis');
//       } catch (redisError) {
//         logger.warn(`⚠️ Redis not available: ${redisError.message}. Continuing without Redis.`);
//       }
//     } else {
//       logger.warn('⚠️ Redis configuration not found, skipping Redis connection');
//     }

//     // Start HTTP server
//     const server = app.listen(PORT, HOST, () => {
//       logger.info(`🚀 NewtonBotics Backend Server running on http://${HOST}:${PORT}`);
//       logger.info(`📊 Environment: ${process.env.NODE_ENV}`);
//       logger.info(`🔗 Health Check: http://${HOST}:${PORT}/health`);
//     });

//     // Setup Socket.IO only if we have a server
//     if (server) {
//       setupSocketIO(server);
//       logger.info('✅ Socket.IO initialized');
//     }

//     // Graceful shutdown
//     process.on('SIGTERM', () => {
//       logger.info('SIGTERM received, shutting down gracefully');
//       if (server) {
//         server.close(() => {
//           logger.info('Process terminated');
//           process.exit(0);
//         });
//       } else {
//         process.exit(0);
//       }
//     });

//     process.on('SIGINT', () => {
//       logger.info('SIGINT received, shutting down gracefully');
//       if (server) {
//         server.close(() => {
//           logger.info('Process terminated');
//           process.exit(0);
//         });
//       } else {
//         process.exit(0);
//       }
//     });

//   } catch (error) {
//     logger.error('❌ Failed to start server:', error);
//     // Don't exit on Vercel, just log the error
//     if (process.env.NODE_ENV === 'production') {
//       logger.error('Running in production mode, continuing without database connection');
//     } else {
//       process.exit(1);
//     }
//   }
// }

// // Handle uncaught exceptions
// process.on('uncaughtException', (error) => {
//   logger.error('Uncaught Exception:', error);
//   process.exit(1);
// });

// // Handle unhandled promise rejections
// process.on('unhandledRejection', (reason, promise) => {
//   logger.error('Unhandled Rejection at:', promise, 'reason:', reason);
//   process.exit(1);
// });

// if (process.env.NODE_ENV !== 'test') {
//   startServer();
// }

// Start HTTP server only in non-serverless environments
if (!process.env.VERCEL && process.env.NODE_ENV !== 'test') {
  const { disconnectDB } = require('./config/database');
  const server = http.createServer(app);

  try {
    setupSocketIO(server);
  } catch (e) {
    logger.warn('Socket.IO not initialized:', e?.message || e);
  }

  server.on('error', (error) => {
    logger.error('HTTP server failed:', error);
    process.exit(1);
  });

  server.listen(PORT, HOST, () => {
    logger.info(`🚀 NewtonBotics Backend Server running on http://${HOST}:${PORT}`);
    logger.info(`📊 Environment: ${process.env.NODE_ENV || 'development'}`);
    logger.info(`🔗 Health Check: http://${HOST}:${PORT}/health`);
  });

  connectDB()
    .then(() => {
      scheduleUnpaidOrderExpiryCleanup();
    })
    .catch((err) => {
      logger.warn('Starting without MongoDB connection:', err?.message || err);
    });

  const gracefulShutdown = (signal) => {
    isShuttingDown = true;
    logger.info(`${signal} received, shutting down gracefully`);
    server.close(async () => {
      try {
        await disconnectDB();
      } catch (err) {
        logger.warn('Error closing MongoDB during shutdown:', err?.message || err);
      }
      logger.info('Process terminated');
      process.exit(0);
    });
  };

  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
}
module.exports = app;
