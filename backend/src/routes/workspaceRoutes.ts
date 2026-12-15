import { Router } from 'express';
import { protect } from '../middleware/authMiddleware';
import { requirePermission } from '../services/rbacService';
import {
  getPipelineCandidatesController,
  savePipelineStageController,
  getInterviewsController,
  saveInterviewController,
  updateInterviewStatusController,
  saveInterviewFeedbackController,
  getReportsSummaryController,
} from '../controllers/workspacePersistenceController';
import {
  getPipelineApplicationsController,
  transitionPipelineStageController,
  bulkPipelineStageController,
  getApplicationTimelineController,
} from '../controllers/pipelineController';
import {
  exportMisReportController,
  getDashboardAnalyticsController,
} from '../controllers/dashboardController';

const router = Router();

router.get('/pipeline/candidates', protect, requirePermission('PIPELINE.READ'), getPipelineCandidatesController);
router.post('/pipeline/stage', protect, requirePermission('PIPELINE.MOVE_EARLY_STAGE'), savePipelineStageController);
router.post('/pipeline/outcome', protect, requirePermission('PIPELINE.MOVE_EARLY_STAGE'), saveInterviewFeedbackController);

// Application-centric 11-stage HireIQ Pipeline routes
router.get('/pipeline/applications', protect, requirePermission('PIPELINE.READ'), getPipelineApplicationsController);
router.post('/pipeline/applications/:id/stage', protect, transitionPipelineStageController);
router.patch('/pipeline/applications/:id/stage', protect, transitionPipelineStageController);
router.post('/pipeline/bulk-stage', protect, requirePermission('PIPELINE.BULK_ACTION'), bulkPipelineStageController);
router.get('/pipeline/applications/:id/timeline', protect, requirePermission('PIPELINE.READ'), getApplicationTimelineController);

router.get('/interviews', protect, getInterviewsController);
router.post('/interviews', protect, saveInterviewController);
router.patch('/interviews/:id', protect, updateInterviewStatusController);
router.post('/interviews/:id/feedback', protect, saveInterviewFeedbackController);

router.get('/reports/summary', protect, requirePermission('REPORTS.VIEW'), getReportsSummaryController);
router.get('/reports/analytics', protect, requirePermission('REPORTS.VIEW'), getDashboardAnalyticsController);
router.get('/reports/mis/export', protect, requirePermission('REPORTS.EXPORT_MIS'), exportMisReportController);

export default router;
