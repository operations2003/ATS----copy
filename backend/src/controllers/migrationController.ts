import { Request, Response } from 'express';
import * as XLSX from 'xlsx';
import prisma from '../config/prisma';
import { AuthRequest } from '../middleware/authMiddleware';
import { ACTIVE_RECORD_FILTER, resolveCanonicalRoleTier } from '../services/rbacService';
import { buildOrgFilter, isSameOrg, isSuperAdminUser, isUuid } from '../utils/orgUtils';
import { recordActivityLog } from '../services/activityHistoryService';
import {
  CANONICAL_MIGRATION_FIELDS,
  DuplicateResolutionAction,
  buildPreviewForBatch,
  executeMigrationImport,
  generateNextBatchCode,
  parseSpreadsheetBuffer,
  reconcileMigrationBatch,
  rollbackOrRestoreMigrationBatch,
  runCompletePostMigrationUat,
  suggestColumnMapping,
  validateBatchRows,
} from '../services/migrationService';

function assertMigrationRole(req: AuthRequest, res: Response): boolean {
  if (!req.user?.userId) {
    res.status(401).json({ error: 'Authentication required' });
    return false;
  }
  const tier = resolveCanonicalRoleTier(req.user.role, req.user.email);
  if (tier !== 'ADMIN' && tier !== 'MANAGER' && !isSuperAdminUser(req.user)) {
    res.status(403).json({
      error: `Forbidden: Your role (${tier}) does not have migration workbench permissions. Only Admin or Manager can run Google Sheets migrations.`,
      code: 'MIGRATION_ROLE_DENIED',
    });
    return false;
  }
  return true;
}

async function findAuthorizedBatch(req: AuthRequest, res: Response) {
  const id = String(req.params.id || '').trim();
  if (!id) {
    res.status(400).json({ error: 'Migration batch ID is required.' });
    return null;
  }
  const batch = await prisma.migrationBatch.findUnique({ where: { id } });
  if (!batch) {
    res.status(404).json({ error: 'Migration batch not found.' });
    return null;
  }
  const callerOrg = req.user?.organizationId || 'org-tasknera';
  if (!isSuperAdminUser(req.user) && !isSameOrg(batch.organizationId, callerOrg)) {
    res.status(403).json({ error: 'Access denied to this migration batch.' });
    return null;
  }
  return batch;
}

function summarizeBatch(batch: any) {
  const { rawRows: _omitted, backupSnapshot, ...rest } = batch;
  const meta: any = backupSnapshot && typeof backupSnapshot === 'object' ? backupSnapshot : {};
  return {
    ...rest,
    sourceName: meta.sourceName || batch.fileName,
    sheetNames: Array.isArray(meta.sheetNames) ? meta.sheetNames : batch.sheetName ? [batch.sheetName] : [],
    activeSheet: batch.sheetName || null,
    uploadedByEmail: batch.createdByEmail || null,
    cutoverApprovedAt: meta.cutoverApprovedAt || null,
  };
}

function csvEscape(v: any): string {
  const s = v === null || v === undefined ? '' : String(v);
  if (s.includes(',') || s.includes('"') || s.includes('\n')) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

/**
 * GET /api/migration/fields
 * Returns canonical HireIQ fields for column mapping UI.
 */
export const getMigrationFieldsController = async (req: AuthRequest, res: Response): Promise<void> => {
  if (!assertMigrationRole(req, res)) return;
  res.json({
    fields: CANONICAL_MIGRATION_FIELDS,
  });
};

/**
 * GET /api/migration/template?format=xlsx|csv
 * Generates and downloads a real Google Sheets migration template (.xlsx or .csv).
 */
export const downloadMigrationTemplateController = async (req: AuthRequest, res: Response): Promise<void> => {
  if (!assertMigrationRole(req, res)) return;
  const format = String(req.query.format || 'xlsx').toLowerCase() === 'csv' ? 'csv' : 'xlsx';

  const sampleHeaders = [
    'Candidate Name',
    'Email',
    'Phone',
    'Location',
    'Experience (Years)',
    'Skills',
    'Current CTC',
    'Expected CTC',
    'Notice Period',
    'Source',
    'Job Code',
    'Client Name',
    'Job Title',
    'Stage',
    'Recruiter',
    'Submitted Date',
    'Client Feedback',
    'Offered CTC',
    'Expected Joining Date',
    'Notes',
  ];

  const sampleRows = [
    [
      'Aarav Mehta',
      'aarav.mehta@example.com',
      '+91 98765-43210',
      'Bengaluru',
      '5',
      'Java, Spring Boot, Microservices, SQL',
      '14 LPA',
      '18 LPA',
      '30 Days',
      'Google Sheets Migration',
      'JOB-0001',
      'Acme Tech',
      'Backend Java Engineer',
      'Submitted to Client',
      'recruiter@tasknera.com',
      '2026-10-05',
      'Shortlisted for Technical Round',
      '',
      '',
      'Strong backend profile from legacy tracker',
    ],
    [
      'Neha Kapoor',
      'neha.kapoor@example.com',
      '9811122334',
      'Pune',
      '4',
      'React, TypeScript, Next.js, Tailwind',
      '11 LPA',
      '15 LPA',
      '15 Days',
      'Naukri',
      'JOB-0002',
      'Acme Tech',
      'Frontend React Developer',
      'Offered',
      'recruiter@tasknera.com',
      '2026-10-01',
      'Selected by panel',
      '14.5 LPA',
      '2026-11-01',
      'Offer shared via legacy sheet',
    ],
  ];

  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([sampleHeaders, ...sampleRows]);
  XLSX.utils.book_append_sheet(wb, ws, 'GoogleSheets_Candidates');

  if (format === 'csv') {
    const csv = XLSX.utils.sheet_to_csv(ws);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="HireIQ_Google_Sheets_Migration_Template.csv"');
    res.send(csv);
    return;
  }

  const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', 'attachment; filename="HireIQ_Google_Sheets_Migration_Template.xlsx"');
  res.send(buffer);
};

/**
 * GET /api/migration/batches
 * Lists historical migration batches (summaries without raw row payloads).
 */
export const listMigrationBatchesController = async (req: AuthRequest, res: Response): Promise<void> => {
  if (!assertMigrationRole(req, res)) return;
  try {
    const callerOrg = req.user?.organizationId || 'org-tasknera';
    const batches = await prisma.migrationBatch.findMany({
      where: { organizationId: buildOrgFilter(callerOrg) },
      orderBy: { createdAt: 'desc' },
      take: 30,
      select: {
        id: true,
        batchCode: true,
        organizationId: true,
        targetOrganizationId: true,
        environmentMode: true,
        parallelSheetsActive: true,
        fileName: true,
        fileType: true,
        sheetName: true,
        status: true,
        sourceRowCount: true,
        rawHeaders: true,
        columnMapping: true,
        validationReport: true,
        importSummary: true,
        reconciliationReport: true,
        uatResults: true,
        backupSnapshot: true,
        createdByEmail: true,
        createdAt: true,
        updatedAt: true,
      },
    });
    res.json({ batches: batches.map(summarizeBatch) });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Failed to fetch migration batches.' });
  }
};

/**
 * POST /api/migration/upload
 * Uploads CSV/XLSX/XLS Google Sheets export, parses headers/rows, suggests column mapping, and creates MigrationBatch.
 */
export const uploadMigrationFileController = async (req: AuthRequest, res: Response): Promise<void> => {
  if (!assertMigrationRole(req, res)) return;
  try {
    const file = (req as Request & { file?: Express.Multer.File }).file;
    if (!file || !file.buffer) {
      res.status(400).json({ error: 'Please upload a valid .csv, .xlsx, or .xls spreadsheet file.' });
      return;
    }

    const baseOrgId = req.user?.organizationId || 'org-tasknera';
    const requestedSheet = req.body?.sheetName ? String(req.body.sheetName) : undefined;
    const requestedEnv = String(req.body?.environmentMode || 'PARALLEL_TEST').toUpperCase();
    const environmentMode = requestedEnv === 'PRODUCTION' ? 'PRODUCTION' : 'PARALLEL_TEST';
    const sourceName = req.body?.sourceName
      ? String(req.body.sourceName).trim()
      : file.originalname.replace(/\.[^.]+$/, '');

    const parsed = parseSpreadsheetBuffer(file.buffer, file.originalname, requestedSheet);
    const columnMapping = suggestColumnMapping(parsed.headers);
    const previewRows = await buildPreviewForBatch(parsed.rows, columnMapping, 25);
    const batchCode = await generateNextBatchCode(baseOrgId);

    const availableJobs = await prisma.job.findMany({
      where: { organizationId: buildOrgFilter(baseOrgId), AND: [ACTIVE_RECORD_FILTER] },
      select: { id: true, jobCode: true, position: true, client: true, status: true },
      orderBy: { created_at: 'desc' },
      take: 100,
    });

    const batch = await prisma.migrationBatch.create({
      data: {
        batchCode,
        organizationId: baseOrgId,
        environmentMode,
        parallelSheetsActive: true,
        fileName: file.originalname,
        fileType: parsed.fileType,
        sheetName: parsed.activeSheet,
        status: 'UPLOADED',
        sourceRowCount: parsed.rows.length,
        rawHeaders: parsed.headers,
        rawRows: parsed.rows as any,
        columnMapping: columnMapping as any,
        backupSnapshot: { sourceName, sheetNames: parsed.sheetNames } as any,
        createdById: isUuid(req.user?.userId) ? req.user?.userId : null,
        createdByEmail: req.user?.email || null,
      },
    });

    await recordActivityLog({
      organizationId: baseOrgId,
      actorId: isUuid(req.user?.userId) ? req.user?.userId : null,
      actorEmail: req.user?.email || null,
      actorRole: req.user?.role || null,
      action: 'MIGRATION_BATCH_UPLOADED',
      entityType: 'MigrationBatch',
      entityId: batch.id,
      summary: `Uploaded Google Sheets export "${file.originalname}" (${parsed.rows.length} rows) as ${batchCode} [${environmentMode}]`,
      newValue: {
        batchCode,
        fileName: file.originalname,
        sourceRowCount: parsed.rows.length,
        environmentMode,
        parallelSheetsActive: true,
      },
    }).catch(() => null);

    res.status(201).json({
      batch: summarizeBatch(batch),
      previewRows,
      availableJobs,
      fields: CANONICAL_MIGRATION_FIELDS,
    });
  } catch (err: any) {
    res.status(400).json({ error: err?.message || 'Failed to parse uploaded spreadsheet.' });
  }
};

/**
 * GET /api/migration/:id
 * Returns full batch state + initial 25 preview rows + available jobs.
 */
export const getMigrationBatchDetailController = async (req: AuthRequest, res: Response): Promise<void> => {
  if (!assertMigrationRole(req, res)) return;
  try {
    const batch = await findAuthorizedBatch(req, res);
    if (!batch) return;

    const rawRows = Array.isArray(batch.rawRows) ? (batch.rawRows as Array<Record<string, string>>) : [];
    const columnMapping = (batch.columnMapping as Record<string, string>) || {};
    const previewRows = await buildPreviewForBatch(rawRows, columnMapping, 25);

    const availableJobs = await prisma.job.findMany({
      where: { organizationId: buildOrgFilter(batch.organizationId), AND: [ACTIVE_RECORD_FILTER] },
      select: { id: true, jobCode: true, position: true, client: true, status: true },
      orderBy: { created_at: 'desc' },
      take: 100,
    });

    res.json({
      batch: summarizeBatch(batch),
      previewRows,
      availableJobs,
      fields: CANONICAL_MIGRATION_FIELDS,
    });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Failed to fetch batch details.' });
  }
};

/**
 * POST /api/migration/:id/preview
 * Applies updated column mapping and returns normalized preview of first 25 rows.
 */
export const previewMigrationBatchController = async (req: AuthRequest, res: Response): Promise<void> => {
  if (!assertMigrationRole(req, res)) return;
  try {
    const batch = await findAuthorizedBatch(req, res);
    if (!batch) return;

    const columnMapping =
      req.body?.columnMapping && typeof req.body.columnMapping === 'object'
        ? (req.body.columnMapping as Record<string, string>)
        : ((batch.columnMapping as Record<string, string>) || {});

    const updated = await prisma.migrationBatch.update({
      where: { id: batch.id },
      data: {
        columnMapping: columnMapping as any,
        status: batch.status === 'UPLOADED' ? 'MAPPED' : batch.status,
      },
    });

    const rawRows = Array.isArray(updated.rawRows) ? (updated.rawRows as Array<Record<string, string>>) : [];
    const previewRows = await buildPreviewForBatch(rawRows, columnMapping, 25);

    res.json({
      batch: summarizeBatch(updated),
      previewRows,
    });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Failed to generate preview.' });
  }
};

/**
 * POST /api/migration/:id/validate
 * Normalizes emails/phones, detects intra-sheet & DB duplicates, validates Job relationships & row errors.
 */
export const validateMigrationBatchController = async (req: AuthRequest, res: Response): Promise<void> => {
  if (!assertMigrationRole(req, res)) return;
  try {
    const batch = await findAuthorizedBatch(req, res);
    if (!batch) return;

    const columnMapping =
      req.body?.columnMapping && typeof req.body.columnMapping === 'object'
        ? (req.body.columnMapping as Record<string, string>)
        : ((batch.columnMapping as Record<string, string>) || {});
    const createMissingJobs = Boolean(req.body?.createMissingJobs);

    const result = await validateBatchRows({
      batch,
      organizationId: batch.organizationId,
      columnMapping,
      createMissingJobs,
    });

    const mergedResolutions = {
      ...result.defaultResolutions,
      ...((batch.duplicateResolutions as Record<string, DuplicateResolutionAction>) || {}),
    };

    const validationReport = {
      ...result.validationReport,
      createMissingJobs,
    };

    const updated = await prisma.migrationBatch.update({
      where: { id: batch.id },
      data: {
        columnMapping: columnMapping as any,
        validationReport: validationReport as any,
        duplicateResolutions: mergedResolutions as any,
        status: 'VALIDATED',
      },
    });

    res.json({
      batch: summarizeBatch(updated),
    });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Validation failed.' });
  }
};

/**
 * POST /api/migration/:id/resolve-duplicates
 * Saves per-row duplicate resolution choices (SKIP, MERGE_FILL, CREATE_APPLICATION_ONLY).
 */
export const resolveDuplicatesController = async (req: AuthRequest, res: Response): Promise<void> => {
  if (!assertMigrationRole(req, res)) return;
  try {
    const batch = await findAuthorizedBatch(req, res);
    if (!batch) return;

    const incoming = req.body?.resolutions;
    if (!incoming || typeof incoming !== 'object') {
      res.status(400).json({ error: 'resolutions object is required.' });
      return;
    }

    const allowed = new Set<DuplicateResolutionAction>(['SKIP', 'MERGE_FILL', 'CREATE_APPLICATION_ONLY']);
    const cleaned: Record<string, DuplicateResolutionAction> = {
      ...((batch.duplicateResolutions as Record<string, DuplicateResolutionAction>) || {}),
    };

    for (const [k, v] of Object.entries(incoming)) {
      const action = String(v).toUpperCase() as DuplicateResolutionAction;
      if (allowed.has(action)) {
        cleaned[String(k)] = action;
      }
    }

    const updated = await prisma.migrationBatch.update({
      where: { id: batch.id },
      data: { duplicateResolutions: cleaned as any },
    });

    res.json({
      batch: summarizeBatch(updated),
    });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Failed to save duplicate resolutions.' });
  }
};

/**
 * POST /api/migration/:id/import
 * Executes controlled import (by default into isolated PARALLEL_TEST org) without deleting historical data.
 */
export const executeMigrationImportController = async (req: AuthRequest, res: Response): Promise<void> => {
  if (!assertMigrationRole(req, res)) return;
  try {
    const batch = await findAuthorizedBatch(req, res);
    if (!batch) return;

    const resolutions =
      req.body?.resolutions && typeof req.body.resolutions === 'object'
        ? (req.body.resolutions as Record<string, DuplicateResolutionAction>)
        : undefined;
    const createMissingJobs =
      req.body?.createMissingJobs !== undefined ? Boolean(req.body.createMissingJobs) : undefined;

    const updated = await executeMigrationImport({
      batch,
      caller: {
        userId: req.user!.userId,
        email: req.user?.email,
        role: req.user?.role,
        organizationId: req.user?.organizationId,
      },
      resolutions,
      createMissingJobs,
    });

    res.json({
      batch: summarizeBatch(updated),
    });
  } catch (err: any) {
    res.status(400).json({ error: err?.message || 'Migration import failed.' });
  }
};

/**
 * POST /api/migration/:id/reconcile
 * Verifies exact source-to-target row count reconciliation & zero orphan / zero duplicate canonical invariants.
 */
export const reconcileMigrationBatchController = async (req: AuthRequest, res: Response): Promise<void> => {
  if (!assertMigrationRole(req, res)) return;
  try {
    const batch = await findAuthorizedBatch(req, res);
    if (!batch) return;

    if (!batch.importSummary) {
      res.status(400).json({ error: 'Import must be executed before running reconciliation.' });
      return;
    }

    const updated = await reconcileMigrationBatch(batch);
    res.json({
      batch: summarizeBatch(updated),
    });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Reconciliation failed.' });
  }
};

/**
 * POST /api/migration/:id/run-uat
 * Executes the complete 13-point automated post-migration UAT suite against live DB.
 */
export const runMigrationUatController = async (req: AuthRequest, res: Response): Promise<void> => {
  if (!assertMigrationRole(req, res)) return;
  try {
    const batch = await findAuthorizedBatch(req, res);
    if (!batch) return;

    const updated = await runCompletePostMigrationUat(batch, {
      userId: req.user!.userId,
      email: req.user?.email,
      role: req.user?.role,
      organizationId: req.user?.organizationId,
    });

    res.json({
      batch: summarizeBatch(updated),
    });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Post-migration UAT run failed.' });
  }
};

/**
 * GET /api/migration/:id/backup
 * Downloads complete JSON backup snapshot (source spreadsheet data + reconciliation + UAT + rollback manifest).
 */
export const downloadMigrationBackupController = async (req: AuthRequest, res: Response): Promise<void> => {
  if (!assertMigrationRole(req, res)) return;
  try {
    const batch = await findAuthorizedBatch(req, res);
    if (!batch) return;

    const existingSnap: any = batch.backupSnapshot && typeof batch.backupSnapshot === 'object' ? batch.backupSnapshot : {};
    const payload = {
      exportedAt: new Date().toISOString(),
      batchCode: batch.batchCode,
      sourceName: existingSnap.sourceName || batch.fileName,
      fileName: batch.fileName,
      environmentMode: batch.environmentMode,
      parallelSheetsActive: batch.parallelSheetsActive,
      sourceRowCount: batch.sourceRowCount,
      rawHeaders: batch.rawHeaders,
      rawRows: batch.rawRows,
      columnMapping: batch.columnMapping,
      duplicateResolutions: batch.duplicateResolutions,
      importSummary: batch.importSummary,
      reconciliationReport: batch.reconciliationReport,
      uatResults: batch.uatResults,
      backupSnapshot: batch.backupSnapshot,
    };

    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${batch.batchCode}_backup_snapshot.json"`);
    res.send(JSON.stringify(payload, null, 2));
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Failed to generate backup download.' });
  }
};

/**
 * GET /api/migration/:id/report/export
 * Downloads per-row validation, duplicate, error & reconciliation report CSV.
 */
export const exportMigrationReportCsvController = async (req: AuthRequest, res: Response): Promise<void> => {
  if (!assertMigrationRole(req, res)) return;
  try {
    const batch = await findAuthorizedBatch(req, res);
    if (!batch) return;

    const valReport: any = batch.validationReport || {};
    const rows: any[] = Array.isArray(valReport.rows) ? valReport.rows : [];
    const resolutions: Record<string, string> = (batch.duplicateResolutions as Record<string, string>) || {};

    const headers = [
      'RowNumber',
      'Name',
      'NormalizedEmail',
      'NormalizedPhone',
      'JobCode',
      'ClientName',
      'JobTitle',
      'MatchedJobId',
      'Stage',
      'DuplicateType',
      'DuplicateResolution',
      'Status',
      'Errors',
      'Warnings',
    ];

    const lines = [headers.join(',')];
    for (const r of rows) {
      const m = r.mapped || {};
      const rowKey = String(r.rowIndex ?? r.rowNumber ?? '');
      lines.push(
        [
          rowKey,
          m.name || '',
          m.normalizedEmail || '',
          m.normalizedPhone || '',
          m.jobCode || '',
          m.clientName || '',
          m.jobTitle || '',
          r.matchedJob?.id || '',
          m.normalizedStage || '',
          r.duplicateType || 'NONE',
          resolutions[rowKey] || 'N/A',
          r.status || '',
          Array.isArray(r.errors) ? r.errors.join(' | ') : '',
          Array.isArray(r.warnings) ? r.warnings.join(' | ') : '',
        ]
          .map(csvEscape)
          .join(',')
      );
    }

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${batch.batchCode}_reconciliation_report.csv"`);
    res.send(lines.join('\n'));
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Failed to export CSV report.' });
  }
};

/**
 * POST /api/migration/:id/rollback
 * Soft-rolls back only entities created by this migration batch (historical data & raw sheet preserved).
 */
export const rollbackMigrationBatchController = async (req: AuthRequest, res: Response): Promise<void> => {
  if (!assertMigrationRole(req, res)) return;
  try {
    const batch = await findAuthorizedBatch(req, res);
    if (!batch) return;

    const updated = await rollbackOrRestoreMigrationBatch(batch, {
      userId: req.user!.userId,
      email: req.user?.email,
      role: req.user?.role,
      organizationId: req.user?.organizationId,
    });

    res.json({
      batch: summarizeBatch(updated),
    });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Rollback failed.' });
  }
};

/**
 * PATCH /api/migration/:id/cutover
 * Controlled cutover gate: only allows Admin to toggle parallelSheetsActive=false
 * AFTER mathematical reconciliation & 13-point UAT have both PASSED.
 */
export const controlledCutoverController = async (req: AuthRequest, res: Response): Promise<void> => {
  if (!assertMigrationRole(req, res)) return;
  try {
    const tier = resolveCanonicalRoleTier(req.user!.role, req.user?.email);
    if (tier !== 'ADMIN' && !isSuperAdminUser(req.user)) {
      res.status(403).json({ error: 'Only Admin can approve Google Sheets cutover.' });
      return;
    }

    const batch = await findAuthorizedBatch(req, res);
    if (!batch) return;

    const keepParallel = req.body?.parallelSheetsActive !== undefined ? Boolean(req.body.parallelSheetsActive) : true;
    const rec: any = batch.reconciliationReport || {};
    const uat: any = batch.uatResults || {};

    if (!keepParallel && (!rec.passed || uat.overallStatus !== 'PASSED')) {
      res.status(400).json({
        error:
          'Cutover blocked: Google Sheets must remain active in parallel until Reconciliation passes (discrepancy = 0) AND all 13 Post-Migration UAT checks PASS.',
      });
      return;
    }

    const existingSnap: any =
      batch.backupSnapshot && typeof batch.backupSnapshot === 'object' ? batch.backupSnapshot : {};
    const cutoverApprovedAt = !keepParallel ? new Date().toISOString() : null;
    const updated = await prisma.migrationBatch.update({
      where: { id: batch.id },
      data: {
        parallelSheetsActive: keepParallel,
        backupSnapshot: {
          ...existingSnap,
          cutoverApprovedAt,
          cutoverApprovedBy: !keepParallel ? req.user!.userId : null,
        } as any,
      },
    });

    await recordActivityLog({
      organizationId: batch.organizationId,
      actorId: isUuid(req.user?.userId) ? req.user?.userId : null,
      actorEmail: req.user?.email || null,
      actorRole: req.user?.role || null,
      action: keepParallel ? 'MIGRATION_PARALLEL_MODE_ENABLED' : 'MIGRATION_CUTOVER_APPROVED',
      entityType: 'MigrationBatch',
      entityId: batch.id,
      summary: keepParallel
        ? `Kept Google Sheets parallel mode active on ${batch.batchCode}`
        : `Admin approved controlled cutover readiness for ${batch.batchCode} after Reconciliation + UAT PASSED`,
      newValue: { parallelSheetsActive: keepParallel, cutoverApprovedAt },
    }).catch(() => null);

    res.json({
      batch: summarizeBatch(updated),
    });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Cutover update failed.' });
  }
};
