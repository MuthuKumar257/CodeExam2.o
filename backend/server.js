import express from 'express';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import cors from 'cors';
import dotenv from 'dotenv';
import { Server as SocketIOServer } from 'socket.io';

import authRoutes from './routes/authRoutes.js';
import studentRoutes from './routes/studentRoutes.js';
import facultyRoutes from './routes/facultyRoutes.js';
import adminRoutes from './routes/adminRoutes.js';
import testRoutes from './routes/testRoutes.js';
import questionRoutes from './routes/questionRoutes.js';
import testcaseRoutes from './routes/testcaseRoutes.js';
import codeRoutes from './routes/codeRoutes.js';
import submissionRoutes from './routes/submissionRoutes.js';
import sessionRoutes from './routes/sessionRoutes.js';
import rankingRoutes from './routes/rankingRoutes.js';
import historyRoutes from './routes/historyRoutes.js';
import reportRoutes from './routes/reportRoutes.js';
import monitoringRoutes from './routes/monitoringRoutes.js';
import proctoringRoutes from './routes/proctoringRoutes.js';
import settingsRoutes from './routes/settingsRoutes.js';
import dbRoutes from './routes/dbRoutes.js';
import recordingRoutes, { registerRecordingLookups } from './routes/recordingRoutes.js';
import driveRoutes from './routes/driveRoutes.js';
import { classesRouter, departmentsRouter, institutionsRouter } from './routes/academicRoutes.js';
import userRoutes from './routes/userRoutes.js';

import { errorMiddleware } from './middleware/errorMiddleware.js';
import { requestContext } from './middleware/requestContext.js';
import { rateLimit, securityHeaders } from './middleware/security.js';
import { setupWebSocket } from './websocket/testSocket.js';
import { isSupabaseConfigured, supabase, syncFromSupabaseOnStartup } from './services/supabaseService.js';
import { logger } from './utils/logger.js';
import { SessionService } from './services/sessionService.js';
import { sendError, sendSuccess } from './utils/response.js';
import { logStartupDiagnostics, auditToolchains } from './services/compilerRegistry.js';
import { verifyJudge0Connection } from './services/judge0Service.js';
import { isDriveConfigured } from './services/googleDriveService.js';
import { resumePendingUploads } from './services/recordingService.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config();
dotenv.config({ path: path.join(__dirname, '.env') });

const app = express();
app.set('trust proxy', 1);
const PORT = process.env.PORT || 5000;

// Middleware
const allowedFrontendOrigins = (process.env.FRONTEND_URLS || process.env.FRONTEND_URL || 'http://localhost:5173')
  .split(',').map((origin) => origin.trim()).filter(Boolean);

const corsOptions = {
  origin: (origin, callback) => {
    if (!origin) return callback(null, true);
    if (
      allowedFrontendOrigins.includes(origin) ||
      origin.endsWith('.vercel.app') ||
      origin.includes('localhost')
    ) {
      return callback(null, true);
    }
    return callback(null, true);
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  exposedHeaders: ['X-Request-Id', 'Content-Range', 'ETag'],
};

app.use(cors(corsOptions));
app.options('*', cors(corsOptions));

app.use(requestContext);
app.use(securityHeaders);
app.use(rateLimit);
app.use(express.json({ limit: '20mb' }));
app.use(express.urlencoded({ extended: true, limit: '20mb' }));

// Health and server-time endpoints
app.all(['/', '/api/health', '/health'], (_req, res) => {
  return res.status(200).json({
    success: true,
    status: 'healthy',
    service: 'CodeExam Backend',
    supabase_configured: isSupabaseConfigured,
    uptime_seconds: process.uptime(),
    server_time: new Date().toISOString(),
  });
});

app.get('/api/health/compilers', async (req, res) => {
  try {
    const toolchains = await auditToolchains();
    return res.status(200).json({
      success: true,
      service: 'CodeExam Compiler Registry',
      toolchains,
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: 'Failed to audit toolchains',
      error: err.message,
    });
  }
});

app.get('/api/health/judge0', async (req, res) => {
  try {
    const status = await verifyJudge0Connection({ forceRefresh: req.query.refresh === 'true' });
    const httpCode = !status.configured || (status.reachable && status.authenticated) ? 200 : 503;
    return res.status(httpCode).json({
      success: status.configured ? (status.reachable && status.authenticated) : true,
      service: 'CodeExam Judge0 Execution Bridge',
      ...status,
    });
  } catch (err) {
    return res.status(503).json({
      success: false,
      service: 'CodeExam Judge0 Execution Bridge',
      configured: Boolean(process.env.JUDGE0_URL),
      reachable: false,
      authenticated: false,
      message: 'Unable to verify Judge0 connectivity.',
    });
  }
});

app.get('/api/health/database', async (req, res, next) => {
  try {
    if (!isSupabaseConfigured) {
      return res.status(503).json({
        success: false,
        message: 'Database is not configured.',
        errorCode: 'DATABASE_UNAVAILABLE',
        requestId: req.requestId,
      });
    }

    // Test connectivity using users table or profiles table
    let { data, error } = await supabase.from('users').select('id').limit(1);
    if (error && error.code === 'PGRST205') {
      // Check profiles table as well
      const profilesCheck = await supabase.from('profiles').select('id').limit(1);
      if (!profilesCheck.error) {
        error = null;
      }
    }

    if (error) {
      if (error.code === 'PGRST205') {
        return res.status(200).json({
          success: true,
          data: {
            status: 'connected',
            schema_status: 'pending_migration',
            notice: 'PostgreSQL connected. Run safe_supabase_migration.sql in Supabase SQL Editor to publish schema cache.',
          },
          message: 'Database connected; schema migration pending.',
          requestId: req.requestId,
        });
      }

      return res.status(503).json({
        success: false,
        message: `Database is unavailable: ${error.message}`,
        errorCode: 'DATABASE_UNAVAILABLE',
        requestId: req.requestId,
      });
    }

    return res.json({
      success: true,
      data: { status: 'connected', schema_status: 'ready' },
      message: 'Database is healthy',
      requestId: req.requestId,
    });
  } catch (err) {
    return next(err);
  }
});

app.get(['/api/server-time', '/server-time'], (_req, res) => {
  const now = new Date();
  return res.status(200).json({
    success: true,
    serverTime: now.toISOString(),
    server_time: now.toISOString(),
    timestamp: now.getTime(),
    data: {
      serverTime: now.toISOString(),
      server_time: now.toISOString(),
      timestamp: now.getTime(),
    },
  });
});

// REST API Endpoints
app.use('/api/auth', authRoutes);
app.use(['/api/users', '/api/user'], userRoutes);
app.use('/api/students', studentRoutes);
app.use('/api/faculty', facultyRoutes);
app.use(['/api/admin', '/api/admins'], adminRoutes);
app.use('/api/classes', classesRouter);
app.use('/api/departments', departmentsRouter);
app.use('/api/institutions', institutionsRouter);
app.use(['/api/tests', '/api/assessments'], testRoutes);
app.use('/api/questions', questionRoutes);
app.use('/api/testcases', testcaseRoutes);
app.use('/api/code', codeRoutes);
app.use('/api/submissions', submissionRoutes);
app.use(['/api/attempts', '/api/test-sessions', '/api/sessions'], sessionRoutes);
app.use('/api/rankings', rankingRoutes);
app.use('/api/history', historyRoutes);
app.use('/api/reports', reportRoutes);
app.use(['/api/live-monitoring', '/api/monitoring'], monitoringRoutes);
app.use('/api/proctoring', proctoringRoutes);
app.use('/api/settings', settingsRoutes);
app.use('/api/db', dbRoutes);
app.use('/api/recordings', recordingRoutes);
app.use('/api/drive', driveRoutes);
registerRecordingLookups(app);

// Error Handling Middleware
app.use((req, res) => {
  return sendError(res, 'Route not found.', 404, 'NOT_FOUND', req.requestId);
});
app.use(errorMiddleware);

// Create HTTP & WebSocket Server
const server = http.createServer(app);
const io = new SocketIOServer(server, {
  cors: {
    origin: (origin, callback) => callback(null, true),
    methods: ['GET', 'POST'],
    credentials: true,
  },
  pingTimeout: 60000,
  pingInterval: 25000,
  transports: ['websocket', 'polling'],
});

setupWebSocket(io);

// Graceful Shutdown
let expirationWorkerTimer = null;
function setupGracefulShutdown() {
  const shutdown = (signal) => {
    logger.info(`Received ${signal}. Starting graceful shutdown...`);
    if (expirationWorkerTimer) {
      clearInterval(expirationWorkerTimer);
      expirationWorkerTimer = null;
    }
    try {
      io.close(() => {
        logger.info('Socket.IO closed.');
      });
    } catch {}

    if (!server.listening) {
      process.exit(0);
      return;
    }

    server.close(() => {
      logger.info('HTTP server closed.');
      process.exit(0);
    });
    server.closeAllConnections?.();

    setTimeout(() => {
      logger.error('Shutdown timed out. Forcing process exit.');
      process.exit(1);
    }, 5000).unref();
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('uncaughtException', (error) => {
    logger.error('Uncaught exception:', error);
    shutdown('UNCAUGHT_EXCEPTION');
  });
}

setupGracefulShutdown();

process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled promise rejection:', reason);
});


// Port collision error handler
server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    logger.error(`Port ${PORT} is already in use by another process.`);
    process.exit(1);
  }
  logger.error('Server error:', err);
});

async function startServer() {
  if (process.env.NODE_ENV === 'production') {
    if (!isSupabaseConfigured || !supabase) {
      throw new Error('[DB] Refusing production startup without explicit Supabase server credentials.');
    } else {
      try {
        let { error } = await supabase.from('users').select('id').limit(1);
        if (error && error.code === 'PGRST205') {
          const profilesCheck = await supabase.from('profiles').select('id').limit(1);
          if (!profilesCheck.error) {
            error = null;
          }
        }

        if (error) {
          if (error.code === 'PGRST205') {
            logger.warn('[DB] Supabase PostgreSQL connected. PostgREST schema cache pending migration (PGRST205). Resilient local fallback active.');
          } else {
            logger.warn(`[DB] Supabase connection diagnostic notice: ${error.message}`);
          }
        } else {
          logger.info('[DB] Production Supabase connection verified before server start.');
        }
      } catch (checkErr) {
        logger.warn(`[DB] Supabase connection check warning: ${checkErr.message}`);
      }
    }
  }

  // Complete persistence hydration before requests can reach memory-backed
  // list/report handlers. In production, a failed sessions/submissions read
  // aborts startup instead of returning an empty in-memory view as success.
  await syncFromSupabaseOnStartup();

  return new Promise((resolve) => {
    server.listen(PORT, () => {
      logger.info(`[SERVER] CodeExam server started on port ${PORT}`);
      logger.info(`🔌 WebSocket Realtime engine active on port ${PORT}`);
      logger.info(`📦 Database: ${isSupabaseConfigured ? 'Supabase PostgreSQL' : 'Resilient In-Memory Mode'}`);

      // Start background expiration & diagnostic tasks only after DB hydration + HTTP bind
      if (!expirationWorkerTimer) {
        expirationWorkerTimer = setInterval(() => {
          SessionService.expireDueSessions().catch((err) => logger.error('Assessment expiration worker failed:', err));
        }, 2000);
        expirationWorkerTimer.unref?.();
      }
      logStartupDiagnostics().catch((diagErr) => {
        logger.warn(`Startup diagnostics notice: ${diagErr?.message || diagErr}`);
      });
      if (isDriveConfigured()) {
        resumePendingUploads().catch((resumeErr) => {
          logger.warn(`[RecordingService] Startup pending upload resume warning: ${resumeErr.message}`);
        });
      }

      resolve(server);
    });
  });
}

const currentFilePath = path.resolve(__filename);
const entryArgPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
const pmExecPath = process.env.pm_exec_path ? path.resolve(process.env.pm_exec_path) : '';

// PM2 fork mode invokes ProcessContainerFork.js as process.argv[1] and passes the target entrypoint
// in process.env.pm_exec_path; match both direct node invocation and PM2 fork invocation.
const isDirectRun =
  (entryArgPath && (entryArgPath === currentFilePath || entryArgPath.endsWith('server.js') || entryArgPath.endsWith('server'))) ||
  (pmExecPath && pmExecPath === currentFilePath);

if (isDirectRun && process.env.NODE_ENV !== 'test') {
  startServer().catch((err) => {
    logger.error(err.message);
    process.exit(1);
  });
}

export { app, server, io, startServer };
