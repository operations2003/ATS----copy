import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import prisma from '../config/prisma';
import { buildOrgFilter, isUuid, resolveAuditOrgId } from '../utils/orgUtils';
import {
  buildCandidateCanonicalKey,
  normalizeEmailNullable,
  normalizePhoneNullable,
  normalizeToApplicationStage,
} from '../utils/dbValidation';
import { recordApplicationEvent } from './activityHistoryService';
import { generateNextApplicationCode } from './applicationService';
import {
  invalidateSequenceCache,
  isPrismaUniqueConstraintError,
  nextSequentialCode,
} from '../utils/codeGenerator';
import { CandidateParsedProfile, cleanFileNameForDisplay, isInvalidCandidateName } from './cvParsingService';

export type ProcessingStage =
  | 'uploaded'
  | 'extracting'
  | 'extracted'
  | 'scoring'
  | 'completed'
  | 'failed';

const RESUME_STORAGE_DIR = process.env.VERCEL
  ? path.resolve('/tmp', 'uploads', 'resumes')
  : path.resolve(process.cwd(), 'uploads', 'resumes');

// ── Identity Normalization Helpers (Never Deduplicate by Name Alone) ───────────

export function decodeUploadedFileName(rawName?: string | null): string {
  const s = String(rawName || '').trim();
  if (!s) return 'uploaded_cv.pdf';
  if (/[\xC2-\xF4][\x80-\xBF]/.test(s)) {
    try {
      const decoded = Buffer.from(s, 'latin1').toString('utf8');
      if (decoded && !decoded.includes('\uFFFD')) return decoded;
    } catch { }
  }
  return s;
}

export function normalizeEmail(email?: string | null): string {
  const clean = String(email || '').trim().toLowerCase();
  if (!clean || !clean.includes('@') || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) {
    return '';
  }
  return clean;
}

export function normalizePhone(phone?: string | null): string {
  const digits = String(phone || '').replace(/[^0-9]/g, '');
  if (digits.length < 7 || digits.length > 15) return '';
  if (/^(\d)\1+$/.test(digits)) return '';
  return digits.length > 10 ? digits.slice(-10) : digits;
}

export function normalizeResumeFilename(fileName?: string | null): string {
  const decoded = decodeUploadedFileName(fileName).toLowerCase();
  const asciiNorm = decoded.replace(/â€“|â€”/g, '-').replace(/[^a-z0-9.]+/g, ' ').trim();
  return asciiNorm && asciiNorm !== 'cv.pdf' ? asciiNorm : '';
}

// ── Process-Local Concurrency Mutex (Prevents Simultaneous Upload Races) ─────────

const IDENTITY_LOCK_CHAINS = new Map<string, Promise<void>>();

export async function withIdentityLock<T>(rawKeys: Array<string | null | undefined>, fn: () => Promise<T>): Promise<T> {
  const keys = Array.from(
    new Set(rawKeys.map((k) => String(k || '').trim()).filter(Boolean))
  ).sort();

  if (keys.length === 0) {
    return fn();
  }

  // Acquire locks in canonical sorted order to prevent deadlocks
  const releasers: Array<() => void> = [];
  for (const key of keys) {
    const prev = IDENTITY_LOCK_CHAINS.get(key) || Promise.resolve();
    let releaseCurrent!: () => void;
    const next = new Promise<void>((resolve) => {
      releaseCurrent = resolve;
    });
    const tail = prev.then(() => next);
    IDENTITY_LOCK_CHAINS.set(key, tail);
    await prev;
    releasers.push(() => {
      releaseCurrent();
      if (IDENTITY_LOCK_CHAINS.get(key) === tail) {
        IDENTITY_LOCK_CHAINS.delete(key);
      }
    });
  }

  try {
    return await fn();
  } finally {
    for (const release of releasers.reverse()) {
      release();
    }
  }
}

// ── Idempotency Store (In-Memory + MongoDB AuditLog) ───────────────────────────

const IDEMPOTENCY_MEMORY = new Map<string, { createdAt: number; payload: any }>();
const IDEMPOTENCY_TARGET_TYPE = 'CV_UPLOAD_IDEMPOTENCY';

export async function getIdempotentUploadResult(idempotencyKey?: string | null, orgId = 'org-tasknera'): Promise<any | null> {
  const cleanKey = String(idempotencyKey || '').trim();
  if (!cleanKey) return null;

  const compositeKey = `${orgId}:::${cleanKey}`;
  const mem = IDEMPOTENCY_MEMORY.get(compositeKey);
  if (mem && Date.now() - mem.createdAt < 1000 * 60 * 30) {
    return mem.payload;
  }

  const log = await prisma.auditLog.findFirst({
    where: {
      targetType: IDEMPOTENCY_TARGET_TYPE,
      targetId: compositeKey,
    },
    orderBy: { createdAt: 'desc' },
  }).catch(() => null);

  if (log?.details) {
    IDEMPOTENCY_MEMORY.set(compositeKey, { createdAt: Date.now(), payload: log.details });
    return log.details;
  }
  return null;
}

export async function saveIdempotentUploadResult(
  idempotencyKey?: string | null,
  orgId = 'org-tasknera',
  payload?: any,
  userId?: string | null
): Promise<void> {
  const cleanKey = String(idempotencyKey || '').trim();
  if (!cleanKey || !payload) return;

  const compositeKey = `${orgId}:::${cleanKey}`;
  IDEMPOTENCY_MEMORY.set(compositeKey, { createdAt: Date.now(), payload });

  const validOrgId = await resolveAuditOrgId(prisma, orgId);
  const existing = await prisma.auditLog.findFirst({
    where: { targetType: IDEMPOTENCY_TARGET_TYPE, targetId: compositeKey },
    select: { id: true },
  }).catch(() => null);

  if (existing) {
    await prisma.auditLog.update({
      where: { id: existing.id },
      data: { details: payload as any },
    }).catch(() => null);
  } else {
    await prisma.auditLog.create({
      data: {
        organizationId: validOrgId,
        userId: userId && isUuid(userId) ? userId : null,
        action: 'IDEMPOTENT_CV_UPLOAD',
        targetType: IDEMPOTENCY_TARGET_TYPE,
        targetId: compositeKey,
        details: payload as any,
      },
    }).catch(() => null);
  }
}

// ── Persistent Binary Storage (Disk + MongoDB Backup for Serverless Retries) ───

export async function persistResumeBinary(params: {
  buffer: Buffer;
  fileName: string;
  mimeType?: string;
  candidateId?: string;
  fileHash?: string;
  orgId?: string;
  userId?: string;
}): Promise<void> {
  const { buffer, fileName, mimeType, candidateId, fileHash, orgId, userId } = params;
  if (!buffer || buffer.length === 0) return;

  try {
    await fs.promises.mkdir(RESUME_STORAGE_DIR, { recursive: true });
    const ext = (path.extname(fileName) || '.pdf').toLowerCase();
    const baseName = path.basename(fileName).replace(/[^a-zA-Z0-9._-]/g, '_');

    const writeOps: Array<Promise<void>> = [];
    if (fileHash) {
      writeOps.push(fs.promises.writeFile(path.join(RESUME_STORAGE_DIR, `${fileHash}${ext}`), buffer));
    }
    if (candidateId) {
      writeOps.push(fs.promises.writeFile(path.join(RESUME_STORAGE_DIR, `${candidateId}${ext}`), buffer));
      writeOps.push(fs.promises.writeFile(path.join(RESUME_STORAGE_DIR, `${candidateId}_${baseName}`), buffer));
    }
    if (writeOps.length > 0) {
      await Promise.all(writeOps);
    }
  } catch (fsErr) {
    console.warn('[Resume Storage] Disk persistence notice:', fsErr);
  }

  // Persist up to 10MB binary into MongoDB AuditLog so retries succeed across restarts & serverless invocations
  const dbTargetKey = candidateId && isUuid(candidateId) ? candidateId : fileHash;
  if (dbTargetKey && buffer.length <= 10 * 1024 * 1024) {
    try {
      const validOrgId = await resolveAuditOrgId(prisma, orgId || 'org-tasknera');
      const existing = await prisma.auditLog.findFirst({
        where: { targetType: 'CANDIDATE_RESUME', targetId: dbTargetKey },
        select: { id: true },
      }).catch(() => null);

      const details = {
        candidateId: candidateId || null,
        fileHash: fileHash || null,
        fileName,
        mimeType: mimeType || 'application/pdf',
        fileSize: buffer.length,
        dataBase64: buffer.toString('base64'),
        savedAt: new Date().toISOString(),
      };

      if (existing) {
        await prisma.auditLog.update({
          where: { id: existing.id },
          data: { details: details as any },
        });
      } else {
        await prisma.auditLog.create({
          data: {
            organizationId: validOrgId,
            userId: userId && isUuid(userId) ? userId : null,
            action: 'CANDIDATE_RESUME_STORED',
            targetType: 'CANDIDATE_RESUME',
            targetId: dbTargetKey,
            details: details as any,
          },
        });
      }
    } catch (dbErr) {
      console.warn('[Resume Storage] DB binary persistence notice:', dbErr);
    }
  }
}

const RESUME_MIME_BY_EXT: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.doc': 'application/msword',
  '.txt': 'text/plain; charset=utf-8',
  '.rtf': 'application/rtf',
  '.odt': 'application/vnd.oasis.opendocument.text',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

const PROBE_RESUME_EXTS = Object.keys(RESUME_MIME_BY_EXT);

export function resolveMimeTypeFromFileName(fileName?: string | null, fallbackMime?: string | null): string {
  const ext = fileName ? path.extname(fileName).toLowerCase() : '';
  if (ext && RESUME_MIME_BY_EXT[ext]) {
    return RESUME_MIME_BY_EXT[ext];
  }
  if (fallbackMime && fallbackMime !== 'application/octet-stream') {
    return fallbackMime;
  }
  return 'application/pdf';
}

export async function loadResumeBinary(
  candidateId?: string,
  fileHash?: string | null,
  fileName?: string | null
): Promise<{ buffer: Buffer; fileName: string; mimeType: string } | null> {
  // 1. Check local / tmp storage first across all uploaded resume extensions
  try {
    if (fs.existsSync(RESUME_STORAGE_DIR)) {
      const ext = fileName ? path.extname(fileName).toLowerCase() : '';
      const baseName = fileName ? path.basename(fileName).replace(/[^a-zA-Z0-9._-]/g, '_') : '';
      const candidateExts = Array.from(new Set([...(ext ? [ext] : []), ...PROBE_RESUME_EXTS]));
      const paths: string[] = [];

      if (candidateId && baseName) {
        paths.push(path.join(RESUME_STORAGE_DIR, `${candidateId}_${baseName}`));
      }
      if (fileHash) {
        for (const probeExt of candidateExts) {
          paths.push(path.join(RESUME_STORAGE_DIR, `${fileHash}${probeExt}`));
        }
      }
      if (candidateId) {
        for (const probeExt of candidateExts) {
          paths.push(path.join(RESUME_STORAGE_DIR, `${candidateId}${probeExt}`));
        }
      }
      if (fileName) {
        const rawBase = path.basename(fileName);
        paths.push(path.join(RESUME_STORAGE_DIR, rawBase));
        if (baseName && baseName !== rawBase) paths.push(path.join(RESUME_STORAGE_DIR, baseName));
      }

      for (const p of paths) {
        if (fs.existsSync(p)) {
          const buf = await fs.promises.readFile(p);
          if (buf.length > 0) {
            const resolvedName = fileName || path.basename(p);
            return {
              buffer: buf,
              fileName: resolvedName,
              mimeType: resolveMimeTypeFromFileName(resolvedName),
            };
          }
        }
      }
    }
  } catch { }

  // 2. Fallback to MongoDB stored original binary (CANDIDATE_RESUME)
  const lookupIds = [candidateId, fileHash].filter((v): v is string => Boolean(v && v.trim()));
  if (lookupIds.length > 0) {
    const log = await prisma.auditLog.findFirst({
      where: {
        targetType: 'CANDIDATE_RESUME',
        targetId: { in: lookupIds },
      },
      orderBy: { createdAt: 'desc' },
    }).catch(() => null);

    const det: any = log?.details;
    if (det && typeof det.dataBase64 === 'string' && det.dataBase64.length > 0) {
      const resolvedName = det.fileName || fileName || 'resume.pdf';
      return {
        buffer: Buffer.from(det.dataBase64, 'base64'),
        fileName: resolvedName,
        mimeType: resolveMimeTypeFromFileName(resolvedName, det.mimeType),
      };
    }
  }

  return null;
}

// ── Processing Lifecycle Updater ───────────────────────────────────────────────

export function stageToParsingStatus(stage: ProcessingStage): 'UPLOADED' | 'PROCESSING' | 'PARSED' | 'FAILED' {
  switch (stage) {
    case 'uploaded':
      return 'UPLOADED';
    case 'extracting':
    case 'scoring':
      return 'PROCESSING';
    case 'extracted':
    case 'completed':
      return 'PARSED';
    case 'failed':
      return 'FAILED';
  }
}

export async function updateCandidateProcessingStage(
  candidateId: string,
  stage: ProcessingStage,
  opts?: {
    errorMessage?: string | null;
    preserveParsingStatusIfParsed?: boolean;
    evaluatedAt?: Date;
  }
): Promise<void> {
  if (!candidateId || !isUuid(candidateId)) return;

  try {
    let nextParsingStatus: 'UPLOADED' | 'PROCESSING' | 'PARSED' | 'FAILED' = stageToParsingStatus(stage);
    if (opts?.preserveParsingStatusIfParsed && stage === 'failed') {
      const current = await prisma.candidate.findUnique({
        where: { id: candidateId },
        select: { parsing_status: true, raw_text: true },
      }).catch(() => null);
      if (current?.parsing_status === 'PARSED' && (current.raw_text || '').length > 20) {
        nextParsingStatus = 'PARSED';
      }
    }

    await prisma.candidate.update({
      where: { id: candidateId },
      data: {
        processing_stage: stage,
        parsing_status: nextParsingStatus,
        ...(opts?.errorMessage !== undefined ? { error_message: opts.errorMessage } : {}),
        ...(opts?.evaluatedAt ? { last_evaluated_at: opts.evaluatedAt } : {}),
      } as any,
    });
  } catch (err) {
    console.warn(`[Lifecycle] Failed updating stage=${stage} for candidate ${candidateId}:`, err);
  }
}

// ── Centralized Single Source of Truth Candidate Resolution & Upsert ───────────

export type CandidateResolutionOutcome =
  | 'CREATED'
  | 'REUSED_EXISTING_IN_JOB'
  | 'LINKED_FROM_EXISTING'
  | 'UPDATED_CV_VERSION'
  | 'RECOVERED_FAILED';

export interface ResolveCandidateInput {
  organizationId: string;
  jobId: string | null;
  createdBy: string;
  candidateId?: string | null;
  fileHash: string;
  fileMd5?: string;
  fileName: string;
  source?: string;
  profile?: Partial<CandidateParsedProfile> & { relevantExperience?: string | null };
  rawText?: string;
  processingStage?: ProcessingStage;
}

export async function findExistingCandidateByIdentity(params: {
  organizationId: string;
  candidateId?: string | null;
  fileHash?: string | null;
  fileMd5?: string | null;
  email?: string | null;
  phone?: string | null;
}): Promise<any | null> {
  const orgFilter = buildOrgFilter(params.organizationId);
  const cleanEmail = normalizeEmail(params.email);
  const cleanPhone = normalizePhone(params.phone);

  if (params.candidateId && isUuid(params.candidateId)) {
    const byId = await prisma.candidate.findUnique({
      where: { id: params.candidateId },
      include: { applications: true, evaluations: { orderBy: { createdAt: 'desc' }, take: 5 }, skills: true, experiences: true, education: true },
    }).catch(() => null);
    if (byId) return byId;
  }

  const orClauses: any[] = [];
  if (params.fileHash) orClauses.push({ file_hash: params.fileHash });
  if (params.fileMd5) orClauses.push({ file_hash: params.fileMd5 });
  if (cleanEmail) {
    orClauses.push({ normalizedEmail: cleanEmail });
    orClauses.push({ email: { equals: cleanEmail, mode: 'insensitive' } });
  }
  if (cleanPhone) {
    orClauses.push({ normalizedPhone: cleanPhone });
  }

  if (orClauses.length > 0) {
    const match = await prisma.candidate.findFirst({
      where: {
        organizationId: orgFilter,
        OR: orClauses,
      },
      include: { applications: true, evaluations: { orderBy: { createdAt: 'desc' }, take: 5 }, skills: true, experiences: true, education: true },
      orderBy: { created_at: 'asc' },
    }).catch(() => null);
    if (match) return match;
  }

  // Fast fallback ONLY for legacy rows where normalizedPhone was not yet backfilled
  if (cleanPhone) {
    const phoneCandidates = await prisma.candidate.findMany({
      where: {
        organizationId: orgFilter,
        normalizedPhone: null,
        phone: { not: null },
      },
      select: { id: true, phone: true },
      orderBy: { created_at: 'asc' },
      take: 50,
    }).catch(() => []);

    for (const cand of phoneCandidates) {
      if (normalizePhone(cand.phone) === cleanPhone) {
        return prisma.candidate.findUnique({
          where: { id: cand.id },
          include: { applications: true, evaluations: { orderBy: { createdAt: 'desc' }, take: 5 }, skills: true, experiences: true, education: true },
        }).catch(() => null);
      }
    }
  }

  return null;
}

/**
 * Inserts a new Candidate record while safeguarding against `partial_uniq_candidates_org_code`
 * collisions across concurrent workers, stale caches, or pre-existing manual/imported codes.
 */
export async function createCandidateWithUniqueCode(params: {
  organizationId: string;
  candidateData: Record<string, any>;
  include?: Record<string, any>;
  preferredCode?: string | null;
  maxAttempts?: number;
}): Promise<any> {
  const maxAttempts = params.maxAttempts ?? 6;
  const orgId = params.organizationId;
  let codeToUse = params.preferredCode ? String(params.preferredCode).trim() : '';

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (!codeToUse) {
      codeToUse = await nextSequentialCode({
        organizationId: orgId,
        entity: 'CANDIDATE',
        prefix: 'CAND',
        startAt: 1000,
      });
    }

    try {
      return await prisma.candidate.create({
        data: {
          ...params.candidateData,
          candidateCode: codeToUse,
        } as any,
        ...(params.include ? { include: params.include } : {}),
      });
    } catch (err: any) {
      if (isPrismaUniqueConstraintError(err, 'org_code') || isPrismaUniqueConstraintError(err, 'candidate_code')) {
        invalidateSequenceCache({
          organizationId: orgId,
          entity: 'CANDIDATE',
          prefix: 'CAND',
        });
        codeToUse = '';
        if (attempt < maxAttempts - 1) {
          continue;
        }
      }
      throw err;
    }
  }

  throw new Error('Unable to allocate a unique candidate organization code after retries.');
}

export async function resolveOrCreateCandidateInDb(
  input: ResolveCandidateInput
): Promise<{
  outcome: CandidateResolutionOutcome;
  candidate: any;
  isDuplicateInTargetJob: boolean;
}> {
  const rawOrgId = input.organizationId;
  const organizationId = (await resolveAuditOrgId(prisma, rawOrgId)) || rawOrgId || 'org-tasknera';
  const { jobId, createdBy, fileHash, fileMd5, fileName, profile, rawText, source } = input;
  const cleanEmail = normalizeEmail(profile?.email);
  const cleanPhone = normalizePhone(profile?.phone);
  const dbJobId = jobId && jobId !== 'pool' && isUuid(jobId) ? jobId : null;
  const safeName =
    profile?.name && !isInvalidCandidateName(profile.name)
      ? profile.name.trim()
      : cleanFileNameForDisplay(fileName);
  const stage: ProcessingStage = input.processingStage || 'extracted';
  const parsingStatus = stageToParsingStatus(stage);

  const lockKeys = [
    fileHash ? `org:${organizationId}:hash:${fileHash}` : '',
    cleanEmail ? `org:${organizationId}:email:${cleanEmail}` : '',
    cleanPhone ? `org:${organizationId}:phone:${cleanPhone}` : '',
    input.candidateId && isUuid(input.candidateId) ? `cand:${input.candidateId}` : '',
  ];

  return withIdentityLock(lockKeys, async () => {
    const existing = await findExistingCandidateByIdentity({
      organizationId,
      candidateId: input.candidateId,
      fileHash,
      fileMd5,
      email: cleanEmail,
      phone: profile?.phone,
    });

    if (existing) {
      const sameFileHash = Boolean(existing.file_hash && fileHash && existing.file_hash === fileHash);
      const wasFailed =
        existing.parsing_status === 'FAILED' ||
        existing.parsing_status === 'PROCESSING' ||
        existing.parsing_status === 'UPLOADED' ||
        !(existing.raw_text && existing.raw_text.trim().length > 20);

      const isAlreadyLinkedToJob = Boolean(
        dbJobId &&
        (existing.job_id === dbJobId ||
          (Array.isArray(existing.applications) && existing.applications.some((a: any) => a.job_id === dbJobId)))
      );

      // Same exact file already parsed in this job -> controlled duplicate
      if (sameFileHash && !wasFailed && isAlreadyLinkedToJob) {
        return {
          outcome: 'REUSED_EXISTING_IN_JOB',
          candidate: existing,
          isDuplicateInTargetJob: true,
        };
      }

      // Same exact file already parsed for a DIFFERENT job -> link to this job without duplicating candidate row
      if (sameFileHash && !wasFailed && !isAlreadyLinkedToJob) {
        if (dbJobId) {
          const existingPair = await prisma.candidateApplication.findUnique({ where: { job_id_candidate_id: { job_id: dbJobId, candidate_id: existing.id } }, select: { applicationCode: true } }).catch(() => null);
          const nextAppCode = existingPair?.applicationCode || await generateNextApplicationCode(organizationId);
          const linkedApp = await prisma.candidateApplication.upsert({
            where: { job_id_candidate_id: { job_id: dbJobId, candidate_id: existing.id } },
            update: { organizationId, status: 'active', ...(!existingPair?.applicationCode ? { applicationCode: nextAppCode } : {}) },
            create: {
              applicationCode: nextAppCode,
              organizationId,
              job_id: dbJobId,
              candidate_id: existing.id,
              stage: 'PARSED',
              currentStage: normalizeToApplicationStage('PARSED'),
              assignedRecruiterId: isUuid(createdBy) ? createdBy : null,
              source: source || existing.source || 'manual_upload',
              status: 'active',
            },
          }).catch(() => null);
          if (linkedApp) {
            await recordApplicationEvent({
              organizationId,
              applicationId: linkedApp.id,
              candidateId: existing.id,
              jobId: dbJobId,
              eventType: 'APPLICATION_CREATED',
              toStage: linkedApp.currentStage,
              title: 'Existing candidate profile linked to job',
              actorId: isUuid(createdBy) ? createdBy : null,
              eventKey: `app_created:${linkedApp.id}`,
            });
          }
        }
        return {
          outcome: 'LINKED_FROM_EXISTING',
          candidate: existing,
          isDuplicateInTargetJob: false,
        };
      }

      // Updated CV version (same email/phone, newer/different file_hash) OR recovering previously FAILED candidate -> update in-place!
      const mergedEmail = cleanEmail || existing.email;
      const mergedPhone = profile?.phone?.trim() || existing.phone;
      const mergedHash = fileHash || existing.file_hash;
      const canonicalKey = buildCandidateCanonicalKey({
        id: existing.id,
        email: mergedEmail,
        phone: mergedPhone,
        fileHash: mergedHash,
      });

      const updated = await prisma.candidate.update({
        where: { id: existing.id },
        data: {
          job_id: existing.job_id || dbJobId,
          name: !isInvalidCandidateName(safeName) ? safeName : existing.name,
          email: mergedEmail,
          normalizedEmail: normalizeEmailNullable(mergedEmail),
          phone: mergedPhone,
          normalizedPhone: normalizePhoneNullable(mergedPhone),
          canonicalKey,
          location: profile?.location?.trim() || existing.location,
          total_experience: profile?.totalExperience || existing.total_experience,
          relevant_experience: profile?.relevantExperience || profile?.totalExperience || existing.relevant_experience,
          current_title: profile?.currentTitle?.trim() || existing.current_title,
          current_company: profile?.currentCompany?.trim() || existing.current_company,
          summary: profile?.summary?.trim() || existing.summary,
          resume_file_url: decodeUploadedFileName(fileName) || existing.resume_file_url,
          primaryResumeUrl: decodeUploadedFileName(fileName) || existing.primaryResumeUrl || existing.resume_file_url,
          file_hash: mergedHash,
          raw_text: rawText && rawText.length > 0 ? rawText : existing.raw_text,
          parsing_status: parsingStatus,
          processing_stage: stage,
          error_message: stage === 'failed' ? existing.error_message : null,
        } as any,
        include: { applications: true, evaluations: { orderBy: { createdAt: 'desc' }, take: 5 }, skills: true, experiences: true, education: true },
      });

      if (dbJobId) {
        const existingPair = await prisma.candidateApplication.findUnique({ where: { job_id_candidate_id: { job_id: dbJobId, candidate_id: updated.id } }, select: { applicationCode: true } }).catch(() => null);
        const nextAppCode = existingPair?.applicationCode || await generateNextApplicationCode(organizationId);
        const upsertedApp = await prisma.candidateApplication.upsert({
          where: { job_id_candidate_id: { job_id: dbJobId, candidate_id: updated.id } },
          update: { organizationId, status: 'active', ...(!existingPair?.applicationCode ? { applicationCode: nextAppCode } : {}) },
          create: {
            applicationCode: nextAppCode,
            organizationId,
            job_id: dbJobId,
            candidate_id: updated.id,
            stage: 'PARSED',
            currentStage: normalizeToApplicationStage('PARSED'),
            assignedRecruiterId: isUuid(createdBy) ? createdBy : null,
            source: source || 'manual_upload',
            status: 'active',
          },
        }).catch(() => null);
        if (upsertedApp) {
          await recordApplicationEvent({
            organizationId,
            applicationId: upsertedApp.id,
            candidateId: updated.id,
            jobId: dbJobId,
            eventType: wasFailed ? 'APPLICATION_RECOVERED' : 'CV_VERSION_UPDATED',
            toStage: upsertedApp.currentStage,
            title: wasFailed ? 'Candidate profile recovered from failed parse' : 'Candidate CV updated on profile',
            actorId: isUuid(createdBy) ? createdBy : null,
          });
        }
      }

      return {
        outcome: wasFailed ? 'RECOVERED_FAILED' : 'UPDATED_CV_VERSION',
        candidate: updated,
        isDuplicateInTargetJob: false,
      };
    }

    // No existing candidate matches verified identity -> create single authoritative Candidate record
    const newId = crypto.randomUUID();
    const initialEmail = cleanEmail || null;
    const initialPhone = profile?.phone?.trim() || null;
    const initialHash = fileHash || null;
    const canonicalKey = buildCandidateCanonicalKey({
      id: newId,
      email: initialEmail,
      phone: initialPhone,
      fileHash: initialHash,
    });

    let created: any;
    try {
      created = await createCandidateWithUniqueCode({
        organizationId,
        candidateData: {
          id: newId,
          job_id: dbJobId,
          organizationId,
          name: safeName,
          email: initialEmail,
          normalizedEmail: normalizeEmailNullable(initialEmail),
          phone: initialPhone,
          normalizedPhone: normalizePhoneNullable(initialPhone),
          canonicalKey,
          location: profile?.location?.trim() || null,
          total_experience: profile?.totalExperience || null,
          relevant_experience: profile?.relevantExperience || profile?.totalExperience || null,
          current_title: profile?.currentTitle?.trim() || null,
          current_company: profile?.currentCompany?.trim() || null,
          summary: profile?.summary?.trim() || null,
          resume_file_url: decodeUploadedFileName(fileName),
          primaryResumeUrl: decodeUploadedFileName(fileName),
          file_hash: initialHash,
          raw_text: rawText || '',
          parsing_status: parsingStatus,
          processing_stage: stage,
          source: source || 'manual_upload',
          created_by: createdBy,
        },
        include: { applications: true, evaluations: true, skills: true, experiences: true, education: true },
      });
    } catch (createErr: any) {
      // Multi-instance race on email/phone/file_hash/canonical_key -> recover existing record cleanly
      if (isPrismaUniqueConstraintError(createErr)) {
        const racedExisting = await findExistingCandidateByIdentity({
          organizationId,
          fileHash,
          fileMd5,
          email: cleanEmail,
          phone: profile?.phone,
        });
        if (racedExisting) {
          if (dbJobId) {
            const existingPair = await prisma.candidateApplication.findUnique({ where: { job_id_candidate_id: { job_id: dbJobId, candidate_id: racedExisting.id } }, select: { applicationCode: true } }).catch(() => null);
            const nextAppCode = existingPair?.applicationCode || await generateNextApplicationCode(organizationId);
            await prisma.candidateApplication.upsert({
              where: { job_id_candidate_id: { job_id: dbJobId, candidate_id: racedExisting.id } },
              update: { organizationId, status: 'active', ...(!existingPair?.applicationCode ? { applicationCode: nextAppCode } : {}) },
              create: {
                applicationCode: nextAppCode,
                organizationId,
                job_id: dbJobId,
                candidate_id: racedExisting.id,
                stage: 'PARSED',
                currentStage: normalizeToApplicationStage('PARSED'),
                assignedRecruiterId: isUuid(createdBy) ? createdBy : null,
                source: source || 'manual_upload',
                status: 'active',
              },
            }).catch(() => null);
          }
          return {
            outcome: 'LINKED_FROM_EXISTING',
            candidate: racedExisting,
            isDuplicateInTargetJob: false,
          };
        }
      }
      throw createErr;
    }

    if (dbJobId) {
      const initialStageStr = parsingStatus === 'PARSED' ? 'PARSED' : 'SOURCED';
      const nextAppCode = await generateNextApplicationCode(organizationId);
      const createdApp = await prisma.candidateApplication.upsert({
        where: { job_id_candidate_id: { job_id: dbJobId, candidate_id: created.id } },
        update: { organizationId, stage: initialStageStr, currentStage: normalizeToApplicationStage(initialStageStr), status: 'active' },
        create: {
          applicationCode: nextAppCode,
          organizationId,
          job_id: dbJobId,
          candidate_id: created.id,
          stage: initialStageStr,
          currentStage: normalizeToApplicationStage(initialStageStr),
          assignedRecruiterId: isUuid(createdBy) ? createdBy : null,
          source: source || 'manual_upload',
          status: 'active',
        },
      }).catch(() => null);
      if (createdApp) {
        await recordApplicationEvent({
          organizationId,
          applicationId: createdApp.id,
          candidateId: created.id,
          jobId: dbJobId,
          eventType: 'APPLICATION_CREATED',
          toStage: createdApp.currentStage,
          title: 'Application created from CV upload',
          actorId: isUuid(createdBy) ? createdBy : null,
          eventKey: `app_created:${createdApp.id}`,
        });
      }
    }

    return {
      outcome: 'CREATED',
      candidate: created,
      isDuplicateInTargetJob: false,
    };
  });
}

// ── Child Relations Sync ───────────────────────────────────────────────────────

export async function syncCandidateChildRelations(targetId: string, profile: Partial<CandidateParsedProfile>): Promise<void> {
  if (!targetId || !isUuid(targetId)) return;

  if (Array.isArray(profile.skills) && profile.skills.length > 0) {
    const cleanSkills = Array.from(new Set(profile.skills.map((s) => String(s || '').trim()).filter(Boolean)));
    await prisma.candidateSkill.deleteMany({ where: { candidate_id: targetId } }).catch(() => null);
    await prisma.candidateSkill.createMany({
      data: cleanSkills.map((s) => ({ candidate_id: targetId, skill: s })),
    }).catch(() => null);
  }

  if (Array.isArray(profile.experience) && profile.experience.length > 0) {
    await prisma.candidateExperience.deleteMany({ where: { candidate_id: targetId } }).catch(() => null);
    await prisma.candidateExperience.createMany({
      data: profile.experience.map((ex: any) => ({
        candidate_id: targetId,
        company: ex.company || 'Organization',
        title: ex.title || 'Role',
        duration: ex.duration || '',
        description: ex.description || '',
        start_date: ex.startDate || ex.start_date || '',
        end_date: ex.endDate || ex.end_date || '',
      })),
    }).catch(() => null);
  }

  if (Array.isArray(profile.education) && profile.education.length > 0) {
    await prisma.candidateEducation.deleteMany({ where: { candidate_id: targetId } }).catch(() => null);
    await prisma.candidateEducation.createMany({
      data: profile.education.map((edu: any) => ({
        candidate_id: targetId,
        degree: edu.degree || 'Degree',
        institution: edu.institution || 'Institution',
        field: edu.field || '',
      })),
    }).catch(() => null);
  }

  if (Array.isArray(profile.certifications) && profile.certifications.length > 0) {
    const certs = Array.from(
      new Set(
        profile.certifications
          .map((c: any) => (typeof c === 'string' ? c : c?.name))
          .map((s: any) => String(s || '').trim())
          .filter(Boolean)
      )
    );
    if (certs.length > 0) {
      await prisma.candidateCertification.deleteMany({ where: { candidate_id: targetId } }).catch(() => null);
      await prisma.candidateCertification.createMany({
        data: certs.map((certification) => ({ candidate_id: targetId, certification })),
      }).catch(() => null);
    }
  }
}

// ── Safe Duplicate Scanner & Cleanup (Never Merges by Name Alone!) ─────────────

export interface DuplicateGroupPreview {
  matchBasis: 'file_hash' | 'email' | 'phone';
  matchKey: string;
  primaryCandidateId: string;
  primaryName: string | null;
  duplicateCandidateIds: string[];
  candidates: Array<{
    id: string;
    name: string | null;
    email: string | null;
    phone: string | null;
    fileHash: string | null;
    parsingStatus: string;
    completenessScore: number;
    evaluationCount: number;
    applicationCount: number;
  }>;
}

export async function scanAndCleanupDuplicateCandidates(params: {
  organizationId: string;
  isSuperAdmin?: boolean;
  dryRun?: boolean;
}): Promise<{
  dryRun: boolean;
  duplicateGroups: DuplicateGroupPreview[];
  mergedGroupsCount: number;
  removedCandidateCount: number;
}> {
  const dryRun = params.dryRun !== false;
  const orgFilter = params.isSuperAdmin ? undefined : buildOrgFilter(params.organizationId);

  const allCands = await prisma.candidate.findMany({
    where: orgFilter ? { organizationId: orgFilter } : undefined,
    include: {
      skills: { select: { id: true } },
      experiences: { select: { id: true } },
      education: { select: { id: true } },
      evaluations: { select: { id: true, score: true } },
      applications: { select: { id: true, job_id: true, stage: true, match_score: true } },
    },
    orderBy: { created_at: 'asc' },
  });

  // Disjoint-set union across ONLY verified identity signals (file_hash, email, phone — never name alone!)
  const parent = new Map<string, string>();
  const basisMap = new Map<string, { basis: 'file_hash' | 'email' | 'phone'; key: string }>();
  for (const c of allCands) parent.set(c.id, c.id);

  const find = (x: string): string => {
    let p = parent.get(x) || x;
    while (p !== (parent.get(p) || p)) p = parent.get(p) || p;
    parent.set(x, p);
    return p;
  };
  const union = (a: string, b: string, basis: 'file_hash' | 'email' | 'phone', key: string) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) {
      parent.set(rb, ra);
      basisMap.set(ra, basisMap.get(ra) || { basis, key });
    }
  };

  const firstByHash = new Map<string, string>();
  const firstByEmail = new Map<string, string>();
  const firstByPhone = new Map<string, string>();

  for (const c of allCands) {
    if (c.file_hash && c.file_hash.trim()) {
      const h = c.file_hash.trim().toLowerCase();
      if (firstByHash.has(h)) union(firstByHash.get(h)!, c.id, 'file_hash', h);
      else firstByHash.set(h, c.id);
    }
    const em = normalizeEmail(c.email);
    if (em) {
      if (firstByEmail.has(em)) union(firstByEmail.get(em)!, c.id, 'email', em);
      else firstByEmail.set(em, c.id);
    }
    const ph = normalizePhone(c.phone);
    if (ph) {
      if (firstByPhone.has(ph)) union(firstByPhone.get(ph)!, c.id, 'phone', ph);
      else firstByPhone.set(ph, c.id);
    }
  }

  const groupsByRoot = new Map<string, typeof allCands>();
  for (const c of allCands) {
    const root = find(c.id);
    const arr = groupsByRoot.get(root) || [];
    arr.push(c);
    groupsByRoot.set(root, arr);
  }

  const computeCompleteness = (c: any): number => {
    let pts = 0;
    if (c.parsing_status === 'PARSED') pts += 50;
    if (c.email) pts += 15;
    if (c.phone) pts += 10;
    if (c.raw_text && c.raw_text.length > 50) pts += 15;
    pts += Math.min(20, (c.skills?.length || 0) * 2);
    pts += (c.experiences?.length || 0) * 5;
    pts += (c.evaluations?.length || 0) * 25;
    pts += (c.applications?.length || 0) * 5;
    return pts;
  };

  const duplicateGroups: DuplicateGroupPreview[] = [];
  let mergedGroupsCount = 0;
  let removedCandidateCount = 0;

  for (const [root, members] of groupsByRoot.entries()) {
    if (members.length < 2) continue;

    const sorted = [...members].sort((a, b) => computeCompleteness(b) - computeCompleteness(a));
    const primary = sorted[0];
    const dupes = sorted.slice(1);
    const meta = basisMap.get(root) || { basis: 'file_hash', key: primary.file_hash || primary.email || primary.id };

    duplicateGroups.push({
      matchBasis: meta.basis,
      matchKey: meta.key,
      primaryCandidateId: primary.id,
      primaryName: primary.name,
      duplicateCandidateIds: dupes.map((d) => d.id),
      candidates: sorted.map((c) => ({
        id: c.id,
        name: c.name,
        email: c.email,
        phone: c.phone,
        fileHash: c.file_hash,
        parsingStatus: c.parsing_status,
        completenessScore: computeCompleteness(c),
        evaluationCount: c.evaluations?.length || 0,
        applicationCount: c.applications?.length || 0,
      })),
    });

    if (!dryRun) {
      const dupeIds = dupes.map((d) => d.id);
      // Merge missing scalar fields onto primary safely
      await prisma.candidate.update({
        where: { id: primary.id },
        data: {
          email: primary.email || dupes.find((d) => d.email)?.email || null,
          phone: primary.phone || dupes.find((d) => d.phone)?.phone || null,
          location: primary.location || dupes.find((d) => d.location)?.location || null,
          current_title: primary.current_title || dupes.find((d) => d.current_title)?.current_title || null,
          current_company: primary.current_company || dupes.find((d) => d.current_company)?.current_company || null,
          total_experience: primary.total_experience || dupes.find((d) => d.total_experience)?.total_experience || null,
          summary: primary.summary || dupes.find((d) => d.summary)?.summary || null,
          raw_text:
            primary.raw_text && primary.raw_text.length > 30
              ? primary.raw_text
              : dupes.find((d) => d.raw_text && d.raw_text.length > 30)?.raw_text || primary.raw_text,
          file_hash: primary.file_hash || dupes.find((d) => d.file_hash)?.file_hash || null,
        },
      });

      // Safely re-link evaluations, job applications, submissions, feedbacks, tasks, offers, events, docs & notes to primary
      for (const d of dupes) {
        for (const app of d.applications || []) {
          const existsOnPrimary = (primary.applications || []).some((pa: any) => pa.job_id === app.job_id);
          if (!existsOnPrimary) {
            await prisma.candidateApplication.upsert({
              where: { job_id_candidate_id: { job_id: app.job_id, candidate_id: primary.id } },
              update: { match_score: app.match_score ?? undefined },
              create: {
                organizationId: primary.organizationId || 'org-tasknera',
                job_id: app.job_id,
                candidate_id: primary.id,
                stage: app.stage,
                currentStage: normalizeToApplicationStage(app.stage),
                match_score: app.match_score,
                status: 'active',
              },
            }).catch(() => null);
          }
        }
        await prisma.evaluation.updateMany({
          where: { candidateId: d.id },
          data: { candidateId: primary.id },
        }).catch(() => null);
        await prisma.candidateHiringActivity.updateMany({
          where: { candidateId: d.id },
          data: { candidateId: primary.id },
        }).catch(() => null);
        await prisma.submission.updateMany({
          where: { candidateId: d.id },
          data: { candidateId: primary.id },
        }).catch(() => null);
        await prisma.clientFeedback.updateMany({
          where: { candidateId: d.id },
          data: { candidateId: primary.id },
        }).catch(() => null);
        await prisma.task.updateMany({
          where: { candidateId: d.id },
          data: { candidateId: primary.id },
        }).catch(() => null);
        await prisma.offerPlacement.updateMany({
          where: { candidateId: d.id },
          data: { candidateId: primary.id },
        }).catch(() => null);
        await prisma.applicationEvent.updateMany({
          where: { candidateId: d.id },
          data: { candidateId: primary.id },
        }).catch(() => null);
        await prisma.candidateDocument.updateMany({
          where: { candidateId: d.id },
          data: { candidateId: primary.id },
        }).catch(() => null);
        await prisma.candidateNote.updateMany({
          where: { candidateId: d.id },
          data: { candidateId: primary.id },
        }).catch(() => null);
      }

      await prisma.candidateSkill.deleteMany({ where: { candidate_id: { in: dupeIds } } }).catch(() => null);
      await prisma.candidateExperience.deleteMany({ where: { candidate_id: { in: dupeIds } } }).catch(() => null);
      await prisma.candidateEducation.deleteMany({ where: { candidate_id: { in: dupeIds } } }).catch(() => null);
      await prisma.candidateCertification.deleteMany({ where: { candidate_id: { in: dupeIds } } }).catch(() => null);
      await prisma.candidateLanguage.deleteMany({ where: { candidate_id: { in: dupeIds } } }).catch(() => null);
      await prisma.candidateProject.deleteMany({ where: { candidate_id: { in: dupeIds } } }).catch(() => null);
      await prisma.candidateApplication.deleteMany({ where: { candidate_id: { in: dupeIds } } }).catch(() => null);
      await prisma.clientCandidateShareItem.deleteMany({ where: { candidateId: { in: dupeIds } } }).catch(() => null);
      await prisma.bulkCvItem.updateMany({ where: { candidateId: { in: dupeIds } }, data: { candidateId: primary.id } }).catch(() => null);
      await prisma.candidate.deleteMany({ where: { id: { in: dupeIds } } });

      mergedGroupsCount += 1;
      removedCandidateCount += dupeIds.length;
    }
  }

  return {
    dryRun,
    duplicateGroups,
    mergedGroupsCount,
    removedCandidateCount,
  };
}
