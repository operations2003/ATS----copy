import { Router } from 'express';
import { protect } from '../middleware/authMiddleware';
import { requirePermission } from '../services/rbacService';
import {
  createOrUpdateOfferController,
  deleteOfferController,
  getOfferByIdController,
  getOfferLookupsController,
  listOffersController,
  updateOfferByIdController,
} from '../controllers/offerPlacementController';

const router = Router();

router.get('/', protect, requirePermission('OFFERS.READ'), listOffersController);
router.get('/lookups', protect, requirePermission('OFFERS.READ'), getOfferLookupsController);
router.get('/:id', protect, requirePermission('OFFERS.READ'), getOfferByIdController);
router.post('/', protect, requirePermission('OFFERS.CREATE'), createOrUpdateOfferController);
router.put('/:id', protect, requirePermission('OFFERS.EDIT'), updateOfferByIdController);
router.patch('/:id', protect, requirePermission('OFFERS.EDIT'), updateOfferByIdController);
router.delete('/:id', protect, requirePermission('OFFERS.DELETE'), deleteOfferController);

export default router;
