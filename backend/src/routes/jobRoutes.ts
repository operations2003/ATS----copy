import {
  createBulkBatch,
  uploadFilesToBatch,
  getBatchStatus,
  retryBatchItem,
  retryAllFailedInBatch
} from '../controllers/bulkUploadController';

import { Router } from 'express';
import { createDocumentUpload } from '../middleware/securityMiddleware';
import {
  createJob,
  getAllJobs,
  getJobById,
  updateJob,
  deleteJob,
  parseJobDescriptionController,
  getAvailableJobsForEvaluation,
  normalizeJobWithAiController,
  uploadJobDocumentController,
  getJobDocumentController,
  listClientsForJobsController,
  patchJobStatusController,
  duplicateJobController,
  getJobRecruitersController,
  assignJobRecruitersController
} from '../controllers/jobController';
import { protect, optionalProtect, authorize, checkJdUploadPermission } from '../middleware/authMiddleware';
import { requirePermission } from '../services/rbacService';

const upload = createDocumentUpload({ maxFileSizeMb: 25, maxFiles: 50 });

const router = Router();

// Document parsing route (stateless document text extraction & analysis)
router.post('/parse', protect, checkJdUploadPermission, upload.single('file'), parseJobDescriptionController);

import {
  getRequirements,
  createRequirement,
  updateRequirement,
  deleteRequirement,
  confirmRequirements
} from '../controllers/requirementController';

import {
  uploadCandidateCVs,
  getCandidatesForJob,
  getCandidateById,
  retryCandidateParsing,
  deleteCandidate,
  updateCandidateDecision,
  downloadCandidateCv
} from '../controllers/candidateController';

// Available Jobs & Clients Lookup (must stay BEFORE /:id)
router.get('/available-for-evaluation', protect, getAvailableJobsForEvaluation);
router.get('/clients-list', protect, listClientsForJobsController);

import {
  getOrCreateJobPublicLink,
  getJobPublicLink,
  toggleJobPublicLink,
} from '../controllers/publicCandidateController';

import {
  getJobHiringRealityController,
  simulateJobHiringRealityController
} from '../controllers/hiringRealityController';

// Hiring Reality Engine Routes (Phase 2)
router.post('/hiring-reality/simulate', protect, simulateJobHiringRealityController);
router.get('/:id/hiring-reality', protect, getJobHiringRealityController);

// Database routes
router.post('/', protect, requirePermission('JOBS.CREATE'), checkJdUploadPermission, createJob);
router.get('/', protect, requirePermission('JOBS.READ'), getAllJobs);
router.get('/:id', protect, requirePermission('JOBS.READ'), getJobById);
router.post('/:id/public-link', protect, requirePermission('JOBS.EDIT'), getOrCreateJobPublicLink);
router.get('/:id/public-link', protect, requirePermission('JOBS.READ'), getJobPublicLink);
router.patch('/:id/public-link', protect, requirePermission('JOBS.EDIT'), toggleJobPublicLink);
router.post('/:id/normalize-ai', protect, requirePermission('JOBS.EDIT'), normalizeJobWithAiController);
router.post('/:id/document', protect, requirePermission('JOBS.EDIT'), checkJdUploadPermission, upload.single('file'), uploadJobDocumentController);
router.get('/:id/document', protect, requirePermission('JOBS.READ'), getJobDocumentController);
router.put('/:id', protect, requirePermission('JOBS.EDIT'), updateJob);
router.patch('/:id/status', protect, requirePermission('JOBS.EDIT'), patchJobStatusController);
router.post('/:id/duplicate', protect, requirePermission('JOBS.CREATE'), duplicateJobController);
router.get('/:id/recruiters', protect, requirePermission('JOBS.READ'), getJobRecruitersController);
router.put('/:id/recruiters', protect, requirePermission('JOBS.ASSIGN_RECRUITERS'), assignJobRecruitersController);
router.delete('/:id', protect, requirePermission('JOBS.DELETE'), deleteJob);

// Requirement CRUD & Confirmation API Routes
router.get('/:jobId/requirements', protect, getRequirements);
router.post('/:jobId/requirements', protect, createRequirement);
router.put('/:jobId/requirements/:requirementId', protect, updateRequirement);
router.delete('/:jobId/requirements/:requirementId', protect, deleteRequirement);
router.post('/:jobId/requirements/confirm', protect, confirmRequirements);

import {
  getCandidateEvaluation,
  evaluateCandidateController,
  getRecommendedCandidatesForJobController,
} from '../controllers/evaluationController';
import { getCandidateDecisionIntelligenceController } from '../controllers/decisionIntelligenceController';

import {
  getCandidateSummaryController,
  generateCandidateSummaryController,
  downloadCandidateSummaryPdfController,
  downloadCandidateSummaryDocxController
} from '../controllers/candidateSummaryController';

// Candidate CV Upload, Extraction & Status Routes
router.post('/:jobId/candidates/upload', protect, requirePermission('CANDIDATES.CREATE'), upload.any(), uploadCandidateCVs);
// ── Durable Bulk CV Upload & Background Processing Routes ───────────────────
router.post('/:jobId/candidates/batch', protect, requirePermission('CANDIDATES.CREATE'), createBulkBatch);
router.post('/:jobId/candidates/batch/:batchId/upload', protect, requirePermission('CANDIDATES.CREATE'), upload.any(), uploadFilesToBatch);
router.get('/:jobId/candidates/batch/:batchId', protect, requirePermission('CANDIDATES.READ'), getBatchStatus);
router.post('/:jobId/candidates/batch/:batchId/items/:itemId/retry', protect, requirePermission('CANDIDATES.CREATE'), retryBatchItem);
router.post('/:jobId/candidates/batch/:batchId/retry-failed', protect, requirePermission('CANDIDATES.CREATE'), retryAllFailedInBatch);

router.get('/:jobId/recommended-candidates', protect, requirePermission('CANDIDATES.READ'), getRecommendedCandidatesForJobController);
router.get('/:jobId/candidates', protect, requirePermission('CANDIDATES.READ'), getCandidatesForJob);
router.get('/:jobId/candidates/:candidateId/cv', protect, requirePermission('CANDIDATES.DOWNLOAD_CV'), downloadCandidateCv);
router.get('/:jobId/candidates/:candidateId', protect, requirePermission('CANDIDATES.READ'), getCandidateById);
router.patch('/:jobId/candidates/:candidateId/decision', protect, requirePermission('CANDIDATES.EDIT'), updateCandidateDecision);
router.get('/:jobId/candidates/:candidateId/evaluation', protect, requirePermission('CANDIDATES.READ'), getCandidateEvaluation);
router.get('/:jobId/candidates/:candidateId/decision-intelligence', protect, requirePermission('CANDIDATES.READ'), getCandidateDecisionIntelligenceController);

// Candidate Executive Summary & Downloadable Reports (Job-specific)
router.get('/:jobId/candidates/:candidateId/summary', protect, requirePermission('CANDIDATES.READ'), getCandidateSummaryController);
router.post('/:jobId/candidates/:candidateId/summary', protect, requirePermission('CANDIDATES.EDIT'), generateCandidateSummaryController);
router.get('/:jobId/candidates/:candidateId/summary/pdf', protect, requirePermission('CANDIDATES.EXPORT'), downloadCandidateSummaryPdfController);
router.get('/:jobId/candidates/:candidateId/summary/docx', protect, requirePermission('CANDIDATES.EXPORT'), downloadCandidateSummaryDocxController);

router.post('/:jobId/candidates/:candidateId/evaluate', protect, requirePermission('CANDIDATES.EDIT'), evaluateCandidateController);
router.post('/:jobId/candidates/:candidateId/retry', protect, requirePermission('CANDIDATES.CREATE'), retryCandidateParsing);
router.delete('/:jobId/candidates/:candidateId', protect, requirePermission('CANDIDATES.DELETE'), deleteCandidate);

export default router;
