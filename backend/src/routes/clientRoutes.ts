import { Router } from 'express';
import { protect } from '../middleware/authMiddleware';
import {
  listClientsController,
  createClientController,
  getClientDetailsController,
  updateClientController,
  submitCandidateToClientController,
  recordClientFeedbackController,
} from '../controllers/clientManagementController';

const router = Router();

router.get('/', protect, listClientsController);
router.post('/', protect, createClientController);
router.get('/:id', protect, getClientDetailsController);
router.put('/:id', protect, updateClientController);
router.patch('/:id', protect, updateClientController);
router.post('/:id/submissions', protect, submitCandidateToClientController);
router.post('/:id/feedback', protect, recordClientFeedbackController);

export default router;
