import { Router } from 'express';
import { protect } from '../middleware/authMiddleware';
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

const router = Router();

router.get('/pipeline/candidates', protect, getPipelineCandidatesController);
router.post('/pipeline/stage', protect, savePipelineStageController);

// Application-centric 11-stage HireIQ Pipeline routes
router.get('/pipeline/applications', protect, getPipelineApplicationsController);
router.post('/pipeline/applications/:id/stage', protect, transitionPipelineStageController);
router.patch('/pipeline/applications/:id/stage', protect, transitionPipelineStageController);
router.post('/pipeline/bulk-stage', protect, bulkPipelineStageController);
router.get('/pipeline/applications/:id/timeline', protect, getApplicationTimelineController);

router.get('/interviews', protect, getInterviewsController);
router.post('/interviews', protect, saveInterviewController);
router.patch('/interviews/:id', protect, updateInterviewStatusController);
router.post('/interviews/:id/feedback', protect, saveInterviewFeedbackController);

router.get('/reports/summary', protect, getReportsSummaryController);

export default router;
