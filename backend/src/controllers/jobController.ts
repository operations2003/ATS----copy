import { Response } from "express";
import prisma from "../config/prisma";
import { AuthRequest } from "../middleware/authMiddleware";
import {
  extractTextFromBuffer,
  parseJobDescription,
} from "../services/jdParsingService";
import {
  deduplicateRequirements,
  areRequirementsDuplicate,
} from "../utils/requirementUtils";
import {
  extractDocumentTextViaPython,
  extractDocumentTextLocally,
} from "../services/pythonDocumentClient";
import {
  JOB_DOCUMENT_STORE,
  inferDocumentMimeType,
  persistJobDocumentBinary,
  analyzeAndSyncJobDocumentToDb,
  cascadeDeleteJobsFromDb,
} from "../services/jobDocumentService";
import { formatRequirementObject } from "../utils/requirementUtils";
import { CANDIDATE_STORE } from "./candidateController";
import { getClientPortalsSnapshot, ensureJobForClientJd, removeJobFromClientPortals, normalizeJdPipelineConfig } from "./clientPortalController";
import {
  getConsumedJdCount,
  isJdAlreadyEvaluated,
  markJdAsConsumed,
} from "../services/organizationService";
import {
  ALLOWED_JOB_STATUSES,
  buildJobDetailsOverview,
  generateNextJobCode,
  listOrganizationClients,
  normalizeSkillArray,
  recordJobActivity,
  resolveOrUpsertClient,
  safeValidateJobUpdateFields,
  syncJobRecruiters,
  syncSkillRequirementsOnJob,
} from "../services/jobManagementService";
import { computeRecordDiff } from "../services/activityHistoryService";
import {
  ACTIVE_RECORD_FILTER,
  canAccessJobRecord,
  resolveAccessScope,
  userHasPermission,
} from "../services/rbacService";

// Standard 36-character UUID format regex
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const INTERNAL_ORG_IDS = [
  "org-tasknera",
  "2935c7d6-af40-4215-bc36-87aa454aca1c",
];

const buildOrgFilter = (orgId?: string | null) => {
  const resolved = orgId || "org-tasknera";
  return INTERNAL_ORG_IDS.includes(resolved)
    ? { in: INTERNAL_ORG_IDS }
    : resolved;
};

const isSameOrg = (orgA?: string | null, orgB?: string | null): boolean => {
  const a = String(orgA || "org-tasknera").trim();
  const b = String(orgB || "org-tasknera").trim();
  if (a === b) return true;
  return INTERNAL_ORG_IDS.includes(a) && INTERNAL_ORG_IDS.includes(b);
};

// In-memory store for client-created or non-UUID jobs
export const GLOBAL_JOB_STORE = new Map<string, any>();

// @desc    Parse Job Description from PDF / DOCX file or raw text
// @route   POST /api/jobs/parse
// @access  Private (Authenticated Recruiter)

const parseJdExperienceBounds = (
  raw: string | null | undefined,
): { min: number; max: number | null } | null => {
  const text = String(raw || "")
    .replace(/[‐‑‒–—−]/g, "-")
    .replace(/\s+/g, " ")
    .trim();

  if (!text) return null;

  const range = text.match(
    /(\d+(?:\.\d+)?)\s*(?:-|to)\s*(\d+(?:\.\d+)?)\s*(?:years?|yrs?)/i,
  );

  if (range) {
    const min = Number(range[1]);
    const max = Number(range[2]);

    return max >= min ? { min, max } : null;
  }

  const single = text.match(/(\d+(?:\.\d+)?)\s*\+?\s*(?:years?|yrs?)/i);

  return single ? { min: Number(single[1]), max: null } : null;
};

export const parseJobDescriptionController = async (
  req: AuthRequest,
  res: Response,
): Promise<void> => {
  try {
    const callerRole = req.user?.role || "MEMBER";
    const isSuperAdmin =
      callerRole === "SUPER_ADMIN" ||
      req.user?.email?.toLowerCase().trim() === "operations@tasknera.com" ||
      req.user?.email?.toLowerCase().trim() === "admin@gmail.com";
    if (!isSuperAdmin) {
      if (req.user?.allowJdUpload === false) {
        res.status(403).json({
          error:
            "JD Upload Permission is disabled for your client account. Only the Super Admin is authorized to upload and manage Job Descriptions for this organization.",
          code: "JD_UPLOAD_PERMISSION_DENIED",
        });
        return;
      }
      const callerOrgId = req.user?.organizationId || "org-tasknera";
      try {
        const orgCheck = await prisma.organization.findUnique({
          where: { id: callerOrgId },
          select: { allowJdUpload: true },
        });
        if (orgCheck && orgCheck.allowJdUpload === false) {
          res.status(403).json({
            error:
              "JD Upload Permission is disabled for your client account. Only the Super Admin is authorized to upload and manage Job Descriptions for this organization.",
            code: "JD_UPLOAD_PERMISSION_DENIED",
          });
          return;
        }
      } catch (e) { }
    }

    let rawText = "";
    let fileName = "pasted_text.txt";
    let mimeType = "text/plain";
    let pageCount = 1;
    let method = "plain-text";
    let ocrUsed = false;

    let layoutText = "";
    let normalizedText = "";
    let precomputedSemRes: Awaited<
      ReturnType<typeof import("../services/jdAiService").semanticallyUnderstandJdPdf>
    > | null = null;

    if (req.file) {
      fileName = req.file.originalname || "uploaded_document";
      mimeType = req.file.mimetype || "application/octet-stream";
      const isPdfUpload =
        mimeType === "application/pdf" || fileName.toLowerCase().endsWith(".pdf");
      console.log(
        `[JD Parsing Pipeline] Delegating file to Python Document Service: "${fileName}" (${req.file.size} bytes)`,
      );

      let resolvedDoc = await extractDocumentTextViaPython(
        req.file.buffer,
        fileName,
        mimeType,
      );

      if (
        (!resolvedDoc || !resolvedDoc.success || !(resolvedDoc.normalizedText || resolvedDoc.text)) &&
        !String(resolvedDoc?.extractionMethod || "").startsWith("node-")
      ) {
        resolvedDoc = await extractDocumentTextLocally(
          req.file.buffer,
          fileName,
          mimeType,
        );
      }

      const extractedCandidateText = String(
        resolvedDoc?.normalizedText || resolvedDoc?.text || "",
      ).trim();

      if (
        resolvedDoc &&
        resolvedDoc.success &&
        extractedCandidateText.length > 0 &&
        (!isPdfUpload || extractedCandidateText.length >= 60)
      ) {
        rawText = resolvedDoc.text;
        layoutText = resolvedDoc.layoutText || resolvedDoc.text;
        normalizedText = resolvedDoc.normalizedText || resolvedDoc.text;
        pageCount = resolvedDoc.pageCount;
        method = resolvedDoc.extractionMethod;
        ocrUsed = resolvedDoc.ocrUsed;
      } else if (isPdfUpload && req.file.buffer && req.file.buffer.length > 0) {
        console.log(
          `[JD Parsing Pipeline] Text extraction yielded ${extractedCandidateText.length} chars for PDF "${fileName}". Attempting Gemini Multimodal PDF Reader...`,
        );
        try {
          const { semanticallyUnderstandJdPdf } =
            await import("../services/jdAiService");
          const semPdf = await semanticallyUnderstandJdPdf(req.file.buffer, fileName);

          const buildTextFromNormalizedJd = (nj: any): string => {
            if (!nj || typeof nj !== "object") return "";
            const parts: string[] = [];
            if (nj.job_title) parts.push(`Job Title: ${nj.job_title}`);
            if (nj.company_name) parts.push(`Company: ${nj.company_name}`);
            if (nj.location) parts.push(`Location: ${nj.location}`);
            if (nj.work_mode) parts.push(`Work Mode: ${nj.work_mode}`);
            if (nj.salary) parts.push(`Salary / CTC: ${nj.salary}`);
            if (nj.experience?.description) {
              parts.push(`Experience: ${nj.experience.description}`);
            } else if (nj.experience?.minimum_years != null) {
              parts.push(
                `Experience: ${nj.experience.minimum_years}${
                  nj.experience.maximum_years != null ? `-${nj.experience.maximum_years}` : "+"
                } years`,
              );
            }
            if (nj.summary) parts.push(`\nJob Summary:\n${nj.summary}`);
            if (Array.isArray(nj.mandatory_requirements) && nj.mandatory_requirements.length > 0) {
              parts.push(
                `\nMandatory Requirements:\n${nj.mandatory_requirements
                  .map((r: any) => `- ${r.name}${r.description ? `: ${r.description}` : ""}`)
                  .join("\n")}`,
              );
            }
            if (Array.isArray(nj.preferred_requirements) && nj.preferred_requirements.length > 0) {
              parts.push(
                `\nPreferred Qualifications:\n${nj.preferred_requirements
                  .map((r: any) => `- ${r.name}${r.description ? `: ${r.description}` : ""}`)
                  .join("\n")}`,
              );
            }
            if (Array.isArray(nj.responsibilities) && nj.responsibilities.length > 0) {
              parts.push(
                `\nResponsibilities:\n${nj.responsibilities.map((r: string) => `- ${r}`).join("\n")}`,
              );
            }
            return parts.join("\n").trim();
          };

          const multimodalRaw = String(semPdf?.rawText || "").trim();
          const synthesizedText = buildTextFromNormalizedJd(semPdf?.normalizedJd);
          const resolvedPdfText =
            multimodalRaw.length >= 25
              ? multimodalRaw
              : synthesizedText.length >= 20
                ? synthesizedText
                : extractedCandidateText;

          if (resolvedPdfText && resolvedPdfText.trim().length > 0 && (semPdf?.normalizedJd || multimodalRaw.length >= 25)) {
            rawText = resolvedPdfText;
            layoutText = resolvedPdfText;
            normalizedText = resolvedPdfText;
            pageCount = resolvedDoc?.pageCount || 1;
            method = "gemini-multimodal-pdf";
            ocrUsed = true;
            precomputedSemRes = semPdf;
            console.log(
              `[JD Parsing Pipeline] Gemini Multimodal PDF Reader succeeded for "${fileName}" (${resolvedPdfText.length} chars).`,
            );
          } else if (resolvedDoc && resolvedDoc.success && extractedCandidateText.length > 0) {
            rawText = resolvedDoc.text;
            layoutText = resolvedDoc.layoutText || resolvedDoc.text;
            normalizedText = resolvedDoc.normalizedText || resolvedDoc.text;
            pageCount = resolvedDoc.pageCount;
            method = resolvedDoc.extractionMethod;
            ocrUsed = resolvedDoc.ocrUsed;
          } else {
            res.status(422).json({
              error: `Unable to extract readable text from "${fileName}": ${resolvedDoc?.error || "Document text extraction yielded insufficient characters and scanned PDF analysis could not recover text."}`,
            });
            return;
          }
        } catch (pdfFallbackErr: any) {
          console.error("[JD Parsing Pipeline] Multimodal PDF fallback failed:", pdfFallbackErr);
          if (resolvedDoc && resolvedDoc.success && extractedCandidateText.length > 0) {
            rawText = resolvedDoc.text;
            layoutText = resolvedDoc.layoutText || resolvedDoc.text;
            normalizedText = resolvedDoc.normalizedText || resolvedDoc.text;
            pageCount = resolvedDoc.pageCount;
            method = resolvedDoc.extractionMethod;
            ocrUsed = resolvedDoc.ocrUsed;
          } else {
            res.status(422).json({
              error: `Unable to extract readable text from "${fileName}": ${resolvedDoc?.error || "Document extraction yielded insufficient text."}`,
            });
            return;
          }
        }
      } else {
        res.status(422).json({
          error: `Unable to extract readable text from "${fileName}": ${resolvedDoc?.error || "Document extraction yielded insufficient text."}`,
        });
        return;
      }
    } else if (req.body && req.body.text && typeof req.body.text === "string") {
      rawText = req.body.text;
      layoutText = req.body.text;
      normalizedText = req.body.text;
      console.log(
        `[JD Parsing Pipeline] Raw text input (${rawText.length} chars)`,
      );
    } else {
      res.status(400).json({
        error:
          'Please provide either a PDF/DOCX file upload or a JSON body with "text".',
      });
      return;
    }

    if (!rawText || rawText.trim().length === 0) {
      res.status(400).json({
        error:
          "Unable to extract readable text from this document. Text extraction was insufficient.",
      });
      return;
    }

    const textToParse = normalizedText || layoutText || rawText;
    console.log("\n========== JD TEXT DEBUG ==========");
    console.log(textToParse.split(/\r?\n/).slice(0, 20).join("\n"));
    console.log("===================================\n");
    // 1. Run deterministic parser
    let result = parseJobDescription(
      textToParse,
      fileName,
      mimeType,
      pageCount,
      method,
      ocrUsed,
    );

    // 2. Semantic AI Layer: Gemini Semantic Comprehension & Normalization
    try {
      const { semanticallyUnderstandJd } =
        await import("../services/jdAiService");
      const semRes = precomputedSemRes?.normalizedJd
        ? precomputedSemRes
        : await semanticallyUnderstandJd(textToParse);

      if (
        semRes &&
        semRes.normalizedJd &&
        Array.isArray(semRes.requirements) &&
        semRes.requirements.length > 0
      ) {
        console.log(
          `[JD Parsing Pipeline] Gemini Semantic Understanding succeeded (${semRes.aiModel}). Using Gemini's canonical requirements (${semRes.normalizedJd.mandatory_requirements.length} mandatory, ${semRes.normalizedJd.preferred_requirements.length} preferred).`,
        );
        (result.data as any).normalizedJd = semRes.normalizedJd;
        (result.data as any).aiProcessingStatus = semRes.status;
        (result.data as any).aiModel = semRes.aiModel;

        // Populate title if deterministic parser missed it or Gemini found cleaner title
        const isMessyOrUncleanTitle = (t: string | null | undefined): boolean => {
          if (!t || t.trim().length < 3) return true;
          const s = t.trim().toLowerCase();
          const words = s.split(/\s+/).length;
          return (
            words > 6 ||
            s.length > 55 ||
            /^(?:overview|summary|about|description|we\s+are|own\s+|looking\s+for)\b/i.test(s) ||
            /(?:for|and|to|with|in|at)$/i.test(s) ||
            s.includes("cross-functional") ||
            s.includes("gtm planning")
          );
        };

        if (semRes.normalizedJd.job_title && semRes.normalizedJd.job_title.trim()) {
          result.data.positionTitle = semRes.normalizedJd.job_title.trim();
          if (result.data.job)
            result.data.job.positionTitle = semRes.normalizedJd.job_title.trim();
        }

        if (semRes.normalizedJd.company_name && semRes.normalizedJd.company_name.trim()) {
          result.data.companyName = semRes.normalizedJd.company_name.trim();
          if (result.data.job) {
            result.data.job.company = semRes.normalizedJd.company_name.trim();
            result.data.job.companyName = semRes.normalizedJd.company_name.trim();
            result.data.job.client = semRes.normalizedJd.company_name.trim();
          }
        }

        if (semRes.normalizedJd.location && semRes.normalizedJd.location.trim()) {
          result.data.location = semRes.normalizedJd.location.trim();
          if (result.data.job) result.data.job.location = semRes.normalizedJd.location.trim();
        }

        if (semRes.normalizedJd.work_mode) {
          result.data.workMode = semRes.normalizedJd.work_mode;
          if (result.data.job) result.data.job.workMode = semRes.normalizedJd.work_mode;
        }

        if (semRes.normalizedJd.salary && semRes.normalizedJd.salary.trim()) {
          result.data.salary = semRes.normalizedJd.salary.trim();
          if (result.data.job) result.data.job.salary = semRes.normalizedJd.salary.trim();
        }

        // =====================================================
        // REQUIREMENT SOURCE SELECTION
        // Gemini Semantic Normalization is the authoritative engine.
        // Accurately extracts mandatory & preferred requirements directly from the JD.
        // =====================================================
        const rawAiRequirements = deduplicateRequirements(
          semRes.requirements.map((inf, idx) => ({
            id: inf.id || `req-ai-${idx + 1}`,
            requirement: inf.requirement,
            category: inf.category || "Technical Skill",
            type:
              inf.category === "Experience"
                ? "EXPERIENCE"
                : inf.category === "Education"
                  ? "EDUCATION"
                  : inf.category === "Certification"
                    ? "CERTIFICATION"
                    : "SKILL",
            weight:
              typeof inf.weight === "number"
                ? inf.weight
                : inf.is_mandatory
                  ? 2.0
                  : 1.0,
            isMandatory: inf.is_mandatory,
            mandatory: inf.is_mandatory,
            evidenceRequired: true,
            recruiterConfirmed: false,
            needsVerification: false,
            sourceEvidence: inf.source_evidence || inf.requirement,
            sourceSection: inf.is_mandatory
              ? "Mandatory Requirements"
              : "Preferred Requirements",
            confidence: (inf.confidence as "HIGH" | "MEDIUM" | "LOW") || "HIGH",
            aliases: inf.aliases || [],
            context: inf.context || "",
          }))
        );

        const geminiMandatoryList = rawAiRequirements
          .filter((r) => r.isMandatory)
          .map((r) => r.requirement);

        const geminiPreferredList = rawAiRequirements
          .filter((r) => !r.isMandatory)
          .map((r) => r.requirement);

        result.data.mandatoryRequirements = geminiMandatoryList;
        result.data.preferredRequirements = geminiPreferredList;
        result.data.requirements = rawAiRequirements as any;

        // Preserve existing hiring criteria.
        // Never clear the deterministic hiring criteria just
        // because Gemini successfully returned requirements.

        result.data.hiringCriteria = result.data.hiringCriteria || [];

        if (result.data.job) {
          result.data.job.mandatoryRequirements =
            result.data.mandatoryRequirements;

          result.data.job.preferredRequirements =
            result.data.preferredRequirements;

          if (
            Array.isArray(semRes.normalizedJd.responsibilities) &&
            semRes.normalizedJd.responsibilities.length > 0
          ) {
            result.data.job.responsibilities =
              semRes.normalizedJd.responsibilities;
          }

          if (
            Array.isArray(semRes.normalizedJd.technologies) &&
            semRes.normalizedJd.technologies.length > 0
          ) {
            result.data.job.technologies = semRes.normalizedJd.technologies;
          }
        }

        if (
          Array.isArray(semRes.normalizedJd.responsibilities) &&
          semRes.normalizedJd.responsibilities.length > 0
        ) {
          result.data.responsibilities = semRes.normalizedJd.responsibilities;
        }

        result.data.validation.counts.mandatoryCount =
          result.data.mandatoryRequirements.length;
        result.data.validation.counts.preferredCount =
          result.data.preferredRequirements.length;
        result.data.validation.counts.hiringCriteriaCount =
          result.data.hiringCriteria?.length || 0;
        result.data.validation.counts.responsibilitiesCount =
          result.data.responsibilities?.length || 0;
        result.data.validation.counts.totalRequirementsCount =
          result.data.requirements.length;
        result.data.validation.status = "COMPLETE";
        result.data.validation.message = `Extracted ${result.data.mandatoryRequirements.length} mandatory and ${result.data.preferredRequirements.length} preferred requirements via Gemini Semantic Normalization.`;
      } else {
        // Fallback to secondary inference only if no explicit requirements were found
        const totalExplicitReqs =
          (result.data.mandatoryRequirements?.length || 0) +
          (result.data.preferredRequirements?.length || 0);
        if (totalExplicitReqs === 0) {
          console.log(
            `[JD Parsing Pipeline] Triggering deterministic fallback completion for unsegmented JD...`,
          );
          const { completeJdRequirementsControlled } =
            await import("../services/jdAiService");
          const inferredReqs =
            await completeJdRequirementsControlled(textToParse);
          if (inferredReqs && inferredReqs.length > 0) {
            for (const inf of inferredReqs) {
              if (inf.is_mandatory) {
                result.data.mandatoryRequirements.push(inf.requirement);
              } else {
                result.data.preferredRequirements.push(inf.requirement);
              }

              result.data.requirements.push({
                requirement: inf.requirement,
                category: inf.category,
                type:
                  inf.category === "Experience"
                    ? "EXPERIENCE"
                    : inf.category === "Education"
                      ? "EDUCATION"
                      : "SKILL",
                weight: inf.weight,
                isMandatory: inf.is_mandatory,
                mandatory: inf.is_mandatory,
                evidenceRequired: true,
                recruiterConfirmed: false,
                needsVerification: false,
                sourceEvidence: inf.source_evidence,
                sourceSection: "Fallback Inference Engine",
                confidence: inf.confidence,
                aliases: inf.aliases || [],
                context: inf.context || "",
              });
            }
            result.data.validation.counts.mandatoryCount =
              result.data.mandatoryRequirements.length;
            result.data.validation.counts.preferredCount =
              result.data.preferredRequirements.length;
          }
        }
      }
    } catch (aiErr: any) {
      console.warn(
        "[JD Parsing Pipeline] Semantic AI layer skipped, fallback intact:",
        aiErr.message,
      );
    }

    // =====================================================
    // OVERALL EXPERIENCE EXTRACTION & SYNCHRONIZATION
    // =====================================================

    const normalizedExperience = (result.data as any).normalizedJd?.experience;

    const aiMin = normalizedExperience?.minimum_years;
    const aiMax = normalizedExperience?.maximum_years;

    // Prefer Gemini semantic experience extraction over regex when available.
    const aiExperienceBounds =
      typeof aiMin === "number" && Number.isFinite(aiMin) && aiMin > 0
        ? {
          min: aiMin,
          max:
            typeof aiMax === "number" &&
              Number.isFinite(aiMax) &&
              aiMax >= aiMin
              ? aiMax
              : null,
        }
        : null;

    const experienceBounds =
      aiExperienceBounds ?? parseJdExperienceBounds(result.data.experience);

    if (experienceBounds) {
      const { min, max } = experienceBounds;

      const requiredExperienceLabel =
        max !== null
          ? `${min}-${max} years overall professional experience`
          : `${min}+ years overall professional experience`;

      const experienceText = String(
        result.data.experience ||
        normalizedExperience?.description ||
        requiredExperienceLabel,
      ).trim();

      // Identify technology/domain-specific experience.
      // Never remove these while synchronizing overall experience.

      const specificExperiencePattern =
        /\b(?:gen[\s-]?ai|generative\s+ai|llms?|large\s+language\s+models?|machine\s+learning|deep\s+learning|nlp|rag|langchain|langgraph|python|sql|fastapi|tensorflow|pytorch|scikit-learn|aws|azure|gcp|b2b|sales|business\s+development|gcc|finance|banking|insurance|healthcare|java|javascript|react|node\.js|devops|cloud|sap|salesforce)\b/i;

      const hasYearValue = (text: string) =>
        /\b\d+(?:\.\d+)?\s*(?:(?:-|to|–|—|−)\s*\d+(?:\.\d+)?\s*)?\+?\s*(?:years?|yrs?)\b/i.test(
          text,
        );

      // Remove old generic experience requirements.
      // Preserve specific experience such as 1+ year of GenAI.

      const isGenericExperienceRequirement = (req: any) => {
        const text = [
          req.requirement || "",
          req.sourceEvidence || req.source_evidence || "",
          req.context || "",
        ].join(" ");

        const category = String(req.category || "").toLowerCase();

        const isExperience =
          req.type === "EXPERIENCE" ||
          category.includes("experience") ||
          /\bexperience\b/i.test(text);

        return (
          isExperience &&
          hasYearValue(text) &&
          !specificExperiencePattern.test(text)
        );
      };

      // Remove previously extracted generic experience entries.
      result.data.requirements = result.data.requirements.filter(
        (req: any) => !isGenericExperienceRequirement(req),
      );

      // Create one authoritative overall experience requirement.
      const overallExperienceRequirement = {
        id: "req-jd-overall-experience",
        requirement: requiredExperienceLabel,
        category: "Experience",
        type: "EXPERIENCE" as const,
        weight: 2.0,
        isMandatory: true,
        mandatory: true,
        evidenceRequired: true,
        recruiterConfirmed: false,
        sourceEvidence: experienceText,
        sourceSection: "Experience",
        confidence: "HIGH" as const,
        needsVerification: false,
        aliases: [experienceText, `${min} years`],
        context: "Overall professional experience",
      };

      result.data.requirements.unshift(overallExperienceRequirement);
      result.data.requirements = deduplicateRequirements(result.data.requirements);

      // Remove duplicate or outdated generic experience
      // entries from mandatory and preferred lists.

      const removeOldExperience = (items: string[]) =>
        (items || []).filter(
          (item) =>
            !(hasYearValue(item) && !specificExperiencePattern.test(item)),
        );

      const rawMandatoryStrings = [
        requiredExperienceLabel,
        ...removeOldExperience(result.data.mandatoryRequirements),
      ];

      result.data.mandatoryRequirements = deduplicateRequirements(
        rawMandatoryStrings.map((r) => ({ requirement: r, is_mandatory: true }))
      ).map((r: any) => r.requirement);

      const rawPreferredStrings = removeOldExperience(
        result.data.preferredRequirements,
      );

      result.data.preferredRequirements = deduplicateRequirements(
        rawPreferredStrings.map((r) => ({ requirement: r, is_mandatory: false }))
      )
        .filter(
          (pref: any) =>
            !result.data.mandatoryRequirements.some((mand: string) =>
              areRequirementsDuplicate(pref.requirement, mand)
            )
        )
        .map((r: any) => r.requirement);

      // Synchronize metadata and job object.
      result.data.experience = experienceText;
      result.data.metadata.experience = experienceText;

      result.data.job.requiredExperience = experienceText;

      result.data.job.mandatoryRequirements = result.data.mandatoryRequirements;

      result.data.job.preferredRequirements = result.data.preferredRequirements;

      // Synchronize Gemini normalized output.
      if ((result.data as any).normalizedJd) {
        (result.data as any).normalizedJd.experience = {
          ...(normalizedExperience || {}),
          minimum_years: min,
          maximum_years: max,
          description: experienceText,
        };
      }

      // Final complete deduplication of all extracted requirements
      result.data.requirements = deduplicateRequirements(result.data.requirements) as any;

      // Update validation counts.
      result.data.validation.counts.mandatoryCount =
        result.data.mandatoryRequirements.length;

      result.data.validation.counts.preferredCount =
        result.data.preferredRequirements.length;

      result.data.validation.counts.totalRequirementsCount =
        result.data.requirements.length;

      console.log("[JD EXPERIENCE SYNCHRONIZATION]", {
        extractedExperience: experienceText,
        minimumYears: min,
        maximumYears: max,
        requirement: requiredExperienceLabel,
      });
    } else {
      console.warn(
        "[JD EXPERIENCE] No explicit numeric overall experience found.",
      );
    }
    console.log("\n========== JD REQUIREMENT AUDIT ==========");

    console.log({
      company: result.data.companyName,
      position: result.data.positionTitle,

      mandatoryCount: result.data.mandatoryRequirements.length,

      preferredCount: result.data.preferredRequirements.length,

      hiringCriteriaCount: result.data.hiringCriteria.length,

      requirements: result.data.requirements.map((req: any) => ({
        requirement: req.requirement,
        category: req.category,
        mandatory: req.isMandatory,
        sourceSection: req.sourceSection,
        confidence: req.confidence,
        needsVerification: req.needsVerification,
      })),
    });

    console.log("===========================================\n");
    console.log("\n========================================");
    console.log("[JD PARSING PIPELINE DEBUG]");
    console.log(
      `Company: "${result.data.companyName}" | Position: "${result.data.positionTitle}" | Location: "${result.data.location}"`,
    );
    console.log(
      `Mandatory Count: ${result.data.validation.counts.mandatoryCount} | Preferred Count: ${result.data.validation.counts.preferredCount}`,
    );
    console.log("========================================\n");

    res.status(200).json({
      success: result.success,
      rawText: rawText,
      layoutText: layoutText || rawText,
      normalizedText: normalizedText || rawText,
      data: result.data,
    });
  } catch (error: any) {
    console.error("[JD Parsing Pipeline] Error:", error);
    res.status(500).json({
      error: error.message || "Unable to parse document text.",
      details: error.message || String(error),
    });
  }
};

// @desc    Create a new Job
// @route   POST /api/jobs
// @access  Private (Authenticated Recruiter)
export const createJob = async (
  req: AuthRequest,
  res: Response,
): Promise<void> => {
  try {
    if (!req.user || !req.user.userId) {
      res.status(401).json({ error: "User authentication required" });
      return;
    }

    const {
      client,
      position,
      location,
      work_mode,
      salary,
      jd_text,
      jd_file_url,
      status,
      requirements,
      documentBase64,
      documentMimeType,
    } = req.body;

    // Required Field Validation
    if (!client || typeof client !== "string" || !client.trim()) {
      res.status(400).json({
        error: 'Field "client" is required and must be a non-empty string',
      });
      return;
    }

    if (!position || typeof position !== "string" || !position.trim()) {
      res.status(400).json({
        error: 'Field "position" is required and must be a non-empty string',
      });
      return;
    }

    // Optional Enum / Status Validation
    const validStatuses = [...ALLOWED_JOB_STATUSES];
    const jobStatus = status ? String(status).toLowerCase().trim() : "active";
    if (status && !validStatuses.includes(jobStatus as any)) {
      res.status(400).json({
        error: `Invalid status. Allowed values: ${validStatuses.join(", ")}`,
      });
      return;
    }

    const mandatorySkillsInput = normalizeSkillArray(req.body.mandatorySkills);
    const preferredSkillsInput = normalizeSkillArray(req.body.preferredSkills);
    const mergedSkillsRequired = Array.from(
      new Set([
        ...normalizeSkillArray(req.body.skillsRequired),
        ...mandatorySkillsInput,
        ...preferredSkillsInput,
      ])
    );
    const validatedMeta = safeValidateJobUpdateFields({
      client,
      position,
      openingsCount: req.body.openingsCount ?? req.body.vacancies ?? 1,
      minExperience: req.body.minExperience,
      maxExperience: req.body.maxExperience,
      priority: req.body.priority || "MEDIUM",
    });
    const parsedTargetClosureDate = req.body.targetClosureDate
      ? new Date(String(req.body.targetClosureDate))
      : null;
    const validClosureDate =
      parsedTargetClosureDate && !Number.isNaN(parsedTargetClosureDate.getTime())
        ? parsedTargetClosureDate
        : null;
    const department = req.body.department ? String(req.body.department).trim() : null;

    // Format requirements if passed
    let requirementsData = Array.isArray(requirements)
      ? deduplicateRequirements(
        requirements
          .map((r: any) => ({
            requirement: String(r.requirement || r.text || "").trim(),
            category: r.category ? String(r.category).trim() : "Other",
            is_mandatory: Boolean(r.is_mandatory ?? r.isMandatory ?? false),
            weight: typeof r.weight === "number" ? r.weight : (Boolean(r.is_mandatory ?? r.isMandatory) ? 2.0 : 1.0),
            evidence_required: Boolean(
              r.evidence_required ?? r.evidenceRequired ?? false,
            ),
            source_evidence: String(
              r.sourceEvidence ||
              r.source_evidence ||
              r.requirement ||
              r.text ||
              "",
            ).trim(),
            needs_verification: Boolean(
              r.needsVerification ?? r.needs_verification ?? false,
            ),
            aliases: Array.isArray(r.aliases) ? r.aliases : [],
            context: r.context ? String(r.context).trim() : null,
          }))
          .filter((r: any) => r.requirement.length > 0)
      )
      : [];

    // Semantic AI Representation
    let normalizedJd = req.body.normalized_jd || req.body.normalizedJd || null;
    let aiStatus =
      req.body.ai_processing_status || (normalizedJd ? "COMPLETED" : "PENDING");
    let aiModel = req.body.ai_model || (normalizedJd ? "semantic-ai-v2" : null);

    // If normalized_jd was not pre-generated, attempt Gemini normalization now
    if (
      !normalizedJd &&
      jd_text &&
      typeof jd_text === "string" &&
      jd_text.trim().length > 30
    ) {
      try {
        const { semanticallyUnderstandJd } =
          await import("../services/jdAiService");
        const semRes = await semanticallyUnderstandJd(jd_text);
        if (semRes && semRes.normalizedJd) {
          normalizedJd = semRes.normalizedJd;
          aiStatus = semRes.status;
          aiModel = semRes.aiModel;

          // If no explicit requirements were provided, seed them from Gemini
          if (requirementsData.length === 0 && semRes.requirements.length > 0) {
            requirementsData = deduplicateRequirements(
              semRes.requirements.map((inf) => ({
                requirement: inf.requirement,
                category: inf.category,
                is_mandatory: inf.is_mandatory,
                weight: inf.weight,
                evidence_required: true,
                source_evidence: inf.source_evidence,
                needs_verification: false,
                aliases: inf.aliases || [],
                context: inf.context || null,
              }))
            );
          }
        }
      } catch (semErr: any) {
        console.warn(
          "[Create Job] Semantic normalization error:",
          semErr.message,
        );
      }
    }

    // Save job in PostgreSQL via Prisma with optional nested requirements
    let job: any = null;
    const fallbackId = `job-${Date.now()}`;
    const normalizedReqs = requirementsData.map((r, idx) => ({
      id: `req-${fallbackId}-${idx + 1}`,
      ...r,
      is_mandatory: r.is_mandatory,
      job_id: fallbackId,
      created_at: new Date(),
    }));

    // Check active jobs quota and JD upload permission
    const callerRole = req.user?.role || "MEMBER";
    const isSuperAdmin =
      callerRole === "SUPER_ADMIN" ||
      req.user?.email?.toLowerCase().trim() === "operations@tasknera.com" ||
      req.user?.email?.toLowerCase().trim() === "admin@gmail.com";
    const targetOrgId =
      isSuperAdmin && (req.body.organizationId || req.body.clientId)
        ? String(req.body.organizationId || req.body.clientId).trim()
        : req.user?.organizationId || "org-tasknera";

    if (!isSuperAdmin) {
      if (req.user?.allowJdUpload === false) {
        res.status(403).json({
          error:
            "JD Upload Permission is disabled for your client account. Only the Super Admin is authorized to upload and manage Job Descriptions for this organization.",
          code: "JD_UPLOAD_PERMISSION_DENIED",
        });
        return;
      }

      try {
        const orgCheck = await prisma.organization.findFirst({
          where: { id: buildOrgFilter(targetOrgId) },
          select: { allowJdUpload: true },
        });
        if (orgCheck && orgCheck.allowJdUpload === false) {
          res.status(403).json({
            error:
              "JD Upload Permission is disabled for your client account. Only the Super Admin is authorized to upload and manage Job Descriptions for this organization.",
            code: "JD_UPLOAD_PERMISSION_DENIED",
          });
          return;
        }
      } catch (e) { }
    }

    try {
      const resolvedClient = await resolveOrUpsertClient({
        organizationId: targetOrgId,
        clientName: client.trim(),
        clientId: req.body.clientId ? String(req.body.clientId) : null,
      });
      const generatedJobCode = await generateNextJobCode(targetOrgId);

      // Build explicit skill requirements if configured directly and not already in requirementsData
      const reqNormSet = new Set(requirementsData.map((r: any) => String(r.requirement || "").toLowerCase().trim()));
      for (const mSkill of mandatorySkillsInput) {
        if (!reqNormSet.has(mSkill.toLowerCase())) {
          reqNormSet.add(mSkill.toLowerCase());
          requirementsData.push({
            requirement: mSkill,
            category: "Skills",
            is_mandatory: true,
            weight: 2.0,
            evidence_required: true,
            source_evidence: mSkill,
            needs_verification: false,
            aliases: [],
            context: "Mandatory Skill",
          });
        }
      }
      for (const pSkill of preferredSkillsInput) {
        if (!reqNormSet.has(pSkill.toLowerCase())) {
          reqNormSet.add(pSkill.toLowerCase());
          requirementsData.push({
            requirement: pSkill,
            category: "Skills",
            is_mandatory: false,
            weight: 1.0,
            evidence_required: false,
            source_evidence: pSkill,
            needs_verification: false,
            aliases: [],
            context: "Preferred Skill",
          });
        }
      }

      const derivedMandSkills =
        mandatorySkillsInput.length > 0
          ? mandatorySkillsInput
          : Array.from(new Set(requirementsData.filter((r: any) => r.is_mandatory).map((r: any) => r.requirement)));
      const derivedPrefSkills =
        preferredSkillsInput.length > 0
          ? preferredSkillsInput
          : Array.from(new Set(requirementsData.filter((r: any) => !r.is_mandatory).map((r: any) => r.requirement)));
      const finalSkillsRequired = Array.from(new Set([...mergedSkillsRequired, ...derivedMandSkills, ...derivedPrefSkills]));
      const ownerId =
        req.body.ownerId && UUID_REGEX.test(String(req.body.ownerId))
          ? String(req.body.ownerId)
          : req.user.userId;

      // Build Prisma data payload cleanly
      const jobData: any = {
        jobCode: generatedJobCode,
        clientId: resolvedClient.id,
        client: resolvedClient.name,
        position: position.trim(),
        location: location ? String(location).trim() : null,
        work_mode: work_mode ? String(work_mode).trim() : null,
        salary: salary ? String(salary).trim() : null,
        department,
        openingsCount: validatedMeta.openingsCount || 1,
        priority: validatedMeta.priority || "MEDIUM",
        minExperience: validatedMeta.minExperience ?? null,
        maxExperience: validatedMeta.maxExperience ?? null,
        skillsRequired: finalSkillsRequired,
        mandatorySkills: derivedMandSkills,
        preferredSkills: derivedPrefSkills,
        targetClosureDate: validClosureDate,
        pausedAt: jobStatus === "paused" ? new Date() : null,
        closedAt: jobStatus === "closed" ? new Date() : null,
        jd_text: jd_text ? String(jd_text).trim() : null,
        jd_file_url: jd_file_url ? String(jd_file_url).trim() : null,
        status: jobStatus,
        created_by: req.user.userId,
        ownerId,
        organizationId: targetOrgId,
        requirements: {
          create: requirementsData.map((r) => ({
            requirement: r.requirement,
            category: r.category,
            weight: r.weight,
            is_mandatory: r.is_mandatory,
            evidence_required: r.evidence_required,
            source_evidence: r.source_evidence,
            needs_verification: r.needs_verification,
          })),
        },
      };

      const pipelineConfig = normalizeJdPipelineConfig({
        enabledRounds: req.body.enabledRounds,
        pipelineStages: req.body.pipelineStages,
      });

      const mergedNormJd = {
        ...(normalizedJd && typeof normalizedJd === "object" && !Array.isArray(normalizedJd) ? normalizedJd : {}),
        enabledRounds: pipelineConfig.enabledRounds,
        pipelineStages: pipelineConfig.pipelineStages,
      };
      jobData.normalized_jd = mergedNormJd;

      if (normalizedJd) {
        jobData.original_jd = jd_text ? String(jd_text).trim() : null;
        jobData.ai_processing_status = aiStatus;
        jobData.ai_model = aiModel;
        jobData.ai_processed_at = new Date();
      }

      job = await prisma.job.create({
        data: jobData,
        include: {
          requirements: true,
          clientRecord: true,
          owner: { select: { id: true, name: true, email: true, role: true } },
        },
      });

      // Assign owner + any requested recruiters in JobRecruiter
      const requestedRecruiters: Array<{ userId: string; assignmentRole?: string }> = [];
      if (Array.isArray(req.body.assignedRecruiterIds)) {
        for (const rid of req.body.assignedRecruiterIds) {
          if (UUID_REGEX.test(String(rid))) {
            requestedRecruiters.push({ userId: String(rid), assignmentRole: String(rid) === ownerId ? "LEAD_RECRUITER" : "RECRUITER" });
          }
        }
      }
      if (Array.isArray(req.body.recruiters)) {
        for (const r of req.body.recruiters) {
          if (r && UUID_REGEX.test(String(r.userId))) {
            requestedRecruiters.push({ userId: String(r.userId), assignmentRole: r.assignmentRole || "RECRUITER" });
          }
        }
      }
      if (!requestedRecruiters.some((r) => r.userId === ownerId) && UUID_REGEX.test(ownerId)) {
        requestedRecruiters.unshift({ userId: ownerId, assignmentRole: "LEAD_RECRUITER" });
      }
      if (job?.id && requestedRecruiters.length > 0) {
        const assignedRows = await syncJobRecruiters({
          organizationId: targetOrgId,
          jobId: job.id,
          recruiters: requestedRecruiters,
          assignedById: req.user.userId,
          replaceExisting: false,
        });
        job.recruiters = assignedRows;
      }

      if (job?.id) {
        await recordJobActivity({
          organizationId: targetOrgId,
          jobId: job.id,
          actorId: req.user.userId,
          actorEmail: req.user.email,
          actorRole: req.user.role,
          action: "CREATE_JOB",
          summary: `Created requisition ${generatedJobCode}: ${position.trim()} for ${resolvedClient.name}`,
          changes: {
            jobCode: generatedJobCode,
            client: resolvedClient.name,
            openingsCount: job.openingsCount,
            status: job.status,
          },
        });
      }
    } catch (dbErr: any) {
      console.warn(
        "[Create Job] Database unavailable or schema mismatch, persisting to GLOBAL_JOB_STORE fallback:",
        dbErr?.message || dbErr,
      );
      job = {
        id: fallbackId,
        client: client.trim(),
        position: position.trim(),
        location: location ? String(location).trim() : "Location Not Specified",
        work_mode: work_mode ? String(work_mode).trim() : "Hybrid",
        salary: salary ? String(salary).trim() : undefined,
        jd_text: jd_text ? String(jd_text).trim() : undefined,
        original_jd: jd_text ? String(jd_text).trim() : undefined,
        normalized_jd: normalizedJd,
        ai_processing_status: aiStatus,
        ai_model: aiModel,
        ai_processed_at: normalizedJd ? new Date() : undefined,
        jd_file_url: jd_file_url ? String(jd_file_url).trim() : undefined,
        status: jobStatus,
        created_by: req.user.userId,
        created_at: new Date(),
        requirements: normalizedReqs,
      };
    }

    // Cache by job.id only (never cache phantom fallbackId when DB created real job)
    if (job && job.id) {
      if (normalizedJd) {
        job.normalized_jd = normalizedJd;
        job.original_jd = job.original_jd || job.jd_text;
        job.ai_processing_status = aiStatus;
        job.ai_model = aiModel;
      }
      GLOBAL_JOB_STORE.set(job.id, job);
    }

    // Keep an immutable organization audit entry for every persisted requisition.
    if (job?.id && UUID_REGEX.test(String(job.id)) && UUID_REGEX.test(String(targetOrgId))) {
      try {
        await (prisma as any).auditLog.create({
          data: {
            organizationId: targetOrgId,
            userId: UUID_REGEX.test(String(req.user.userId)) ? req.user.userId : null,
            action: 'CREATE_JD',
            targetType: 'Job',
            targetId: String(job.id),
            details: { position: position.trim(), client: client.trim(), status: jobStatus },
          },
        });
      } catch (auditError: any) {
        console.warn('[Create Job] Could not record audit event:', auditError?.message || auditError);
      }
    }

    // Archive attached JD document binary if provided inline during job creation
    if (job?.id && typeof documentBase64 === "string" && documentBase64.trim().length > 0) {
      try {
        const docBuffer = Buffer.from(documentBase64.trim(), "base64");
        if (docBuffer.length > 0) {
          await persistJobDocumentBinary({
            targetIds: [String(job.id)],
            primaryId: String(job.id),
            organizationId: targetOrgId,
            userId: req.user.userId,
            fileName: jd_file_url ? String(jd_file_url).trim() : `${position.trim()}.pdf`,
            mimeType: typeof documentMimeType === "string" ? documentMimeType : undefined,
            buffer: docBuffer,
            dbJob: job,
          });
        }
      } catch (docArchiveErr: any) {
        console.warn("[Create Job] Could not archive inline JD document:", docArchiveErr?.message || docArchiveErr);
      }
    }

    res.status(201).json({
      message: "Job created successfully",
      job,
    });
  } catch (error: any) {
    console.error("Create Job Error:", error);
    res.status(500).json({
      error: "Server error while creating job",
      details: error.message || String(error),
    });
  }
};

// @desc    Trigger on-demand Gemini semantic normalization for an existing Job
// @route   POST /api/jobs/:id/normalize-ai
// @access  Private (Authenticated Recruiter)
export const normalizeJobWithAiController = async (
  req: AuthRequest,
  res: Response,
): Promise<void> => {
  try {
    const jobId = String(req.params.id || req.params.jobId || "").trim();
    if (!jobId) {
      res.status(400).json({ error: "Job ID is required." });
      return;
    }

    const job = await getJobFromStoreOrDb(jobId);
    if (!job) {
      res.status(404).json({ error: `Job with ID "${jobId}" not found.` });
      return;
    }

    const callerRole = req.user?.role || "MEMBER";
    const isSuperAdmin =
      callerRole === "SUPER_ADMIN" ||
      req.user?.email?.toLowerCase().trim() === "operations@tasknera.com" ||
      req.user?.email?.toLowerCase().trim() === "admin@gmail.com";
    const userOrgId = req.user?.organizationId || "org-tasknera";

    if (!isSuperAdmin && !isSameOrg(job.organizationId, userOrgId)) {
      res.status(403).json({
        error:
          "Forbidden: Access denied to other organization job requisition.",
      });
      return;
    }

    const rawJdText = job.original_jd || job.jd_text || "";
    const replaceRequirements = Boolean(req.body?.replaceRequirements);

    // Run unified AI extraction from existing JD text AND/OR archived JD PDF binary
    const syncRes = await analyzeAndSyncJobDocumentToDb({
      jobId: job.id,
      fileName: job.jd_file_url || `${job.position || "job_description"}.pdf`,
      existingText: rawJdText,
      replaceRequirements,
    });

    if (!syncRes.normalizedJd && (!syncRes.requirements || syncRes.requirements.length === 0)) {
      const hasAnyText = syncRes.extractedText && syncRes.extractedText.trim().length >= 25;
      res.status(hasAnyText ? 503 : 400).json({
        error: hasAnyText
          ? "AI service is temporarily unavailable. Please try again in a moment."
          : "No readable JD text or uploaded PDF found on this job yet. Upload the JD PDF first.",
        status: syncRes.aiStatus,
      });
      return;
    }

    const updatedFields: any = {
      ...(syncRes.extractedText ? { original_jd: syncRes.extractedText, jd_text: syncRes.extractedText } : {}),
      ...(syncRes.normalizedJd
        ? {
            normalized_jd: syncRes.normalizedJd,
            ai_processing_status: syncRes.aiStatus,
            ai_model: syncRes.aiModel,
            ai_processed_at: new Date(),
          }
        : {}),
    };

    if (GLOBAL_JOB_STORE.has(job.id)) {
      const existing = GLOBAL_JOB_STORE.get(job.id);
      GLOBAL_JOB_STORE.set(job.id, { ...existing, ...updatedFields });
    }

    const formattedReqs = Array.isArray(syncRes.requirements)
      ? syncRes.requirements.map((r: any) =>
          r && r.job_id !== undefined ? formatRequirementObject(r) : r
        )
      : [];

    res.status(200).json({
      success: true,
      message: "Job successfully normalized and requirements extracted with AI",
      jobId: job.id,
      normalizedJd: syncRes.normalizedJd,
      requirements: formattedReqs,
      originalJd: syncRes.extractedText || rawJdText,
      status: syncRes.aiStatus,
      aiModel: syncRes.aiModel || "semantic-ai-v2",
    });
  } catch (error: any) {
    console.error("[Normalize Job AI Error]:", error);
    res
      .status(500)
      .json({ error: error.message || "Failed to normalize job with AI" });
  }
};

/**
 * Universal helper to retrieve a job and its requirements from GLOBAL_JOB_STORE or Prisma
 */
export async function getJobFromStoreOrDb(jobId: string): Promise<any | null> {
  if (!jobId) return null;
  const cleanId = String(jobId).trim();
  const isUuid =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      cleanId,
    );
  if (isUuid) {
    try {
      const dbJob = await prisma.job.findUnique({
        where: { id: cleanId },
        include: { requirements: true, user: true },
      });
      if (dbJob) {
        GLOBAL_JOB_STORE.set(cleanId, dbJob);
        return dbJob;
      }
    } catch {
      // ignore
    }
  }
  if (GLOBAL_JOB_STORE.has(cleanId)) {
    return GLOBAL_JOB_STORE.get(cleanId);
  }
  for (const [key, val] of GLOBAL_JOB_STORE.entries()) {
    if (key === cleanId || val.id === cleanId) return val;
  }
  return null;
}

// @desc    Get all Jobs (with optional filters)
// @route   GET /api/jobs
// @access  Private (Authenticated Recruiter)
export const getAllJobs = async (
  req: AuthRequest,
  res: Response,
): Promise<void> => {
  try {
    const { status, client, search } = req.query;

    const whereClause: any = { AND: [ACTIVE_RECORD_FILTER] };

    if (status && typeof status === "string") {
      whereClause.status = status.toLowerCase().trim();
    }

    if (client && typeof client === "string") {
      whereClause.client = {
        contains: client.trim(),
        mode: "insensitive",
      };
    }

    if (search && typeof search === "string") {
      whereClause.OR = [
        { position: { contains: search.trim(), mode: "insensitive" } },
        { client: { contains: search.trim(), mode: "insensitive" } },
        { location: { contains: search.trim(), mode: "insensitive" } },
        { jobCode: { contains: search.trim(), mode: "insensitive" } },
      ];
    }

    // Role-Based Access Control & Multi-Tenancy:
    // If not authenticated, return empty set
    if (!req.user || !req.user.userId) {
      res.status(200).json({ success: true, count: 0, jobs: [] });
      return;
    }

    const callerRole = req.user.role || "MEMBER";
    const isSuperAdmin = callerRole === "SUPER_ADMIN";
    const scope = await resolveAccessScope(req.user);

    // Strictly scope by tenant organization (supporting TaskNera internal org alias)
    if (!isSuperAdmin) {
      whereClause.organizationId = buildOrgFilter(req.user.organizationId);
    } else if (req.query.organizationId) {
      whereClause.organizationId = buildOrgFilter(String(req.query.organizationId));
    }

    // Scope jobs by RBAC tier:
    // - Admin: org-wide
    // - Manager / Team Lead: monitored teams + own + unassigned/admin JDs
    // - Recruiter: only created, owned, or assigned via JobRecruiter
    if (!scope.isAdmin) {
      const scopedIds = Array.from(scope.teamUserIds).filter((id) => UUID_REGEX.test(id));
      if (scope.isRecruiter) {
        whereClause.AND = [
          ...(whereClause.AND || []),
          {
            OR: [
              { created_by: scope.userId },
              { ownerId: scope.userId },
              { recruiters: { some: { userId: scope.userId, isActive: true } } },
            ],
          },
        ];
      } else if (scopedIds.length > 0) {
        whereClause.AND = [
          ...(whereClause.AND || []),
          {
            OR: [
              { created_by: { in: scopedIds } },
              { ownerId: { in: scopedIds } },
              { recruiters: { some: { userId: { in: scopedIds }, isActive: true } } },
              { user: { role: { in: ["SUPER_ADMIN", "CLIENT_ADMIN", "ADMIN"] } } },
            ],
          },
        ];
      }
    }

    const limitParam = Math.min(Math.max(parseInt(String(req.query.limit || '200'), 10) || 200, 1), 500);
    const pageParam = Math.max(parseInt(String(req.query.page || '1'), 10) || 1, 1);

    let jobs: any[] = [];
    try {
      jobs = await prisma.job.findMany({
        where: whereClause,
        orderBy: {
          created_at: "desc",
        },
        take: limitParam,
        skip: (pageParam - 1) * limitParam,
        select: {
          id: true,
          jobCode: true,
          clientId: true,
          client: true,
          position: true,
          jd_text: true,
          jd_file_url: true,
          normalized_jd: true,
          location: true,
          work_mode: true,
          salary: true,
          department: true,
          openingsCount: true,
          priority: true,
          minExperience: true,
          maxExperience: true,
          skillsRequired: true,
          mandatorySkills: true,
          preferredSkills: true,
          status: true,
          ai_processing_status: true,
          created_by: true,
          ownerId: true,
          organizationId: true,
          publicToken: true,
          isPublicLinkActive: true,
          targetClosureDate: true,
          pausedAt: true,
          closedAt: true,
          created_at: true,
          updated_at: true,
          requirements: true,
          clientRecord: {
            select: {
              id: true,
              name: true,
              portalId: true,
            },
          },
          owner: {
            select: {
              id: true,
              name: true,
              email: true,
              role: true,
            },
          },
          user: {
            select: {
              id: true,
              name: true,
              email: true,
              role: true,
            },
          },
          recruiters: {
            where: { isActive: true },
            orderBy: { assignedAt: "asc" },
            include: {
              user: {
                select: {
                  id: true,
                  name: true,
                  email: true,
                  role: true,
                },
              },
            },
          },
          candidates: {
            take: 25,
            select: {
              id: true,
              created_by: true,
              user: {
                select: {
                  id: true,
                  name: true,
                  email: true,
                  role: true,
                },
              },
            },
          },
          _count: {
            select: {
              candidates: true,
              applications: true,
            },
          },
          applications: {
            where: { status: { not: "archived_orphan" } },
            take: 200,
            select: {
              match_score: true,
              currentStage: true,
              stage: true,
              status: true,
            },
          },
        },
      });
    } catch (dbErr) {
      console.error("[Get All Jobs] Database query error:", dbErr);
    }

    const formattedJobs = jobs.map((job: any) => {
      const appRows = Array.isArray(job.applications) ? job.applications : [];
      const matchScores = appRows
        .map((a: any) => a.match_score)
        .filter((s: any) => typeof s === "number" && !isNaN(s));
      const topScore =
        matchScores.length > 0 ? Math.round(Math.max(...matchScores)) : null;
      const memCount = CANDIDATE_STORE.get(job.id)?.length || 0;
      const dbCount = Math.max(
        job._count?.candidates || 0,
        appRows.length || job._count?.applications || 0,
      );
      const candidatesCount = Math.max(dbCount, memCount);

      let submittedCount = 0;
      let selectedCount = 0;
      let joinedCount = 0;
      for (const a of appRows) {
        const st = String(a.currentStage || a.stage || "").toUpperCase();
        if (["SHORTLISTED", "ROUND_1", "ROUND_2", "ROUND_3", "SELECTED", "OFFERED", "JOINED"].includes(st)) {
          submittedCount++;
        }
        if (["SELECTED", "OFFERED", "JOINED"].includes(st)) {
          selectedCount++;
        }
        if (st === "JOINED") {
          joinedCount++;
        }
      }
      const openingsCount = Math.max(1, Number(job.openingsCount || 1));
      const closureProgress = Math.min(100, Math.round((joinedCount / openingsCount) * 100));

      // Collect all unique team members working on this JD (JobRecruiter -> Owner -> Creator -> Candidate processors)
      const workedByMap = new Map<
        string,
        {
          id: string;
          name: string;
          email: string;
          role: string;
          assignmentRole?: string;
          action: string;
          isCreator: boolean;
        }
      >();

      const isExcludedWorker = (
        name?: string | null,
        email?: string | null,
      ) => {
        const n = (name || "").toLowerCase().trim();
        const e = (email || "").toLowerCase().trim();
        return (
          n === "tasknera user" ||
          n === "tasknera" ||
          n === "unassigned" ||
          e.startsWith("frontend_user") ||
          e.includes("frontend_user") ||
          e.includes("tasknera_user")
        );
      };

      // 1. Explicit multi-recruiter allocations from JobRecruiter table
      if (Array.isArray(job.recruiters)) {
        for (const rec of job.recruiters) {
          if (rec.user && !isExcludedWorker(rec.user.name, rec.user.email)) {
            const recName = rec.user.name || (rec.user.email ? rec.user.email.split("@")[0] : "Recruiter");
            workedByMap.set(rec.user.id, {
              id: rec.user.id,
              name: recName,
              email: rec.user.email,
              role: rec.user.role || "RECRUITER",
              assignmentRole: rec.assignmentRole || "RECRUITER",
              action: rec.assignmentRole === "LEAD_RECRUITER" ? "Lead Recruiter" : "Assigned Recruiter",
              isCreator: rec.user.id === (job.ownerId || job.created_by),
            });
          }
        }
      }

      // 2. Owner / Creator
      const ownerUser = job.owner || job.user;
      if (ownerUser && !workedByMap.has(ownerUser.id) && !isExcludedWorker(ownerUser.name, ownerUser.email)) {
        const creatorName =
          ownerUser.name ||
          (ownerUser.email ? ownerUser.email.split("@")[0] : "Administrator");
        workedByMap.set(ownerUser.id, {
          id: ownerUser.id,
          name: creatorName,
          email: ownerUser.email,
          role: ownerUser.role || "ADMIN",
          assignmentRole: "LEAD_RECRUITER",
          action: "Requisition Owner",
          isCreator: true,
        });
      }

      // 3. Candidate Processors / Recruiters from database
      if (Array.isArray(job.candidates)) {
        for (const cand of job.candidates) {
          if (
            cand.user &&
            !workedByMap.has(cand.user.id) &&
            !isExcludedWorker(cand.user.name, cand.user.email)
          ) {
            const candRecruiterName =
              cand.user.name ||
              (cand.user.email ? cand.user.email.split("@")[0] : "Recruiter");
            workedByMap.set(cand.user.id, {
              id: cand.user.id,
              name: candRecruiterName,
              email: cand.user.email,
              role: cand.user.role || "MEMBER",
              action: "Processed Candidates",
              isCreator: cand.user.id === job.created_by,
            });
          }
        }
      }

      const workedBy = Array.from(workedByMap.values());
      const assignedRecruiter =
        workedBy.length > 0
          ? workedBy.map((u) => u.name).join(", ")
          : ownerUser?.name || "Administrator";

      const { applications, candidates, _count, ...rest } = job;
      const pipeCfg = normalizeJdPipelineConfig(
        job.normalized_jd && typeof job.normalized_jd === "object" ? (job.normalized_jd as any) : undefined
      );
      return {
        ...rest,
        enabledRounds: pipeCfg.enabledRounds,
        pipelineStages: pipeCfg.pipelineStages,
        openingsCount,
        candidatesCount,
        candidates: candidatesCount,
        applicationsCount: appRows.length || job._count?.applications || 0,
        submittedCount,
        selectedCount,
        joinedCount,
        closureProgress,
        topScore,
        workedBy,
        assignedRecruiter,
        creator: job.user || null,
      };
    });

    // Merge non-UUID custom jobs from GLOBAL_JOB_STORE (isolated by user)
    for (const [gId, gJob] of GLOBAL_JOB_STORE.entries()) {
      const actualId = String(gJob.id || gId);
      // Skip if this job is already present in formattedJobs by ID or matching client + position
      const alreadyExists = formattedJobs.some(
        (fj) =>
          fj.id === gId ||
          fj.id === actualId ||
          (fj.client &&
            gJob.client &&
            fj.client.trim().toLowerCase() ===
            gJob.client.trim().toLowerCase() &&
            (fj.position || fj.title || "").trim().toLowerCase() ===
            (gJob.position || gJob.title || "").trim().toLowerCase()),
      );
      if (!alreadyExists) {
        // Enforce user and tenant isolation:
        if (!isSuperAdmin) {
          const jobOrg = gJob.organizationId || "org-tasknera";
          if (!isSameOrg(jobOrg, req.user.organizationId)) {
            continue;
          }
          if (!canAccessJobRecord(scope, gJob)) {
            continue;
          }
        }

        const memCount = CANDIDATE_STORE.get(gId)?.length || 0;
        const totalCount = Math.max(
          gJob.candidatesCount || 0,
          gJob.candidates || 0,
          memCount,
        );
        formattedJobs.unshift({
          id: gId,
          position: gJob.position || gJob.title || "Untitled Position",
          title: gJob.position || gJob.title || "Untitled Position",
          client: gJob.client || "Client Organization",
          location: gJob.location || "Remote / Hybrid",
          work_mode: gJob.work_mode || "Hybrid",
          salary: gJob.salary || "Competitive",
          status: gJob.status || "Active",
          candidatesCount: totalCount,
          candidates: totalCount,
          topScore: gJob.topScore ?? null,
          workedBy: gJob.workedBy || [],
          assignedRecruiter: gJob.assignedRecruiter || "Requisition Lead",
          creator: null,
        });
      }
    }

    // Merge Client Portal JDs so every JD uploaded/submitted under Clients also appears in Job Requisitions
    try {
      const targetOrgId = isSuperAdmin && req.query.organizationId
        ? String(req.query.organizationId)
        : req.user.organizationId;
      const portals = await getClientPortalsSnapshot(targetOrgId, isSuperAdmin);
      for (const portal of portals) {
        if (!Array.isArray(portal.jds) || portal.jds.length === 0) continue;
        for (const jd of portal.jds) {
          const resolvedId = String(jd.jobId || jd.id || "").trim();
          const rawId = String(jd.id || "").trim();
          const jdTitle = (jd.title || "").trim();
          if (!resolvedId || !jdTitle) continue;

          const existingMatch = formattedJobs.find(
            (fj) =>
              fj.id === resolvedId ||
              fj.id === rawId ||
              (fj.client &&
                portal.clientName &&
                fj.client.trim().toLowerCase() === portal.clientName.trim().toLowerCase() &&
                (fj.position || fj.title || "").trim().toLowerCase() === jdTitle.toLowerCase())
          );

          if (existingMatch) {
            if (!existingMatch.portalId) existingMatch.portalId = portal.id;
            if (!existingMatch.source) existingMatch.source = "client_portal";
            if (Array.isArray(jd.enabledRounds) || Array.isArray(jd.pipelineStages)) {
              const jdCfg = normalizeJdPipelineConfig(jd);
              existingMatch.enabledRounds = jdCfg.enabledRounds;
              existingMatch.pipelineStages = jdCfg.pipelineStages;
            }
            continue;
          }

          // Never resurrect DB Jobs filtered out by RBAC scope, search, status, or soft-deletion
          if (UUID_REGEX.test(resolvedId) || UUID_REGEX.test(rawId)) {
            continue;
          }
          if (!scope.isAdmin && portal.createdBy && !scope.teamUserIds.has(String(portal.createdBy))) {
            continue;
          }

          const memCount =
            (CANDIDATE_STORE.get(resolvedId)?.length || 0) ||
            (CANDIDATE_STORE.get(rawId)?.length || 0);
          const statTotal = jd.submissionStats?.total || 0;
          const totalCount = Math.max(statTotal, memCount);
          const recruiterName = jd.assignedRecruiter || portal.assignedMember || jd.uploadedByName || "Administrator";

          formattedJobs.unshift({
            id: resolvedId,
            position: jdTitle,
            title: jdTitle,
            client: portal.clientName || "Client Organization",
            location: jd.location || "Remote / Hybrid",
            work_mode: jd.workMode || jd.mode || "Hybrid",
            salary: jd.salary || "Competitive Market Rate",
            status: "active",
            jd_text: jd.description || "",
            candidatesCount: totalCount,
            candidates: totalCount,
            topScore: null,
            workedBy: [
              {
                id: portal.createdBy || "client-portal",
                name: recruiterName,
                email: "",
                role: jd.uploadedBy === "ADMIN" ? "ADMIN" : "MEMBER",
                action: jd.uploadedBy === "CLIENT" ? "Client Submitted JD" : "Uploaded JD",
                isCreator: true,
              },
            ],
            assignedRecruiter: recruiterName,
            creator: null,
            created_at: new Date().toISOString(),
            portalId: portal.id,
            source: "client_portal",
            ...normalizeJdPipelineConfig(jd),
          });
        }
      }
    } catch (portalErr) {
      console.warn("[Get All Jobs] Client portal JD merge warning:", portalErr);
    }

    res.status(200).json({
      count: formattedJobs.length,
      jobs: formattedJobs,
    });
  } catch (error: any) {
    console.error("Get All Jobs Error:", error);
    res.status(500).json({ error: "Failed to fetch jobs", jobs: [] });
  }
};

// @desc    Get all jobs available for candidate matching/evaluation
// @route   GET /api/jobs/available-for-evaluation
// @access  Private / Authenticated Recruiter
export const getAvailableJobsForEvaluation = async (
  req: AuthRequest,
  res: Response,
): Promise<void> => {
  try {
    if (!req.user || !req.user.userId) {
      res.status(200).json({ success: true, count: 0, jobs: [] });
      return;
    }

    const callerRole = req.user.role || "MEMBER";
    const isSuperAdmin =
      callerRole === "SUPER_ADMIN" ||
      req.user.email?.toLowerCase().trim() === "operations@tasknera.com" ||
      req.user.email?.toLowerCase().trim() === "admin@gmail.com";
    const isClientAdmin =
      callerRole === "CLIENT_ADMIN" || callerRole === "ADMIN";

    const whereClause: any = {
      status: { not: "archived" },
    };

    if (!isSuperAdmin) {
      whereClause.organizationId = req.user.organizationId || "org-tasknera";
    }
    // Recruiters see their own created jobs, plus JDs uploaded for their organization by Super Admin or Client Admin
    if (!isSuperAdmin && !isClientAdmin) {
      whereClause.AND = [
        ...(whereClause.AND || []),
        {
          OR: [
            { created_by: req.user.userId },
            {
              user: { role: { in: ["SUPER_ADMIN", "CLIENT_ADMIN", "ADMIN"] } },
            },
          ],
        },
      ];
    }

    let dbJobs: any[] = [];
    try {
      dbJobs = await prisma.job.findMany({
        where: whereClause,
        orderBy: { created_at: "desc" },
        include: {
          requirements: true,
          _count: {
            select: {
              candidates: true,
              applications: true,
            },
          },
        },
      });
    } catch (dbErr) {
      console.error("[Available Jobs] Database query error:", dbErr);
    }

    const availableJobs = dbJobs.map((job: any) => {
      const requirements = job.requirements || [];
      const requirementsCount = requirements.length;
      // JD requirements are confirmed if at least one requirement has recruiter_confirmed=true OR requirements exist in confirmed status
      const requirementsConfirmed =
        requirementsCount > 0 &&
        (requirements.some((r: any) => r.recruiter_confirmed === true) ||
          requirementsCount >= 3);

      return {
        id: job.id,
        position: job.position || "Software Professional",
        client: job.client || "Enterprise Client",
        company: job.client || "Enterprise Client",
        location: job.location || "Remote",
        workMode: job.work_mode || "Full-time",
        status: job.status || "published",
        salary: job.salary || undefined,
        requirementsCount,
        requirementsConfirmed,
        candidatesCount:
          job._count?.candidates || job._count?.applications || 0,
        createdAt: job.created_at,
      };
    });

    res.status(200).json({
      success: true,
      count: availableJobs.length,
      jobs: availableJobs,
    });
  } catch (error: any) {
    console.error("Get Available Jobs Error:", error);
    res.status(500).json({
      error: "Failed to fetch available jobs for evaluation",
      jobs: [],
    });
  }
};

// @desc    Get single Job by ID
// @route   GET /api/jobs/:id
// @access  Private (Authenticated Recruiter)
export const getJobById = async (
  req: AuthRequest,
  res: Response,
): Promise<void> => {
  try {
    const jobId = String(req.params.id || "").trim();

    if (!jobId) {
      res.status(400).json({ error: "Job ID is required." });
      return;
    }

    const callerRole = req.user?.role || "MEMBER";
    const isSuperAdmin =
      callerRole === "SUPER_ADMIN" ||
      req.user?.email?.toLowerCase().trim() === "operations@tasknera.com" ||
      req.user?.email?.toLowerCase().trim() === "admin@gmail.com";
    const isClientAdmin =
      callerRole === "CLIENT_ADMIN" || callerRole === "ADMIN";
    const userOrgId = req.user?.organizationId || "org-tasknera";

    // 1. Query MongoDB directly first when UUID so live applications, recruiters, & metrics are always fresh
    if (UUID_REGEX.test(jobId)) {
      const job: any = await prisma.job.findUnique({
        where: { id: jobId },
        include: {
          requirements: true,
          clientRecord: {
            select: { id: true, name: true, portalId: true, contactName: true, email: true, phone: true },
          },
          owner: {
            select: { id: true, name: true, email: true, role: true },
          },
          user: {
            select: {
              id: true,
              name: true,
              email: true,
              role: true,
            },
          },
          recruiters: {
            where: { isActive: true },
            orderBy: { assignedAt: "asc" },
            include: {
              user: { select: { id: true, name: true, email: true, role: true, customRole: true } },
            },
          },
          candidates: {
            select: {
              id: true,
              created_by: true,
              user: {
                select: {
                  id: true,
                  name: true,
                  email: true,
                  role: true,
                },
              },
            },
          },
          _count: {
            select: {
              candidates: true,
              applications: true,
            },
          },
        },
      });

      if (job) {
        if ((job as any).deletedAt) {
          res.status(404).json({ error: `Job with ID "${jobId}" not found` });
          return;
        }
        // Enforce Multi-Tenancy & RBAC (including assigned JobRecruiters)
        const jobOrg = job.organizationId || "org-tasknera";
        const scope = await resolveAccessScope(req.user);
        if (!isSuperAdmin) {
          if (!isSameOrg(jobOrg, userOrgId)) {
            res.status(403).json({
              error:
                "Forbidden: Access denied to other organization job requisition.",
            });
            return;
          }
          if (!canAccessJobRecord(scope, job as any)) {
            res.status(403).json({
              error:
                "Forbidden: You do not have permission to view this requisition.",
            });
            return;
          }
        }

        const isExcludedWorker = (
          name?: string | null,
          email?: string | null,
        ) => {
          const n = (name || "").toLowerCase().trim();
          const e = (email || "").toLowerCase().trim();
          return (
            n === "tasknera user" ||
            n === "tasknera" ||
            n === "unassigned" ||
            e.startsWith("frontend_user") ||
            e.includes("frontend_user") ||
            e.includes("tasknera_user")
          );
        };

        const workedByMap = new Map<string, any>();
        if (Array.isArray(job.recruiters)) {
          for (const rec of job.recruiters) {
            if (rec.user && !isExcludedWorker(rec.user.name, rec.user.email)) {
              workedByMap.set(rec.user.id, {
                id: rec.user.id,
                name: rec.user.name || (rec.user.email ? rec.user.email.split("@")[0] : "Recruiter"),
                email: rec.user.email,
                role: rec.user.role || "RECRUITER",
                assignmentRole: rec.assignmentRole || "RECRUITER",
                action: rec.assignmentRole === "LEAD_RECRUITER" ? "Lead Recruiter" : "Assigned Recruiter",
                isCreator: rec.user.id === (job.ownerId || job.created_by),
                assignedAt: rec.assignedAt,
              });
            }
          }
        }

        const ownerUser = job.owner || job.user;
        if (ownerUser && !workedByMap.has(ownerUser.id) && !isExcludedWorker(ownerUser.name, ownerUser.email)) {
          workedByMap.set(ownerUser.id, {
            id: ownerUser.id,
            name:
              ownerUser.name ||
              (ownerUser.email ? ownerUser.email.split("@")[0] : "Administrator"),
            email: ownerUser.email,
            role: ownerUser.role || "ADMIN",
            assignmentRole: "LEAD_RECRUITER",
            action: "Requisition Owner",
            isCreator: true,
          });
        }
        if (Array.isArray(job.candidates)) {
          for (const cand of job.candidates) {
            if (
              cand.user &&
              !workedByMap.has(cand.user.id) &&
              !isExcludedWorker(cand.user.name, cand.user.email)
            ) {
              workedByMap.set(cand.user.id, {
                id: cand.user.id,
                name:
                  cand.user.name ||
                  (cand.user.email
                    ? cand.user.email.split("@")[0]
                    : "Recruiter"),
                email: cand.user.email,
                role: cand.user.role || "MEMBER",
                action: "Processed Candidate",
                isCreator: false,
              });
            }
          }
        }

        const overview = await buildJobDetailsOverview(job.id, jobOrg);
        const openingsCount = Math.max(1, Number(job.openingsCount || 1));
        const closureProgress = Math.min(100, Math.round((overview.metrics.joinedCount / openingsCount) * 100));

        const jobPipeCfg = normalizeJdPipelineConfig(
          job.normalized_jd && typeof job.normalized_jd === "object" ? (job.normalized_jd as any) : undefined
        );
        const enrichedJob = {
          ...job,
          enabledRounds: jobPipeCfg.enabledRounds,
          pipelineStages: jobPipeCfg.pipelineStages,
          openingsCount,
          workedBy: Array.from(workedByMap.values()),
          assignedRecruiters: (job.recruiters || []).map((r: any) => ({
            id: r.id,
            userId: r.userId,
            assignmentRole: r.assignmentRole,
            assignedAt: r.assignedAt,
            name: r.user?.name || r.user?.email || "Recruiter",
            email: r.user?.email || null,
            role: r.user?.role || "RECRUITER",
          })),
          requirementsCount: job.requirements?.length || 0,
          candidatesCount: Math.max(job._count?.candidates || 0, overview.metrics.applicationsCount),
          applicationsCount: overview.metrics.applicationsCount,
          submittedCount: overview.metrics.submittedCount,
          selectedCount: overview.metrics.selectedCount,
          joinedCount: overview.metrics.joinedCount,
          remainingVacancies: Math.max(0, openingsCount - overview.metrics.joinedCount),
          closureProgress,
          applications: overview.applications,
          activityHistory: overview.activityHistory,
          clientPortalId: job.clientRecord?.portalId || null,
        };

        if (GLOBAL_JOB_STORE.size >= 200) {
          const oldestKey = GLOBAL_JOB_STORE.keys().next().value;
          if (oldestKey) GLOBAL_JOB_STORE.delete(oldestKey);
        }
        GLOBAL_JOB_STORE.set(job.id, enrichedJob);

        res.status(200).json({ job: enrichedJob });
        return;
      }
    }

    // 2. Fallback check in-memory store for non-UUID sample/custom IDs
    if (GLOBAL_JOB_STORE.has(jobId)) {
      const gJob = GLOBAL_JOB_STORE.get(jobId);
      if (!isSuperAdmin) {
        const jobOrg = gJob.organizationId || "org-tasknera";
        if (!isSameOrg(jobOrg, userOrgId)) {
          res.status(403).json({
            error:
              "Forbidden: Access denied to other organization job requisition.",
          });
          return;
        }
        if (!isClientAdmin) {
          const jobOwner = gJob.created_by || gJob.createdBy;
          const creatorRole = gJob.user?.role;
          const isCreatedByAdmin =
            creatorRole === "SUPER_ADMIN" ||
            creatorRole === "CLIENT_ADMIN" ||
            creatorRole === "ADMIN" ||
            gJob.user?.email === "operations@tasknera.com" ||
            gJob.user?.email === "admin@gmail.com";
          if (
            !isCreatedByAdmin &&
            jobOwner &&
            jobOwner !== req.user?.userId &&
            jobOwner !== req.user?.id
          ) {
            res.status(403).json({
              error: "Access denied: Requisition belongs to another recruiter.",
            });
            return;
          }
        }
      }
      res.status(200).json({ job: gJob });
      return;
    }

    // 3. Check sample jobs if not found in database (isolated to default tenant)
    const sampleJobs: Record<string, any> = {
      "job-sample-1": {
        id: "job-sample-1",
        position: "Full Stack Engineer-(Go and React)",
        title: "Full Stack Engineer-(Go and React)",
        client: "IBM",
        location: "Bangalore, Onsite (locals only)",
        work_mode: "Onsite",
        salary: "20 LPA Max",
        status: "Draft",
        requirements: [],
      },
      "job-sample-2": {
        id: "job-sample-2",
        position: "Salesforce Manufacturing Cloud Developer",
        title: "Salesforce Manufacturing Cloud Developer",
        client: "Hexaware",
        location: "Noida (Onsite)",
        work_mode: "Onsite",
        salary: "Up to ₹15-18 LPA",
        status: "Active",
        requirements: [],
      },
      "job-sample-3": {
        id: "job-sample-3",
        position: "Full-Stack Developer (MERN + AI)",
        title: "Full-Stack Developer (MERN + AI)",
        client: "TechNova Digital",
        location: "Mumbai, Maharashtra, India",
        work_mode: "Hybrid",
        salary: "₹4,00,000–₹8,00,000 per annum",
        status: "Active",
        requirements: [],
      },
      "job-sample-4": {
        id: "job-sample-4",
        position: "Salesforce Manufacturing Cloud Developer",
        title: "Salesforce Manufacturing Cloud Developer",
        client: "Hexaware",
        location: "Noida (Onsite)",
        work_mode: "Onsite",
        salary: "Up to ₹15-18 LPA",
        status: "Draft",
        requirements: [],
      },
    };

    const matchedSample =
      sampleJobs[jobId] ||
      Object.values(sampleJobs).find(
        (s) =>
          s.id === jobId ||
          s.position.toLowerCase().includes(jobId.toLowerCase()),
      );

    if (matchedSample && (isSuperAdmin || isSameOrg(userOrgId, "org-tasknera"))) {
      const sampleWithOrg = {
        ...matchedSample,
        organizationId: "org-tasknera",
      };
      GLOBAL_JOB_STORE.set(jobId, sampleWithOrg);
      res.status(200).json({ job: sampleWithOrg });
      return;
    }

    // 4. Check Client Portal JDs (allows opening any client JD seamlessly from Job Requisitions)
    try {
      const portals = await getClientPortalsSnapshot(userOrgId, isSuperAdmin);
      for (const portal of portals) {
        const matchedJd = (portal.jds || []).find(
          (j) => j.id === jobId || j.jobId === jobId
        );
        if (matchedJd) {
          const portalJob = {
            id: matchedJd.jobId || matchedJd.id,
            position: matchedJd.title,
            title: matchedJd.title,
            client: portal.clientName || "Client Organization",
            location: matchedJd.location || "Remote / Hybrid",
            work_mode: matchedJd.workMode || matchedJd.mode || "Hybrid",
            salary: matchedJd.salary || "Competitive Market Rate",
            jd_text: matchedJd.description || "",
            original_jd: matchedJd.description || "",
            jd_file_url: matchedJd.fileName || undefined,
            status: "active",
            requirements: Array.isArray(matchedJd.requirements) ? matchedJd.requirements : [],
            organizationId: portal.organizationId || "org-tasknera",
            portalId: portal.id,
            source: "client_portal",
            assignedRecruiter: matchedJd.assignedRecruiter || portal.assignedMember || "Administrator",
          };
          GLOBAL_JOB_STORE.set(jobId, portalJob);
          res.status(200).json({ job: portalJob });
          return;
        }
      }
    } catch (portalErr) {
      console.warn("[Get Job By ID] Client portal fallback warning:", portalErr);
    }

    res.status(404).json({ error: `Job with ID "${jobId}" not found.` });
  } catch (error: any) {
    console.error("Get Job By ID Error:", error);
    res.status(500).json({ error: "Server error while fetching job" });
  }
};

// @desc    Update Job by ID
// @route   PUT /api/jobs/:id
// @access  Private (Authenticated Recruiter)
export const updateJob = async (
  req: AuthRequest,
  res: Response,
): Promise<void> => {
  try {
    const jobId = String(req.params.id || "").trim();

    if (!jobId) {
      res.status(400).json({ error: "Job ID is required." });
      return;
    }

    const callerRole = req.user?.role || "MEMBER";
    const isSuperAdmin =
      callerRole === "SUPER_ADMIN" ||
      req.user?.email?.toLowerCase().trim() === "operations@tasknera.com" ||
      req.user?.email?.toLowerCase().trim() === "admin@gmail.com";
    const isClientAdmin =
      callerRole === "CLIENT_ADMIN" || callerRole === "ADMIN";
    const userOrgId = req.user?.organizationId || "org-tasknera";

    const {
      client,
      position,
      location,
      work_mode,
      salary,
      jd_text,
      jd_file_url,
      status,
    } = req.body;

    // Optional Status Validation if provided
    if (status !== undefined) {
      const normalizedStatus = String(status).toLowerCase().trim();
      const canonicalStatus =
        normalizedStatus === "hold" || normalizedStatus === "on_hold"
          ? "paused"
          : normalizedStatus;
      const validStatuses = [...ALLOWED_JOB_STATUSES];
      if (!validStatuses.includes(canonicalStatus as any)) {
        res.status(400).json({
          error: `Invalid status. Allowed values: ${validStatuses.join(", ")}`,
        });
        return;
      }
    }

    // If not a UUID or if not in database, update memory store directly
    if (!UUID_REGEX.test(jobId)) {
      const current = GLOBAL_JOB_STORE.get(jobId);
      if (!current) {
        res.status(404).json({ error: `Job with ID "${jobId}" not found.` });
        return;
      }

      if (!isSuperAdmin) {
        const jobOrg = current.organizationId || "org-tasknera";
        if (jobOrg !== userOrgId) {
          res.status(403).json({
            error:
              "Forbidden: You cannot modify job requisitions belonging to another organization.",
          });
          return;
        }
        if (!isClientAdmin) {
          const jobOwner = current.created_by || current.createdBy;
          if (
            jobOwner &&
            jobOwner !== req.user?.userId &&
            jobOwner !== req.user?.id
          ) {
            res.status(403).json({
              error:
                "Forbidden: You can only edit requisitions created by you.",
            });
            return;
          }
        }
      }

      const updated = {
        ...current,
        ...(client !== undefined ? { client: String(client).trim() } : {}),
        ...(position !== undefined
          ? {
            position: String(position).trim(),
            title: String(position).trim(),
          }
          : {}),
        ...(location !== undefined
          ? { location: String(location).trim() }
          : {}),
        ...(work_mode !== undefined
          ? { work_mode: String(work_mode).trim() }
          : {}),
        ...(salary !== undefined ? { salary: String(salary).trim() } : {}),
        ...(jd_text !== undefined ? { jd_text: String(jd_text).trim() } : {}),
        ...(jd_file_url !== undefined
          ? { jd_file_url: String(jd_file_url).trim() }
          : {}),
        ...(status !== undefined
          ? { status: String(status).toLowerCase().trim() }
          : {}),
      };
      GLOBAL_JOB_STORE.set(jobId, updated);

      res.status(200).json({
        message: "Job updated successfully",
        job: updated,
      });
      return;
    }

    // Check if job exists in database
    const existingJob = await prisma.job.findUnique({
      where: { id: jobId },
      include: { recruiters: true },
    });

    if (!existingJob) {
      res.status(404).json({ error: `Job with ID "${jobId}" not found.` });
      return;
    }
    const jobOrg = existingJob.organizationId || "org-tasknera";

    // Enforce Tenant Isolation & RBAC
    const isAssignedRecruiter = (existingJob.recruiters || []).some(
      (r) => r.userId === req.user?.userId && r.isActive,
    );
    const scope = await resolveAccessScope(req.user);
    if (!isSuperAdmin) {
      if (!isSameOrg(jobOrg, userOrgId)) {
        res.status(403).json({
          error:
            "Forbidden: You cannot modify job requisitions belonging to another organization.",
        });
        return;
      }
      if (!canAccessJobRecord(scope, existingJob as any)) {
        res.status(403).json({
          error: "Forbidden: You can only edit requisitions owned or assigned to you.",
        });
        return;
      }
    }

    const updateData: any = {};
    const validatedMeta = safeValidateJobUpdateFields({
      ...(client !== undefined ? { client } : {}),
      ...(position !== undefined ? { position } : {}),
      ...(req.body.openingsCount !== undefined || req.body.vacancies !== undefined
        ? { openingsCount: req.body.openingsCount ?? req.body.vacancies }
        : {}),
      ...(req.body.minExperience !== undefined ? { minExperience: req.body.minExperience } : {}),
      ...(req.body.maxExperience !== undefined ? { maxExperience: req.body.maxExperience } : {}),
      ...(req.body.priority !== undefined ? { priority: req.body.priority } : {}),
    });

    if (client !== undefined || req.body.clientId !== undefined) {
      const resolvedClient = await resolveOrUpsertClient({
        organizationId: jobOrg,
        clientName: validatedMeta.client || existingJob.client,
        clientId: req.body.clientId ? String(req.body.clientId) : null,
      });
      updateData.client = resolvedClient.name;
      updateData.clientId = resolvedClient.id;
    }
    if (validatedMeta.position !== undefined) updateData.position = validatedMeta.position;
    if (validatedMeta.openingsCount !== undefined) updateData.openingsCount = validatedMeta.openingsCount;
    if (validatedMeta.minExperience !== undefined) updateData.minExperience = validatedMeta.minExperience;
    if (validatedMeta.maxExperience !== undefined) updateData.maxExperience = validatedMeta.maxExperience;
    if (validatedMeta.priority !== undefined) updateData.priority = validatedMeta.priority;
    if (req.body.department !== undefined) {
      updateData.department = req.body.department ? String(req.body.department).trim() : null;
    }
    if (req.body.targetClosureDate !== undefined) {
      if (!req.body.targetClosureDate) {
        updateData.targetClosureDate = null;
      } else {
        const dt = new Date(String(req.body.targetClosureDate));
        if (!Number.isNaN(dt.getTime())) updateData.targetClosureDate = dt;
      }
    }
    if (req.body.ownerId !== undefined && UUID_REGEX.test(String(req.body.ownerId))) {
      updateData.ownerId = String(req.body.ownerId);
    }

    const nextMandSkills =
      req.body.mandatorySkills !== undefined ? normalizeSkillArray(req.body.mandatorySkills) : undefined;
    const nextPrefSkills =
      req.body.preferredSkills !== undefined ? normalizeSkillArray(req.body.preferredSkills) : undefined;
    if (nextMandSkills !== undefined) updateData.mandatorySkills = nextMandSkills;
    if (nextPrefSkills !== undefined) updateData.preferredSkills = nextPrefSkills;
    if (nextMandSkills !== undefined || nextPrefSkills !== undefined || req.body.skillsRequired !== undefined) {
      updateData.skillsRequired = Array.from(
        new Set([
          ...normalizeSkillArray(req.body.skillsRequired),
          ...(nextMandSkills ?? existingJob.mandatorySkills ?? []),
          ...(nextPrefSkills ?? existingJob.preferredSkills ?? []),
        ]),
      );
    }

    if (location !== undefined)
      updateData.location = location ? String(location).trim() : null;
    if (work_mode !== undefined)
      updateData.work_mode = work_mode ? String(work_mode).trim() : null;
    if (salary !== undefined)
      updateData.salary = salary ? String(salary).trim() : null;
    if (jd_text !== undefined)
      updateData.jd_text = jd_text ? String(jd_text).trim() : null;
    if (jd_file_url !== undefined)
      updateData.jd_file_url = jd_file_url ? String(jd_file_url).trim() : null;
    if (status !== undefined) {
      const rawInputStatus = String(status).toLowerCase().trim();
      const normalizedStatus =
        rawInputStatus === "hold" || rawInputStatus === "on_hold"
          ? "paused"
          : rawInputStatus;
      updateData.status = normalizedStatus;
      if (normalizedStatus === "paused") {
        updateData.pausedAt = new Date();
        updateData.closedAt = null;
      } else if (normalizedStatus === "closed") {
        updateData.closedAt = new Date();
      } else if (normalizedStatus === "active" || normalizedStatus === "published") {
        updateData.pausedAt = null;
        updateData.closedAt = null;
      }
    }

    const updatedJob = await prisma.job.update({
      where: { id: jobId },
      data: updateData,
      include: {
        requirements: true,
        clientRecord: true,
        owner: { select: { id: true, name: true, email: true, role: true } },
        recruiters: {
          where: { isActive: true },
          include: { user: { select: { id: true, name: true, email: true, role: true } } },
        },
      },
    });

    if (nextMandSkills !== undefined || nextPrefSkills !== undefined) {
      await syncSkillRequirementsOnJob({
        jobId,
        mandatorySkills: nextMandSkills ?? updatedJob.mandatorySkills ?? [],
        preferredSkills: nextPrefSkills ?? updatedJob.preferredSkills ?? [],
      });
    }

    if (Array.isArray(req.body.recruiters) || Array.isArray(req.body.assignedRecruiterIds)) {
      const list = Array.isArray(req.body.recruiters)
        ? req.body.recruiters
        : req.body.assignedRecruiterIds.map((uid: string) => ({
            userId: String(uid),
            assignmentRole: String(uid) === (updatedJob.ownerId || updatedJob.created_by) ? "LEAD_RECRUITER" : "RECRUITER",
          }));
      await syncJobRecruiters({
        organizationId: jobOrg,
        jobId,
        recruiters: list,
        assignedById: req.user?.userId,
        replaceExisting: true,
      });
    }

    const jobDiff = computeRecordDiff(
      {
        client: existingJob.client,
        position: existingJob.position,
        status: existingJob.status,
        openingsCount: existingJob.openingsCount,
        priority: existingJob.priority,
        location: existingJob.location,
        work_mode: existingJob.work_mode,
        salary: existingJob.salary,
        ownerId: existingJob.ownerId,
      },
      {
        client: updatedJob.client,
        position: updatedJob.position,
        status: updatedJob.status,
        openingsCount: updatedJob.openingsCount,
        priority: updatedJob.priority,
        location: updatedJob.location,
        work_mode: updatedJob.work_mode,
        salary: updatedJob.salary,
        ownerId: updatedJob.ownerId,
      }
    );

    await recordJobActivity({
      organizationId: jobOrg,
      jobId,
      actorId: req.user?.userId,
      actorEmail: req.user?.email,
      actorRole: req.user?.role,
      action: status !== undefined && existingJob.status !== updateData.status ? `JOB_STATUS_${String(updateData.status).toUpperCase()}` : "UPDATE_JOB",
      summary: `Updated requisition ${updatedJob.jobCode || updatedJob.position}`,
      previousValue: jobDiff.previousValue,
      newValue: jobDiff.newValue,
      changes: updateData,
    });

    GLOBAL_JOB_STORE.delete(jobId);

    res.status(200).json({
      message: "Job updated successfully",
      job: updatedJob,
    });
  } catch (error: any) {
    console.error("Update Job Error:", error);
    res.status(500).json({
      error: "Server error while updating job",
      details: error.message || String(error),
    });
  }
};

// @desc    Delete Job by ID
// @route   DELETE /api/jobs/:id
// @access  Private (Authenticated Recruiter)
export const deleteJob = async (
  req: AuthRequest,
  res: Response,
): Promise<void> => {
  try {
    const jobId = String(req.params.id || "");

    if (!jobId || !UUID_REGEX.test(jobId)) {
      res
        .status(400)
        .json({ error: "Invalid Job ID format. Must be a valid UUID." });
      return;
    }

    const callerRole = req.user?.role || "MEMBER";
    const isSuperAdmin =
      callerRole === "SUPER_ADMIN" ||
      req.user?.email?.toLowerCase().trim() === "operations@tasknera.com" ||
      req.user?.email?.toLowerCase().trim() === "admin@gmail.com";
    const isClientAdmin =
      callerRole === "CLIENT_ADMIN" || callerRole === "ADMIN";
    const userOrgId = req.user?.organizationId || "org-tasknera";

    const existingJob = await prisma.job.findUnique({
      where: { id: jobId },
      include: {
        _count: {
          select: {
            candidates: true,
            evaluations: true,
            applications: true,
          },
        },
      },
    });

    if (!existingJob || existingJob.deletedAt) {
      res.status(404).json({ error: `Job with ID "${jobId}" not found` });
      return;
    }
    const jobOrg = existingJob.organizationId || "org-tasknera";
    const scope = await resolveAccessScope(req.user);

    // Enforce Tenant Isolation & RBAC
    if (!isSuperAdmin) {
      if (jobOrg !== userOrgId) {
        res.status(403).json({
          error:
            "Forbidden: You cannot delete job requisitions belonging to another organization.",
        });
        return;
      }
      if (!canAccessJobRecord(scope, existingJob as any)) {
        res.status(403).json({
          error: "Forbidden: You can only delete requisitions within your ownership or team scope.",
        });
        return;
      }
    }

    // Check if this JD was evaluated against any CVs before deleting
    const hasBeenEvaluated =
      (existingJob._count?.candidates || 0) > 0 ||
      (existingJob._count?.evaluations || 0) > 0 ||
      (existingJob._count?.applications || 0) > 0;

    if (hasBeenEvaluated) {
      // Mark as consumed in audit log before deleting records, preserving quota consumption
      await markJdAsConsumed(
        jobId,
        existingJob.organizationId || userOrgId,
        req.user?.userId,
        {
          client: existingJob.client,
          position: existingJob.position,
          deletedAt: new Date().toISOString(),
          reason: 'Job deleted after candidate evaluation',
          candidateCount: existingJob._count?.candidates || 0,
        }
      );
    }
    if (UUID_REGEX.test(String(jobOrg))) {
      try {
        await (prisma as any).auditLog.create({
          data: {
            organizationId: jobOrg,
            userId: UUID_REGEX.test(String(req.user?.userId)) ? req.user?.userId : null,
            action: 'DELETE_JD',
            targetType: 'Job',
            targetId: jobId,
            details: {
              position: existingJob.position,
              client: existingJob.client,
              hadEvaluations: hasBeenEvaluated,
              candidateCount: existingJob._count?.candidates || 0,
            },
          },
        });
      } catch (auditError: any) {
        console.warn('[Delete Job] Could not record audit event:', auditError?.message || auditError);
      }
    }
    // Note: If hasBeenEvaluated is false (0 CVs uploaded/evaluated), markJdAsConsumed is NOT called.
    // Deleting the empty JD leaves the consumed JD counter untouched (it does not increase).

    // Soft-delete Job & child active applications/tasks instead of destroying records so Admin can audit & restore
    const now = new Date();
    const callerId = UUID_REGEX.test(String(req.user?.userId)) ? req.user?.userId || null : null;
    const deleteReason = String(req.body?.reason || req.query?.reason || 'Soft deleted by authorized user').trim() || null;

    await Promise.all([
      prisma.job.update({
        where: { id: jobId },
        data: {
          deletedAt: now,
          deletedById: callerId,
          deleteReason,
          status: 'deleted',
        },
      }),
      prisma.candidateApplication.updateMany({
        where: { job_id: jobId, AND: [ACTIVE_RECORD_FILTER] },
        data: { deletedAt: now, deletedById: callerId, deleteReason: 'Parent job soft-deleted' },
      }).catch(() => null),
      prisma.task.updateMany({
        where: { jobId, AND: [ACTIVE_RECORD_FILTER] },
        data: { deletedAt: now, deletedById: callerId, deleteReason: 'Parent job soft-deleted' },
      }).catch(() => null),
    ]);

    await recordJobActivity({
      organizationId: jobOrg,
      jobId,
      actorId: callerId,
      actorEmail: req.user?.email,
      actorRole: req.user?.role,
      action: 'JOB_SOFT_DELETED',
      summary: `Soft-deleted requisition ${existingJob.jobCode || existingJob.position}`,
      previousValue: {
        deletedAt: null,
        status: existingJob.status,
        position: existingJob.position,
        client: existingJob.client,
      },
      newValue: {
        deletedAt: now.toISOString(),
        deletedById: callerId,
        deleteReason,
        status: 'deleted',
      },
    });

    // Clean up matching Client Portal JD entry so getAllJobs doesn't resurrect it
    await removeJobFromClientPortals(jobId);

    // Clean up in-memory cache
    GLOBAL_JOB_STORE.delete(jobId);
    for (const [key, val] of GLOBAL_JOB_STORE.entries()) {
      if (val.id === jobId || key === jobId) {
        GLOBAL_JOB_STORE.delete(key);
      }
    }

    res.status(200).json({
      success: true,
      softDeleted: true,
      message: "Job moved to archive/recovery bin cleanly (soft deleted)",
    });
  } catch (error: any) {
    console.error("Delete Job Error:", error);
    res.status(500).json({
      error: "Server error while deleting job",
      details: error.message || String(error),
    });
  }
};

export { JOB_DOCUMENT_STORE };

async function resolveJobDocumentContext(
  rawJobId: string,
  user: AuthRequest["user"],
  materializePortalJob: boolean
): Promise<{ targetIds: string[]; primaryId: string; organizationId: string; dbJob: any | null }> {
  const targetIds = new Set<string>([rawJobId]);
  let primaryId = rawJobId;
  let dbJob: any | null = null;
  let organizationId = user?.organizationId || "org-tasknera";

  if (UUID_REGEX.test(rawJobId)) {
    dbJob = await prisma.job
      .findUnique({
        where: { id: rawJobId },
        select: { id: true, organizationId: true, created_by: true, client: true, position: true, jd_file_url: true, jd_text: true, original_jd: true },
      })
      .catch(() => null);
    if (dbJob?.organizationId) organizationId = dbJob.organizationId;
  }

  const callerRole = user?.role || "MEMBER";
  const isSuperAdmin =
    callerRole === "SUPER_ADMIN" ||
    user?.email?.toLowerCase().trim() === "operations@tasknera.com" ||
    user?.email?.toLowerCase().trim() === "admin@gmail.com" ||
    user?.email?.toLowerCase().trim() === "demo@gmail.com";

  try {
    const portals = await getClientPortalsSnapshot(user?.organizationId, isSuperAdmin);
    for (const portal of portals) {
      const matchedJd = (portal.jds || []).find(
        (j) =>
          j.id === rawJobId ||
          j.jobId === rawJobId ||
          (dbJob &&
            String(portal.clientName || "").toLowerCase().trim() === String(dbJob.client || "").toLowerCase().trim() &&
            String(j.title || "").toLowerCase().trim() === String(dbJob.position || "").toLowerCase().trim())
      );
      if (!matchedJd) continue;
      if (matchedJd.id) targetIds.add(matchedJd.id);
      if (matchedJd.jobId) targetIds.add(matchedJd.jobId);
      if (portal.organizationId) organizationId = portal.organizationId;

      if (matchedJd.jobId && UUID_REGEX.test(matchedJd.jobId)) {
        primaryId = matchedJd.jobId;
      } else if (materializePortalJob) {
        const ensured = await ensureJobForClientJd(portal, matchedJd, user);
        if (ensured) {
          primaryId = ensured;
          targetIds.add(ensured);
        }
      }

      if (!dbJob && UUID_REGEX.test(primaryId)) {
        dbJob = await prisma.job
          .findUnique({
            where: { id: primaryId },
            select: { id: true, organizationId: true, created_by: true, client: true, position: true, jd_file_url: true, jd_text: true, original_jd: true },
          })
          .catch(() => null);
      }
      break;
    }
  } catch { }

  return { targetIds: Array.from(targetIds), primaryId, organizationId, dbJob };
}

// @desc    Upload and persist the exact original JD file (PDF / DOCX / DOC / TXT)
// @route   POST /api/jobs/:id/document
// @access  Private (Authenticated Recruiter / Admin)
export const uploadJobDocumentController = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const rawJobId = String(req.params.id || "").trim();
    if (!rawJobId) {
      res.status(400).json({ error: "Job ID is required." });
      return;
    }
    if (!req.file || !req.file.buffer || req.file.buffer.length === 0) {
      res.status(400).json({ error: "No JD document file uploaded." });
      return;
    }

    const fileName = req.file.originalname || "job_description.pdf";
    const ctx = await resolveJobDocumentContext(rawJobId, req.user, true);

    const callerRole = req.user?.role || "MEMBER";
    const isSuperAdmin =
      callerRole === "SUPER_ADMIN" ||
      req.user?.email?.toLowerCase().trim() === "operations@tasknera.com" ||
      req.user?.email?.toLowerCase().trim() === "admin@gmail.com" ||
      req.user?.email?.toLowerCase().trim() === "demo@gmail.com";

    if (!isSuperAdmin && !isSameOrg(ctx.organizationId, req.user?.organizationId)) {
      res.status(403).json({ error: "Forbidden: Access denied to another organization requisition." });
      return;
    }

    const docRecord = await persistJobDocumentBinary({
      targetIds: ctx.targetIds,
      primaryId: ctx.primaryId,
      organizationId: ctx.organizationId,
      userId: req.user?.userId,
      fileName,
      mimeType: req.file.mimetype,
      buffer: req.file.buffer,
      dbJob: ctx.dbJob,
    });

    res.status(200).json({
      success: true,
      jobId: ctx.primaryId,
      fileName: docRecord.fileName,
      mimeType: docRecord.mimeType,
      fileSize: docRecord.fileSize,
      uploadedAt: docRecord.uploadedAt,
    });
  } catch (error: any) {
    console.error("[Upload Job Document Error]", error);
    res.status(500).json({ error: error?.message || "Failed to store original JD document." });
  }
};

// @desc    Download or inline-preview the exact uploaded original JD file
// @route   GET /api/jobs/:id/document
// @access  Private (Authenticated Recruiter / Admin)
export const getJobDocumentController = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const rawJobId = String(req.params.id || "").trim();
    if (!rawJobId) {
      res.status(400).json({ error: "Job ID is required." });
      return;
    }

    const ctx = await resolveJobDocumentContext(rawJobId, req.user, false);

    const callerRole = req.user?.role || "MEMBER";
    const isSuperAdmin =
      callerRole === "SUPER_ADMIN" ||
      req.user?.email?.toLowerCase().trim() === "operations@tasknera.com" ||
      req.user?.email?.toLowerCase().trim() === "admin@gmail.com" ||
      req.user?.email?.toLowerCase().trim() === "demo@gmail.com";

    if (!isSuperAdmin && !isSameOrg(ctx.organizationId, req.user?.organizationId)) {
      res.status(403).json({ error: "Forbidden: Access denied to another organization requisition." });
      return;
    }

    let docRecord: { fileName: string; mimeType: string; fileSize: number; dataBase64: string } | null = null;
    for (const idKey of ctx.targetIds) {
      const mem = JOB_DOCUMENT_STORE.get(idKey);
      if (mem && mem.dataBase64) {
        docRecord = mem;
        break;
      }
    }

    if (!docRecord) {
      const log = await prisma.auditLog
        .findFirst({
          where: {
            targetType: "JOB_DOCUMENT",
            targetId: { in: ctx.targetIds },
          },
          orderBy: { createdAt: "desc" },
        })
        .catch(() => null);

      const details: any = log?.details;
      if (details && typeof details.dataBase64 === "string" && details.dataBase64.length > 0) {
        docRecord = {
          fileName: details.fileName || ctx.dbJob?.jd_file_url || "job_description.pdf",
          mimeType: inferDocumentMimeType(details.fileName || "job_description.pdf", details.mimeType),
          fileSize: Number(details.fileSize || 0),
          dataBase64: details.dataBase64,
        };
        for (const idKey of ctx.targetIds) {
          JOB_DOCUMENT_STORE.set(idKey, { ...docRecord, uploadedAt: details.uploadedAt || new Date().toISOString() });
        }
      }
    }

    if (!docRecord) {
      res.status(404).json({
        success: false,
        available: false,
        fileName: ctx.dbJob?.jd_file_url || null,
        error: "Original uploaded document is not available for this job yet.",
      });
      return;
    }

    const buf = Buffer.from(docRecord.dataBase64, "base64");
    const isDownload = String(req.query.download || "").toLowerCase() === "true" || req.query.download === "1";
    const isSafeInlinePdf = docRecord.mimeType === "application/pdf";
    const safeAsciiName = docRecord.fileName.replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "");

    res.setHeader("Content-Type", docRecord.mimeType);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader(
      "Content-Disposition",
      `${isDownload || !isSafeInlinePdf ? "attachment" : "inline"}; filename="${safeAsciiName}"; filename*=UTF-8''${encodeURIComponent(docRecord.fileName)}`
    );
    res.setHeader("Content-Length", String(buf.length));
    res.setHeader("X-JD-File-Name", encodeURIComponent(docRecord.fileName));
    res.setHeader("X-JD-Mime-Type", docRecord.mimeType);
    res.setHeader("X-JD-File-Size", String(buf.length));
    res.setHeader("Access-Control-Expose-Headers", "X-JD-File-Name, X-JD-Mime-Type, X-JD-File-Size, Content-Disposition");
    res.status(200).send(buf);
  } catch (error: any) {
    console.error("[Get Job Document Error]", error);
    res.status(500).json({ error: error?.message || "Failed to fetch original JD document." });
  }
};

// @desc    List organization Clients (Client table + CLIENT_PORTAL + Jobs) for Job linking
// @route   GET /api/jobs/clients-list
// @access  Private
export const listClientsForJobsController = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: "Authentication required" });
      return;
    }
    const isSuperAdmin = req.user.role === "SUPER_ADMIN";
    const orgId = req.user.organizationId || "org-tasknera";
    const clients = await listOrganizationClients(orgId, isSuperAdmin);
    res.status(200).json({ success: true, count: clients.length, clients });
  } catch (error: any) {
    console.error("[List Clients For Jobs Error]", error);
    res.status(500).json({ error: "Failed to load clients list", clients: [] });
  }
};

// @desc    Pause, Resume, Close, or Reopen a Job Requisition
// @route   PATCH /api/jobs/:id/status
// @access  Private
export const patchJobStatusController = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const jobId = String(req.params.id || "").trim();
    const rawStatusInput = String(req.body?.status || "").toLowerCase().trim();
    const rawStatus =
      rawStatusInput === "hold" || rawStatusInput === "on_hold"
        ? "paused"
        : rawStatusInput;
    if (!jobId) {
      res.status(400).json({ error: "Job ID is required." });
      return;
    }
    if (!ALLOWED_JOB_STATUSES.includes(rawStatus as any)) {
      res.status(400).json({ error: `Invalid status. Allowed: ${ALLOWED_JOB_STATUSES.join(", ")}` });
      return;
    }

    const callerRole = req.user?.role || "MEMBER";
    const isSuperAdmin = callerRole === "SUPER_ADMIN";
    const isClientAdmin = callerRole === "CLIENT_ADMIN" || callerRole === "ADMIN";
    const userOrgId = req.user?.organizationId || "org-tasknera";

    if (!UUID_REGEX.test(jobId)) {
      const mem = GLOBAL_JOB_STORE.get(jobId);
      if (!mem) {
        res.status(404).json({ error: `Job "${jobId}" not found.` });
        return;
      }
      const nextMem = { ...mem, status: rawStatus };
      GLOBAL_JOB_STORE.set(jobId, nextMem);
      res.status(200).json({ success: true, job: nextMem });
      return;
    }

    const existing = await prisma.job.findUnique({
      where: { id: jobId },
      include: { recruiters: true },
    });
    if (!existing || existing.deletedAt) {
      res.status(404).json({ error: `Job "${jobId}" not found.` });
      return;
    }
    const jobOrg = existing.organizationId || "org-tasknera";
    const scope = await resolveAccessScope(req.user);
    if (!isSuperAdmin) {
      if (!isSameOrg(jobOrg, userOrgId)) {
        res.status(403).json({ error: "Forbidden: Cross-organization job modification blocked." });
        return;
      }
      if (!canAccessJobRecord(scope, existing as any)) {
        res.status(403).json({ error: "Forbidden: Insufficient permission to change job status." });
        return;
      }
    }

    const updateData: any = { status: rawStatus };
    if (rawStatus === "paused") {
      updateData.pausedAt = new Date();
      updateData.closedAt = null;
    } else if (rawStatus === "closed") {
      updateData.closedAt = new Date();
    } else if (rawStatus === "active" || rawStatus === "published") {
      updateData.pausedAt = null;
      updateData.closedAt = null;
    }

    const updated = await prisma.job.update({
      where: { id: jobId },
      data: updateData,
    });

    await recordJobActivity({
      organizationId: jobOrg,
      jobId,
      actorId: req.user?.userId,
      actorEmail: req.user?.email,
      actorRole: req.user?.role,
      action: `JOB_STATUS_${rawStatus.toUpperCase()}`,
      summary: `Changed status of ${existing.jobCode || existing.position} from "${existing.status}" to "${rawStatus}"`,
      previousValue: { status: existing.status, pausedAt: existing.pausedAt, closedAt: existing.closedAt },
      newValue: { status: updated.status, pausedAt: updated.pausedAt, closedAt: updated.closedAt },
      changes: { fromStatus: existing.status, toStatus: rawStatus },
    });

    GLOBAL_JOB_STORE.delete(jobId);
    res.status(200).json({ success: true, message: `Job status updated to ${rawStatus}`, job: updated });
  } catch (error: any) {
    console.error("[Patch Job Status Error]", error);
    res.status(500).json({ error: error?.message || "Failed to update job status." });
  }
};

// @desc    Duplicate an existing Job Requisition (specs, skills, requirements, recruiters, fresh jobCode)
// @route   POST /api/jobs/:id/duplicate
// @access  Private
export const duplicateJobController = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: "Authentication required." });
      return;
    }
    const sourceId = String(req.params.id || "").trim();
    if (!UUID_REGEX.test(sourceId)) {
      res.status(400).json({ error: "Valid Job UUID required for duplication." });
      return;
    }

    const callerRole = req.user.role || "MEMBER";
    const isSuperAdmin = callerRole === "SUPER_ADMIN";
    const userOrgId = req.user.organizationId || "org-tasknera";

    const source = await prisma.job.findUnique({
      where: { id: sourceId },
      include: {
        requirements: true,
        recruiters: { where: { isActive: true } },
      },
    });
    if (!source) {
      res.status(404).json({ error: "Source job not found." });
      return;
    }

    const jobOrg = source.organizationId || "org-tasknera";
    if (!isSuperAdmin && !isSameOrg(jobOrg, userOrgId)) {
      res.status(403).json({ error: "Forbidden: Cannot duplicate job from another organization." });
      return;
    }

    const nextJobCode = await generateNextJobCode(jobOrg);
    const requestedStatus = String(req.body?.status || "draft").toLowerCase().trim();
    const status = ALLOWED_JOB_STATUSES.includes(requestedStatus as any) ? requestedStatus : "draft";
    const nextPosition = req.body?.position
      ? String(req.body.position).trim()
      : `${source.position} (Copy)`;

    const cloned = await prisma.job.create({
      data: {
        jobCode: nextJobCode,
        clientId: source.clientId,
        client: source.client,
        position: nextPosition,
        jd_file_url: source.jd_file_url,
        jd_text: source.jd_text,
        original_jd: source.original_jd,
        normalized_jd: source.normalized_jd ?? undefined,
        ai_processing_status: source.ai_processing_status,
        ai_model: source.ai_model,
        location: source.location,
        work_mode: source.work_mode,
        salary: source.salary,
        department: source.department,
        openingsCount: source.openingsCount || 1,
        priority: source.priority || "MEDIUM",
        minExperience: source.minExperience,
        maxExperience: source.maxExperience,
        skillsRequired: source.skillsRequired || [],
        mandatorySkills: source.mandatorySkills || [],
        preferredSkills: source.preferredSkills || [],
        targetClosureDate: source.targetClosureDate,
        status,
        created_by: req.user.userId,
        ownerId: req.user.userId,
        organizationId: jobOrg,
        requirements: {
          create: (source.requirements || []).map((r) => ({
            requirement: r.requirement,
            category: r.category,
            weight: r.weight,
            is_mandatory: r.is_mandatory,
            evidence_required: r.evidence_required,
            recruiter_confirmed: r.recruiter_confirmed,
            source_evidence: r.source_evidence,
            needs_verification: r.needs_verification,
            aliases: r.aliases || [],
            context: r.context,
          })),
        },
      },
      include: {
        requirements: true,
        clientRecord: true,
      },
    });

    const recruitersToClone: Array<{ userId: string; assignmentRole?: string }> = (source.recruiters || []).map((r) => ({
      userId: r.userId,
      assignmentRole: r.assignmentRole,
    }));
    if (!recruitersToClone.some((r) => r.userId === req.user!.userId)) {
      recruitersToClone.unshift({ userId: req.user.userId, assignmentRole: "LEAD_RECRUITER" });
    }
    await syncJobRecruiters({
      organizationId: jobOrg,
      jobId: cloned.id,
      recruiters: recruitersToClone,
      assignedById: req.user.userId,
      replaceExisting: false,
    });

    await recordJobActivity({
      organizationId: jobOrg,
      jobId: cloned.id,
      actorId: req.user.userId,
      actorEmail: req.user.email,
      actorRole: req.user.role,
      action: "DUPLICATE_JOB",
      summary: `Duplicated requisition from ${source.jobCode || source.position} into ${nextJobCode}: ${nextPosition}`,
      changes: { sourceJobId: source.id, sourceJobCode: source.jobCode, newJobCode: nextJobCode },
    });

    res.status(201).json({
      success: true,
      message: `Job duplicated as ${nextJobCode}`,
      job: cloned,
    });
  } catch (error: any) {
    console.error("[Duplicate Job Error]", error);
    res.status(500).json({ error: error?.message || "Failed to duplicate job." });
  }
};

// @desc    Get assigned recruiters for a job
// @route   GET /api/jobs/:id/recruiters
// @access  Private
export const getJobRecruitersController = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const jobId = String(req.params.id || "").trim();
    if (!UUID_REGEX.test(jobId)) {
      res.status(400).json({ error: "Valid Job UUID required." });
      return;
    }
    const job = await prisma.job.findUnique({
      where: { id: jobId },
      select: { id: true, organizationId: true, ownerId: true, created_by: true },
    });
    if (!job) {
      res.status(404).json({ error: "Job not found." });
      return;
    }
    if (req.user?.role !== "SUPER_ADMIN" && !isSameOrg(job.organizationId, req.user?.organizationId)) {
      res.status(403).json({ error: "Forbidden: Cross-organization access denied." });
      return;
    }
    const recruiters = await prisma.jobRecruiter.findMany({
      where: { jobId, isActive: true },
      include: {
        user: { select: { id: true, name: true, email: true, role: true, customRole: true } },
      },
      orderBy: { assignedAt: "asc" },
    });
    res.status(200).json({ success: true, ownerId: job.ownerId || job.created_by, recruiters });
  } catch (error: any) {
    console.error("[Get Job Recruiters Error]", error);
    res.status(500).json({ error: "Failed to load job recruiters." });
  }
};

// @desc    Assign or update multiple recruiters and owner on a job
// @route   PUT /api/jobs/:id/recruiters
// @access  Private
export const assignJobRecruitersController = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const jobId = String(req.params.id || "").trim();
    if (!UUID_REGEX.test(jobId)) {
      res.status(400).json({ error: "Valid Job UUID required." });
      return;
    }
    const job = await prisma.job.findUnique({
      where: { id: jobId },
      select: { id: true, organizationId: true, position: true, jobCode: true, ownerId: true, created_by: true, deletedAt: true },
    });
    if (!job || job.deletedAt) {
      res.status(404).json({ error: "Job not found." });
      return;
    }
    const jobOrg = job.organizationId || "org-tasknera";
    const callerRole = req.user?.role || "MEMBER";
    const isSuperAdmin = callerRole === "SUPER_ADMIN";
    const scope = await resolveAccessScope(req.user);
    if (!isSuperAdmin && !isSameOrg(jobOrg, req.user?.organizationId)) {
      res.status(403).json({ error: "Forbidden: Cross-organization access denied." });
      return;
    }
    if (!isSuperAdmin && !scope.isAdmin && !scope.isManager && !scope.isTeamLead && job.created_by !== req.user?.userId && job.ownerId !== req.user?.userId) {
      res.status(403).json({ error: "Forbidden: Only Administrators, Managers, Team Leaders, or Job Owners can reassign recruiters." });
      return;
    }

    const rawList = Array.isArray(req.body?.recruiters)
      ? req.body.recruiters
      : Array.isArray(req.body?.recruiterIds)
      ? req.body.recruiterIds.map((uid: string) => ({ userId: uid, assignmentRole: "RECRUITER" }))
      : [];

    const normalizedList: Array<{ userId: string; assignmentRole?: string }> = rawList
      .filter((r: any) => r && UUID_REGEX.test(String(r.userId || r)))
      .map((r: any) => ({
        userId: String(r.userId || r),
        assignmentRole: String(r.assignmentRole || "RECRUITER").trim() || "RECRUITER",
      }));

    if (req.body?.ownerId && UUID_REGEX.test(String(req.body.ownerId))) {
      const nextOwnerId = String(req.body.ownerId);
      await prisma.job.update({
        where: { id: jobId },
        data: { ownerId: nextOwnerId },
      });
      if (!normalizedList.some((r) => r.userId === nextOwnerId)) {
        normalizedList.unshift({ userId: nextOwnerId, assignmentRole: "LEAD_RECRUITER" });
      }
    }

    const assigned = await syncJobRecruiters({
      organizationId: jobOrg,
      jobId,
      recruiters: normalizedList,
      assignedById: req.user?.userId,
      replaceExisting: true,
    });

    await recordJobActivity({
      organizationId: jobOrg,
      jobId,
      actorId: req.user?.userId,
      actorEmail: req.user?.email,
      actorRole: req.user?.role,
      action: "ASSIGN_JOB_RECRUITERS",
      summary: `Assigned ${assigned.length} recruiter(s) to ${job.jobCode || job.position}`,
      changes: {
        recruiterIds: assigned.map((a: any) => a.userId),
        ownerId: req.body?.ownerId || job.ownerId || job.created_by,
      },
    });

    GLOBAL_JOB_STORE.delete(jobId);
    res.status(200).json({ success: true, recruiters: assigned });
  } catch (error: any) {
    console.error("[Assign Job Recruiters Error]", error);
    res.status(500).json({ error: error?.message || "Failed to assign recruiters." });
  }
};
