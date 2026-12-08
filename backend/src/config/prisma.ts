import 'dotenv/config';
import { PrismaClient } from '@prisma/client';

function buildPooledDatabaseUrl(): string | undefined {
  const raw = process.env.DATABASE_URL;
  if (!raw || typeof raw !== 'string') return undefined;
  if (raw.includes('maxPoolSize=')) return raw;
  const maxPool = parseInt(process.env.DB_MAX_POOL_SIZE || '50', 10);
  const minPool = parseInt(process.env.DB_MIN_POOL_SIZE || '5', 10);
  const sep = raw.includes('?') ? '&' : '?';
  return `${raw}${sep}maxPoolSize=${maxPool}&minPoolSize=${minPool}`;
}

declare global {
  // eslint-disable-next-line no-var
  var __taskneraPrisma: PrismaClient | undefined;
}

const pooledUrl = buildPooledDatabaseUrl();
const prisma: PrismaClient =
  globalThis.__taskneraPrisma ||
  new PrismaClient(
    pooledUrl
      ? {
          datasources: {
            db: { url: pooledUrl },
          },
        }
      : undefined
  );

if (!globalThis.__taskneraPrisma) {
  globalThis.__taskneraPrisma = prisma;
}

export default prisma;
