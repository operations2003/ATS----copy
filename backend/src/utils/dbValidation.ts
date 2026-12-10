import {
  ApplicationStage,
  OfferStatus,
  ParsingStatus,
  TaskPriority,
  TaskStatus,
  UserRole,
} from '@prisma/client';

/**
 * Normalizes an email address into lowercase canonical form or null.
 */
export function normalizeEmailNullable(email?: string | null): string | null {
  const clean = String(email || '').trim().toLowerCase();
  if (!clean || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) return null;
  return clean;
}

/**
 * Normalizes a phone number into last-10 digits (or valid E.164 digit sequence) or null.
 */
export function normalizePhoneNullable(phone?: string | null): string | null {
  const digits = String(phone || '').replace(/[^0-9]/g, '');
  if (digits.length < 7 || digits.length > 15) return null;
  if (/^(\d)\1+$/.test(digits)) return null;
  return digits.length > 10 ? digits.slice(-10) : digits;
}

/**
 * Builds deterministic permanent candidate identity key (email > phone > file_hash > candidateId)
 * ensuring one permanent candidate profile per person per organization while permitting missing fields.
 */
export function buildCandidateCanonicalKey(params: {
  id: string;
  email?: string | null;
  phone?: string | null;
  fileHash?: string | null;
}): string {
  const email = normalizeEmailNullable(params.email);
  if (email) return `email:${email}`;
  const phone = normalizePhoneNullable(params.phone);
  if (phone) return `phone:${phone}`;
  const hash = String(params.fileHash || '').trim().toLowerCase();
  if (hash) return `hash:${hash}`;
  return `id:${params.id}`;
}

/**
 * Maps legacy/UI pipeline labels & DB strings into canonical ApplicationStage enum.
 */
export function normalizeToApplicationStage(raw?: string | null): ApplicationStage {
  const s = String(raw || '').trim().toUpperCase().replace(/[\s/-]+/g, '_');
  if (!s) return ApplicationStage.NEW_CV;
  if (s === 'NEW_CV' || s === 'SOURCED' || s === 'PARSED' || s === 'UPLOADED' || s === 'NEW') {
    return ApplicationStage.NEW_CV;
  }
  if (s === 'AI_SCREENING' || s === 'SCREENING' || s === 'SCREENED') {
    return ApplicationStage.AI_SCREENING;
  }
  if (s === 'RECRUITER_REVIEW' || s === 'RECRUITER_SCREEN' || s === 'REVIEW') {
    return ApplicationStage.RECRUITER_REVIEW;
  }
  if (s === 'SHORTLISTED' || s === 'SHORTLIST') {
    return ApplicationStage.SHORTLISTED;
  }
  if (s === 'SUBMITTED_TO_CLIENT' || s === 'SUBMITTED' || s === 'CLIENT_SUBMISSION') {
    return ApplicationStage.SUBMITTED_TO_CLIENT;
  }
  if (s === 'CLIENT_REVIEW' || s === 'CLIENT_SHORTLIST') {
    return ApplicationStage.CLIENT_REVIEW;
  }
  if (
    s === 'INTERVIEW_IN_PROGRESS' ||
    s.includes('ROUND_1') ||
    s.includes('ROUND_2') ||
    s.includes('ROUND_3') ||
    s === 'R1' ||
    s === 'R2' ||
    s === 'R3' ||
    s === 'FINAL_ROUND' ||
    s === 'INTERVIEWING' ||
    s === 'INTERVIEW'
  ) {
    return ApplicationStage.INTERVIEW_IN_PROGRESS;
  }
  if (s === 'SELECTED') return ApplicationStage.SELECTED;
  if (s === 'REJECTED' || s === 'NOT_A_FIT' || s === 'FAIL') return ApplicationStage.REJECTED;
  if (s === 'OFFERED' || s === 'OFFER' || s === 'SELECTED_OFFER') return ApplicationStage.OFFERED;
  if (s === 'JOINED' || s === 'HIRED') return ApplicationStage.JOINED;
  if (s === 'DROPPED' || s === 'DROP') return ApplicationStage.DROPPED;
  if (s === 'ON_HOLD' || s === 'HOLD') return ApplicationStage.ON_HOLD;
  if (s === 'WITHDRAWN' || s === 'OFFER_DECLINED') return ApplicationStage.WITHDRAWN;
  return ApplicationStage.NEW_CV;
}

export function deriveApplicationOutcomeFromStage(stage?: ApplicationStage | string | null): string {
  const st = normalizeToApplicationStage(stage ? String(stage) : null);
  switch (st) {
    case ApplicationStage.JOINED:
      return 'HIRED';
    case ApplicationStage.OFFERED:
      return 'OFFERED';
    case ApplicationStage.SELECTED:
      return 'SELECTED';
    case ApplicationStage.SUBMITTED_TO_CLIENT:
    case ApplicationStage.CLIENT_REVIEW:
      return 'SUBMITTED';
    case ApplicationStage.INTERVIEW_IN_PROGRESS:
      return 'INTERVIEWING';
    case ApplicationStage.SHORTLISTED:
      return 'SHORTLISTED';
    case ApplicationStage.REJECTED:
    case ApplicationStage.DROPPED:
      return 'REJECTED';
    case ApplicationStage.ON_HOLD:
      return 'ON_HOLD';
    case ApplicationStage.WITHDRAWN:
      return 'WITHDRAWN';
    default:
      return 'IN_PROGRESS';
  }
}

/**
 * Validates and clamps evaluation/ATS scores to a finite 0..100 percentage.
 */
export function normalizeScore(raw: unknown, fieldName = 'score'): number {
  const num = Number(raw);
  if (!Number.isFinite(num)) {
    throw new Error(`${fieldName} must be a finite number.`);
  }
  if (num < -0.01 || num > 100.01) {
    throw new Error(`${fieldName} (${num}) must be between 0 and 100.`);
  }
  return Math.max(0, Math.min(100, Math.round(num * 100) / 100));
}

export function normalizeScoreNullable(raw: unknown, fieldName = 'score'): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  return normalizeScore(raw, fieldName);
}

/**
 * Validates Candidate write fields and normalizes email/phone safely.
 */
export function validateCandidateIdentityFields(input: {
  email?: string | null;
  phone?: string | null;
  noticePeriodDays?: unknown;
  parsingStatus?: unknown;
}): {
  normalizedEmail?: string | null;
  normalizedPhone?: string | null;
  noticePeriodDays?: number | null;
  parsingStatus?: ParsingStatus;
} {
  const out: {
    normalizedEmail?: string | null;
    normalizedPhone?: string | null;
    noticePeriodDays?: number | null;
    parsingStatus?: ParsingStatus;
  } = {};

  if (input.email !== undefined) {
    out.normalizedEmail = normalizeEmailNullable(input.email);
  }
  if (input.phone !== undefined) {
    out.normalizedPhone = normalizePhoneNullable(input.phone);
  }
  if (input.noticePeriodDays !== undefined && input.noticePeriodDays !== null) {
    const days = Number(input.noticePeriodDays);
    if (!Number.isFinite(days) || days < 0 || days > 730) {
      throw new Error('noticePeriodDays must be an integer between 0 and 730.');
    }
    out.noticePeriodDays = Math.round(days);
  }
  if (input.parsingStatus !== undefined && input.parsingStatus !== null) {
    const ps = String(input.parsingStatus).toUpperCase();
    if (!(Object.values(ParsingStatus) as string[]).includes(ps)) {
      throw new Error(`Invalid ParsingStatus: ${input.parsingStatus}`);
    }
    out.parsingStatus = ps as ParsingStatus;
  }
  return out;
}

/**
 * Validates Job payload invariants (client, position, openingsCount, experience range).
 */
export function validateJobPayload(input: {
  client?: string | null;
  position?: string | null;
  openingsCount?: unknown;
  minExperience?: unknown;
  maxExperience?: unknown;
  priority?: unknown;
}): {
  client: string;
  position: string;
  openingsCount: number;
  minExperience: number | null;
  maxExperience: number | null;
  priority: string;
} {
  const client = String(input.client || '').trim();
  const position = String(input.position || '').trim();
  if (!client) throw new Error('Job client is required.');
  if (!position) throw new Error('Job position is required.');

  const openingsCount =
    input.openingsCount !== undefined && input.openingsCount !== null
      ? Math.round(Number(input.openingsCount))
      : 1;
  if (!Number.isFinite(openingsCount) || openingsCount < 1 || openingsCount > 1000) {
    throw new Error('Job openingsCount must be between 1 and 1000.');
  }

  const minExperience =
    input.minExperience !== undefined && input.minExperience !== null && input.minExperience !== ''
      ? Number(input.minExperience)
      : null;
  const maxExperience =
    input.maxExperience !== undefined && input.maxExperience !== null && input.maxExperience !== ''
      ? Number(input.maxExperience)
      : null;

  if (minExperience !== null && (!Number.isFinite(minExperience) || minExperience < 0 || minExperience > 60)) {
    throw new Error('Job minExperience must be between 0 and 60.');
  }
  if (maxExperience !== null && (!Number.isFinite(maxExperience) || maxExperience < 0 || maxExperience > 60)) {
    throw new Error('Job maxExperience must be between 0 and 60.');
  }
  if (minExperience !== null && maxExperience !== null && minExperience > maxExperience) {
    throw new Error('Job minExperience cannot exceed maxExperience.');
  }

  const rawPriority = String(input.priority || 'MEDIUM').trim().toUpperCase();
  const allowedPriorities = new Set(['LOW', 'MEDIUM', 'HIGH', 'URGENT']);
  const priority = allowedPriorities.has(rawPriority) ? rawPriority : 'MEDIUM';

  return { client, position, openingsCount, minExperience, maxExperience, priority };
}

export function validateTaskPayload(input: {
  title?: string;
  status?: string;
  priority?: string;
}): { title: string; status: TaskStatus; priority: TaskPriority } {
  const title = String(input.title || '').trim();
  if (title.length < 2) {
    throw new Error('Task title must be at least 2 characters.');
  }
  const rawStatus = String(input.status || 'OPEN').toUpperCase();
  const status = (Object.values(TaskStatus) as string[]).includes(rawStatus)
    ? (rawStatus as TaskStatus)
    : TaskStatus.OPEN;
  const rawPriority = String(input.priority || 'MEDIUM').toUpperCase();
  const priority = (Object.values(TaskPriority) as string[]).includes(rawPriority)
    ? (rawPriority as TaskPriority)
    : TaskPriority.MEDIUM;
  return { title, status, priority };
}

export function validateOfferStatus(raw?: string | null): OfferStatus {
  const s = String(raw || 'DRAFT').toUpperCase();
  if ((Object.values(OfferStatus) as string[]).includes(s)) {
    return s as OfferStatus;
  }
  throw new Error(`Invalid OfferStatus: ${raw}`);
}

export function validateClientFeedbackPayload(input: {
  rating?: unknown;
  feedbackType?: string | null;
}): { rating: number | null; feedbackType: string } {
  let rating: number | null = null;
  if (input.rating !== undefined && input.rating !== null && input.rating !== '') {
    const num = Math.round(Number(input.rating));
    if (!Number.isFinite(num) || num < 1 || num > 5) {
      throw new Error('Client feedback rating must be an integer between 1 and 5.');
    }
    rating = num;
  }
  const feedbackType = String(input.feedbackType || 'STAGE_REVIEW').trim().toUpperCase() || 'STAGE_REVIEW';
  return { rating, feedbackType };
}

export function validateRoleDefinitionPayload(input: {
  code?: unknown;
  name?: string | null;
  permissions?: unknown;
}): { code: UserRole; name: string; permissions: string[] } {
  const codeRaw = String(input.code || '').trim().toUpperCase();
  if (!(Object.values(UserRole) as string[]).includes(codeRaw)) {
    throw new Error(`Invalid UserRole code: ${input.code}`);
  }
  const name = String(input.name || '').trim();
  if (name.length < 2) {
    throw new Error('Role name must be at least 2 characters.');
  }
  const permissions = Array.isArray(input.permissions)
    ? Array.from(new Set(input.permissions.map((p) => String(p || '').trim()).filter(Boolean)))
    : [];
  return { code: codeRaw as UserRole, name, permissions };
}
