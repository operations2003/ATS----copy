import prisma from "../config/prisma";
import { parseJobDescription } from "./jdParsingService";
import { extractDocumentTextViaPython } from "./pythonDocumentClient";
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
    const dbJob =
      params.dbJob ??
      (await prisma.job
        .findUnique({
          where: { id: params.primaryId },
          select: { jd_text: true, original_jd: true },
        })
        .catch(() => null));

    if (dbJob) {
      const jobUpdates: any = { jd_file_url: fileName };
      const hasExistingText =
        (dbJob.original_jd && dbJob.original_jd.trim().length >= 35) ||
        (dbJob.jd_text &&
          dbJob.jd_text.trim().length >= 35 &&
          !/^Client Job Description for\s+/i.test(dbJob.jd_text.trim()));

      let extractedText = "";
      if (!hasExistingText) {
        try {
          const pythonRes = await extractDocumentTextViaPython(params.buffer, fileName, mimeType);
          const candidateText = pythonRes?.normalizedText || pythonRes?.text || "";
          if (candidateText && candidateText.trim().length >= 25) {
            extractedText = candidateText.trim();
            jobUpdates.original_jd = extractedText;
            jobUpdates.jd_text = extractedText;
          }
        } catch {}
      }

      await prisma.job
        .update({
          where: { id: params.primaryId },
          data: jobUpdates,
        })
        .catch(() => null);

      // Backfill structured requirements if none exist yet and text was extracted
      const textForReqs = extractedText || (hasExistingText ? (dbJob.original_jd || dbJob.jd_text || "").trim() : "");
      if (textForReqs.length >= 35) {
        const existingReqCount = await prisma.requirement
          .count({ where: { job_id: params.primaryId } })
          .catch(() => 0);

        if (existingReqCount === 0) {
          try {
            const parsed = parseJobDescription(textForReqs, fileName, mimeType);
            const rawReqs = Array.isArray(parsed?.data?.requirements) ? parsed.data.requirements : [];
            const deduped = deduplicateRequirements(
              rawReqs
                .map((r: any) => {
                  const isMand = Boolean(r.isMandatory ?? r.is_mandatory ?? r.mandatory ?? false);
                  const text = String(r.requirement || r.text || "").trim();
                  return {
                    job_id: params.primaryId,
                    requirement: text,
                    category: normalizeCategory(r.category),
                    weight: typeof r.weight === "number" ? Math.min(3.0, Math.max(1.0, r.weight)) : isMand ? 2.0 : 1.0,
                    is_mandatory: isMand,
                    evidence_required: Boolean(r.evidenceRequired ?? r.evidence_required ?? isMand),
                    source_evidence: String(r.sourceEvidence || r.source_evidence || text).trim(),
                    needs_verification: Boolean(r.needsVerification ?? r.needs_verification ?? false),
                  };
                })
                .filter((r: any) => r.requirement.length > 0)
            );
            if (deduped.length > 0) {
              await prisma.requirement.createMany({ data: deduped }).catch(() => null);
            }
          } catch {}
        }
      }
    }
  }

  return docRecord;
}
