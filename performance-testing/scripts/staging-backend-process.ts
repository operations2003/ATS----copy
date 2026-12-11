import 'dotenv/config';
import { monitorEventLoopDelay } from 'perf_hooks';
import express, { Request, Response } from 'express';
import app from '../../backend/src/server';
import { ensureDefaultAdmin } from '../../backend/src/controllers/authController';
import { bulkQueue } from '../../backend/src/services/bulkQueueService';
import { bulkUploadService } from '../../backend/src/services/bulkUploadService';
import prisma, { getDbTelemetrySnapshot, resetDbTelemetry } from '../../backend/src/config/prisma';

const dbUrl = process.env.DATABASE_URL || '';
if (!dbUrl || dbUrl.includes('mongodb.net')) {
  console.error('ABORTED: Staging backend process refuses any production mongodb.net connection.');
  process.exit(1);
}

const PORT = Number(process.env.PORT || 5055);
const loopMonitor = monitorEventLoopDelay({ resolution: 20 });
loopMonitor.enable();

let windowStartTs = Date.now();
let windowStartCpu = process.cpuUsage();
let peakRssMb = 0;
let peakHeapMb = 0;
const cpuSamplesPct: number[] = [];
let lastSampleTs = Date.now();
let lastSampleCpu = process.cpuUsage();

const sampler = setInterval(() => {
  const now = Date.now();
  const elapsedMs = Math.max(1, now - lastSampleTs);
  const deltaCpu = process.cpuUsage(lastSampleCpu);
  lastSampleTs = now;
  lastSampleCpu = process.cpuUsage();

  const cpuMs = (deltaCpu.user + deltaCpu.system) / 1000;
  const cpuPct = Math.round((cpuMs / elapsedMs) * 1000) / 10;
  cpuSamplesPct.push(cpuPct);
  if (cpuSamplesPct.length > 2000) cpuSamplesPct.shift();

  const mem = process.memoryUsage();
  const rssMb = Math.round((mem.rss / (1024 * 1024)) * 100) / 100;
  const heapMb = Math.round((mem.heapUsed / (1024 * 1024)) * 100) / 100;
  if (rssMb > peakRssMb) peakRssMb = rssMb;
  if (heapMb > peakHeapMb) peakHeapMb = heapMb;
}, 250);
sampler.unref();

const telemetryApp = express();
telemetryApp.post('/__staging_telemetry/reset', (_req: Request, res: Response) => {
  resetDbTelemetry();
  loopMonitor.reset();
  cpuSamplesPct.length = 0;
  windowStartTs = Date.now();
  windowStartCpu = process.cpuUsage();
  lastSampleTs = Date.now();
  lastSampleCpu = process.cpuUsage();
  const mem = process.memoryUsage();
  peakRssMb = Math.round((mem.rss / (1024 * 1024)) * 100) / 100;
  peakHeapMb = Math.round((mem.heapUsed / (1024 * 1024)) * 100) / 100;
  res.json({ ok: true, resetAt: new Date().toISOString() });
});

telemetryApp.get('/__staging_telemetry', (_req: Request, res: Response) => {
  const elapsedMs = Math.max(1, Date.now() - windowStartTs);
  const totalCpu = process.cpuUsage(windowStartCpu);
  const totalCpuMs = (totalCpu.user + totalCpu.system) / 1000;
  const avgCpuPct = Math.round((totalCpuMs / elapsedMs) * 1000) / 10;
  const peakCpuPct = cpuSamplesPct.length ? Math.max(...cpuSamplesPct) : avgCpuPct;
  const mem = process.memoryUsage();

  res.json({
    elapsedMs,
    cpu: {
      avgSingleCorePct: avgCpuPct,
      peakIntervalPct: peakCpuPct,
      userMs: Math.round(totalCpu.user / 1000),
      systemMs: Math.round(totalCpu.system / 1000),
    },
    memory: {
      currentRssMb: Math.round((mem.rss / (1024 * 1024)) * 100) / 100,
      peakRssMb,
      currentHeapUsedMb: Math.round((mem.heapUsed / (1024 * 1024)) * 100) / 100,
      peakHeapUsedMb: peakHeapMb,
    },
    eventLoopLagMs: {
      mean: Math.round((loopMonitor.mean / 1e6) * 100) / 100,
      p95: Math.round((loopMonitor.percentile(95) / 1e6) * 100) / 100,
      max: Math.round((loopMonitor.max / 1e6) * 100) / 100,
    },
    database: getDbTelemetrySnapshot(),
  });
});

// Expose telemetry routes on main staging app (inserted before 404/fallback handling)
app.use(telemetryApp);

const server = app.listen(PORT, '127.0.0.1', () => {
  console.log(`[Staging Backend] Listening on http://127.0.0.1:${PORT}`);
  ensureDefaultAdmin().catch(() => null);
  bulkUploadService;
  bulkQueue.start();
});

const shutdown = async () => {
  clearInterval(sampler);
  loopMonitor.disable();
  server.close();
  await prisma.$disconnect().catch(() => null);
  process.exit(0);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
