import { Router } from 'express';
import { protect } from '../middleware/authMiddleware';
import { requirePermission } from '../services/rbacService';
import {
  createApplication,
  deleteApplicationController,
  evaluateApplication,
  getApplicationById,
  listApplications,
  updateApplication,
  upsertApplicationOfferController,
} from '../controllers/applicationController';

const router = Router();

router.get('/', protect, requirePermission('APPLICATIONS.READ'), listApplications);
router.post('/', protect, requirePermission('APPLICATIONS.CREATE'), createApplication);
router.get('/:id', protect, requirePermission('APPLICATIONS.READ'), getApplicationById);
router.post('/:id/evaluate', protect, requirePermission('APPLICATIONS.EDIT'), evaluateApplication);
router.put('/:id/offer', protect, requirePermission('OFFERS.CREATE'), upsertApplicationOfferController);
router.patch('/:id/offer', protect, requirePermission('OFFERS.EDIT'), upsertApplicationOfferController);
router.post('/:id/offer', protect, requirePermission('OFFERS.CREATE'), upsertApplicationOfferController);
router.patch('/:id', protect, requirePermission('APPLICATIONS.EDIT'), updateApplication);
router.put('/:id', protect, requirePermission('APPLICATIONS.EDIT'), updateApplication);
router.delete('/:id', protect, requirePermission('APPLICATIONS.DELETE'), deleteApplicationController);

export default router;
