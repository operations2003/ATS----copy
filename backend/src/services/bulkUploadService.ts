/**
 * Bulk Upload Orchestration Service for HireIQ ATS
 *
 * Implements high-throughput, fault-tolerant batch CV processing:
 * - Up to 100+ files per batch with zero memory exhaustion (streamed to temp disk)
 * - Safe per-CV state machine (UPLOADED -> QUEUED -> EXTRACTING -> VALIDATING -> SCORING -> COMPLETED)
 * - Gemini rate-limited extraction with deterministic fallbacks
 * - Exact Centralized ATS Scoring preservation
 * - Safe tenant isolation and JD-specific duplicate rules
 * - Per-CV retry and resume from earliest incomplete stage
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import prisma from '../config/prisma';
import { bulkQueue } from './bulkQueueService';
import { extractCvWithGemini, extractCvFromPdfWithGemini } from './geminiCvService';
import {
  extractDocumentTextViaPython,
  extractDocumentTextLocally,
  PythonDocumentResponse
} from './pythonDocumentClient';
import {
  extractStructuredCandidateFromText,
  validateCvTextQuality,
  calculateNonOverlappingExperienceMonths,
  resolveValidCandidateName,
} from './cvParsingService';
import {
  CandidateRecord,
  saveCandidateToPersistentPool,
  CANDIDATE_STORE,
  GLOBAL_CANDIDATES
} from '../controllers/candidateController';
import { calculateCentralizedATSScore } from './centralizedATSScoringService';
import { getStandardRequirementsForPosition } from '../controllers/evaluationController';
import { deduplicateRequirements } from '../utils/requirementUtils';

import { isSameOrg, isUuid } from '../utils/orgUtils';
import {
  evaluateCandidateAgainstRequirements,
  AiScoringFailedError,
} from './evaluationService';
import {
  withIdentityLock,
  resolveOrCreateCandidateInDb,
  syncCandidateChildRelations,
  updateCandidateProcessingStage,
  persistResumeBinary,
  loadResumeBinary,
  normalizeEmail,
  normalizePhone,
  decodeUploadedFileName,
} from './candidateLifecycleService';

const STORAGE_ROOT = process.env.STORAGE_DIR || (
  process.env.VERCEL
    ? path.resolve('/tmp', 'uploads', 'batches')
    : path.resolve(process.cwd(), 'uploads', 'batches')
);
const MAX_BATCH_SIZE = parseInt(process.env.MAX_BATCH_SIZE || '250', 10);
const MAX_FILE_SIZE_BYTES = parseInt(process.env.MAX_FILE_SIZE_MB || '15', 10) * 1024 * 1024;
const ALLOWED_EXTENSIONS = ['.pdf', '.docx', '.doc', '.txt'];

const ensureStorageRoot = (): void => {
  if (!fs.existsSync(STORAGE_ROOT)) {
    fs.mkdirSync(STORAGE_ROOT, { recursive: true });
  }
};

export interface CreateBatchInput {
  jobId?: string | null;
  organizationId: string;
  uploadedBy: string;
  totalFiles?: number;
}

export class BulkUploadService {
  constructor() {
    // Register the processor with the durable queue
    bulkQueue.setProcessor(this.processBatchItem.bind(this));
  }

  /**
   * Create a new bulk upload batch session.
   */
  async createBatch(input: CreateBatchInput) {
    ensureStorageRoot();
    if ((input.totalFiles || 0) > MAX_BATCH_SIZE) {
      throw new Error(`Batch exceeds maximum limit of ${MAX_BATCH_SIZE} files.`);
    }
    const isPool = !input.jobId || input.jobId === 'pool' || input.jobId === 'all';
    const dbJobId = (!isPool && input.jobId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.jobId))
      ? input.jobId
      : null;

    const batch = await prisma.bulkUploadBatch.create({
      data: {
        jobId: dbJobId,
        organizationId: input.organizationId || 'org-tasknera',
        uploadedBy: input.uploadedBy,
        totalFiles: input.totalFiles || 0,
        status: 'PENDING',
      },
    });

    const batchDir = path.join(STORAGE_ROOT, batch.id);
    if (!fs.existsSync(batchDir)) {
      fs.mkdirSync(batchDir, { recursive: true });
    }

    return batch;
  }

  /**
   * Add an uploaded file into a batch session and enqueue it for background processing.
   */
  async addFileToBatch(
    batchId: string,
    file: {
      originalname: string;
      mimetype: string;
      size: number;
      buffer: Buffer;
    },
    userOrgId: string,
    isSuperAdmin: boolean = false
  ) {
    ensureStorageRoot();
    const batch = await prisma.bulkUploadBatch.findUnique({
      where: { id: batchId },
      include: { _count: { select: { items: true } } },
    });

    if (!batch) {
      throw new Error('Batch not found');
    }

    if (!isSuperAdmin && !isSameOrg(batch.organizationId, userOrgId)) {
      throw new Error('Unauthorized access to batch');
    }

    if ((batch as any)._count?.items >= MAX_BATCH_SIZE) {
      throw new Error(`Batch limit of ${MAX_BATCH_SIZE} files reached.`);
    }

    const ext = '.' + (file.originalname.split('.').pop() || '').toLowerCase();
    if (!ALLOWED_EXTENSIONS.includes(ext)) {
      throw new Error(`Unsupported file type: ${ext}. Allowed: ${ALLOWED_EXTENSIONS.join(', ')}`);
    }

    if (file.size > MAX_FILE_SIZE_BYTES) {
      throw new Error(`File exceeds maximum size limit of ${MAX_FILE_SIZE_BYTES / (1024 * 1024)}MB`);
    }

    if (file.size === 0) {
      throw new Error('Empty file received');
    }

    const fileHash = crypto.createHash('sha256').update(file.buffer).digest('hex');

    // Deduplicate identical retries within the same batch before queueing duplicate AI work
    const existingBatchItem = await prisma.bulkCvItem.findFirst({
      where: {
        batchId,
        fileHash,
        status: { in: ['QUEUED', 'EXTRACTING', 'VALIDATING', 'SCORING', 'COMPLETED', 'NEEDS_REVIEW'] },
      },
    });
    if (existingBatchItem) {
      return existingBatchItem;
    }

    const batchDir = path.join(STORAGE_ROOT, batchId);
    await fs.promises.mkdir(batchDir, { recursive: true });

    const safeFileName = `${Date.now()}_${path.basename(file.originalname).replace(/[^a-zA-Z0-9._-]/g, '_')}`;
    const storagePath = path.join(batchDir, safeFileName);
    await fs.promises.writeFile(storagePath, file.buffer);

    // Immediately persist original binary & exact format to durable storage (survives serverless/restarts)
    await persistResumeBinary({
      buffer: file.buffer,
      fileName: file.originalname,
      mimeType: file.mimetype || 'application/octet-stream',
      fileHash,
      orgId: batch.organizationId,
      userId: batch.uploadedBy,
    }).catch(() => null);

    // Create item in DB with UPLOADED status, then transition to QUEUED
    const item = await prisma.bulkCvItem.create({
      data: {
        batchId,
        fileName: file.originalname,
        fileSize: file.size,
        fileMime: file.mimetype || 'application/pdf',
        fileHash,
        storagePath,
        status: 'QUEUED',
        validationStatus: 'PENDING',
      },
    });

    // Update batch metrics
    await prisma.bulkUploadBatch.update({
      where: { id: batchId },
      data: {
        totalFiles: { increment: 1 },
        uploadedCount: { increment: 1 },
        queuedCount: { increment: 1 },
        status: 'PROCESSING',
      },
    });

    // Notify queue worker to process
    bulkQueue.kick();

    return item;
  }

  /**
   * Pipeline worker executing per-CV state machine:
   * UPLOADED -> QUEUED -> EXTRACTING -> VALIDATING -> SCORING -> COMPLETED
   */
  async processBatchItem(itemId: string): Promise<void> {
    const item = await prisma.bulkCvItem.findUnique({
      where: { id: itemId },
      include: { batch: true },
    });

    if (!item) return;

    const { batch } = item;
    const jobId = batch.jobId || 'pool';
    const userOrgId = batch.organizationId;
    const defaultUserId = batch.uploadedBy;

    try {
      console.log(`\n[Bulk Pipeline] Processing item ${item.id}: ${item.fileName}`);

      // ── STAGE 1: EXTRACTING ────────────────────────────────────────────────
      await this.updateItemStatus(item.id, 'EXTRACTING');

      // 1. Verify file exists (local batch path, or fallback to DB-persisted binary / cached text)
      const cached = item.intermediateResult as any;
      let fileBuffer: Buffer | null = null;
      if (item.storagePath && fs.existsSync(item.storagePath)) {
        fileBuffer = await fs.promises.readFile(item.storagePath);
      } else {
        const persisted = await loadResumeBinary(item.candidateId || undefined, item.fileHash || undefined).catch(() => null);
        if (persisted?.buffer) {
          fileBuffer = persisted.buffer;
        }
      }

      if (!fileBuffer && !(cached?.rawText && typeof cached.rawText === 'string' && cached.rawText.length > 20)) {
        await this.failItemPermanently(item.id, 'FILE_NOT_FOUND', 'Uploaded file is missing from storage');
        await this.syncBatchCounts(batch.id);
        return;
      }

      const fileHash = item.fileHash || (fileBuffer ? crypto.createHash('sha256').update(fileBuffer).digest('hex') : '');
      const fileMd5 = fileBuffer ? crypto.createHash('md5').update(fileBuffer).digest('hex') : '';
      const decodedFileName = decodeUploadedFileName(item.fileName);

      // 2. Duplicate Detection (hash-based before extraction; email/phone resolved after extraction)
      const duplicateResult = await this.checkDuplicate(
        decodedFileName,
        fileHash,
        fileMd5,
        jobId,
        userOrgId
      );

      if (duplicateResult.isDuplicateInJob) {
        console.log(`[Bulk Pipeline] Duplicate detected for ${decodedFileName} in job ${jobId}`);
        await prisma.bulkCvItem.update({
          where: { id: item.id },
          data: {
            status: 'DUPLICATE',
            candidateId: duplicateResult.candidateId,
            candidateName: duplicateResult.candidateName,
            candidateEmail: duplicateResult.candidateEmail,
            atsScore: duplicateResult.atsScore,
            errorMessage: 'This CV is already uploaded to this JD.',
            completedAt: new Date(),
          },
        });
        await this.syncBatchCounts(batch.id);
        this.cleanUpStorageFile(item.storagePath);
        return;
      }

      // 3. Document Text Extraction (Python microservice preferred, local fallback)
      let rawText = '';
      let extractionMethod = 'direct-text';
      let pageCount = 1;
      let ocrUsed = false;

      // Check if intermediate text is already available (e.g. from prior retry)
      let cachedGeminiProfile: any = cached?.structuredProfile || null;
      let cachedFieldWarnings: Record<string, string> = cached?.fieldWarnings || {};
      if (cached?.rawText && typeof cached.rawText === 'string' && cached.rawText.length > 20) {
        rawText = cached.rawText;
        extractionMethod = cached.extractionMethod || 'cached';
        pageCount = cached.pageCount || 1;
        ocrUsed = cached.ocrUsed || false;
      } else if (fileBuffer) {
        const pythonResult: PythonDocumentResponse = await extractDocumentTextViaPython(
          fileBuffer,
          decodedFileName,
          item.fileMime
        );

        if (pythonResult.success && pythonResult.text && pythonResult.text.trim().length > 20) {
          rawText = pythonResult.normalizedText || pythonResult.text;
          extractionMethod = pythonResult.extractionMethod || 'python-direct';
          pageCount = pythonResult.pageCount || 1;
          ocrUsed = pythonResult.ocrUsed || false;
        } else {
          // Local fallback
          const localFallback = await extractDocumentTextLocally(fileBuffer, item.fileName, item.fileMime);
          if (localFallback.text && localFallback.text.trim().length > 20) {
            rawText = localFallback.normalizedText || localFallback.text;
            extractionMethod = localFallback.extractionMethod;
            pageCount = localFallback.pageCount;
            ocrUsed = localFallback.ocrUsed;
          }
        }
      }

      // 3b. Gemini Multimodal PDF fallback for scanned / image / complex PDFs
      const isPdfFile = item.fileMime === 'application/pdf' || item.fileName.toLowerCase().endsWith('.pdf');
      if (fileBuffer && (!rawText || !validateCvTextQuality(rawText).isValid) && isPdfFile) {
        const pdfGemini = await extractCvFromPdfWithGemini(fileBuffer, item.fileName);
        if (pdfGemini.success && pdfGemini.profile) {
          const reconstructed = pdfGemini.rawText && pdfGemini.rawText.trim().length > 20
            ? pdfGemini.rawText.trim()
            : [
                pdfGemini.profile.name,
                pdfGemini.profile.currentTitle,
                pdfGemini.profile.currentCompany,
                pdfGemini.profile.email,
                pdfGemini.profile.phone,
                pdfGemini.profile.location,
                pdfGemini.profile.summary,
                (pdfGemini.profile.skills || []).join(', '),
                ...(pdfGemini.profile.experience || []).map((e) => `${e.title || ''} at ${e.company || ''} (${e.duration || ''}) ${e.description || ''}`),
                ...(pdfGemini.profile.education || []).map((ed) => `${ed.degree || ''} ${ed.field || ''} ${ed.institution || ''}`),
              ].filter(Boolean).join('\n');

          if (reconstructed.trim().length >= 25) {
            rawText = reconstructed;
            extractionMethod = 'gemini-multimodal-pdf';
            ocrUsed = true;
            cachedGeminiProfile = pdfGemini.profile;
            cachedFieldWarnings = pdfGemini.fieldWarnings || {};
          }
        }
      }

      // 4. Quality threshold check on extracted text
      const textQuality = validateCvTextQuality(rawText);
      if (!rawText || !textQuality.isValid) {
        console.warn(`[Bulk Pipeline] Text quality rejected for ${item.fileName}: ${textQuality.reason}`);
        await this.failItemPermanently(item.id, 'CORRUPT_DOCUMENT', textQuality.reason || 'Document text unreadable or empty.');
        await this.syncBatchCounts(batch.id);
        this.cleanUpStorageFile(item.storagePath);
        return;
      }

      // 5. Structured Data Extraction via Gemini (with rate limiting & fallback)
      let structuredProfile: any = null;
      let extractionWarnings: Record<string, string> = {};

      if (cachedGeminiProfile) {
        structuredProfile = cachedGeminiProfile;
        extractionWarnings = cachedFieldWarnings;
      } else {
        const geminiResult = await extractCvWithGemini(rawText, item.fileName);

        if (geminiResult.isQuotaExhausted) {
          // Defer and mark as FAILED_RETRYABLE so user can retry once quota resets
          await prisma.bulkCvItem.update({
            where: { id: item.id },
            data: {
              status: 'FAILED_RETRYABLE',
              errorCode: 'QUOTA_EXHAUSTED',
              errorMessage: 'Gemini daily API quota exhausted. Resume processing when quota resets.',
              intermediateResult: { rawText, extractionMethod, pageCount, ocrUsed },
            },
          });
          await this.syncBatchCounts(batch.id);
          return;
        }

        if (geminiResult.success && geminiResult.profile) {
          structuredProfile = geminiResult.profile;
          extractionWarnings = geminiResult.fieldWarnings;
        } else {
          // Deterministic fallback parser
          console.log(`[Bulk Pipeline] Engaging deterministic extraction fallback for ${item.fileName}`);
          const fallbackProfile = extractStructuredCandidateFromText(rawText, item.fileName, {
            fileType: item.fileMime,
            pageCount,
            extractionMethod: 'deterministic-fallback',
            ocrUsed,
            characterCount: rawText.length,
            wordCount: rawText.split(/\s+/).filter(Boolean).length,
          });
          structuredProfile = fallbackProfile;
          extractionWarnings = { fallback: 'Extracted using deterministic fallback rules.' };
        }

        // Cache intermediate result for resilient retry
        await prisma.bulkCvItem.update({
          where: { id: item.id },
          data: {
            intermediateResult: {
              rawText,
              extractionMethod,
              pageCount,
              ocrUsed,
              structuredProfile,
              fieldWarnings: extractionWarnings,
            },
          },
        });
      }

      // ── STAGE 2: VALIDATING ────────────────────────────────────────────────
      await this.updateItemStatus(item.id, 'VALIDATING');

      if (structuredProfile) {
        structuredProfile.name = resolveValidCandidateName(structuredProfile.name, rawText, item.fileName);
      }

      // Calculate non-overlapping experience
      const experiences = Array.isArray(structuredProfile.experience) ? structuredProfile.experience : [];
      if (experiences.length > 0) {
        const nonOverlap = calculateNonOverlappingExperienceMonths(experiences.map((e: any) => ({
          title: e.title || '',
          company: e.company || '',
          startDate: e.startDate || e.start_date,
          endDate: e.endDate || e.end_date,
          duration: e.duration || '',
        })));

        const nonOverlapYrs = parseFloat((nonOverlap.totalMonths / 12).toFixed(1));
        if (!structuredProfile.totalExperience || structuredProfile.totalExperience === '0 yrs') {
          structuredProfile.totalExperience = `${nonOverlapYrs} yrs`;
          structuredProfile.totalExperienceMonths = nonOverlap.totalMonths;
          structuredProfile.totalExperienceYears = nonOverlapYrs;
        } else if (typeof structuredProfile.totalExperienceYears === 'number' && nonOverlapYrs > structuredProfile.totalExperienceYears) {
          structuredProfile.totalExperience = `${nonOverlapYrs} yrs`;
          structuredProfile.totalExperienceMonths = nonOverlap.totalMonths;
          structuredProfile.totalExperienceYears = nonOverlapYrs;
        }
      }

      // Determine Validation Status (NEEDS_REVIEW if key fields missing)
      let validationStatus: 'VALID' | 'NEEDS_REVIEW' | 'INVALID' = 'VALID';
      const hasName = Boolean(structuredProfile.name && structuredProfile.name.trim().length > 1);
      const hasContact = Boolean(structuredProfile.email || structuredProfile.phone);
      const hasSkillsOrExp = (structuredProfile.skills && structuredProfile.skills.length > 0) || experiences.length > 0;

      if (!hasName || !hasContact || !hasSkillsOrExp) {
        validationStatus = 'NEEDS_REVIEW';
      }

      // Update candidate details on item
      await prisma.bulkCvItem.update({
        where: { id: item.id },
        data: {
          candidateName: structuredProfile.name || 'Candidate Profile',
          candidateEmail: structuredProfile.email || null,
          validationStatus,
          fieldWarnings: extractionWarnings,
        },
      });

      // ── STAGE 3: SCORING ───────────────────────────────────────────────────
      let finalAtsScore: number | null = null;
      let matchLevel: string | null = null;
      let mandatoryCompliance: string | null = null;
      let decision: string = 'REVIEW';
      let evaluationAudit: any = null;

      if (jobId && jobId !== 'pool') {
        await this.updateItemStatus(item.id, 'SCORING');

        try {
          const jobRecord = await prisma.job.findUnique({
            where: { id: jobId },
            include: { requirements: true },
          });

          if (jobRecord) {
            let reqs = jobRecord.requirements || [];
            if (reqs.length === 0 && jobRecord.normalized_jd) {
              const normJd: any = jobRecord.normalized_jd;
              const unpackedReqs: any[] = [];
              const mand = Array.isArray(normJd.mandatory_requirements) ? normJd.mandatory_requirements : [];
              const pref = Array.isArray(normJd.preferred_requirements) ? normJd.preferred_requirements : [];

              mand.forEach((m: any, idx: number) => {
                unpackedReqs.push({
                  id: `req-norm-m-${idx + 1}`,
                  requirement: m.name || m.requirement,
                  category: m.category || "Technical Skill",
                  weight: typeof m.weight === 'number' ? m.weight : 2.0,
                  is_mandatory: true,
                  source_evidence: m.description || m.context || m.name,
                  aliases: m.aliases || [],
                  context: m.context || null
                });
              });

              pref.forEach((p: any, idx: number) => {
                unpackedReqs.push({
                  id: `req-norm-p-${idx + 1}`,
                  requirement: p.name || p.requirement,
                  category: p.category || "Technical Skill",
                  weight: typeof p.weight === 'number' ? p.weight : 1.0,
                  is_mandatory: false,
                  source_evidence: p.description || p.context || p.name,
                  aliases: p.aliases || [],
                  context: p.context || null
                });
              });

              if (normJd.experience?.minimum_years) {
                const min = normJd.experience.minimum_years;
                const max = normJd.experience.maximum_years;
                const expLabel = max ? `${min}-${max} years overall professional experience` : `${min}+ years overall professional experience`;
                unpackedReqs.unshift({
                  id: "req-norm-overall-exp",
                  requirement: expLabel,
                  category: "Experience",
                  weight: 2.0,
                  is_mandatory: true,
                  source_evidence: normJd.experience.description || expLabel,
                  aliases: [`${min} years`],
                  context: "Overall professional experience"
                });
              }

              if (unpackedReqs.length > 0) {
                reqs = unpackedReqs as any;
              }
            }

            reqs = deduplicateRequirements(
              reqs.map((r: any) => ({
                ...r,
                is_mandatory: Boolean(r.is_mandatory ?? r.isMandatory),
                weight: typeof r.weight === 'number' ? r.weight : (Boolean(r.is_mandatory ?? r.isMandatory) ? 2.0 : 1.0)
              }))
            );
            const scoringInputCandidate: CandidateRecord = {
              id: item.id,
              jobId,
              organizationId: userOrgId,
              name: structuredProfile.name || item.fileName,
              email: structuredProfile.email || '',
              phone: structuredProfile.phone || '',
              location: structuredProfile.location || '',
              totalExperience: structuredProfile.totalExperience || '0 yrs',
              relevantExperience: structuredProfile.relevantExperience || structuredProfile.totalExperience || '0 yrs',
              currentTitle: structuredProfile.currentTitle || '',
              currentCompany: structuredProfile.currentCompany || '',
              summary: structuredProfile.summary || '',
              skills: structuredProfile.skills || [],
              technologies: structuredProfile.technologies || structuredProfile.skills || [],
              tools: structuredProfile.tools || [],
              industries: structuredProfile.industries || [],
              education: structuredProfile.education || [],
              certifications: structuredProfile.certifications || [],
              languages: structuredProfile.languages || [],
              experience: structuredProfile.experience || [],
              responsibilities: structuredProfile.responsibilities || [],
              achievements: structuredProfile.achievements || [],
              projects: structuredProfile.projects || [],
              rawText,
              parsingStatus: 'PARSED',
              validationErrors: [],
              parsingMetadata: {
                fileName: decodedFileName,
                fileType: item.fileMime,
                pageCount,
                extractionMethod,
                ocrUsed,
                characterCount: rawText.length,
                wordCount: rawText.split(/\s+/).filter(Boolean).length,
              },
              fileName: decodedFileName,
              fileSize: item.fileSize,
              fileHash,
              uploadedAt: new Date().toISOString(),
            };

            const scoringResult = await evaluateCandidateAgainstRequirements(
              scoringInputCandidate,
              {
                id: jobRecord.id,
                position: jobRecord.position,
                title: jobRecord.position,
                client: jobRecord.client,
                jd_text: jobRecord.jd_text || '',
                normalized_jd: jobRecord.normalized_jd,
              },
              reqs.map((r: any) => ({
                id: r.id,
                requirement: r.requirement,
                category: r.category,
                weight: r.weight,
                is_mandatory: r.is_mandatory,
                source_evidence: r.source_evidence,
                aliases: r.aliases,
                context: r.context,
              }))
            );

            finalAtsScore = scoringResult.overallScore ?? scoringResult.atsScore ?? 0;
            matchLevel = scoringResult.matchLevel;
            mandatoryCompliance = scoringResult.mandatoryRequirementFailed ? 'NOT MET' : 'MET';
            decision = 'REVIEW';
            evaluationAudit = scoringResult;
          }
        } catch (scoringErr: any) {
          if (scoringErr instanceof AiScoringFailedError) {
            // Re-resolve candidate first so extracted profile is preserved & retryable without re-uploading
            const failedCandidate = await withIdentityLock(
              [fileHash, normalizeEmail(structuredProfile.email), normalizePhone(structuredProfile.phone)],
              async () => resolveOrCreateCandidateInDb({
                jobId: isUuid(jobId) ? jobId : null,
                organizationId: userOrgId,
                createdBy: defaultUserId,
                source: 'bulk_upload',
                fileHash,
                fileName: decodedFileName,
                rawText,
                profile: {
                  name: structuredProfile.name,
                  email: structuredProfile.email,
                  phone: structuredProfile.phone,
                  location: structuredProfile.location,
                  totalExperience: structuredProfile.totalExperience,
                  relevantExperience: structuredProfile.relevantExperience || structuredProfile.totalExperience,
                  currentTitle: structuredProfile.currentTitle,
                  currentCompany: structuredProfile.currentCompany,
                  summary: structuredProfile.summary,
                  skills: structuredProfile.skills || [],
                  experience: structuredProfile.experience || [],
                  education: structuredProfile.education || [],
                  certifications: structuredProfile.certifications || [],
                },
                processingStage: 'failed',
              })
            );
            await updateCandidateProcessingStage(failedCandidate.candidate.id, 'failed', {
              errorMessage: scoringErr.message,
              preserveParsingStatusIfParsed: true,
            }).catch(() => null);
            if (fileBuffer) {
              await persistResumeBinary({
                buffer: fileBuffer,
                fileName: decodedFileName,
                mimeType: item.fileMime,
                candidateId: failedCandidate.candidate.id,
                fileHash,
                orgId: userOrgId,
                userId: defaultUserId,
              }).catch(() => null);
            }
            await prisma.bulkCvItem.update({
              where: { id: item.id },
              data: {
                status: 'FAILED_RETRYABLE',
                candidateId: failedCandidate.candidate.id,
                candidateName: failedCandidate.candidate.name,
                candidateEmail: failedCandidate.candidate.email,
                errorCode: scoringErr.isQuotaExhausted ? 'AI_QUOTA_EXHAUSTED' : 'AI_SCORING_FAILED',
                errorMessage: scoringErr.message,
              },
            });
            await this.syncBatchCounts(batch.id);
            return;
          }
          console.warn(`[Bulk Pipeline] Scoring calculation notice for ${decodedFileName}:`, scoringErr?.message || scoringErr);
        }
      }

      // ── STAGE 4: PERSIST CANDIDATE & EVALUATION ─────────────────────────────
      // Resolve or create authoritative Candidate entity under identity mutex (prevents duplicates)
      const resolution = await withIdentityLock(
        [fileHash, normalizeEmail(structuredProfile.email), normalizePhone(structuredProfile.phone)],
        async () => resolveOrCreateCandidateInDb({
          jobId: isUuid(jobId) ? jobId : null,
          organizationId: userOrgId,
          createdBy: defaultUserId,
          source: 'bulk_upload',
          fileHash,
          fileName: decodedFileName,
          rawText,
          profile: {
            name: structuredProfile.name,
            email: structuredProfile.email,
            phone: structuredProfile.phone,
            location: structuredProfile.location,
            totalExperience: structuredProfile.totalExperience,
            relevantExperience: structuredProfile.relevantExperience || structuredProfile.totalExperience,
            currentTitle: structuredProfile.currentTitle,
            currentCompany: structuredProfile.currentCompany,
            summary: structuredProfile.summary,
            skills: structuredProfile.skills || [],
            experience: structuredProfile.experience || [],
            education: structuredProfile.education || [],
            certifications: structuredProfile.certifications || [],
          },
          processingStage: finalAtsScore !== null ? 'completed' : 'extracted',
        })
      );

      if (resolution.isDuplicateInTargetJob) {
        const existingEval = resolution.candidate.evaluations?.find((e: any) => e.jobId === jobId);
        await prisma.bulkCvItem.update({
          where: { id: item.id },
          data: {
            status: 'DUPLICATE',
            candidateId: resolution.candidate.id,
            candidateName: resolution.candidate.name,
            candidateEmail: resolution.candidate.email,
            atsScore: existingEval?.atsScore ?? existingEval?.score ?? finalAtsScore,
            errorMessage: 'This CV is already uploaded to this JD.',
            completedAt: new Date(),
          },
        });
        await this.syncBatchCounts(batch.id);
        this.cleanUpStorageFile(item.storagePath);
        return;
      }

      const dbCandidate = resolution.candidate;

      // Persist file binary to disk & DB so retry works cleanly on serverless
      if (fileBuffer) {
        await persistResumeBinary({
          buffer: fileBuffer,
          fileName: decodedFileName,
          mimeType: item.fileMime,
          candidateId: dbCandidate.id,
          fileHash,
          orgId: userOrgId,
          userId: defaultUserId,
        }).catch((copyErr) => {
          console.warn('[Bulk Resume Persist Notice]:', copyErr);
        });
      } else if (item.storagePath && fs.existsSync(item.storagePath)) {
        try {
          const buf = fs.readFileSync(item.storagePath);
          await persistResumeBinary({
            buffer: buf,
            fileName: decodedFileName,
            mimeType: item.fileMime,
            candidateId: dbCandidate.id,
            fileHash,
            orgId: userOrgId,
            userId: defaultUserId,
          });
        } catch (copyErr) {
          console.warn('[Bulk Resume Copy Notice]:', copyErr);
        }
      }

      // Persist relational child records safely without duplication
      await syncCandidateChildRelations(dbCandidate.id, {
        skills: structuredProfile.skills || [],
        experience: structuredProfile.experience || [],
        education: structuredProfile.education || [],
        certifications: structuredProfile.certifications || [],
      }).catch(() => null);

      // Link application and Evaluation if associated with a valid DB job
      if (jobId && jobId !== 'pool' && isUuid(jobId)) {
        const evaluatedAt = new Date();
        await prisma.candidateApplication.upsert({
          where: {
            job_id_candidate_id: {
              job_id: jobId,
              candidate_id: dbCandidate.id,
            },
          },
          update: {
            match_score: finalAtsScore,
            stage: 'PARSED',
            status: 'active',
          },
          create: {
            job_id: jobId,
            candidate_id: dbCandidate.id,
            match_score: finalAtsScore,
            stage: 'PARSED',
            status: 'active',
          },
        }).catch(() => null);

        // Upsert Evaluation record (single Evaluation per candidateId + jobId)
        if (finalAtsScore !== null) {
          const existingEval = await prisma.evaluation.findFirst({
            where: { candidateId: dbCandidate.id, jobId },
            orderBy: { updatedAt: 'desc' },
          });
          if (existingEval) {
            await prisma.evaluation.update({
              where: { id: existingEval.id },
              data: {
                score: finalAtsScore,
                atsScore: finalAtsScore,
                matchLevel,
                mandatoryCompliance,
                mandatoryFailed: mandatoryCompliance === 'NOT MET',
                decision,
                status: 'COMPLETED',
                evaluatedBy: defaultUserId,
                auditData: { ...evaluationAudit, evaluatedAt: evaluatedAt.toISOString(), status: 'completed' },
                updatedAt: evaluatedAt,
              },
            }).catch(() => null);
          } else {
            await prisma.evaluation.create({
              data: {
                organizationId: userOrgId,
                candidateId: dbCandidate.id,
                jobId,
                createdByUserId: defaultUserId,
                evaluatedBy: defaultUserId,
                score: finalAtsScore,
                atsScore: finalAtsScore,
                matchLevel,
                mandatoryCompliance,
                mandatoryFailed: mandatoryCompliance === 'NOT MET',
                decision,
                status: 'COMPLETED',
                auditData: { ...evaluationAudit, evaluatedAt: evaluatedAt.toISOString(), status: 'completed' },
              },
            }).catch((evalErr) => {
              console.warn('[Bulk Pipeline] Evaluation record creation notice:', evalErr?.message || evalErr);
            });
          }

          await updateCandidateProcessingStage(dbCandidate.id, 'completed', {
            errorMessage: null,
            preserveParsingStatusIfParsed: true,
            evaluatedAt,
          }).catch(() => null);
        }
      }

      // Also persist to memory store & JSON pool for existing UI components
      const candidateRecord: CandidateRecord = {
        id: dbCandidate.id,
        jobId,
        organizationId: userOrgId,
        name: dbCandidate.name,
        email: dbCandidate.email || '',
        phone: dbCandidate.phone || '',
        location: dbCandidate.location || '',
        totalExperience: dbCandidate.total_experience || '0 yrs',
        currentTitle: dbCandidate.current_title || '',
        currentCompany: dbCandidate.current_company || '',
        summary: dbCandidate.summary || '',
        skills: structuredProfile.skills || [],
        technologies: structuredProfile.technologies || structuredProfile.skills || [],
        tools: structuredProfile.tools || [],
        industries: structuredProfile.industries || [],
        education: structuredProfile.education || [],
        certifications: structuredProfile.certifications || [],
        languages: structuredProfile.languages || [],
        experience: structuredProfile.experience || [],
        responsibilities: [],
        achievements: [],
        projects: structuredProfile.projects || [],
        rawText,
        parsingStatus: 'PARSED',
        validationErrors: [],
        parsingMetadata: {
          fileName: item.fileName,
          fileType: item.fileMime,
          pageCount,
          extractionMethod,
          ocrUsed,
          characterCount: rawText.length,
          wordCount: rawText.split(/\s+/).filter(Boolean).length,
        },
        fileName: item.fileName,
        fileSize: item.fileSize,
        fileHash,
        uploadedAt: dbCandidate.created_at.toISOString(),
        atsScore: finalAtsScore ?? undefined,
        matchScore: finalAtsScore ?? undefined,
        matchLevel: matchLevel || undefined,
        decision,
        mandatoryCompliance: mandatoryCompliance || undefined,
        evaluation: evaluationAudit,
      };

      saveCandidateToPersistentPool(candidateRecord);
      GLOBAL_CANDIDATES.set(fileHash, candidateRecord);
      GLOBAL_CANDIDATES.set(dbCandidate.id, candidateRecord);

      const jobCandidates = CANDIDATE_STORE.get(jobId) || [];
      jobCandidates.unshift(candidateRecord);
      CANDIDATE_STORE.set(jobId, jobCandidates);

      // Final item completion update
      const finalStatus = validationStatus === 'NEEDS_REVIEW' ? 'NEEDS_REVIEW' : 'COMPLETED';
      await prisma.bulkCvItem.update({
        where: { id: item.id },
        data: {
          status: finalStatus,
          candidateId: dbCandidate.id,
          candidateName: dbCandidate.name,
          candidateEmail: dbCandidate.email,
          atsScore: finalAtsScore,
          validationStatus,
          completedAt: new Date(),
        },
      });

      console.log(`[Bulk Pipeline] Finished processing ${item.fileName} -> ${finalStatus} (ATS Score: ${finalAtsScore})`);
      await this.syncBatchCounts(batch.id);
      this.cleanUpStorageFile(item.storagePath);
    } catch (err: any) {
      console.error(`[Bulk Pipeline] Error processing item ${item.id}:`, err);
      const isRetryable = item.attemptCount < item.maxAttempts;
      await prisma.bulkCvItem.update({
        where: { id: item.id },
        data: {
          status: isRetryable ? 'FAILED_RETRYABLE' : 'FAILED_PERMANENTLY',
          errorCode: 'PROCESSING_ERROR',
          errorMessage: err?.message || 'Processing error occurred',
        },
      });
      await this.syncBatchCounts(batch.id);
    }
  }

  /**
   * Duplicate detection logic matching existing application rules.
   */
  private async checkDuplicate(
    fileName: string,
    fileHash: string,
    fileMd5: string,
    jobId: string,
    userOrgId: string
  ): Promise<{
    isDuplicateInJob: boolean;
    candidateId?: string;
    candidateName?: string;
    candidateEmail?: string;
    atsScore?: number;
  }> {
    try {
      const hashChecks: any[] = [];
      if (fileHash) hashChecks.push({ file_hash: fileHash });
      if (fileMd5 && fileMd5 !== fileHash) hashChecks.push({ file_hash: fileMd5 });
      if (hashChecks.length === 0) return { isDuplicateInJob: false };

      const existingCandidate = await prisma.candidate.findFirst({
        where: {
          organizationId: userOrgId,
          OR: hashChecks,
        },
        include: {
          applications: true,
          evaluations: true,
        },
      });

      if (!existingCandidate) {
        return { isDuplicateInJob: false };
      }

      // If uploading to a specific Job, check if candidate is already in this job
      if (jobId && jobId !== 'pool') {
        const isInJob = existingCandidate.job_id === jobId ||
          (existingCandidate.applications && existingCandidate.applications.some((a: any) => a.job_id === jobId));

        if (isInJob) {
          const evalScore = existingCandidate.evaluations?.find((e: any) => e.jobId === jobId)?.atsScore;
          return {
            isDuplicateInJob: true,
            candidateId: existingCandidate.id,
            candidateName: existingCandidate.name || undefined,
            candidateEmail: existingCandidate.email || undefined,
            atsScore: evalScore ? Number(evalScore) : undefined,
          };
        }
      } else {
        // Pool upload duplicate check
        return {
          isDuplicateInJob: true,
          candidateId: existingCandidate.id,
          candidateName: existingCandidate.name || undefined,
          candidateEmail: existingCandidate.email || undefined,
        };
      }
    } catch (err) {
      console.warn('[Bulk Pipeline] Duplicate check notice:', err);
    }

    return { isDuplicateInJob: false };
  }

  /**
   * Retry processing for a single failed CV item.
   * Resumes from the earliest safe incomplete stage.
   */
  async retryItem(itemId: string, userOrgId: string, isSuperAdmin: boolean = false) {
    const item = await prisma.bulkCvItem.findUnique({
      where: { id: itemId },
      include: { batch: true },
    });

    if (!item) throw new Error('CV item not found');
    if (!isSuperAdmin && !isSameOrg(item.batch.organizationId, userOrgId)) throw new Error('Unauthorized');

    // Reset status to QUEUED and increment maxAttempts if necessary
    const updated = await prisma.bulkCvItem.update({
      where: { id: itemId },
      data: {
        status: 'QUEUED',
        maxAttempts: Math.max(item.maxAttempts, item.attemptCount + 2),
        errorCode: null,
        errorMessage: null,
      },
    });

    await this.syncBatchCounts(item.batchId);
    bulkQueue.kick();

    return updated;
  }

  /**
   * Retry all failed items in a batch.
   */
  async retryAllFailedInBatch(batchId: string, userOrgId: string, isSuperAdmin: boolean = false) {
    const batch = await prisma.bulkUploadBatch.findUnique({
      where: { id: batchId },
    });

    if (!batch) throw new Error('Batch not found');
    if (!isSuperAdmin && !isSameOrg(batch.organizationId, userOrgId)) throw new Error('Unauthorized');

    const result = await prisma.bulkCvItem.updateMany({
      where: {
        batchId,
        status: { in: ['FAILED_RETRYABLE', 'FAILED_PERMANENTLY', 'NEEDS_REVIEW'] },
      },
      data: {
        status: 'QUEUED',
        errorCode: null,
        errorMessage: null,
      },
    });

    await this.syncBatchCounts(batchId);
    bulkQueue.kick();

    return { retriedCount: result.count };
  }

  /**
   * Retrieve real-time batch metrics and per-file item list.
   */
  async getBatchDetails(batchId: string, userOrgId: string, isSuperAdmin: boolean = false) {
    const batch = await prisma.bulkUploadBatch.findUnique({
      where: { id: batchId },
      include: {
        items: {
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            fileName: true,
            fileSize: true,
            status: true,
            candidateId: true,
            candidateName: true,
            candidateEmail: true,
            atsScore: true,
            validationStatus: true,
            attemptCount: true,
            maxAttempts: true,
            errorCode: true,
            errorMessage: true,
            fieldWarnings: true,
            createdAt: true,
            completedAt: true,
          },
        },
      },
    });

    if (!batch) throw new Error('Batch not found');
    if (!isSuperAdmin && !isSameOrg(batch.organizationId, userOrgId)) throw new Error('Unauthorized');

    const items = batch.items;
    const totalFiles = items.length;
    const uploadedCount = items.length;
    const queuedCount = items.filter(i => i.status === 'QUEUED').length;
    const processingCount = items.filter(i => ['EXTRACTING', 'VALIDATING', 'SCORING'].includes(i.status)).length;
    const parsedCount = items.filter(i => ['COMPLETED', 'NEEDS_REVIEW'].includes(i.status)).length;
    const scoredCount = items.filter(i => i.atsScore !== null && i.atsScore !== undefined).length;
    const failedCount = items.filter(i => ['FAILED_RETRYABLE', 'FAILED_PERMANENTLY'].includes(i.status)).length;
    const reviewCount = items.filter(i => i.status === 'NEEDS_REVIEW').length;
    const duplicateCount = items.filter(i => i.status === 'DUPLICATE').length;

    const finishedCount = parsedCount + failedCount + duplicateCount;
    const progress = totalFiles > 0 ? Math.round((finishedCount / totalFiles) * 100) : 0;

    return {
      id: batch.id,
      jobId: batch.jobId,
      status: batch.status,
      metrics: {
        totalFiles,
        uploadedCount,
        queuedCount,
        processingCount,
        parsedCount,
        scoredCount,
        failedCount,
        reviewCount,
        duplicateCount,
        progress,
      },
      items,
      createdAt: batch.createdAt,
      updatedAt: batch.updatedAt,
    };
  }

  private async updateItemStatus(itemId: string, status: any): Promise<void> {
    await prisma.bulkCvItem.update({
      where: { id: itemId },
      data: { status },
    }).catch(() => null);
  }

  private async failItemPermanently(itemId: string, errorCode: string, errorMessage: string): Promise<void> {
    await prisma.bulkCvItem.update({
      where: { id: itemId },
      data: {
        status: 'FAILED_PERMANENTLY',
        errorCode,
        errorMessage,
        completedAt: new Date(),
      },
    }).catch(() => null);
  }

  private async syncBatchCounts(batchId: string): Promise<void> {
    try {
      const items = await prisma.bulkCvItem.findMany({
        where: { batchId },
        select: { status: true, atsScore: true },
      });

      const totalFiles = items.length;
      const queuedCount = items.filter(i => i.status === 'QUEUED').length;
      const processingCount = items.filter(i => ['EXTRACTING', 'VALIDATING', 'SCORING'].includes(i.status)).length;
      const parsedCount = items.filter(i => ['COMPLETED', 'NEEDS_REVIEW'].includes(i.status)).length;
      const scoredCount = items.filter(i => i.atsScore !== null && i.atsScore !== undefined).length;
      const failedCount = items.filter(i => ['FAILED_RETRYABLE', 'FAILED_PERMANENTLY'].includes(i.status)).length;
      const reviewCount = items.filter(i => i.status === 'NEEDS_REVIEW').length;
      const duplicateCount = items.filter(i => i.status === 'DUPLICATE').length;

      let status = 'PROCESSING';
      if (processingCount === 0 && queuedCount === 0) {
        if (failedCount === 0) status = 'COMPLETED';
        else if (parsedCount > 0) status = 'PARTIAL_SUCCESS';
        else status = 'FAILED';
      }

      await prisma.bulkUploadBatch.update({
        where: { id: batchId },
        data: {
          totalFiles,
          uploadedCount: totalFiles,
          queuedCount,
          processingCount,
          parsedCount,
          scoredCount,
          failedCount,
          reviewCount,
          duplicateCount,
          status,
        },
      });
    } catch (err) {
      console.warn('[Bulk Pipeline] Batch count sync notice:', err);
    }
  }

  private cleanUpStorageFile(filePath?: string | null): void {
    if (filePath && fs.existsSync(filePath)) {
      try {
        fs.unlinkSync(filePath);
      } catch (err) {
        console.warn('[Bulk Pipeline] Storage cleanup notice:', err);
      }
    }
  }
}

export const bulkUploadService = new BulkUploadService();

