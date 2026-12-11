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
      ...(process.env.ENABLE_DB_QUERY_TELEMETRY === 'true'
        ? {
            $allModels: {
              async $allOperations({ model, operation, args, query }: any) {
                const t0 = performance.now();
                try {
                  return await query(args);
                } finally {
                  const dt = performance.now() - t0;
                  recordDbTelemetrySample(String(model || 'unknown'), String(operation || 'unknown'), dt);
                }
              },
            },
          }
        : {}),
    },
  });

  return extended as unknown as PrismaClient;
}

interface DbTelemetryState {
  totalQueries: number;
  durationsMs: number[];
  byModel: Record<string, { count: number; totalMs: number; maxMs: number }>;
  slowestQueries: Array<{ model: string; operation: string; ms: number }>;
}

const DB_TELEMETRY: DbTelemetryState = {
  totalQueries: 0,
  durationsMs: [],
  byModel: {},
  slowestQueries: [],
};

function recordDbTelemetrySample(model: string, operation: string, ms: number): void {
  DB_TELEMETRY.totalQueries++;
  if (DB_TELEMETRY.durationsMs.length < 50000) {
    DB_TELEMETRY.durationsMs.push(ms);
  }
  const key = `${model}.${operation}`;
  const bucket = DB_TELEMETRY.byModel[key] || { count: 0, totalMs: 0, maxMs: 0 };
  bucket.count++;
  bucket.totalMs += ms;
  if (ms > bucket.maxMs) bucket.maxMs = ms;
  DB_TELEMETRY.byModel[key] = bucket;

  if (DB_TELEMETRY.slowestQueries.length < 15 || ms > DB_TELEMETRY.slowestQueries[DB_TELEMETRY.slowestQueries.length - 1].ms) {
    DB_TELEMETRY.slowestQueries.push({ model, operation, ms: Math.round(ms * 100) / 100 });
    DB_TELEMETRY.slowestQueries.sort((a, b) => b.ms - a.ms);
    if (DB_TELEMETRY.slowestQueries.length > 15) DB_TELEMETRY.slowestQueries.pop();
  }
}

export function resetDbTelemetry(): void {
  DB_TELEMETRY.totalQueries = 0;
  DB_TELEMETRY.durationsMs.length = 0;
  DB_TELEMETRY.byModel = {};
  DB_TELEMETRY.slowestQueries = [];
}

export function getDbTelemetrySnapshot() {
  const sorted = [...DB_TELEMETRY.durationsMs].sort((a, b) => a - b);
  const pct = (p: number) =>
    sorted.length === 0 ? 0 : Math.round((sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] || 0) * 100) / 100;
  const avg =
    sorted.length === 0
      ? 0
      : Math.round((sorted.reduce((a, b) => a + b, 0) / sorted.length) * 100) / 100;

  const topOperations = Object.entries(DB_TELEMETRY.byModel)
    .map(([op, s]) => ({
      operation: op,
      count: s.count,
      totalMs: Math.round(s.totalMs * 100) / 100,
      avgMs: Math.round((s.totalMs / Math.max(1, s.count)) * 100) / 100,
      maxMs: Math.round(s.maxMs * 100) / 100,
    }))
    .sort((a, b) => b.totalMs - a.totalMs)
    .slice(0, 12);

  return {
    totalQueries: DB_TELEMETRY.totalQueries,
    avgMs: avg,
    p50Ms: pct(50),
    p95Ms: pct(95),
    p99Ms: pct(99),
    maxMs: sorted.length ? Math.round(sorted[sorted.length - 1] * 100) / 100 : 0,
    topOperations,
    slowestQueries: DB_TELEMETRY.slowestQueries,
  };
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
