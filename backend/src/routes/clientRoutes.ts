import { Router } from 'express';
import { protect } from '../middleware/authMiddleware';
import { requirePermission } from '../services/rbacService';
import {
  listClientsController,
  createClientController,
  deleteClientController,
  getClientDetailsController,
  updateClientController,
  submitCandidateToClientController,
  recordClientFeedbackController,
} from '../controllers/clientManagementController';

const router = Router();

router.get('/', protect, requirePermission('CLIENTS.READ'), listClientsController);
router.post('/', protect, requirePermission('CLIENTS.CREATE'), createClientController);
router.get('/:id', protect, requirePermission('CLIENTS.READ'), getClientDetailsController);
router.put('/:id', protect, requirePermission('CLIENTS.EDIT'), updateClientController);
router.patch('/:id', protect, requirePermission('CLIENTS.EDIT'), updateClientController);
router.delete('/:id', protect, requirePermission('CLIENTS.DELETE'), deleteClientController);
router.post('/:id/submissions', protect, submitCandidateToClientController);
router.post('/:id/feedback', protect, recordClientFeedbackController);

export default router;
