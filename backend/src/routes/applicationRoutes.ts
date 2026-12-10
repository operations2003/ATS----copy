import { Router } from 'express';
import { protect } from '../middleware/authMiddleware';
import {
  createApplication,
  evaluateApplication,
  getApplicationById,
  listApplications,
  updateApplication,
} from '../controllers/applicationController';

const router = Router();

router.get('/', protect, listApplications);
router.post('/', protect, createApplication);
router.get('/:id', protect, getApplicationById);
router.post('/:id/evaluate', protect, evaluateApplication);
router.patch('/:id', protect, updateApplication);
router.put('/:id', protect, updateApplication);

export default router;
