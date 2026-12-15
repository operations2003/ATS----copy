import {
  createBulkBatch,
  uploadFilesToBatch,
  getBatchStatus,
  retryBatchItem,
  retryAllFailedInBatch
} from '../controllers/bulkUploadController';

import { Router } from 'express';
import multer from 'multer';
import path from 'path';
import { createDocumentUpload } from '../middleware/securityMiddleware';
import {
  getAllCandidates,
  getCandidateById,
  deleteCandidate,
  uploadCandidateCVs,
  updateCandidateDecision,
  previewDuplicateCandidates,
  cleanupDuplicateCandidates,
  mergeDuplicateCandidateGroup,
  downloadCandidateCv,
  uploadCandidateOriginalCv,
} from '../controllers/candidateController';
import {
  createCandidateManually,
  getCandidateProfileFull,
  updateCandidateProfile,
  uploadCandidateDocument,
  downloadCandidateDocument,
  deleteCandidateDocument,
  createCandidateNote,
  updateCandidateNote,
  deleteCandidateNote,
  downloadCandidateImportTemplate,
  importCandidatesFromExcel,
} from '../controllers/candidateDatabaseController';
import {
  matchCandidateWithJobController,
  getCandidateEvaluationHistoryController,
  getAvailableJobsForCandidateController,
  getRecommendedJobsForCandidateController,
  attachCandidateToJobController,
  evaluateCandidateJobController
} from '../controllers/evaluationController';
import { getCandidateDecisionIntelligenceController } from '../controllers/decisionIntelligenceController';
import {
  saveCandidateSubmissionDetails,
  getAllCandidateSubmissionDetails,
  getCandidateSubmissionDetailById,
  deleteCandidateSubmissionDetail,
  uploadCandidateDetailFiles,
  getCandidateDetailFile,
  deleteCandidateDetailFile,
} from '../controllers/candidateDetailsController';

import { protect, optionalProtect } from '../middleware/authMiddleware';
import { requirePermission } from '../services/rbacService';
import { exportCandidatesCsvController } from '../controllers/auditRbacController';

const upload = createDocumentUpload({ maxFileSizeMb: 25, maxFiles: 50 });
const ALLOWED_DETAIL_FILE_EXTS = new Set(['.pdf', '.doc', '.docx', '.txt', '.png', '.jpg', '.jpeg', '.webp']);
const detailFileUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 10 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (!ALLOWED_DETAIL_FILE_EXTS.has(ext)) {
      cb(new Error(`Unsupported file type "${ext || 'unknown'}". Allowed: PDF, DOC, DOCX, TXT, PNG, JPG, WEBP`));
      return;
    }
    cb(null, true);
  },
});

const ALLOWED_EXCEL_EXTS = new Set(['.xlsx', '.xls', '.csv']);
const excelUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (!ALLOWED_EXCEL_EXTS.has(ext)) {
      cb(new Error(`Unsupported spreadsheet type "${ext || 'unknown'}". Allowed: .xlsx, .xls, .csv`));
      return;
    }
    cb(null, true);
  },
});

const router = Router();

// Retrieve all candidates in central candidate pool (scoped to organization + RBAC)
router.get('/export', protect, requirePermission('CANDIDATES.EXPORT'), exportCandidatesCsvController);
router.get('/import-excel/template', protect, downloadCandidateImportTemplate);
router.post('/import-excel', protect, requirePermission('CANDIDATES.CREATE'), excelUpload.single('file'), importCandidatesFromExcel);
router.get('/', protect, requirePermission('CANDIDATES.READ'), getAllCandidates);
router.post('/', protect, requirePermission('CANDIDATES.CREATE'), createCandidateManually);

// Safe duplicate candidate detection preview & cleanup (identity-verified, never name-only)
router.get('/duplicates/preview', protect, previewDuplicateCandidates);
router.post('/duplicates/cleanup', protect, cleanupDuplicateCandidates);
router.post('/duplicates/merge', protect, mergeDuplicateCandidateGroup);

// Candidate Submission Details (15-field form + attached files)
router.get('/submission-details', protect, getAllCandidateSubmissionDetails);
router.post('/submission-details', protect, saveCandidateSubmissionDetails);
router.post('/submission-details/:detailId/files', protect, detailFileUpload.any(), uploadCandidateDetailFiles);
router.get('/submission-details/:detailId/files/:fileId', protect, getCandidateDetailFile);
router.delete('/submission-details/:detailId/files/:fileId', protect, deleteCandidateDetailFile);
router.delete('/submission-details/:id', protect, deleteCandidateSubmissionDetail);
router.get('/:candidateId/submission-details', protect, getCandidateSubmissionDetailById);
router.post('/:candidateId/submission-details', protect, saveCandidateSubmissionDetails);

// Bulk upload CVs directly to candidate pool
router.post('/upload', protect, requirePermission('CANDIDATES.CREATE'), upload.any(), uploadCandidateCVs);
// ── Durable Bulk CV Upload & Background Processing Routes (Talent Pool) ───────
router.post('/batch', protect, requirePermission('CANDIDATES.CREATE'), createBulkBatch);
router.post('/batch/:batchId/upload', protect, requirePermission('CANDIDATES.CREATE'), upload.any(), uploadFilesToBatch);
router.get('/batch/:batchId', protect, getBatchStatus);
router.post('/batch/:batchId/items/:itemId/retry', protect, retryBatchItem);
router.post('/batch/:batchId/retry-failed', protect, retryAllFailedInBatch);


// Available jobs in organization for matching against a candidate (filtered by permissions)
router.get('/:candidateId/available-jobs', protect, getAvailableJobsForCandidateController);
router.get('/:candidateId/recommended-jobs', protect, requirePermission('CANDIDATES.READ'), getRecommendedJobsForCandidateController);

// Attach candidate to a job (create/reuse CandidateJob)
router.post('/:candidateId/jobs', protect, attachCandidateToJobController);

// Evaluate candidate against a specific job
router.post('/:candidateId/jobs/:jobId/evaluate', protect, evaluateCandidateJobController);

// Match candidate from pool with a specific Job Description (Entry Point 2)
router.post('/:candidateId/match-with-job', protect, matchCandidateWithJobController);

// Candidate evaluation history across multiple jobs
router.get('/:candidateId/evaluations', protect, getCandidateEvaluationHistoryController);

// HireIQ Decision Intelligence explanatory layer
router.get('/:candidateId/decision-intelligence', protect, getCandidateDecisionIntelligenceController);

import {
  getCandidateSummaryController,
  generateCandidateSummaryController,
  downloadCandidateSummaryPdfController,
  downloadCandidateSummaryDocxController
} from '../controllers/candidateSummaryController';

// Candidate Executive Summary & Downloadable PDF / DOCX Reports
router.get('/:candidateId/summary', protect, getCandidateSummaryController);
router.post('/:candidateId/summary', protect, generateCandidateSummaryController);
router.get('/:candidateId/summary/pdf', protect, downloadCandidateSummaryPdfController);
router.post('/:candidateId/summary/pdf', protect, downloadCandidateSummaryPdfController);
router.get('/:candidateId/summary/docx', protect, downloadCandidateSummaryDocxController);
router.post('/:candidateId/summary/docx', protect, downloadCandidateSummaryDocxController);

// Single candidate profile, edit, documents, recruiter notes, CV upload/download & delete
router.get('/:candidateId/profile', protect, requirePermission('CANDIDATES.READ'), getCandidateProfileFull);
router.post('/:candidateId/documents', protect, requirePermission('CANDIDATES.EDIT'), detailFileUpload.any(), uploadCandidateDocument);
router.get('/:candidateId/documents/:docId', protect, requirePermission('CANDIDATES.READ'), downloadCandidateDocument);
router.delete('/:candidateId/documents/:docId', protect, requirePermission('CANDIDATES.DELETE'), deleteCandidateDocument);
router.post('/:candidateId/notes', protect, requirePermission('CANDIDATES.EDIT'), createCandidateNote);
router.patch('/:candidateId/notes/:noteId', protect, requirePermission('CANDIDATES.EDIT'), updateCandidateNote);
router.delete('/:candidateId/notes/:noteId', protect, requirePermission('CANDIDATES.DELETE'), deleteCandidateNote);
router.get('/:candidateId/cv', protect, requirePermission('CANDIDATES.DOWNLOAD_CV'), downloadCandidateCv);
router.post('/:candidateId/cv', protect, requirePermission('CANDIDATES.EDIT'), detailFileUpload.single('file'), uploadCandidateOriginalCv);
router.get('/:candidateId', protect, requirePermission('CANDIDATES.READ'), getCandidateById);
router.patch('/:candidateId', protect, requirePermission('CANDIDATES.EDIT'), updateCandidateProfile);
router.put('/:candidateId', protect, requirePermission('CANDIDATES.EDIT'), updateCandidateProfile);
router.patch('/:candidateId/decision', protect, requirePermission('CANDIDATES.EDIT'), updateCandidateDecision);
router.delete('/:candidateId', protect, requirePermission('CANDIDATES.DELETE'), deleteCandidate);

export default router;
