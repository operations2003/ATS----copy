import { Router } from 'express';
import { protect } from '../middleware/authMiddleware';
import { requirePermission } from '../services/rbacService';
import {
  exportMisReportController,
  getDashboardAnalyticsController,
  getDashboardSummaryController,
} from '../controllers/dashboardController';

const router = Router();

// Fast aggregate summary endpoint for Executive Dashboard
router.get('/summary', protect, getDashboardSummaryController);
router.get('/stats', protect, getDashboardSummaryController);
router.get('/analytics', protect, requirePermission('REPORTS.VIEW'), getDashboardAnalyticsController);
router.get('/mis/export', protect, requirePermission('REPORTS.EXPORT_MIS'), exportMisReportController);

export default router;

