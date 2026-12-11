import 'dotenv/config';
import express, { Request, Response } from 'express';
import cors from 'cors';
import authRoutes from './routes/authRoutes';
import jobRoutes from './routes/jobRoutes';
import userRoutes from './routes/userRoutes';
import candidateRoutes from './routes/candidateRoutes';
import superAdminRoutes from './routes/superAdminRoutes';
import publicRoutes from './routes/publicRoutes';
import dashboardRoutes from './routes/dashboardRoutes';
import clientShareRoutes from './routes/clientShareRoutes';
import publicClientShareRoutes from './routes/publicClientShareRoutes';
import clientPortalRoutes from './routes/clientPortalRoutes';
import clientRoutes from './routes/clientRoutes';
import workspaceRoutes from './routes/workspaceRoutes';
import applicationRoutes from './routes/applicationRoutes';
import taskRoutes from './routes/taskRoutes';
import offerRoutes from './routes/offerRoutes';
import auditRoutes from './routes/auditRoutes';
import migrationRoutes from './routes/migrationRoutes';
import {
  securityHeadersMiddleware,
  globalErrorHandler,
} from './middleware/securityMiddleware';

const app = express();
const PORT = process.env.PORT || 5000;

const configuredOrigins = String(process.env.ALLOWED_ORIGINS || process.env.FRONTEND_URL || '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

app.use(securityHeadersMiddleware);
app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin) {
        callback(null, true);
        return;
      }
      if (configuredOrigins.length > 0) {
        const isAllowed =
          configuredOrigins.includes(origin) ||
          /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin) ||
          origin.endsWith('.vercel.app');
        callback(isAllowed ? null : new Error('Origin not allowed by CORS'), isAllowed);
        return;
      }
      callback(null, true);
    },
    credentials: true,
    exposedHeaders: [
      'X-JD-File-Name',
      'X-JD-Mime-Type',
      'X-JD-File-Size',
      'Content-Disposition',
      'X-Candidate-File-Name',
      'X-CV-Fallback',
    ],
  })
);
app.use(
  express.json({
    limit: '4mb',
    verify: (req: any, _res, buf) => {
      req.rawBody = buf;
    },
  })
);
app.use(
  express.urlencoded({
    extended: true,
    limit: '4mb',
    verify: (req: any, _res, buf) => {
      req.rawBody = buf;
    },
  })
);

// Routes
app.get('/', (_req: Request, res: Response) => {
  res.json({
    status: 'ok',
    service: 'TaskNera ATS Backend API',
    version: '1.0.0',
    health: '/api/health',
    timestamp: new Date().toISOString(),
  });
});

app.get('/api/health', (_req: Request, res: Response) => {
  res.json({
    status: 'ok',
    message: 'Backend server is running successfully v1.0.1',
    timestamp: new Date().toISOString(),
  });
});

import { protect } from './middleware/authMiddleware';
import {
  getCandidateEvaluation,
  getAllEvaluations,
  updateEvaluationDecisionController,
  deleteEvaluationController,
  verifyEvaluationScoreController,
  recruiterOverrideController,
} from './controllers/evaluationController';

// Authentication, User, Job, Candidate, Evaluation, Public Application & Super Admin Routes
app.use('/api/auth', authRoutes);
app.use('/api/users', userRoutes);
app.use('/api/jobs', jobRoutes);
app.use('/jobs', jobRoutes);
app.use('/api/candidates', candidateRoutes);
app.use('/candidates', candidateRoutes);
app.use('/api/applications', applicationRoutes);
app.use('/applications', applicationRoutes);
app.use('/api/super-admin', superAdminRoutes);
app.use('/super-admin', superAdminRoutes);
app.use('/api/public', publicRoutes);
app.use('/api/public/client-shares', publicClientShareRoutes);
app.use('/public/client-shares', publicClientShareRoutes);
app.use('/api/jobs', clientShareRoutes);
app.use('/jobs', clientShareRoutes);
app.use('/api/dashboard', dashboardRoutes);
app.use('/api/client-portals', clientPortalRoutes);
app.use('/client-portals', clientPortalRoutes);
app.use('/api/clients', clientRoutes);
app.use('/clients', clientRoutes);
app.use('/api/tasks', taskRoutes);
app.use('/tasks', taskRoutes);
app.use('/api/offers', offerRoutes);
app.use('/offers', offerRoutes);
app.use('/api/audit', auditRoutes);
app.use('/audit', auditRoutes);
app.use('/api/migration', migrationRoutes);
app.use('/migration', migrationRoutes);
app.use('/api', workspaceRoutes);

// Evaluation Endpoints (Secured by database-level ownership)
app.get('/api/evaluations', protect, getAllEvaluations);
app.get('/api/evaluations/:id', protect, getCandidateEvaluation);
app.post('/api/evaluations/verify-score', protect, verifyEvaluationScoreController);
app.post('/api/evaluations/:id/verify-score', protect, verifyEvaluationScoreController);
app.post('/api/evaluations/recruiter-override', protect, recruiterOverrideController);
app.post('/api/evaluations/:id/recruiter-override', protect, recruiterOverrideController);
app.post('/api/evaluations/:id/decision', protect, updateEvaluationDecisionController);
app.patch('/api/evaluations/:id/decision', protect, updateEvaluationDecisionController);
app.delete('/api/evaluations/:id', protect, deleteEvaluationController);

app.use(globalErrorHandler);

import { ensureDefaultAdmin } from './controllers/authController';
import { bulkQueue } from './services/bulkQueueService';
import { bulkUploadService } from './services/bulkUploadService';

if (!process.env.VERCEL && require.main === module) {
  process.on('unhandledRejection', (reason) => {
    console.error('[Process UnhandledRejection]:', reason);
  });
  app.listen(PORT, () => {
    console.log(`[Backend] Server listening on http://localhost:${PORT}`);
    ensureDefaultAdmin();
    bulkUploadService;
    bulkQueue.start();
  });
}

export default app;
