import { createRequire } from 'module';
import path from 'path';

const require = createRequire(import.meta.url);
const mmsPath = process.env.STAGING_MMS_PATH || 'mongodb-memory-server';
const { MongoMemoryReplSet } = require(mmsPath);

const PORT = Number(process.env.STAGING_MONGO_PORT || 27018);
const DB_NAME = process.env.STAGING_MONGO_DB || 'ats_staging';

let replset;

async function main() {
  replset = await MongoMemoryReplSet.create({
    replSet: {
      name: 'rs0',
      count: 1,
      dbName: DB_NAME,
      storageEngine: 'wiredTiger',
    },
    instanceOpts: [{ port: PORT }],
  });

  const uri = replset.getUri(DB_NAME);
  console.log(`STAGING_MONGO_READY=${uri}`);

  const shutdown = async () => {
    try {
      if (replset) await replset.stop();
    } catch {}
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('STAGING_MONGO_FAILED:', err);
  process.exit(1);
});
