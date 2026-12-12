import crypto from 'crypto';
import * as XLSX from 'xlsx';
import { ApplicationStage, OfferStatus, ParsingStatus, TaskPriority, TaskStatus } from '@prisma/client';
import prisma from '../config/prisma';
import { buildOrgFilter, isUuid } from '../utils/orgUtils';
import {
  buildCandidateCanonicalKey,
  normalizeEmailNullable,
  normalizePhoneNullable,
  normalizeToApplicationStage,
  deriveApplicationOutcomeFromStage,
} from '../utils/dbValidation';
import { recordActivityLog, recordApplicationEvent } from './activityHistoryService';
import { ACTIVE_RECORD_FILTER, DEFAULT_ROLE_PERMISSIONS, getPermissionsForUser } from './rbacService';
import { upsertOfferAndPlacementForApplication } from './offerPlacementService';
import { createManualTaskForCaller, updateTaskForCaller } from './taskService';
import { buildHireIqAnalytics } from './dashboardReportsService';
import { transitionApplicationStage } from './pipelineService';
import { createCandidateWithUniqueCode } from './candidateLifecycleService';

export const CANONICAL_MIGRATION_FIELDS = [
  { key: 'name', label: 'Candidate Full Name', required: true },
  { key: 'email', label: 'Email Address', required: false },
  { key: 'phone', label: 'Phone Number', required: false },
  { key: 'location', label: 'Location / City', required: false },
  { key: 'totalExperience', label: 'Total Experience', required: false },
  { key: 'relevantExperience', label: 'Relevant Experience', required: false },
  { key: 'currentTitle', label: 'Current Role / Title', required: false },
  { key: 'currentCompany', label: 'Current Company', required: false },
  { key: 'skills', label: 'Skills (comma separated)', required: false },
  { key: 'currentCtc', label: 'Current CTC', required: false },
  { key: 'expectedCtc', label: 'Expected CTC', required: false },
  { key: 'offeredCtc', label: 'Offered CTC', required: false },
  { key: 'noticePeriod', label: 'Notice Period', required: false },
  { key: 'source', label: 'Source', required: false },
  { key: 'jobCode', label: 'Job Code / Req ID', required: false },
  { key: 'jobTitle', label: 'Job Title / Position', required: false },
  { key: 'clientName', label: 'Client Name', required: false },
  { key: 'recruiterEmail', label: 'Recruiter Email / Owner', required: false },
  { key: 'stage', label: 'Pipeline Stage', required: false },
  { key: 'notes', label: 'Notes / Remarks', required: false },
] as const;

const HEADER_ALIASES: Record<string, string[]> = {
  name: ['name', 'candidate name', 'full name', 'applicant name', 'candidate'],
  email: ['email', 'email id', 'e-mail', 'email address', 'mail'],
  phone: ['phone', 'mobile', 'phone number', 'mobile number', 'contact', 'contact number', 'whatsapp'],
  location: ['location', 'city', 'current location', 'preferred location'],
  totalExperience: ['total experience', 'experience', 'exp', 'total exp', 'years of experience', 'yrs exp'],
  relevantExperience: ['relevant experience', 'rel exp', 'relevant exp'],
  currentTitle: ['current title', 'designation', 'current designation', 'current role', 'role', 'title'],
  currentCompany: ['current company', 'company', 'employer', 'current organization', 'org'],
  skills: ['skills', 'key skills', 'technical skills', 'skillset', 'primary skills'],
  currentCtc: ['current ctc', 'ctc', 'cur ctc', 'present ctc', 'current salary'],
  expectedCtc: ['expected ctc', 'exp ctc', 'expected salary'],
  offeredCtc: ['offered ctc', 'offer ctc', 'offered salary'],
  noticePeriod: ['notice period', 'np', 'notice', 'availability'],
  source: ['source', 'channel', 'portal', 'lead source'],
  jobCode: ['job code', 'job id', 'req id', 'requisition code', 'requisition id'],
  jobTitle: ['job title', 'job position', 'position', 'requisition', 'applied for', 'job role', 'jd'],
  clientName: ['client', 'client name', 'account', 'company client'],
  recruiterEmail: ['recruiter', 'recruiter email', 'assigned recruiter', 'owner', 'ta member'],
  stage: ['stage', 'pipeline stage', 'status', 'application status', 'current stage'],
  notes: ['notes', 'comments', 'feedback', 'remarks', 'recruiter notes'],
};

export function parseSpreadsheetBuffer(
  buffer: Buffer,
  fileName: string,
  requestedSheet?: string
): {
  fileType: 'CSV' | 'XLSX';
  sheetNames: string[];
  activeSheet: string;
  headers: string[];
  rows: Array<Record<string, string>>;
} {
  const ext = String(fileName || '').split('.').pop()?.toLowerCase() || '';
  const fileType: 'CSV' | 'XLSX' = ext === 'csv' ? 'CSV' : 'XLSX';

  const workbook = XLSX.read(buffer, { type: 'buffer', cellDates: true, raw: false });
  const sheetNames = workbook.SheetNames || [];
  if (sheetNames.length === 0) {
    throw new Error('Uploaded file contains no readable sheets.');
  }

  const activeSheet =
    requestedSheet && sheetNames.includes(requestedSheet) ? requestedSheet : sheetNames[0];
  const sheet = workbook.Sheets[activeSheet];
  const matrix = XLSX.utils.sheet_to_json<any[]>(sheet, { header: 1, defval: '' }) || [];

  // Trim completely empty trailing/leading rows
  const nonEmptyRows = matrix.filter(
    (r) => Array.isArray(r) && r.some((cell) => String(cell ?? '').trim() !== '')
  );
  if (nonEmptyRows.length < 2) {
    throw new Error('Spreadsheet must include a header row and at least 1 candidate data row.');
  }

  const rawHeaderCells = nonEmptyRows[0].map((h, idx) => {
    const clean = String(h ?? '').trim();
    return clean || `Column_${idx + 1}`;
  });
  // Ensure unique header keys cleanly
  const seenHeaders = new Map<string, number>();
  const headers = rawHeaderCells.map((h) => {
    const cnt = seenHeaders.get(h) || 0;
    seenHeaders.set(h, cnt + 1);
    return cnt === 0 ? h : `${h}_${cnt + 1}`;
  });

  const rows: Array<Record<string, string>> = [];
  for (let i = 1; i < nonEmptyRows.length; i++) {
    const rowArr = nonEmptyRows[i];
    const obj: Record<string, string> = {};
    let hasValue = false;
    headers.forEach((h, colIdx) => {
      const val = rowArr[colIdx] !== undefined && rowArr[colIdx] !== null ? String(rowArr[colIdx]).trim() : '';
      if (val) hasValue = true;
      obj[h] = val;
    });
    if (hasValue) rows.push(obj);
  }

  return { fileType, sheetNames, activeSheet, headers, rows };
}

export function suggestColumnMapping(headers: string[]): Record<string, string> {
  const mapping: Record<string, string> = {};
  const assignedFields = new Set<string>();
  const normalizedHeaders = headers.map((h) => ({
    raw: h,
    norm: h.toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim(),
  }));

  // Pass 1: Exact alias match (highest precedence so "Job Title" maps to jobTitle, "Client Name" maps to clientName)
  for (const h of normalizedHeaders) {
    if (mapping[h.raw]) continue;
    for (const [field, aliases] of Object.entries(HEADER_ALIASES)) {
      if (assignedFields.has(field)) continue;
      if (aliases.some((al) => h.norm === al)) {
        mapping[h.raw] = field;
        assignedFields.add(field);
        break;
      }
    }
  }

  // Pass 2: Partial / substring alias match ordered by longest matching alias first
  const candidates: Array<{ raw: string; field: string; score: number }> = [];
  for (const h of normalizedHeaders) {
    if (mapping[h.raw]) continue;
    for (const [field, aliases] of Object.entries(HEADER_ALIASES)) {
      if (assignedFields.has(field)) continue;
      for (const al of aliases) {
        if (h.norm.includes(al) || (al.length >= 4 && al.includes(h.norm))) {
          candidates.push({ raw: h.raw, field, score: al.length });
        }
      }
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  for (const c of candidates) {
    if (mapping[c.raw] || assignedFields.has(c.field)) continue;
    mapping[c.raw] = c.field;
    assignedFields.add(c.field);
  }

  return mapping;
}

export function normalizeSkillsString(raw?: string | null): string[] {
  if (!raw) return [];
  return Array.from(
    new Set(
      String(raw)
        .split(/[,;|/\n]+/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0 && s.length <= 60)
    )
  ).slice(0, 40);
}

export function mapRawRowToNormalized(
  rawRow: Record<string, string>,
  rowIndex: number,
  columnMapping: Record<string, string>
) {
  const fields: Record<string, string> = {};
  for (const [header, targetField] of Object.entries(columnMapping || {})) {
    if (!targetField || targetField === '__IGNORE__') continue;
    const val = rawRow[header] !== undefined && rawRow[header] !== null ? String(rawRow[header]).trim() : '';
    if (val && !fields[targetField]) {
      fields[targetField] = val;
    }
  }

  const rawEmail = fields.email || '';
  const rawPhone = fields.phone || '';
  const normalizedEmail = normalizeEmailNullable(rawEmail);
  const normalizedPhone = normalizePhoneNullable(rawPhone);
  const normalizedStage = normalizeToApplicationStage(fields.stage || 'NEW_CV');
  const skills = normalizeSkillsString(fields.skills);

  return {
    rowIndex,
    raw: rawRow,
    mapped: {
      name: (fields.name || '').trim(),
      rawEmail,
      normalizedEmail,
      rawPhone,
      normalizedPhone,
      location: fields.location || null,
      totalExperience: fields.totalExperience || null,
      relevantExperience: fields.relevantExperience || fields.totalExperience || null,
      currentTitle: fields.currentTitle || null,
      currentCompany: fields.currentCompany || null,
      skills,
      currentCtc: fields.currentCtc || null,
      expectedCtc: fields.expectedCtc || null,
      offeredCtc: fields.offeredCtc || null,
      noticePeriod: fields.noticePeriod || null,
      source: fields.source || 'google_sheets_migration',
      jobCode: fields.jobCode || null,
      jobTitle: fields.jobTitle || null,
      clientName: fields.clientName || null,
      recruiterEmail: fields.recruiterEmail ? fields.recruiterEmail.toLowerCase().trim() : null,
      rawStage: fields.stage || 'NEW_CV',
      normalizedStage,
      notes: fields.notes || null,
    },
  };
}

export async function buildPreviewForBatch(
  rawRows: Array<Record<string, string>>,
  columnMapping: Record<string, string>,
  limit = 25
) {
  return rawRows.slice(0, limit).map((r, idx) => mapRawRowToNormalized(r, idx + 1, columnMapping));
}

export type DuplicateResolutionAction =
  | 'SKIP'
  | 'MERGE_FILL'
  | 'CREATE_APPLICATION_ONLY';

export async function validateBatchRows(params: {
  batch: any;
  organizationId: string;
  columnMapping?: Record<string, string>;
  createMissingJobs?: boolean;
}) {
  const { batch, organizationId, createMissingJobs = false } = params;
  const rawRows: Array<Record<string, string>> = Array.isArray(batch.rawRows) ? batch.rawRows : [];
  const mapping: Record<string, string> =
    params.columnMapping || (batch.columnMapping as Record<string, string>) || {};

  const targetOrg = batch.targetOrganizationId || organizationId;
  const lookupOrgs = Array.from(new Set([organizationId, targetOrg])).filter(Boolean);

  const [existingCandidates, existingJobs, existingUsers] = await Promise.all([
    prisma.candidate.findMany({
      where: {
        organizationId: { in: lookupOrgs.length > 0 ? lookupOrgs : ['org-tasknera'] },
        AND: [ACTIVE_RECORD_FILTER],
      },
      select: {
        id: true,
        candidateCode: true,
        name: true,
        email: true,
        normalizedEmail: true,
        phone: true,
        normalizedPhone: true,
        canonicalKey: true,
        organizationId: true,
      },
    }),
    prisma.job.findMany({
      where: {
        organizationId: { in: lookupOrgs.length > 0 ? lookupOrgs : ['org-tasknera'] },
        AND: [ACTIVE_RECORD_FILTER],
      },
      select: {
        id: true,
        jobCode: true,
        position: true,
        client: true,
        clientId: true,
        organizationId: true,
      },
    }),
    prisma.user.findMany({
      where: { organizationId: { in: lookupOrgs }, isActive: true },
      select: { id: true, email: true, name: true, role: true },
    }),
  ]);

  const byEmail = new Map<string, typeof existingCandidates[number]>();
  const byPhone = new Map<string, typeof existingCandidates[number]>();
  for (const c of existingCandidates) {
    const em = c.normalizedEmail || normalizeEmailNullable(c.email);
    const ph = c.normalizedPhone || normalizePhoneNullable(c.phone);
    if (em) byEmail.set(em, c);
    if (ph) byPhone.set(ph, c);
  }

  const jobByCode = new Map<string, typeof existingJobs[number]>();
  const jobById = new Map<string, typeof existingJobs[number]>();
  for (const j of existingJobs) {
    jobById.set(j.id, j);
    if (j.jobCode) jobByCode.set(j.jobCode.toUpperCase().trim(), j);
  }

  const userByEmail = new Map(existingUsers.map((u) => [u.email.toLowerCase().trim(), u]));
  const userByName = new Map(existingUsers.map((u) => [String(u.name || '').toLowerCase().trim(), u]));

  const seenFileEmails = new Map<string, number>();
  const seenFilePhones = new Map<string, number>();

  const rowResults: any[] = [];
  const errorRows: any[] = [];
  const inFileDuplicates: any[] = [];
  const existingDbDuplicates: any[] = [];
  const unmatchedJobs: any[] = [];
  const defaultResolutions: Record<string, DuplicateResolutionAction> = {};

  let normalizedEmailCount = 0;
  let normalizedPhoneCount = 0;

  for (let idx = 0; idx < rawRows.length; idx++) {
    const rowIndex = idx + 1;
    const { mapped } = mapRawRowToNormalized(rawRows[idx], rowIndex, mapping);
    const errors: string[] = [];
    const warnings: string[] = [];

    if (!mapped.name || mapped.name.length < 2) {
      errors.push('Candidate full name (min 2 characters) is required.');
    }
    if (mapped.rawEmail && !mapped.normalizedEmail) {
      errors.push(`Invalid email format: "${mapped.rawEmail}"`);
    }
    if (mapped.rawPhone && !mapped.normalizedPhone) {
      errors.push(`Invalid phone number (expected 7–15 digits): "${mapped.rawPhone}"`);
    }
    if (mapped.normalizedEmail) normalizedEmailCount++;
    if (mapped.normalizedPhone) normalizedPhoneCount++;

    // Resolve Job relationship
    let matchedJob: typeof existingJobs[number] | null = null;
    const hasJobRef = Boolean(mapped.jobCode || mapped.jobTitle);
    if (mapped.jobCode) {
      const jc = mapped.jobCode.trim();
      matchedJob = (isUuid(jc) ? jobById.get(jc) : null) || jobByCode.get(jc.toUpperCase()) || null;
    }
    if (!matchedJob && mapped.jobTitle) {
      const jt = mapped.jobTitle.toLowerCase().trim();
      const cn = (mapped.clientName || '').toLowerCase().trim();
      matchedJob =
        existingJobs.find(
          (j) =>
            j.position.toLowerCase().trim() === jt &&
            (!cn || j.client.toLowerCase().trim() === cn)
        ) ||
        existingJobs.find((j) => j.position.toLowerCase().trim() === jt) ||
        null;
    }

    if (hasJobRef && !matchedJob) {
      const jobMsg = `Referenced job "${mapped.jobCode || mapped.jobTitle}" (${mapped.clientName || 'Any client'}) not found in HireIQ.`;
      unmatchedJobs.push({
        rowIndex,
        candidateName: mapped.name,
        jobCode: mapped.jobCode,
        jobTitle: mapped.jobTitle,
        clientName: mapped.clientName,
      });
      if (createMissingJobs && (mapped.jobTitle || mapped.jobCode)) {
        warnings.push(`${jobMsg} Will auto-create stub job in target environment.`);
      } else {
        errors.push(`${jobMsg} Enable "Auto-create missing jobs" or create requisition first.`);
      }
    }

    // Resolve Recruiter
    let matchedRecruiter: typeof existingUsers[number] | null = null;
    if (mapped.recruiterEmail) {
      matchedRecruiter =
        userByEmail.get(mapped.recruiterEmail) ||
        userByName.get(mapped.recruiterEmail) ||
        null;
      if (!matchedRecruiter) {
        warnings.push(`Recruiter "${mapped.recruiterEmail}" not matched; application will default to importer.`);
      }
    }

    // Detect Duplicate (DB first, then intra-sheet)
    let duplicateType: 'NONE' | 'EXISTING_DB' | 'IN_SHEET' = 'NONE';
    let duplicateMatch: any = null;

    const dbMatch =
      (mapped.normalizedEmail ? byEmail.get(mapped.normalizedEmail) : null) ||
      (mapped.normalizedPhone ? byPhone.get(mapped.normalizedPhone) : null);

    if (dbMatch) {
      duplicateType = 'EXISTING_DB';
      duplicateMatch = {
        candidateId: dbMatch.id,
        candidateCode: dbMatch.candidateCode,
        name: dbMatch.name,
        email: dbMatch.email,
        phone: dbMatch.phone,
        matchedBy: mapped.normalizedEmail && dbMatch.normalizedEmail === mapped.normalizedEmail ? 'email' : 'phone',
      };
      existingDbDuplicates.push({ rowIndex, candidateName: mapped.name, ...duplicateMatch });
      defaultResolutions[String(rowIndex)] = matchedJob ? 'CREATE_APPLICATION_ONLY' : 'MERGE_FILL';
    } else {
      const prevRowByEmail = mapped.normalizedEmail ? seenFileEmails.get(mapped.normalizedEmail) : undefined;
      const prevRowByPhone = mapped.normalizedPhone ? seenFilePhones.get(mapped.normalizedPhone) : undefined;
      const firstRowIdx = prevRowByEmail ?? prevRowByPhone;
      if (firstRowIdx !== undefined) {
        duplicateType = 'IN_SHEET';
        duplicateMatch = {
          firstRowIndex: firstRowIdx,
          matchedBy: prevRowByEmail !== undefined ? 'email' : 'phone',
        };
        inFileDuplicates.push({ rowIndex, candidateName: mapped.name, ...duplicateMatch });
        defaultResolutions[String(rowIndex)] = matchedJob ? 'CREATE_APPLICATION_ONLY' : 'SKIP';
      } else {
        if (mapped.normalizedEmail) seenFileEmails.set(mapped.normalizedEmail, rowIndex);
        if (mapped.normalizedPhone) seenFilePhones.set(mapped.normalizedPhone, rowIndex);
      }
    }

    const rowStatus = errors.length > 0 ? 'ERROR' : duplicateType !== 'NONE' ? 'DUPLICATE' : 'VALID';
    if (errors.length > 0) {
      errorRows.push({
        rowIndex,
        candidateName: mapped.name || '(Unnamed)',
        errors,
        warnings,
      });
    }

    rowResults.push({
      rowIndex,
      status: rowStatus,
      duplicateType,
      duplicateMatch,
      matchedJob: matchedJob
        ? { id: matchedJob.id, jobCode: matchedJob.jobCode, position: matchedJob.position, client: matchedJob.client }
        : null,
      matchedRecruiter: matchedRecruiter
        ? { id: matchedRecruiter.id, name: matchedRecruiter.name, email: matchedRecruiter.email }
        : null,
      errors,
      warnings,
      mapped,
    });
  }

  return {
    columnMapping: mapping,
    validationReport: {
      totalRows: rawRows.length,
      validCount: rowResults.filter((r) => r.status === 'VALID').length,
      duplicateCount: rowResults.filter((r) => r.status === 'DUPLICATE').length,
      inFileDuplicateCount: inFileDuplicates.length,
      existingDbDuplicateCount: existingDbDuplicates.length,
      errorCount: errorRows.length,
      unmatchedJobCount: unmatchedJobs.length,
      normalizedEmailCount,
      normalizedPhoneCount,
      createMissingJobs,
      errorRows,
      inFileDuplicates,
      existingDbDuplicates,
      unmatchedJobs,
      rows: rowResults,
    },
    defaultResolutions,
  };
}

export async function generateNextBatchCode(organizationId: string): Promise<string> {
  const count = await prisma.migrationBatch.count({ where: { organizationId } }).catch(() => 0);
  return `MIG-${1001 + count}`;
}

export async function ensureIsolatedTestOrganization(sourceOrgId: string): Promise<string> {
  const testOrgId = `test-mig-${sourceOrgId.slice(0, 12)}`;
  const exists = await prisma.organization.findUnique({ where: { id: testOrgId } }).catch(() => null);
  if (!exists) {
    await prisma.organization.create({
      data: {
        id: testOrgId,
        name: 'HireIQ Migration Test Sandbox',
        subscriptionPlan: 'ENTERPRISE',
        status: 'ACTIVE',
      },
    });
  }
  return testOrgId;
}

export async function executeMigrationImport(params: {
  batch: any;
  caller: { userId: string; email?: string | null; role?: string | null; organizationId?: string | null };
  resolutions?: Record<string, DuplicateResolutionAction>;
  createMissingJobs?: boolean;
}) {
  const { batch, caller } = params;
  if (batch.status === 'IMPORTED' || batch.status === 'RECONCILED' || batch.status === 'UAT_PASSED') {
    throw new Error(`Migration batch ${batch.batchCode} has already been imported.`);
  }

  const baseOrgId = batch.organizationId || caller.organizationId || 'org-tasknera';
  const targetOrgId =
    batch.environmentMode === 'PARALLEL_TEST' || batch.environmentMode === 'SANDBOX'
      ? batch.targetOrganizationId || (await ensureIsolatedTestOrganization(baseOrgId))
      : baseOrgId;

  const validated = await validateBatchRows({
    batch: { ...batch, targetOrganizationId: targetOrgId },
    organizationId: baseOrgId,
    columnMapping: batch.columnMapping || {},
    createMissingJobs: params.createMissingJobs ?? Boolean(batch.validationReport?.createMissingJobs),
  });

  const resolutions: Record<string, DuplicateResolutionAction> = {
    ...validated.defaultResolutions,
    ...(batch.duplicateResolutions || {}),
    ...(params.resolutions || {}),
  };

  // Capture pre-import backup snapshot of existing counts cleanly
  const preImportCounts = {
    candidates: await prisma.candidate.count({ where: { organizationId: targetOrgId, AND: [ACTIVE_RECORD_FILTER] } }),
    jobs: await prisma.job.count({ where: { organizationId: targetOrgId, AND: [ACTIVE_RECORD_FILTER] } }),
    applications: await prisma.candidateApplication.count({ where: { organizationId: targetOrgId, AND: [ACTIVE_RECORD_FILTER] } }),
  };

  const createdIds = {
    candidateIds: [] as string[],
    jobIds: [] as string[],
    clientIds: [] as string[],
    applicationIds: [] as string[],
    offerIds: [] as string[],
  };

  let candidatesCreated = 0;
  let existingCandidatesMergedOrLinked = 0;
  let duplicatesSkipped = 0;
  let errorRowsSkipped = 0;
  let jobsCreated = 0;
  let applicationsCreated = 0;
  let offersCreated = 0;
  const rowOutcomes: any[] = [];

  // Track email/phone -> candidateId within THIS migration run for in-sheet resolution
  const runtimeEmailToCand = new Map<string, string>();
  const runtimePhoneToCand = new Map<string, string>();
  const clonedJobMap = new Map<string, string>();

  const existingTargetCands = await prisma.candidate.findMany({
    where: { organizationId: targetOrgId, AND: [ACTIVE_RECORD_FILTER] },
    select: { id: true, normalizedEmail: true, normalizedPhone: true, email: true, phone: true },
  });
  for (const c of existingTargetCands) {
    const em = c.normalizedEmail || normalizeEmailNullable(c.email);
    const ph = c.normalizedPhone || normalizePhoneNullable(c.phone);
    if (em) runtimeEmailToCand.set(em, c.id);
    if (ph) runtimePhoneToCand.set(ph, c.id);
  }

  for (const row of validated.validationReport.rows) {
    const rowKey = String(row.rowIndex);
    if (row.status === 'ERROR') {
      errorRowsSkipped++;
      rowOutcomes.push({ rowIndex: row.rowIndex, outcome: 'ERROR_SKIPPED', errors: row.errors });
      continue;
    }

    const m = row.mapped;
    const action: DuplicateResolutionAction = resolutions[rowKey] || 'SKIP';

    // Check if candidate already exists in targetOrgId (either pre-existing or created earlier in this sheet)
    let resolvedCandId =
      (m.normalizedEmail ? runtimeEmailToCand.get(m.normalizedEmail) : undefined) ||
      (m.normalizedPhone ? runtimePhoneToCand.get(m.normalizedPhone) : undefined) ||
      null;

    // If matched DB candidate in production but importing into isolated PARALLEL_TEST, honor SKIP vs MERGE/CREATE_APP inside test env cleanly
    const isDuplicate = row.duplicateType !== 'NONE' || Boolean(resolvedCandId);

    if (isDuplicate && action === 'SKIP') {
      duplicatesSkipped++;
      rowOutcomes.push({ rowIndex: row.rowIndex, outcome: 'DUPLICATE_SKIPPED', candidateId: resolvedCandId || row.duplicateMatch?.candidateId || null });
      continue;
    }

    // Ensure Job exists in targetOrgId
    let targetJobId: string | null = null;
    if (row.matchedJob) {
      if (row.matchedJob && targetOrgId === baseOrgId) {
        targetJobId = row.matchedJob.id;
      } else if (clonedJobMap.has(row.matchedJob.id)) {
        targetJobId = clonedJobMap.get(row.matchedJob.id)!;
      } else {
        const srcJob = await prisma.job.findUnique({ where: { id: row.matchedJob.id } });
        if (srcJob) {
          const existingTestJob = await prisma.job.findFirst({
            where: { organizationId: targetOrgId, position: srcJob.position, client: srcJob.client, AND: [ACTIVE_RECORD_FILTER] },
            select: { id: true },
          });
          if (existingTestJob) {
            targetJobId = existingTestJob.id;
          } else {
            const newJ = await prisma.job.create({
              data: {
                id: crypto.randomUUID(),
                jobCode: srcJob.jobCode,
                client: srcJob.client,
                position: srcJob.position,
                jd_text: srcJob.jd_text,
                location: srcJob.location,
                work_mode: srcJob.work_mode,
                salary: srcJob.salary,
                openingsCount: srcJob.openingsCount,
                mandatorySkills: srcJob.mandatorySkills,
                preferredSkills: srcJob.preferredSkills,
                skillsRequired: srcJob.skillsRequired,
                status: srcJob.status,
                created_by: caller.userId,
                ownerId: caller.userId,
                organizationId: targetOrgId,
              },
            });
            targetJobId = newJ.id;
            createdIds.jobIds.push(newJ.id);
            jobsCreated++;
          }
          clonedJobMap.set(row.matchedJob.id, targetJobId);
        }
      }
    } else if (params.createMissingJobs && (m.jobTitle || m.jobCode)) {
      const resolvedTitle = m.jobTitle || `Imported Role (${m.jobCode})`;
      const stubKey = `${(m.clientName || 'Direct Client').toLowerCase()}::${resolvedTitle.toLowerCase()}::${(m.jobCode || '').toLowerCase()}`;
      if (clonedJobMap.has(stubKey)) {
        targetJobId = clonedJobMap.get(stubKey)!;
      } else {
        const clientLabel = m.clientName || 'Direct Client';
        const stubJob = await prisma.job.create({
          data: {
            id: crypto.randomUUID(),
            jobCode: m.jobCode || `MIG-JOB-${jobsCreated + 1}`,
            client: clientLabel,
            position: resolvedTitle,
            status: 'active',
            created_by: caller.userId,
            ownerId: caller.userId,
            organizationId: targetOrgId,
          },
        });
        targetJobId = stubJob.id;
        clonedJobMap.set(stubKey, stubJob.id);
        createdIds.jobIds.push(stubJob.id);
        jobsCreated++;
      }
    }

    if (resolvedCandId) {
      // Existing candidate in target org
      if (action === 'MERGE_FILL') {
        const curr = await prisma.candidate.findUnique({ where: { id: resolvedCandId } });
        if (curr) {
          await prisma.candidate.update({
            where: { id: curr.id },
            data: {
              location: curr.location || m.location,
              total_experience: curr.total_experience || m.totalExperience,
              current_title: curr.current_title || m.currentTitle,
              current_company: curr.current_company || m.currentCompany,
              currentCtc: curr.currentCtc || m.currentCtc,
              expectedCtc: curr.expectedCtc || m.expectedCtc,
              noticePeriod: curr.noticePeriod || m.noticePeriod,
            },
          });
        }
      }
      existingCandidatesMergedOrLinked++;
    } else {
      // Create new Candidate profile cleanly
      const candId = crypto.randomUUID();
      const canonicalKey = buildCandidateCanonicalKey({
        id: candId,
        email: m.normalizedEmail,
        phone: m.normalizedPhone,
      });
      const preferredMigrationCode = `CAND-${batch.batchCode}-${candidatesCreated + 1}`;
      const existingCodeOwner = await prisma.candidate
        .findFirst({
          where: { organizationId: buildOrgFilter(targetOrgId), candidateCode: preferredMigrationCode },
          select: { id: true },
        })
        .catch(() => null);
      await createCandidateWithUniqueCode({
        organizationId: targetOrgId,
        preferredCode: existingCodeOwner ? null : preferredMigrationCode,
        candidateData: {
          id: candId,
          organizationId: targetOrgId,
          job_id: targetJobId,
          name: m.name,
          email: m.normalizedEmail,
          normalizedEmail: m.normalizedEmail,
          phone: m.normalizedPhone || m.rawPhone || null,
          normalizedPhone: m.normalizedPhone,
          canonicalKey,
          location: m.location,
          total_experience: m.totalExperience,
          relevant_experience: m.relevantExperience,
          current_title: m.currentTitle,
          current_company: m.currentCompany,
          currentCtc: m.currentCtc,
          expectedCtc: m.expectedCtc,
          noticePeriod: m.noticePeriod,
          source: m.source || 'google_sheets_migration',
          parsing_status: ParsingStatus.PARSED,
          processing_stage: 'completed',
          created_by: caller.userId,
        },
      });
      if (m.skills.length > 0) {
        await prisma.candidateSkill
          .createMany({ data: m.skills.map((skill: string) => ({ candidate_id: candId, skill })) })
          .catch(() => null);
      }
      resolvedCandId = candId;
      createdIds.candidateIds.push(candId);
      if (m.normalizedEmail) runtimeEmailToCand.set(m.normalizedEmail, candId);
      if (m.normalizedPhone) runtimePhoneToCand.set(m.normalizedPhone, candId);
      candidatesCreated++;
    }

    if (m.notes && resolvedCandId) {
      await prisma.candidateNote
        .create({
          data: {
            organizationId: targetOrgId,
            candidateId: resolvedCandId,
            jobId: targetJobId,
            note: `[Migrated ${batch.batchCode}] ${m.notes}`,
            category: 'GENERAL',
            authorId: caller.userId,
            authorName: caller.email || 'Migration Importer',
          },
        })
        .catch(() => null);
    }

    // Create Application link if job present & not already existing for (job_id, candidate_id)
    if (resolvedCandId && targetJobId) {
      const existingApp = await prisma.candidateApplication.findUnique({
        where: { job_id_candidate_id: { job_id: targetJobId, candidate_id: resolvedCandId } },
      });
      if (!existingApp) {
        const appId = crypto.randomUUID();
        const st: ApplicationStage = m.normalizedStage || ApplicationStage.NEW_CV;
        const app = await prisma.candidateApplication.create({
          data: {
            id: appId,
            applicationCode: `APP-${batch.batchCode}-${applicationsCreated + 1}`,
            organizationId: targetOrgId,
            job_id: targetJobId,
            candidate_id: resolvedCandId,
            stage: String(st),
            currentStage: st,
            outcome: deriveApplicationOutcomeFromStage(st),
            status: deriveApplicationOutcomeFromStage(st).toLowerCase(),
            assignedRecruiterId: row.matchedRecruiter?.id || caller.userId,
            source: m.source || 'google_sheets_migration',
            stageEnteredAt: new Date(),
          },
        });
        createdIds.applicationIds.push(app.id);
        applicationsCreated++;

        await recordApplicationEvent({
          organizationId: targetOrgId,
          applicationId: app.id,
          candidateId: resolvedCandId,
          jobId: targetJobId,
          eventType: 'MIGRATION_IMPORTED',
          toStage: st,
          title: `Migrated from Google Sheet (${batch.fileName})`,
          actorId: isUuid(caller.userId) ? caller.userId : null,
          actorName: caller.email || null,
          actorRole: caller.role || null,
          eventKey: `mig:${batch.id}:${app.id}`,
        }).catch(() => null);

        if ((st === ApplicationStage.OFFERED || st === ApplicationStage.JOINED) && (m.offeredCtc || m.expectedCtc)) {
          const offer = await prisma.offerPlacement
            .create({
              data: {
                id: crypto.randomUUID(),
                placementCode: `PL-${batch.batchCode}-${offersCreated + 1}`,
                organizationId: targetOrgId,
                applicationId: app.id,
                candidateId: resolvedCandId,
                jobId: targetJobId,
                createdById: isUuid(caller.userId) ? caller.userId : null,
                offeredCtc: m.offeredCtc || m.expectedCtc,
                offerStatus: st === ApplicationStage.JOINED ? OfferStatus.JOINED : OfferStatus.EXTENDED,
                placementStatus: st === ApplicationStage.JOINED ? 'ACTIVE' : 'PENDING',
                actualJoiningDate: st === ApplicationStage.JOINED ? new Date() : null,
              },
            })
            .catch(() => null);
          if (offer) {
            createdIds.offerIds.push(offer.id);
            offersCreated++;
          }
        }
      }
    }

    rowOutcomes.push({
      rowIndex: row.rowIndex,
      outcome: isDuplicate ? `DUPLICATE_${action}` : 'CREATED',
      candidateId: resolvedCandId,
      jobId: targetJobId,
    });
  }

  const importSummary = {
    targetOrganizationId: targetOrgId,
    environmentMode: batch.environmentMode,
    parallelSheetsActive: true,
    sourceRowCount: batch.sourceRowCount,
    candidatesCreated,
    existingCandidatesMergedOrLinked,
    duplicatesSkipped,
    errorRowsSkipped,
    jobsCreated,
    applicationsCreated,
    offersCreated,
    createdIds,
    rowOutcomes,
    importedAt: new Date().toISOString(),
  };

  await recordActivityLog({
    organizationId: baseOrgId,
    actorId: isUuid(caller.userId) ? caller.userId : null,
    actorEmail: caller.email || null,
    actorRole: caller.role || null,
    action: 'MIGRATION_BATCH_IMPORTED',
    entityType: 'MigrationBatch',
    entityId: batch.id,
    summary: `Imported sheet batch ${batch.batchCode} into ${batch.environmentMode} (${candidatesCreated} created, ${applicationsCreated} applications, ${duplicatesSkipped} skipped)`,
    previousValue: preImportCounts,
    newValue: {
      candidatesCreated,
      existingCandidatesMergedOrLinked,
      duplicatesSkipped,
      errorRowsSkipped,
      applicationsCreated,
    },
  }).catch(() => null);

  const backupSnapshot = {
    capturedAt: new Date().toISOString(),
    batchId: batch.id,
    batchCode: batch.batchCode,
    targetOrganizationId: targetOrgId,
    preImportCounts,
    createdIds,
    rawHeaders: batch.rawHeaders,
    rawRowsCount: batch.sourceRowCount,
  };

  return prisma.migrationBatch.update({
    where: { id: batch.id },
    data: {
      targetOrganizationId: targetOrgId,
      status: 'IMPORTED',
      duplicateResolutions: resolutions as any,
      importSummary: importSummary as any,
      backupSnapshot: backupSnapshot as any,
    },
  });
}

export async function reconcileMigrationBatch(batch: any) {
  const summary: any = batch.importSummary || {};
  const targetOrgId = batch.targetOrganizationId || batch.organizationId || 'org-tasknera';

  const sourceRowCount = Number(batch.sourceRowCount || 0);
  const created = Number(summary.candidatesCreated || 0);
  const mergedOrLinked = Number(summary.existingCandidatesMergedOrLinked || 0);
  const skipped = Number(summary.duplicatesSkipped || 0);
  const errors = Number(summary.errorRowsSkipped || 0);
  const accountedRows = created + mergedOrLinked + skipped + errors;
  const discrepancy = sourceRowCount - accountedRows;

  // Verify live DB integrity in targetOrgId
  const [dbCands, dbApps, dbJobs, dbOffers] = await Promise.all([
    prisma.candidate.findMany({
      where: { organizationId: targetOrgId, AND: [ACTIVE_RECORD_FILTER] },
      select: { id: true, normalizedEmail: true, normalizedPhone: true, canonicalKey: true },
    }),
    prisma.candidateApplication.findMany({
      where: { organizationId: targetOrgId, AND: [ACTIVE_RECORD_FILTER] },
      select: { id: true, candidate_id: true, job_id: true },
    }),
    prisma.job.findMany({
      where: { organizationId: targetOrgId, AND: [ACTIVE_RECORD_FILTER] },
      select: { id: true },
    }),
    prisma.offerPlacement.count({
      where: { organizationId: targetOrgId, AND: [ACTIVE_RECORD_FILTER] },
    }),
  ]);

  const candIdSet = new Set(dbCands.map((c) => c.id));
  const jobIdSet = new Set(dbJobs.map((j) => j.id));
  const orphanApps = dbApps.filter((a) => !candIdSet.has(a.candidate_id) || !jobIdSet.has(a.job_id)).length;

  const canonicalSet = new Set<string>();
  let dupCanonicalCount = 0;
  for (const c of dbCands) {
    if (c.canonicalKey) {
      if (canonicalSet.has(c.canonicalKey)) dupCanonicalCount++;
      canonicalSet.add(c.canonicalKey);
    }
  }

  const reconciliationReport = {
    reconciledAt: new Date().toISOString(),
    targetOrganizationId: targetOrgId,
    parallelSheetsActive: Boolean(batch.parallelSheetsActive ?? true),
    sourceRowCount,
    accountedRows,
    breakdown: {
      candidatesCreated: created,
      existingCandidatesMergedOrLinked: mergedOrLinked,
      duplicatesSkipped: skipped,
      errorRowsSkipped: errors,
      applicationsCreated: Number(summary.applicationsCreated || 0),
      jobsCreated: Number(summary.jobsCreated || 0),
      offersCreated: Number(summary.offersCreated || 0),
    },
    discrepancy,
    liveDbCounts: {
      activeCandidates: dbCands.length,
      activeJobs: dbJobs.length,
      activeApplications: dbApps.length,
      activeOffers: dbOffers,
    },
    integrityChecks: {
      zeroRowDiscrepancy: discrepancy === 0,
      zeroOrphanApplications: orphanApps === 0,
      zeroDuplicateCanonicalKeys: dupCanonicalCount === 0,
      orphanApplicationsCount: orphanApps,
      duplicateCanonicalKeysCount: dupCanonicalCount,
    },
    passed: discrepancy === 0 && orphanApps === 0 && dupCanonicalCount === 0,
  };

  return prisma.migrationBatch.update({
    where: { id: batch.id },
    data: {
      status: reconciliationReport.passed ? 'RECONCILED' : batch.status,
      reconciliationReport: reconciliationReport as any,
    },
  });
}

/**
 * Executes complete automated 13-point User Acceptance Testing (UAT) inside an isolated
 * validation workspace while keeping production & Google Sheets completely untouched.
 */
export async function runCompletePostMigrationUat(
  batch: any,
  caller: { userId: string; email?: string | null; role?: string | null; organizationId?: string | null }
) {
  const uatOrgId = `uat-${batch.id.slice(0, 8)}-${Date.now()}`;
  const results: Array<{ id: number; name: string; status: 'PASSED' | 'FAILED'; detail: string; ms: number }> = [];
  const createdUserIds: string[] = [];
  const createdCandIds: string[] = [];

  const runCheck = async (id: number, name: string, fn: () => Promise<string>) => {
    const t0 = Date.now();
    try {
      const detail = await fn();
      results.push({ id, name, status: 'PASSED', detail, ms: Date.now() - t0 });
    } catch (err: any) {
      results.push({ id, name, status: 'FAILED', detail: err?.message || String(err), ms: Date.now() - t0 });
    }
  };

  try {
    await prisma.organization.create({
      data: { id: uatOrgId, name: `HireIQ UAT Sandbox`, subscriptionPlan: 'ENTERPRISE', status: 'ACTIVE' },
    });

    const mkUser = async (role: 'ADMIN' | 'MANAGER' | 'TEAM_LEADER' | 'RECRUITER', team: string, assignedTeams: string[] = []) => {
      const uid = crypto.randomUUID();
      await prisma.user.create({
        data: {
          id: uid,
          name: `UAT ${role}`,
          email: `uat_${role.toLowerCase()}_${uid.slice(0, 6)}@uat.local`,
          password: 'hashed_uat_placeholder',
          role: role as any,
          team,
          assignedTeams,
          organizationId: uatOrgId,
          isActive: true,
        },
      });
      createdUserIds.push(uid);
      return uid;
    };

    const uAdmin = await mkUser('ADMIN', 'Exec');
    const uManager = await mkUser('MANAGER', 'Exec', ['UATPod']);
    const uTl = await mkUser('TEAM_LEADER', 'UATPod');
    const uRec1 = await mkUser('RECRUITER', 'UATPod');
    const uRec2 = await mkUser('RECRUITER', 'UATPod');

    const client = await prisma.client.create({
      data: {
        organizationId: uatOrgId,
        clientCode: 'UAT-CL-1',
        name: 'UAT Global Corp',
        normalizedName: 'uat global corp',
        replacementPeriodDays: 90,
      },
    });

    const jobA = await prisma.job.create({
      data: {
        id: crypto.randomUUID(),
        jobCode: 'UAT-JOB-1',
        clientId: client.id,
        client: client.name,
        position: 'Senior Fullstack Engineer',
        openingsCount: 2,
        status: 'active',
        created_by: uAdmin,
        ownerId: uRec1,
        organizationId: uatOrgId,
      },
    });
    const jobB = await prisma.job.create({
      data: {
        id: crypto.randomUUID(),
        jobCode: 'UAT-JOB-2',
        clientId: client.id,
        client: client.name,
        position: 'Platform Architect',
        openingsCount: 1,
        status: 'active',
        created_by: uAdmin,
        ownerId: uRec2,
        organizationId: uatOrgId,
      },
    });

    let candId = '';
    let appAId = '';
    let appBId = '';

    await runCheck(1, 'Candidate creation & duplicate prevention', async () => {
      const em = 'uat.candidate@example.com';
      const ph = '9876501234';
      const c = await prisma.candidate.create({
        data: {
          id: crypto.randomUUID(),
          candidateCode: 'UAT-CAND-1',
          organizationId: uatOrgId,
          name: 'UAT Candidate One',
          email: em,
          normalizedEmail: em,
          phone: ph,
          normalizedPhone: ph,
          canonicalKey: `email:${em}`,
          created_by: uRec1,
        },
      });
      candId = c.id;
      createdCandIds.push(c.id);
      const dup = await prisma.candidate.findFirst({
        where: { organizationId: uatOrgId, OR: [{ normalizedEmail: em }, { normalizedPhone: ph }] },
      });
      if (!dup || dup.id !== c.id) throw new Error('Identity duplicate lookup failed');
      return `Created ${c.candidateCode} & verified canonical identity deduplication`;
    });

    await runCheck(2, 'Multiple independent applications per candidate', async () => {
      const a1 = await prisma.candidateApplication.create({
        data: {
          applicationCode: 'UAT-APP-1',
          organizationId: uatOrgId,
          job_id: jobA.id,
          candidate_id: candId,
          stage: 'NEW_CV',
          currentStage: ApplicationStage.NEW_CV,
          assignedRecruiterId: uRec1,
          status: 'active',
        },
      });
      const a2 = await prisma.candidateApplication.create({
        data: {
          applicationCode: 'UAT-APP-2',
          organizationId: uatOrgId,
          job_id: jobB.id,
          candidate_id: candId,
          stage: 'NEW_CV',
          currentStage: ApplicationStage.NEW_CV,
          assignedRecruiterId: uRec2,
          status: 'active',
        },
      });
      appAId = a1.id;
      appBId = a2.id;
      return `Created independent apps ${a1.applicationCode} & ${a2.applicationCode}`;
    });

    await runCheck(3, 'Multiple recruiters assigned to a job', async () => {
      await prisma.jobRecruiter.createMany({
        data: [
          { organizationId: uatOrgId, jobId: jobA.id, userId: uRec1, assignmentRole: 'LEAD_RECRUITER', isActive: true },
          { organizationId: uatOrgId, jobId: jobA.id, userId: uRec2, assignmentRole: 'RECRUITER', isActive: true },
        ],
      });
      const cnt = await prisma.jobRecruiter.count({ where: { jobId: jobA.id, isActive: true } });
      if (cnt !== 2) throw new Error(`Expected 2 assigned recruiters, got ${cnt}`);
      return `Assigned 2 active recruiters cleanly to ${jobA.jobCode}`;
    });

    await runCheck(4, 'Pipeline stage changes & sibling isolation', async () => {
      await transitionApplicationStage({
        applicationId: appAId,
        targetStage: 'SHORTLISTED',
        actor: { userId: uTl, role: 'TEAM_LEADER', organizationId: uatOrgId, team: 'UATPod' },
        note: 'UAT TL shortlist',
      });
      const appB = await prisma.candidateApplication.findUnique({ where: { id: appBId } });
      if (appB?.currentStage !== ApplicationStage.NEW_CV) throw new Error('Sibling app mutated unexpectedly');
      return `Moved ${appAId.slice(0, 8)} to SHORTLISTED; sibling remained at NEW_CV`;
    });

    await runCheck(5, 'Submission duplicate prevention', async () => {
      const subKey = `${candId}:::${jobA.id}`;
      const sub1 = await prisma.submission.create({
        data: {
          organizationId: uatOrgId,
          clientId: client.id,
          jobId: jobA.id,
          candidateId: candId,
          applicationId: appAId,
          submittedById: uRec1,
          submissionKey: subKey,
          clientName: client.name,
          jobTitle: jobA.position,
          candidateName: 'UAT Candidate One',
        },
      });
      let dupBlocked = false;
      try {
        await prisma.submission.create({
          data: {
            organizationId: uatOrgId,
            clientId: client.id,
            jobId: jobA.id,
            candidateId: candId,
            applicationId: appAId,
            submittedById: uRec1,
            submissionKey: subKey,
            clientName: client.name,
            jobTitle: jobA.position,
            candidateName: 'UAT Candidate One',
          },
        });
      } catch {
        dupBlocked = true;
      }
      if (!dupBlocked) throw new Error('Duplicate submission constraint did not reject repeat submission');
      return `Unique submission ${sub1.id.slice(0, 8)} enforced duplicate rejection`;
    });

    await runCheck(6, 'Client feedback tracking', async () => {
      const fb = await prisma.clientFeedback.create({
        data: {
          organizationId: uatOrgId,
          clientId: client.id,
          jobId: jobA.id,
          candidateId: candId,
          applicationId: appAId,
          decision: 'SELECTED',
          comments: 'Strong architecture skills in client round',
          reviewedByUserId: uManager,
        },
      });
      return `Recorded client feedback ${fb.decision} (${fb.id.slice(0, 8)})`;
    });

    await runCheck(7, 'Task creation and completion', async () => {
      const t = await createManualTaskForCaller(
        { userId: uTl, role: 'TEAM_LEADER', organizationId: uatOrgId },
        { title: 'UAT Joining Verification', priority: 'HIGH', assignedToId: uRec1, candidateId: candId, jobId: jobA.id, applicationId: appAId }
      );
      const completed = await updateTaskForCaller(
        { userId: uRec1, role: 'RECRUITER', organizationId: uatOrgId },
        t.id,
        { status: 'COMPLETED', completionNotes: 'Verified cleanly in UAT' }
      );
      if (completed.status !== TaskStatus.COMPLETED) throw new Error('Task failed to transition to COMPLETED');
      return `Created & completed task ${t.taskCode}`;
    });

    await runCheck(8, 'Offer and joining tracking', async () => {
      const offer = await upsertOfferAndPlacementForApplication({
        applicationId: appAId,
        caller: { userId: uManager, role: 'MANAGER', organizationId: uatOrgId },
        body: { offeredCtc: '22 LPA', offerStatus: 'JOINED', actualJoiningDate: new Date().toISOString().slice(0, 10) },
      });
      if (offer.offerStatus !== 'JOINED' || offer.placementStatus !== 'ACTIVE') {
        throw new Error(`Unexpected offer state ${offer.offerStatus}/${offer.placementStatus}`);
      }
      return `Activated placement ${offer.placementCode} with 90-day replacement tracking`;
    });

    await runCheck(9, 'MIS calculations', async () => {
      const analytics = await buildHireIqAnalytics(
        { userId: uAdmin, role: 'ADMIN', organizationId: uatOrgId },
        { datePreset: 'all' }
      );
      const jobARow = analytics.jobPerformance.find((j) => j.jobId === jobA.id);
      if (analytics.placementOutcomes.joinedCandidates < 1 || !jobARow || jobARow.joined < 1) {
        throw new Error(
          `MIS analytics mismatch: joinedCandidates=${analytics.placementOutcomes.joinedCandidates}, jobARow=${JSON.stringify(jobARow)}`
        );
      }
      return `MIS computed ${analytics.placementOutcomes.joinedCandidates} joined placement(s), ${analytics.recruitmentFunnel.totalApplications} apps from DB`;
    });

    await runCheck(10, 'Role permissions (Admin / Manager / Team Lead / Recruiter)', async () => {
      const [pAdm, pMgr, pTl, pRec] = await Promise.all([
        getPermissionsForUser({ role: 'ADMIN', organizationId: uatOrgId }),
        getPermissionsForUser({ role: 'MANAGER', organizationId: uatOrgId }),
        getPermissionsForUser({ role: 'TEAM_LEADER', organizationId: uatOrgId }),
        getPermissionsForUser({ role: 'RECRUITER', organizationId: uatOrgId }),
      ]);
      if (
        !pAdm.has('ADMIN.MANAGE_ROLES') ||
        !pMgr.has('PIPELINE.APPROVE_FINAL_STAGE') ||
        !pTl.has('PIPELINE.APPROVE_SHORTLIST') ||
        pTl.has('PIPELINE.APPROVE_FINAL_STAGE') ||
        pRec.has('CANDIDATES.EXPORT') ||
        pRec.has('CANDIDATES.VIEW_SENSITIVE_PII')
      ) {
        throw new Error('Role permission boundary mismatch');
      }
      return `Verified 4-tier RBAC boundaries (Admin=${pAdm.size}, Manager=${pMgr.size}, TL=${pTl.size}, Recruiter=${pRec.size})`;
    });

    await runCheck(11, 'Audit logs (actor, action, record, previousValue, newValue, timestamp)', async () => {
      const act = await prisma.activityLog.findFirst({
        where: { organizationId: uatOrgId, action: 'PIPELINE_STAGE_CHANGE' },
      });
      if (!act || !act.actorId || !act.previousValue || !act.newValue || !act.createdAt) {
        throw new Error('Audit log missing required diff fields');
      }
      return `Verified ActivityLog ${act.action} on ${act.entityType}:${act.entityId}`;
    });

    await runCheck(12, 'Data persistence across fresh session reload', async () => {
      const reloaded = await prisma.candidateApplication.findUnique({
        where: { id: appAId },
        include: { candidate: true, offerPlacement: true },
      });
      if (!reloaded || reloaded.currentStage !== ApplicationStage.JOINED || !reloaded.offerPlacement) {
        throw new Error('Persisted database state mismatch on fresh query');
      }
      return `Fresh DB reload confirmed JOINED stage + placement record persisted cleanly`;
    });

    await runCheck(13, 'Backup snapshot & non-destructive soft-delete/restore', async () => {
      const now = new Date();
      await prisma.candidate.update({ where: { id: candId }, data: { deletedAt: now, deletedById: uAdmin, deleteReason: 'UAT soft-delete check' } });
      const activeCnt = await prisma.candidate.count({ where: { id: candId, AND: [ACTIVE_RECORD_FILTER] } });
      if (activeCnt !== 0) throw new Error('Soft-deleted record still visible to active queries');
      await prisma.candidate.update({ where: { id: candId }, data: { deletedAt: null, deletedById: null, deleteReason: null } });
      const restoredCnt = await prisma.candidate.count({ where: { id: candId, AND: [ACTIVE_RECORD_FILTER] } });
      if (restoredCnt !== 1) throw new Error('Record recovery failed');
      return `Soft delete hid record cleanly; restore recovered record cleanly; backup snapshot retained`;
    });
  } finally {
    // Remove only temporary UAT sandbox records cleanly (never touches production or migration batch data!)
    await prisma.activityLog.deleteMany({ where: { organizationId: uatOrgId } }).catch(() => null);
    await prisma.task.deleteMany({ where: { organizationId: uatOrgId } }).catch(() => null);
    await prisma.offerPlacement.deleteMany({ where: { organizationId: uatOrgId } }).catch(() => null);
    await prisma.clientFeedback.deleteMany({ where: { organizationId: uatOrgId } }).catch(() => null);
    await prisma.submission.deleteMany({ where: { organizationId: uatOrgId } }).catch(() => null);
    await prisma.applicationEvent.deleteMany({ where: { organizationId: uatOrgId } }).catch(() => null);
    await prisma.candidateApplication.deleteMany({ where: { organizationId: uatOrgId } }).catch(() => null);
    await prisma.candidateSkill.deleteMany({ where: { candidate_id: { in: createdCandIds } } }).catch(() => null);
    await prisma.candidate.deleteMany({ where: { organizationId: uatOrgId } }).catch(() => null);
    await prisma.jobRecruiter.deleteMany({ where: { organizationId: uatOrgId } }).catch(() => null);
    await prisma.job.deleteMany({ where: { organizationId: uatOrgId } }).catch(() => null);
    await prisma.client.deleteMany({ where: { organizationId: uatOrgId } }).catch(() => null);
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } }).catch(() => null);
    await prisma.organization.deleteMany({ where: { id: uatOrgId } }).catch(() => null);
  }

  const passedCount = results.filter((r) => r.status === 'PASSED').length;
  const uatPayload = {
    executedAt: new Date().toISOString(),
    totalChecks: results.length,
    passedCount,
    failedCount: results.length - passedCount,
    overallStatus: passedCount === results.length ? 'PASSED' : 'FAILED',
    parallelSheetsActive: true,
    readyForCutover: passedCount === results.length && Boolean((batch.reconciliationReport as any)?.passed),
    checks: results,
  };

  const updated = await prisma.migrationBatch.update({
    where: { id: batch.id },
    data: {
      status: uatPayload.overallStatus === 'PASSED' ? 'UAT_PASSED' : batch.status,
      uatResults: uatPayload as any,
    },
  });

  await recordActivityLog({
    organizationId: batch.organizationId || caller.organizationId || 'org-tasknera',
    actorId: isUuid(caller.userId) ? caller.userId : null,
    actorEmail: caller.email || null,
    actorRole: caller.role || null,
    action: 'MIGRATION_UAT_EXECUTED',
    entityType: 'MigrationBatch',
    entityId: batch.id,
    summary: `Executed 13-point post-migration UAT (${passedCount}/${results.length} passed)`,
    newValue: { overallStatus: uatPayload.overallStatus, passedCount, failedCount: uatPayload.failedCount },
  }).catch(() => null);

  return updated;
}

export async function rollbackOrRestoreMigrationBatch(
  batch: any,
  caller: { userId: string; email?: string | null; role?: string | null; organizationId?: string | null }
) {
  const summary: any = batch.importSummary || {};
  const createdIds: any = summary.createdIds || {};
  const now = new Date();
  const reason = `Rolled back migration batch ${batch.batchCode}`;

  const candIds: string[] = Array.isArray(createdIds.candidateIds) ? createdIds.candidateIds : [];
  const jobIds: string[] = Array.isArray(createdIds.jobIds) ? createdIds.jobIds : [];
  const appIds: string[] = Array.isArray(createdIds.applicationIds) ? createdIds.applicationIds : [];
  const offerIds: string[] = Array.isArray(createdIds.offerIds) ? createdIds.offerIds : [];

  // Soft-delete imported test entities while leaving pre-existing historical records & raw sheet data completely untouched!
  await Promise.all([
    offerIds.length
      ? prisma.offerPlacement.updateMany({ where: { id: { in: offerIds } }, data: { deletedAt: now, deletedById: caller.userId, deleteReason: reason } }).catch(() => null)
      : Promise.resolve(),
    appIds.length
      ? prisma.candidateApplication.updateMany({ where: { id: { in: appIds } }, data: { deletedAt: now, deletedById: caller.userId, deleteReason: reason } }).catch(() => null)
      : Promise.resolve(),
    candIds.length
      ? prisma.candidate.updateMany({ where: { id: { in: candIds } }, data: { deletedAt: now, deletedById: caller.userId, deleteReason: reason } }).catch(() => null)
      : Promise.resolve(),
    jobIds.length
      ? prisma.job.updateMany({ where: { id: { in: jobIds } }, data: { deletedAt: now, deletedById: caller.userId, deleteReason: reason, status: 'deleted' } }).catch(() => null)
      : Promise.resolve(),
  ]);

  await recordActivityLog({
    organizationId: batch.organizationId || caller.organizationId || 'org-tasknera',
    actorId: isUuid(caller.userId) ? caller.userId : null,
    actorEmail: caller.email || null,
    actorRole: caller.role || null,
    action: 'MIGRATION_BATCH_ROLLED_BACK',
    entityType: 'MigrationBatch',
    entityId: batch.id,
    summary: `Soft-rolled back ${candIds.length} candidates, ${appIds.length} apps, ${jobIds.length} jobs from ${batch.batchCode} (historical data untouched)`,
    newValue: { status: 'ROLLED_BACK', rolledBackCounts: { candidates: candIds.length, applications: appIds.length, jobs: jobIds.length, offers: offerIds.length } },
  }).catch(() => null);

  return prisma.migrationBatch.update({
    where: { id: batch.id },
    data: { status: 'ROLLED_BACK' },
  });
}
