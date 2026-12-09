/**
 * Gemini Semantic Understanding Service
 *
 * Dedicated backend service that uses Google Gemini 2.5 Flash to understand Job Descriptions (JDs)
 * semantically without hallucination or word-chopping.
 *
 * Capabilities:
 * - Extracts structural JD components: Job title, summary, experience, education, responsibilities.
 * - Categorizes requirements into Mandatory vs Preferred based on natural language context.
 * - Normalizes technology requirements with aliases & related terms (e.g. "React" with aliases ["React.js", "ReactJS"]).
 * - Prevents generic word extraction (e.g. "work", "closely", "team" are ignored).
 * - Enforces structured JSON schema output and provides resilient timeout & error handling.
 */

import {
  deduplicateRequirements,
  normalizeRequirementKey,
  areRequirementsDuplicate,
} from "../utils/requirementUtils";

export interface NormalizedRequirement {
  name: string;
  category:
    | "Technical Skill"
    | "Experience"
    | "Education"
    | "Tool"
    | "Framework"
    | "Database"
    | "Cloud"
    | "Architecture"
    | "Soft Skill"
    | "Certification"
    | "Location"
    | "Work Arrangement"
    | "Availability"
    | "Domain Experience"
    | "Language"
    | "Work Authorization"
    | "Travel"
    | "Other";
  description: string;
  aliases: string[];
  related_terms: string[];
  context: string;
  weight?: number;
}

export interface NormalizedJdSchema {
  job_title: string;
  company_name?: string | null;
  location?: string | null;
  work_mode?: "Remote" | "Hybrid" | "Onsite" | null;
  salary?: string | null;
  summary: string;
  experience: {
    minimum_years: number | null;
    maximum_years: number | null;
    description: string;
  };
  education: string[];
  mandatory_requirements: NormalizedRequirement[];
  preferred_requirements: NormalizedRequirement[];
  responsibilities: string[];
  technologies: string[];
  certifications: string[];
  domain_knowledge: string[];
  soft_skills: string[];
}

const IS_SERVERLESS = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);
export const PRIMARY_GEMINI_MODEL = (process.env.GEMINI_PRIMARY_MODEL || "gemini-3.5-flash-lite").trim();
export const FALLBACK_GEMINI_MODEL = (process.env.GEMINI_FALLBACK_MODEL || "gemini-flash-lite-latest").trim();
const GEMINI_TIMEOUT_MS = IS_SERVERLESS ? 18000 : 30000;

// HTTP Status code classifications
const RETRYABLE_STATUS_CODES = new Set([429, 500, 502, 503, 504]);
const NON_RETRYABLE_STATUS_CODES = new Set([400, 401, 403, 404]);
const MAX_ATTEMPTS_PER_MODEL = IS_SERVERLESS ? 1 : 2; // Fast model failover over long sleeps

// In-memory cache for supported models in this API account
let cachedSupportedModels: Set<string> | null = null;
let lastModelCheckTime = 0;
const MODEL_CACHE_TTL_MS = 1000 * 60 * 60; // 1 hour

/**
 * Checks if a candidate Gemini model is supported by the user's API account.
 * Caches results to prevent repeated API calls.
 */
export async function isGeminiModelSupported(
  modelName: string,
  apiKey: string,
): Promise<boolean> {
  const now = Date.now();
  if (cachedSupportedModels && now - lastModelCheckTime < MODEL_CACHE_TTL_MS) {
    return (
      cachedSupportedModels.has(modelName) ||
      cachedSupportedModels.has(`models/${modelName}`)
    );
  }

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 6000);
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models?key=${apiKey}`,
      {
        signal: controller.signal,
      },
    );
    clearTimeout(timeout);

    if (res.ok) {
      const data: any = await res.json();
      if (Array.isArray(data.models)) {
        const supported = new Set<string>();
        for (const m of data.models) {
          const rawName = String(m.name || "").replace(/^models\//, "");
          const methods = Array.isArray(m.supportedGenerationMethods)
            ? m.supportedGenerationMethods
            : [];
          if (methods.includes("generateContent")) {
            supported.add(rawName);
            supported.add(`models/${rawName}`);
          }
        }
        cachedSupportedModels = supported;
        lastModelCheckTime = now;
        return supported.has(modelName) || supported.has(`models/${modelName}`);
      }
    }
  } catch (err: any) {
    console.warn(
      `[Gemini] Model capability check warning: ${err?.message || err}`,
    );
  }

  // Safe heuristic fallback for confirmed supported official models if query fails
  const knownSupported = new Set([
    "gemini-3.5-flash-lite",
    "gemini-flash-lite-latest",
    "gemini-3.5-flash",
    "gemini-3-flash-preview",
    "gemini-3.6-flash",
    "gemini-flash-latest",
  ]);
  return knownSupported.has(modelName);
}

/**
 * Returns an ordered list of fast, healthy Gemini models supported by the API key.
 */
export async function getOrderedGeminiCandidateModels(apiKey: string): Promise<string[]> {
  await isGeminiModelSupported(PRIMARY_GEMINI_MODEL, apiKey).catch(() => false);
  const preferredOrder = [
    PRIMARY_GEMINI_MODEL,
    FALLBACK_GEMINI_MODEL,
    "gemini-3.5-flash",
    "gemini-3-flash-preview",
    "gemini-3.6-flash",
  ];
  const uniquePreferred = Array.from(new Set(preferredOrder.filter(Boolean)));
  if (cachedSupportedModels && cachedSupportedModels.size > 0) {
    const supported = uniquePreferred.filter(
      (m) => cachedSupportedModels!.has(m) || cachedSupportedModels!.has(`models/${m}`)
    );
    if (supported.length > 0) {
      return supported;
    }
  }
  return uniquePreferred;
}

/**
 * Computes exponential backoff delay with random jitter.
 * Sequence:
 * Attempt 1 retry: wait ~1s
 * Attempt 2 retry: wait ~2s
 * Attempt 3 retry: wait ~4s
 * Attempt 4 retry: wait ~8s
 */
function getBackoffDelayMs(attempt: number): number {
  const baseMs = 1000 * Math.pow(2, attempt - 1);
  const jitterMs = Math.floor(Math.random() * 500); // 0-500ms random jitter
  return baseMs + jitterMs;
}

const JD_UNDERSTANDING_SYSTEM_PROMPT = `You are a specialized Job Description (JD) Semantic Understanding and Normalization Engine for an enterprise ATS.
Your mission is to analyze the provided Job Description text and produce a comprehensive, structured semantic interpretation.

CRITICAL EXTRACTION RULES:

1. COMPLETE REQUIREMENT EXTRACTION - HIGHEST PRIORITY

   - Extract ALL distinct candidate qualification and eligibility requirements explicitly mentioned in the JD.
   - NEVER impose an arbitrary maximum number of mandatory or preferred requirements.
   - Do not restrict mandatory requirements to 3-7 items.
   - Do not omit valid requirements merely because the JD contains many criteria.

   EXPLICIT SECTION PRECEDENCE:

   - If the JD contains a heading such as:
     "Mandatory Requirements", "Required Qualifications", "Must Have", "Essential Skills" or "Mandatory Skills", treat every substantive bullet under that heading as MANDATORY by default.

   - If the JD contains a heading such as:
     "Preferred Qualifications", "Nice to Have", "Desired Skills" or "Preferred Requirements", treat every substantive bullet under that heading as PREFERRED by default.

   - Preserve the original meaning of every bullet.
   - Do not move requirements from an explicitly mandatory section into responsibilities or soft_skills merely because they are written as sentences or use action verbs.
   - Likewise, do not promote responsibilities into mandatory requirements when they appear under a separate Responsibilities heading.

   - Only remove truly duplicate requirements.
     Distinct constraints must remain separate.
2. COMPLETE ELIGIBILITY CRITERIA

   Do not limit extraction to programming languages,
   frameworks or technical tools.

   Include all explicitly stated candidate criteria, including:

   - Overall and domain-specific experience.
   - Technical and functional skills.
   - Industry and domain experience.
   - Education and certifications.
   - Location and relocation requirements.
   - Onsite, hybrid or remote work requirements.
   - Work shifts and timezone compatibility.
   - Availability and joining requirements.
   - Notice period restrictions.
   - Travel requirements.
   - Language and work authorization requirements.
   - Explicitly required soft skills and leadership abilities.
   - Other non-negotiable employment conditions.

   These conditions must retain the mandatory or preferred
   classification indicated by the source JD.

3. MANDATORY VS PREFERRED FOR UNSTRUCTURED JDs

   When no explicit Mandatory / Preferred headings are present:

   MANDATORY:
   - Explicitly required, essential, minimum, must-have,
     non-negotiable or compulsory criteria.
   - Clearly stated eligibility conditions.
   - Minimum professional experience.
   - Core domain or technical experience explicitly required.

   PREFERRED:
   - Explicitly labelled preferred, desirable, optional,
     nice-to-have, bonus or additional qualifications.
   - Criteria explicitly described as advantageous but
     not essential.

   - Do not automatically classify every unlabelled sentence
     as preferred.
   - Use the complete JD context to determine its purpose.
   - When classification is genuinely ambiguous, preserve the
     requirement and indicate that recruiter verification
     is needed.

4. RESPONSIBILITIES VS REQUIREMENTS

   - Responsibilities describe what the employee will do
     after joining.
   - Requirements describe what a candidate must or should
     already demonstrate to qualify.
   - Do not mix these two categories.
   - A mandatory requirement written using an action verb
     remains mandatory when its section or context establishes
     that classification.

5. SOFT SKILLS

   - Do not automatically discard communication, leadership,
     collaboration or management requirements.
   - Preserve them as mandatory or preferred according to
     the source section and explicit wording.
   - Do not invent soft skills that are absent from the JD.

4. NORMALIZATION & ALIASES (Essential for semantic matching):
   - Group naming variants under ONE normalized concept name with clean aliases.
   - For example:
     * name: "React", aliases: ["React.js", "ReactJS", "React framework"]
     * name: "Node.js", aliases: ["NodeJS", "Node", "Node runtime"]
     * name: "PostgreSQL", aliases: ["Postgres", "psql", "PostgreSQL database"]
     * name: "REST API", aliases: ["RESTful API", "REST web services", "RESTful web services", "REST APIs"]
     * name: "Kubernetes", aliases: ["K8s", "k8s cluster"]
     * name: "Docker", aliases: ["containerization", "containers"]
     * name: "AWS", aliases: ["Amazon Web Services", "Amazon cloud", "AWS cloud"]

5. EXPERIENCE:
   - Extract overall professional experience separately from technology-specific experience.

- Prioritize explicit fields such as:
  "Experience", "Experience Required",
  "Overall Experience", and "Total Experience".

- If the JD states "4-6 years", extract:
  minimum_years = 4
  maximum_years = 6

- If the JD states "9+ years", extract:
  minimum_years = 9
  maximum_years = null

- NEVER calculate the average of an experience range.

- NEVER default to 3 years or any other fixed number.

- A requirement such as "1+ year of hands-on experience in GenAI/LLM projects" is a separate technology-specific requirement. DO NOT use it to overwrite overall professional experience.

- If overall experience is not explicitly specified, return null for both minimum_years and maximum_years. Do not invent an experience threshold.

6. RESPONSIBILITIES:
   - Extract complete duty statements (e.g. "Design, build, and maintain scalable RESTful microservices").

EXPECTED JSON SCHEMA FORMAT:
{
  "job_title": "String",
  "company_name": "String or null if not explicitly stated in JD",
  "location": "String or null if not stated in JD",
  "work_mode": "Remote | Hybrid | Onsite | null",
  "salary": "String or null if not stated in JD",
  "summary": "String",
  "experience": {
    "minimum_years": null,
    "maximum_years": null,
    "description": ""
  },
  "education": ["String"],
  "mandatory_requirements": [
    {
      "name": "Normalized skill/tech name (e.g. React)",
      "category": "Technical Skill | Tool | Database | Cloud | Architecture | Experience | Education",
      "description": "Specific context from JD",
      "aliases": ["React.js", "ReactJS"],
      "related_terms": ["Next.js", "Redux"],
      "context": "Frontend web development"
    }
  ],
  "preferred_requirements": [
    {
      "name": "Normalized skill/tech name (e.g. Docker)",
      "category": "Tool | Cloud | Technical Skill",
      "description": "Specific context from JD",
      "aliases": ["containerization", "containers"],
      "related_terms": ["Kubernetes"],
      "context": "Containerized deployment"
    }
  ],
  "responsibilities": ["Full duty statements"],
  "technologies": ["List of all detected tech keywords"],
  "certifications": [],
  "domain_knowledge": [],
  "soft_skills": []
}

RETURN ONLY VALID JSON conforming to this schema. No conversational text. NEVER invent random data for fields that are not in the JD; return null or empty arrays.`;

/**
 * Shared Gemini generateContent request runner with model fallback and exponential backoff.
 */
async function executeGeminiJsonRequest(requestBody: any): Promise<any | null> {
  const apiKey = (
    process.env.GEMINI_API_KEY ||
    process.env.GOOGLE_API_KEY ||
    ""
  ).trim();

  if (!apiKey) {
    console.warn(
      "[Gemini] GEMINI_API_KEY is not configured in environment variables.",
    );
    return null;
  }

  console.log("[Gemini] Request started");

  const candidateModels = await getOrderedGeminiCandidateModels(apiKey);

  for (let mIdx = 0; mIdx < candidateModels.length; mIdx++) {
    const modelName = candidateModels[mIdx];
    if (mIdx > 0) {
      console.log("[Gemini] Fallback model activated");
    }

    console.log(`[Gemini] Model: ${modelName}`);
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${apiKey}`;
    let shouldTryNextModel = false;

    for (let attempt = 1; attempt <= MAX_ATTEMPTS_PER_MODEL; attempt++) {
      console.log(`[Gemini] Attempt: ${attempt}`);
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), GEMINI_TIMEOUT_MS);

      try {
        const response = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(requestBody),
          signal: controller.signal,
        });

        clearTimeout(timeoutId);

        if (response.ok) {
          const jsonRes: any = await response.json();
          const rawContent =
            jsonRes?.candidates?.[0]?.content?.parts?.[0]?.text;

          if (!rawContent) {
            console.warn(
              `[Gemini] Empty candidate content returned from ${modelName}.`,
            );
            shouldTryNextModel = true;
            break;
          }

          let parsed: any;
          try {
            parsed = JSON.parse(rawContent);
          } catch (parseErr: any) {
            const jsonMatch = rawContent.match(/\{[\s\S]*\}/);
            if (jsonMatch) {
              parsed = JSON.parse(jsonMatch[0]);
            } else {
              throw parseErr;
            }
          }

          console.log(
            `[Gemini] Successfully received response from ${modelName}`,
          );
          return parsed;
        }

        const statusCode = response.status;
        if (NON_RETRYABLE_STATUS_CODES.has(statusCode)) {
          if (statusCode === 404 && mIdx < candidateModels.length - 1) {
            console.warn(`[Gemini] Model ${modelName} returned 404. Failing over to next model.`);
            shouldTryNextModel = true;
            break;
          }
          console.error(
            `[Gemini] Non-retryable error received (${statusCode}). Halting request.`,
          );
          return null;
        }

        if (RETRYABLE_STATUS_CODES.has(statusCode)) {
          console.warn(`[Gemini] ${statusCode} received on ${modelName}`);
          // On 503/502/504 overloaded error, switch immediately to next fallback model when one exists
          if (statusCode !== 429 && mIdx < candidateModels.length - 1) {
            shouldTryNextModel = true;
            break;
          }
          if (attempt < MAX_ATTEMPTS_PER_MODEL) {
            const delayMs = Math.min(getBackoffDelayMs(attempt), 2000);
            console.log(`[Gemini] Retrying in ${(delayMs / 1000).toFixed(1)} seconds`);
            await new Promise((res) => setTimeout(res, delayMs));
            continue;
          }
          shouldTryNextModel = true;
          break;
        }

        console.warn(`[Gemini] Unexpected status ${statusCode} from ${modelName}`);
        shouldTryNextModel = true;
        break;
      } catch (err: any) {
        clearTimeout(timeoutId);
        console.warn(
          err.name === "AbortError"
            ? `[Gemini] Model ${modelName} timed out after ${GEMINI_TIMEOUT_MS}ms.`
            : `[Gemini] Network error on model ${modelName}: ${err?.message || err}`,
        );
        if (attempt < MAX_ATTEMPTS_PER_MODEL) {
          const delayMs = getBackoffDelayMs(attempt);
          await new Promise((res) => setTimeout(res, delayMs));
          continue;
        }
        shouldTryNextModel = true;
        break;
      }
    }

    if (!shouldTryNextModel) {
      break;
    }
  }

  console.error(
    "[Gemini] All retry and fallback attempts exhausted. Returning graceful fallback.",
  );
  return null;
}

/**
 * Calls Gemini to analyze and normalize a Job Description.
 * Returns null if the API is unavailable, times out, or returns malformed data.
 */
export async function understandJobDescriptionWithGemini(
  jdText: string,
): Promise<NormalizedJdSchema | null> {
  if (!jdText || jdText.trim().length < 25) {
    console.warn(
      "[Gemini] Provided JD text is too short for semantic analysis.",
    );
    return null;
  }

  const prompt = `Analyze this Job Description and return a complete, normalized semantic representation without inventing or hallucinating any outside information. Extract strictly what is stated in the JD:\n\n--- JOB DESCRIPTION ---\n${jdText}\n--- END JOB DESCRIPTION ---`;

  const parsed = await executeGeminiJsonRequest({
    contents: [{ parts: [{ text: prompt }] }],
    systemInstruction: {
      parts: [{ text: JD_UNDERSTANDING_SYSTEM_PROMPT }],
    },
    generationConfig: {
      responseMimeType: "application/json",
      temperature: 0.1,
      topP: 0.8,
    },
  });

  return parsed ? sanitizeNormalizedJd(parsed, jdText) : null;
}

/**
 * Multimodal fallback: analyzes a raw JD PDF directly with Gemini when local/Python text extraction is unavailable or sparse.
 */
export async function understandJobDescriptionPdfWithGemini(
  pdfBuffer: Buffer,
  fileName?: string,
): Promise<(NormalizedJdSchema & { raw_text?: string }) | null> {
  if (!pdfBuffer || pdfBuffer.length === 0) return null;

  const prompt = `Read the attached Job Description PDF file (${fileName || "job_description.pdf"}) completely, including any tables, columns, or scanned sections. Return ONLY valid JSON matching the schema AND include a "raw_text" string field containing the full plain-text transcription of the PDF.`;

  const parsed = await executeGeminiJsonRequest({
    contents: [
      {
        parts: [
          {
            inlineData: {
              mimeType: "application/pdf",
              data: pdfBuffer.toString("base64"),
            },
          },
          { text: prompt },
        ],
      },
    ],
    systemInstruction: {
      parts: [{ text: JD_UNDERSTANDING_SYSTEM_PROMPT }],
    },
    generationConfig: {
      responseMimeType: "application/json",
      temperature: 0.1,
      topP: 0.8,
    },
  });

  if (!parsed) return null;
  const rawText = typeof parsed.raw_text === "string" ? parsed.raw_text.trim() : "";
  const sanitized = sanitizeNormalizedJd(parsed, rawText || fileName || "");
  return rawText ? { ...sanitized, raw_text: rawText } : sanitized;
}

/**
 * Validates and normalizes the output returned by Gemini to guarantee strict types and safety.
 */
function sanitizeNormalizedJd(
  data: any,
  originalText: string,
): NormalizedJdSchema {
  const sanitizeReqList = (list: any[]): NormalizedRequirement[] => {
    if (!Array.isArray(list)) return [];
    return list
      .filter(
        (item) =>
          item && typeof item === "object" && (item.name || item.requirement),
      )
      .map((item) => {
        const name = String(item.name || item.requirement || "").trim();
        const aliases = Array.isArray(item.aliases)
          ? item.aliases.map((a: any) => String(a).trim()).filter(Boolean)
          : [];
        const related = Array.isArray(item.related_terms)
          ? item.related_terms.map((r: any) => String(r).trim()).filter(Boolean)
          : [];

        // Always ensure self-name is included in aliases for consistent lookup
        const aliasSet = new Set([
          name.toLowerCase(),
          ...aliases.map((a: string) => a.toLowerCase()),
        ]);
        const cleanAliases = Array.from(aliasSet);

        return {
          name,
          category: item.category || "Technical Skill",
          description: String(item.description || name).trim(),
          aliases: cleanAliases,
          related_terms: related,
          context: String(item.context || "").trim(),
          weight: typeof item.weight === "number" ? item.weight : 1.5,
        };
      })
      .filter((item) => item.name.length > 1);
  };

  const minExp =
    typeof data?.experience?.minimum_years === "number"
      ? data.experience.minimum_years
      : null;
  const maxExp =
    typeof data?.experience?.maximum_years === "number"
      ? data.experience.maximum_years
      : null;

  const rawMandatory = sanitizeReqList(data?.mandatory_requirements || []);
  const sanitizedMandatory: NormalizedRequirement[] = deduplicateRequirements(
    rawMandatory.map((r) => ({
      ...r,
      requirement: r.name,
      is_mandatory: true,
      mandatory: true,
    })),
  ).map((r) => ({
    name: r.name || r.requirement,
    category: r.category,
    description: r.description,
    aliases: r.aliases || [],
    related_terms: r.related_terms || [],
    context: r.context || "",
    weight: r.weight,
  }));

  const rawPreferred = sanitizeReqList(data?.preferred_requirements || []);
  const sanitizedPreferred: NormalizedRequirement[] = deduplicateRequirements(
    rawPreferred.map((r) => ({
      ...r,
      requirement: r.name,
      is_mandatory: false,
      mandatory: false,
    })),
  )
    .filter(
      (pref) =>
        !sanitizedMandatory.some((mand) =>
          areRequirementsDuplicate(pref.name, mand.name),
        ),
    )
    .map((r) => ({
      name: r.name || r.requirement,
      category: r.category,
      description: r.description,
      aliases: r.aliases || [],
      related_terms: r.related_terms || [],
      context: r.context || "",
      weight: r.weight,
    }));

  const dedupeStrings = (arr: any[]): string[] => {
    if (!Array.isArray(arr)) return [];
    return Array.from(
      new Set(arr.map((s) => String(s || "").trim()).filter(Boolean)),
    );
  };

  const rawWorkMode = String(data?.work_mode || "").trim().toLowerCase();
  const normalizedWorkMode: "Hybrid" | "Remote" | "Onsite" | null =
    rawWorkMode === "hybrid"
      ? "Hybrid"
      : rawWorkMode === "remote"
        ? "Remote"
        : rawWorkMode === "onsite" || rawWorkMode === "on-site"
          ? "Onsite"
          : null;

  return {
    job_title: String(data?.job_title || "").trim(),
    ...(data?.company_name ? { company_name: String(data.company_name).trim() } : {}),
    ...(data?.location ? { location: String(data.location).trim() } : {}),
    ...(normalizedWorkMode ? { work_mode: normalizedWorkMode } : {}),
    ...(data?.salary ? { salary: String(data.salary).trim() } : {}),
    summary: String(data?.summary || "").trim(),
    experience: {
      minimum_years: minExp,
      maximum_years: maxExp,
      description: String(data?.experience?.description || "").trim(),
    },
    education: dedupeStrings(data?.education || []),
    mandatory_requirements: sanitizedMandatory,
    preferred_requirements: sanitizedPreferred,
    responsibilities: dedupeStrings(data?.responsibilities || []),
    technologies: dedupeStrings(data?.technologies || []),
    certifications: dedupeStrings(data?.certifications || []),
    domain_knowledge: dedupeStrings(data?.domain_knowledge || []),
    soft_skills: dedupeStrings(data?.soft_skills || []),
  };
}
