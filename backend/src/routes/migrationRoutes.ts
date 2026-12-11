import { Router } from 'express';
import multer from 'multer';
import { protect } from '../middleware/authMiddleware';
import {
  controlledCutoverController,
  downloadMigrationBackupController,
  downloadMigrationTemplateController,
  executeMigrationImportController,
  exportMigrationReportCsvController,
  getMigrationBatchDetailController,
  getMigrationFieldsController,
  listMigrationBatchesController,
  previewMigrationBatchController,
  reconcileMigrationBatchController,
  resolveDuplicatesController,
  rollbackMigrationBatchController,
  runMigrationUatController,
  uploadMigrationFileController,
  validateMigrationBatchController,
} from '../controllers/migrationController';

const ALLOWED_SPREADSHEET_EXT = new Set(['csv', 'xlsx', 'xls']);

const spreadsheetUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 15 * 1024 * 1024, // 15MB max Google Sheets export
  },
  fileFilter: (_req, file, cb) => {
    const ext = String(file.originalname || '').split('.').pop()?.toLowerCase() || '';
    if (!ALLOWED_SPREADSHEET_EXT.has(ext)) {
      cb(new Error('Invalid spreadsheet file type. Please upload .csv, .xlsx, or .xls.'));
      return;
    }
    cb(null, true);
  },
});

const router = Router();

router.get('/fields', protect, getMigrationFieldsController);
router.get('/template', protect, downloadMigrationTemplateController);
router.get('/batches', protect, listMigrationBatchesController);
router.post('/upload', protect, spreadsheetUpload.single('file'), uploadMigrationFileController);
router.get('/:id', protect, getMigrationBatchDetailController);
router.post('/:id/preview', protect, previewMigrationBatchController);
router.post('/:id/validate', protect, validateMigrationBatchController);
router.post('/:id/resolve-duplicates', protect, resolveDuplicatesController);
router.post('/:id/import', protect, executeMigrationImportController);
router.post('/:id/reconcile', protect, reconcileMigrationBatchController);
router.post('/:id/run-uat', protect, runMigrationUatController);
router.get('/:id/backup', protect, downloadMigrationBackupController);
router.get('/:id/report/export', protect, exportMigrationReportCsvController);
router.post('/:id/rollback', protect, rollbackMigrationBatchController);
router.patch('/:id/cutover', protect, controlledCutoverController);

export default router;
