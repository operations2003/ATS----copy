import 'dotenv/config';
import crypto from 'crypto';
import { ApplicationStage, PrismaClient } from '@prisma/client';
import {
  buildCandidateCanonicalKey,
  deriveApplicationOutcomeFromStage,
  normalizeEmailNullable,
  normalizePhoneNullable,
  normalizeScore,
  normalizeScoreNullable,
  normalizeToApplicationStage,
} from '../utils/dbValidation';

function buildPooledDatabaseUrl(): string | undefined {
  const raw = process.env.DATABASE_URL;
  if (!raw || typeof raw !== 'string') return undefined;
  if (raw.includes('maxPoolSize=')) return raw;
  const isServerless = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);
  const maxPool = parseInt(process.env.DB_MAX_POOL_SIZE || (isServerless ? '10' : '50'), 10);
  const minPool = parseInt(process.env.DB_MIN_POOL_SIZE || (isServerless ? '0' : '5'), 10);
  const sep = raw.includes('?') ? '&' : '?';
  return `${raw}${sep}maxPoolSize=${maxPool}&minPoolSize=${minPool}`;
}

function applyUserWriteInvariants(data: Record<string, any> | undefined): void {
  if (!data || typeof data !== 'object') return;
  if (typeof data.email === 'string') {
    const clean = data.email.trim().toLowerCase();
    data.email = clean;
    data.normalizedEmail = normalizeEmailNullable(clean) || clean || null;
  }
}

function applyCandidateWriteInvariants(data: Record<string, any> | undefined, isCreate: boolean): void {
  if (!data || typeof data !== 'object') return;
  if (data.email !== undefined && typeof data.email !== 'object') {
    data.normalizedEmail = normalizeEmailNullable(data.email);
  }
  if (data.phone !== undefined && typeof data.phone !== 'object') {
    data.normalizedPhone = normalizePhoneNullable(data.phone);
  }
  if (isCreate && !data.canonicalKey) {
    const candId = typeof data.id === 'string' && data.id ? data.id : crypto.randomUUID();
    if (!data.id) data.id = candId;
    data.canonicalKey = buildCandidateCanonicalKey({
      id: candId,
      email: typeof data.email === 'string' ? data.email : null,
      phone: typeof data.phone === 'string' ? data.phone : null,
      fileHash: typeof data.file_hash === 'string' ? data.file_hash : null,
    });
  }
}

function applyApplicationWriteInvariants(data: Record<string, any> | undefined, isCreate = false): void {
  if (!data || typeof data !== 'object') return;
  const hasStageMutation = typeof data.stage === 'string' || Boolean(data.currentStage);

  if (typeof data.stage === 'string' && !data.currentStage) {
    data.currentStage = normalizeToApplicationStage(data.stage);
  } else if (data.currentStage && typeof data.stage !== 'string') {
    data.stage = String(data.currentStage);
  }

  if ((isCreate || hasStageMutation) && !data.stageEnteredAt) {
    data.stageEnteredAt = new Date();
  }

  const stageVal = (data.currentStage || (typeof data.stage === 'string' ? normalizeToApplicationStage(data.stage) : null)) as ApplicationStage | null;
  if (stageVal) {
    if (!data.outcome && (isCreate || hasStageMutation)) {
      data.outcome = deriveApplicationOutcomeFromStage(stageVal);
    }
    if (stageVal === ApplicationStage.SHORTLISTED && !data.shortlistedAt) {
      data.shortlistedAt = new Date();
    } else if (stageVal === ApplicationStage.OFFERED && !data.offeredAt) {
      data.offeredAt = new Date();
    } else if (stageVal === ApplicationStage.JOINED && !data.joinedAt) {
      data.joinedAt = new Date();
    } else if (
      (stageVal === ApplicationStage.REJECTED || stageVal === ApplicationStage.WITHDRAWN || stageVal === ApplicationStage.JOINED) &&
      !data.closedAt
    ) {
      data.closedAt = new Date();
    }
  }
}

function applyEvaluationWriteInvariants(data: Record<string, any> | undefined): void {
  if (!data || typeof data !== 'object') return;
  if (data.score !== undefined && typeof data.score !== 'object') {
    data.score = normalizeScore(data.score, 'Evaluation score');
  }
  if (data.atsScore !== undefined && typeof data.atsScore !== 'object') {
    data.atsScore = normalizeScoreNullable(data.atsScore, 'Evaluation atsScore');
  }
}

function createExtendedPrismaClient(): PrismaClient {
  const pooledUrl = buildPooledDatabaseUrl();
  const baseClient = new PrismaClient(
    pooledUrl
      ? {
          datasources: {
            db: { url: pooledUrl },
          },
        }
      : undefined
  );

  const extended = baseClient.$extends({
    query: {
      user: {
        create({ args, query }) {
          applyUserWriteInvariants(args.data as any);
          return query(args);
        },
        update({ args, query }) {
          applyUserWriteInvariants(args.data as any);
          return query(args);
        },
        upsert({ args, query }) {
          applyUserWriteInvariants(args.create as any);
          applyUserWriteInvariants(args.update as any);
          return query(args);
        },
      },
      candidate: {
        create({ args, query }) {
          applyCandidateWriteInvariants(args.data as any, true);
          return query(args);
        },
        update({ args, query }) {
          applyCandidateWriteInvariants(args.data as any, false);
          return query(args);
        },
        upsert({ args, query }) {
          applyCandidateWriteInvariants(args.create as any, true);
          applyCandidateWriteInvariants(args.update as any, false);
          return query(args);
        },
      },
      candidateApplication: {
        create({ args, query }) {
          applyApplicationWriteInvariants(args.data as any, true);
          return query(args);
        },
        update({ args, query }) {
          applyApplicationWriteInvariants(args.data as any, false);
          return query(args);
        },
        upsert({ args, query }) {
          applyApplicationWriteInvariants(args.create as any, true);
          applyApplicationWriteInvariants(args.update as any, false);
          return query(args);
        },
      },
      evaluation: {
        create({ args, query }) {
          applyEvaluationWriteInvariants(args.data as any);
          return query(args);
        },
        update({ args, query }) {
          applyEvaluationWriteInvariants(args.data as any);
          return query(args);
        },
      },
    },
  });

  return extended as unknown as PrismaClient;
}

declare global {
  // eslint-disable-next-line no-var
  var __taskneraPrisma: PrismaClient | undefined;
}

const prisma: PrismaClient = globalThis.__taskneraPrisma || createExtendedPrismaClient();

if (!globalThis.__taskneraPrisma) {
  globalThis.__taskneraPrisma = prisma;
}

export default prisma;
