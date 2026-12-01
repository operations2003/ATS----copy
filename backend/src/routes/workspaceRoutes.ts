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

const router = Router();

router.get('/pipeline/candidates', protect, getPipelineCandidatesController);
router.post('/pipeline/stage', protect, savePipelineStageController);

router.get('/interviews', protect, getInterviewsController);
router.post('/interviews', protect, saveInterviewController);
router.patch('/interviews/:id', protect, updateInterviewStatusController);
router.post('/interviews/:id/feedback', protect, saveInterviewFeedbackController);

router.get('/reports/summary', protect, getReportsSummaryController);

export default router;
