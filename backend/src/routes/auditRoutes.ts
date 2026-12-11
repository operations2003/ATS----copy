import { Router } from 'express';
import { protect } from '../middleware/authMiddleware';
import { requirePermission } from '../services/rbacService';
import {
  getMyPermissionsController,
  getUnifiedAuditLogsController,
  listRoleDefinitionsController,
  listSoftDeletedRecordsController,
  restoreSoftDeletedRecordController,
  updateRoleDefinitionController,
} from '../controllers/auditRbacController';

const router = Router();

router.get('/my-permissions', protect, getMyPermissionsController);
router.get('/roles', protect, listRoleDefinitionsController);
router.put('/roles/:roleCode', protect, requirePermission('ADMIN.MANAGE_ROLES'), updateRoleDefinitionController);
router.get('/logs', protect, requirePermission('AUDIT.VIEW'), getUnifiedAuditLogsController);
router.get('/deleted', protect, requirePermission('AUDIT.RESTORE_DELETED'), listSoftDeletedRecordsController);
router.post('/restore', protect, requirePermission('AUDIT.RESTORE_DELETED'), restoreSoftDeletedRecordController);

export default router;
