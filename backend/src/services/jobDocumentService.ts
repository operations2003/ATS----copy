import prisma from "../config/prisma";
import { extractTextFromBuffer, parseJobDescription } from "./jdParsingService";
import { extractDocumentTextViaPython } from "./pythonDocumentClient";
import { semanticallyUnderstandJd, semanticallyUnderstandJdPdf } from "./jdAiService";
import { deduplicateRequirements, normalizeCategory } from "../utils/requirementUtils";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface JobDocumentRecord {
  fileName: string;
  mimeType: string;
  fileSize: number;
  dataBase64: string;
  uploadedAt: string;
}

// In-memory store for uploaded original JD binary documents (backed by AuditLog in MongoDB)
export const JOB_DOCUMENT_STORE = new Map<string, JobDocumentRecord>();

export const inferDocumentMimeType = (fileName: string, providedMime?: string): string => {
  const lower = (fileName || "").toLowerCase();
  if (lower.endsWith(".pdf") || providedMime === "application/pdf") return "application/pdf";
  if (lower.endsWith(".docx") || providedMime?.includes("wordprocessingml")) {
    return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  }
  if (lower.endsWith(".doc") || providedMime === "application/msword") return "application/msword";
  if (lower.endsWith(".txt") || providedMime?.startsWith("text/")) return "text/plain";
  return providedMime || "application/octet-stream";
};

export async function loadArchivedJobDocumentBuffer(
  targetIds: string[]
): Promise<{ fileName: string; mimeType: string; buffer: Buffer } | null> {
  const uniqueIds = Array.from(new Set(targetIds.filter(Boolean)));
  if (uniqueIds.length === 0) return null;

  for (const idKey of uniqueIds) {
    const mem = JOB_DOCUMENT_STORE.get(idKey);
    if (mem?.dataBase64) {
      return {
        fileName: mem.fileName,
        mimeType: inferDocumentMimeType(mem.fileName, mem.mimeType),
        buffer: Buffer.from(mem.dataBase64, "base64"),
      };
    }
  }

  const log = await prisma.auditLog
    .findFirst({
      where: {
        targetType: "JOB_DOCUMENT",
        targetId: { in: uniqueIds },
      },
      orderBy: { createdAt: "desc" },
    })
    .catch(() => null);

  const details: any = log?.details;
  if (details && typeof details.dataBase64 === "string" && details.dataBase64.length > 0) {
    const fileName = details.fileName || "job_description.pdf";
    const mimeType = inferDocumentMimeType(fileName, details.mimeType);
    const record: JobDocumentRecord = {
      fileName,
      mimeType,
      fileSize: Number(details.fileSize || 0),
      dataBase64: details.dataBase64,
      uploadedAt: details.uploadedAt || new Date().toISOString(),
    };
    for (const idKey of uniqueIds) {
      JOB_DOCUMENT_STORE.set(idKey, record);
    }
    return {
      fileName,
      mimeType,
      buffer: Buffer.from(details.dataBase64, "base64"),
    };
  }

  return null;
}

const isPlaceholderJdText = (text?: string | null): boolean => {
  const trimmed = String(text || "").trim();
  return trimmed.length < 35 || /^Client Job Description for\s+/i.test(trimmed);
};

/**
 * Extracts readable text + full AI semantic requirements from an uploaded JD buffer,
 * falling back across Python -> Node pdf-parse/mammoth -> Gemini multimodal PDF vision.
 * Persists jd_text, original_jd, normalized_jd, and structured Requirement rows to MongoDB.
 */
export async function analyzeAndSyncJobDocumentToDb(params: {
  jobId: string;
  buffer?: Buffer | null;
  fileName?: string;
  mimeType?: string;
  existingText?: string | null;
  replaceRequirements?: boolean;
}): Promise<{
  extractedText: string;
  normalizedJd: any | null;
  aiModel: string;
  aiStatus: string;
  requirements: any[];
}> {
  const cleanJobId = String(params.jobId || "").trim();
  let fileName = params.fileName || "job_description.pdf";
  let mimeType = inferDocumentMimeType(fileName, params.mimeType);
  let buffer = params.buffer || null;

  if (!buffer && cleanJobId) {
    const archived = await loadArchivedJobDocumentBuffer([cleanJobId]);
    if (archived) {
      buffer = archived.buffer;
      fileName = archived.fileName;
      mimeType = archived.mimeType;
    }
  }

  let extractedText = !isPlaceholderJdText(params.existingText) ? String(params.existingText).trim() : "";

  if (buffer && buffer.length > 0 && extractedText.length < 35) {
    try {
      const pyRes = await extractDocumentTextViaPython(buffer, fileName, mimeType);
      const cand = pyRes?.normalizedText || pyRes?.text || "";
      if (cand.trim().length >= 25) {
        extractedText = cand.trim();
      }
    } catch {}

    if (extractedText.length < 35) {
      try {
        const localRes = await extractTextFromBuffer(buffer, mimeType, fileName);
        if (localRes?.text && localRes.text.trim().length >= 25) {
          extractedText = localRes.text.trim();
        }
      } catch {}
    }
  }

  let normalizedJd: any = null;
  let aiModel = "none";
  let aiStatus: "COMPLETED" | "FALLBACK" = "FALLBACK";
  let rawReqs: any[] = [];

  if (extractedText.length >= 25) {
    const aiRes = await semanticallyUnderstandJd(extractedText);
    normalizedJd = aiRes.normalizedJd;
    aiModel = aiRes.aiModel;
    aiStatus = aiRes.status;
    rawReqs = aiRes.requirements || [];
  }

  // Multimodal Gemini fallback for scanned/complex PDFs or when text-only AI failed
  if ((!normalizedJd || rawReqs.length === 0) && buffer && buffer.length > 0 && mimeType === "application/pdf") {
    const pdfAi = await semanticallyUnderstandJdPdf(buffer, fileName);
    if (pdfAi.normalizedJd) {
      normalizedJd = pdfAi.normalizedJd;
      aiModel = pdfAi.aiModel;
      aiStatus = pdfAi.status;
      if (pdfAi.requirements.length > 0) {
        rawReqs = pdfAi.requirements;
      }
    }
    if (pdfAi.rawText && pdfAi.rawText.trim().length > extractedText.length) {
      extractedText = pdfAi.rawText.trim();
    }
  }

  // Deterministic parser fallback if AI produced 0 requirements but we have text
  if (rawReqs.length === 0 && extractedText.length >= 35) {
    try {
      const parsed = parseJobDescription(extractedText, fileName, mimeType);
      if (Array.isArray(parsed?.data?.requirements)) {
        rawReqs = parsed.data.requirements;
      }
    } catch {}
  }

  let persistedRequirements: any[] = [];

  if (UUID_REGEX.test(cleanJobId)) {
    const dbJob = await prisma.job
      .findUnique({
        where: { id: cleanJobId },
        select: { id: true, jd_text: true, original_jd: true, normalized_jd: true },
      })
      .catch(() => null);

    if (dbJob) {
      const jobUpdates: any = { jd_file_url: fileName };
      if (extractedText.length >= 25 && (isPlaceholderJdText(dbJob.original_jd) || isPlaceholderJdText(dbJob.jd_text))) {
        jobUpdates.original_jd = extractedText;
        jobUpdates.jd_text = extractedText;
      }
      if (normalizedJd) {
        jobUpdates.normalized_jd = normalizedJd;
        jobUpdates.ai_processing_status = aiStatus;
        jobUpdates.ai_model = aiModel;
        jobUpdates.ai_processed_at = new Date();
      }

      await prisma.job
        .update({
          where: { id: cleanJobId },
          data: jobUpdates,
        })
        .catch(() => null);

      const deduped = deduplicateRequirements(
        rawReqs
          .map((r: any) => {
            const isMand = Boolean(r.isMandatory ?? r.is_mandatory ?? r.mandatory ?? false);
            const text = String(r.requirement || r.name || r.text || "").trim();
            return {
              job_id: cleanJobId,
              requirement: text,
              category: normalizeCategory(r.category),
              weight: typeof r.weight === "number" ? Math.min(3.0, Math.max(1.0, r.weight)) : isMand ? 2.0 : 1.0,
              is_mandatory: isMand,
              evidence_required: Boolean(r.evidenceRequired ?? r.evidence_required ?? isMand),
              source_evidence: String(r.sourceEvidence || r.source_evidence || r.description || text).trim(),
              needs_verification: Boolean(r.needsVerification ?? r.needs_verification ?? false),
            };
          })
          .filter((r: any) => r.requirement.length > 0)
      );

      if (deduped.length > 0) {
        const existingReqs = await prisma.requirement
          .findMany({ where: { job_id: cleanJobId }, orderBy: { created_at: "asc" } })
          .catch(() => []);

        if (existingReqs.length === 0 || params.replaceRequirements) {
          if (params.replaceRequirements && existingReqs.length > 0) {
            await prisma.requirement.deleteMany({ where: { job_id: cleanJobId } }).catch(() => null);
          }
          persistedRequirements = await Promise.all(
            deduped.map((row: any) => prisma.requirement.create({ data: row }))
          ).catch(() => []);
        } else {
          persistedRequirements = existingReqs;
        }
      }
    }
  }

  return {
    extractedText,
    normalizedJd,
    aiModel,
    aiStatus,
    requirements: persistedRequirements,
  };
}

export async function persistJobDocumentBinary(params: {
  targetIds: string[];
  primaryId: string;
  organizationId?: string | null;
  userId?: string | null;
  fileName: string;
  mimeType?: string;
  buffer: Buffer;
  dbJob?: { jd_text?: string | null; original_jd?: string | null } | null;
}): Promise<JobDocumentRecord> {
  const uniqueTargetIds = Array.from(new Set(params.targetIds.filter(Boolean)));
  const fileName = params.fileName || "job_description.pdf";
  const mimeType = inferDocumentMimeType(fileName, params.mimeType);
  const fileSize = params.buffer.length;
  const dataBase64 = params.buffer.toString("base64");
  const uploadedAt = new Date().toISOString();

  const docRecord: JobDocumentRecord = {
    fileName,
    mimeType,
    fileSize,
    dataBase64,
    uploadedAt,
  };

  for (const idKey of uniqueTargetIds) {
    JOB_DOCUMENT_STORE.set(idKey, docRecord);
  }

  let validOrgId: string | null = null;
  if (params.organizationId) {
    const foundOrg = await prisma.organization
      .findUnique({ where: { id: params.organizationId }, select: { id: true } })
      .catch(() => null);
    if (foundOrg) validOrgId = foundOrg.id;
  }

  await prisma.auditLog
    .deleteMany({
      where: {
        targetType: "JOB_DOCUMENT",
        targetId: { in: uniqueTargetIds },
        ...(validOrgId ? { organizationId: validOrgId } : {}),
      },
    })
    .catch(() => null);

  await prisma.auditLog.create({
    data: {
      organizationId: validOrgId,
      userId: UUID_REGEX.test(String(params.userId || "")) ? params.userId : null,
      action: "JOB_DOCUMENT_UPLOADED",
      targetType: "JOB_DOCUMENT",
      targetId: params.primaryId,
      details: docRecord as any,
    },
  });

  if (UUID_REGEX.test(params.primaryId)) {
    await analyzeAndSyncJobDocumentToDb({
      jobId: params.primaryId,
      buffer: params.buffer,
      fileName,
      mimeType,
      existingText: params.dbJob?.original_jd || params.dbJob?.jd_text || null,
    }).catch((err) => {
      console.warn("[JobDocumentService] Non-fatal AI sync notice:", err?.message || err);
    });
  }

  return docRecord;
}

/**
 * Deletes job requisitions and all dependent child records cleanly without losing shared candidates.
 */
export async function cascadeDeleteJobsFromDb(rawJobIds: string[]): Promise<string[]> {
  const uniqueIds = Array.from(new Set(rawJobIds.map((id) => String(id || "").trim()).filter(Boolean)));
  const uuidIds = uniqueIds.filter((id) => UUID_REGEX.test(id));

  for (const id of uniqueIds) {
    JOB_DOCUMENT_STORE.delete(id);
  }

  if (uniqueIds.length > 0) {
    await prisma.auditLog
      .deleteMany({
        where: {
          targetType: "JOB_DOCUMENT",
          targetId: { in: uniqueIds },
        },
      })
      .catch(() => null);
  }

  if (uuidIds.length > 0) {
    await prisma.candidateHiringActivity.deleteMany({ where: { jobId: { in: uuidIds } } }).catch(() => null);
    await prisma.evaluation.deleteMany({ where: { jobId: { in: uuidIds } } }).catch(() => null);
    await prisma.candidateApplication.deleteMany({ where: { job_id: { in: uuidIds } } }).catch(() => null);
    await prisma.bulkUploadBatch.deleteMany({ where: { jobId: { in: uuidIds } } }).catch(() => null);

    const jobDirectCandidates = await prisma.candidate
      .findMany({
        where: { job_id: { in: uuidIds } },
        select: { id: true, source: true, _count: { select: { applications: true, evaluations: true } } },
      })
      .catch(() => []);

    const orphanIds: string[] = [];
    const sharedIds: string[] = [];
    for (const cand of jobDirectCandidates) {
      if (cand.source === "pool" || cand._count.applications > 0 || cand._count.evaluations > 0) {
        sharedIds.push(cand.id);
      } else {
        orphanIds.push(cand.id);
      }
    }
    if (sharedIds.length > 0) {
      await prisma.candidate
        .updateMany({ where: { id: { in: sharedIds } }, data: { job_id: null } })
        .catch(() => null);
    }
    if (orphanIds.length > 0) {
      await prisma.candidate.deleteMany({ where: { id: { in: orphanIds } } }).catch(() => null);
    }

    await prisma.requirement.deleteMany({ where: { job_id: { in: uuidIds } } }).catch(() => null);
    await prisma.job.deleteMany({ where: { id: { in: uuidIds } } }).catch(() => null);
  }

  return uniqueIds;
}
