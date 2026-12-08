import os from 'os';
import { Worker } from 'worker_threads';
import bcrypt from 'bcryptjs';

interface PoolTask {
  id: number;
  op: 'compare' | 'hash';
  plain: string;
  hashOrRounds: string | number;
  resolve: (value: any) => void;
  reject: (reason?: any) => void;
}

interface WorkerSlot {
  worker: Worker;
  busy: boolean;
  currentTask: PoolTask | null;
}

const POOL_SIZE = Math.min(4, Math.max(2, Math.floor((os.cpus()?.length || 4) / 2)));
const bcryptModulePath = require.resolve('bcryptjs');

const WORKER_SCRIPT = `
const { parentPort, workerData } = require('worker_threads');
const bcrypt = require(workerData.bcryptPath);

parentPort.on('message', async (msg) => {
  try {
    if (msg.op === 'compare') {
      const ok = await bcrypt.compare(msg.plain, msg.hashOrRounds);
      parentPort.postMessage({ id: msg.id, result: Boolean(ok) });
    } else if (msg.op === 'hash') {
      const rounds = typeof msg.hashOrRounds === 'number' ? msg.hashOrRounds : 10;
      const hashed = await bcrypt.hash(msg.plain, rounds);
      parentPort.postMessage({ id: msg.id, result: hashed });
    } else {
      parentPort.postMessage({ id: msg.id, error: 'Unsupported operation' });
    }
  } catch (err) {
    parentPort.postMessage({ id: msg.id, error: (err && err.message) || 'Worker bcrypt error' });
  }
});
`;

class PasswordWorkerPool {
  private slots: WorkerSlot[] = [];
  private queue: PoolTask[] = [];
  private nextId = 1;
  private initFailed = false;
  private initialized = false;

  private ensureInitialized() {
    if (this.initialized || this.initFailed) return;
    this.initialized = true;
    try {
      for (let i = 0; i < POOL_SIZE; i++) {
        this.spawnSlot(i);
      }
    } catch {
      this.initFailed = true;
    }
  }

  private spawnSlot(index: number) {
    const worker = new Worker(WORKER_SCRIPT, {
      eval: true,
      workerData: { bcryptPath: bcryptModulePath },
    });
    worker.unref();

    const slot: WorkerSlot = { worker, busy: false, currentTask: null };

    worker.on('message', (msg: { id: number; result?: any; error?: string }) => {
      const task = slot.currentTask;
      slot.currentTask = null;
      slot.busy = false;
      if (task) {
        if (msg.error) task.reject(new Error(msg.error));
        else task.resolve(msg.result);
      }
      this.drain();
    });

    worker.on('error', (err) => {
      const task = slot.currentTask;
      slot.currentTask = null;
      slot.busy = false;
      if (task) task.reject(err);
      this.slots = this.slots.filter((s) => s !== slot);
      try {
        worker.terminate().catch(() => {});
      } catch { /* ignore */ }
      if (this.slots.length < POOL_SIZE) {
        try {
          this.spawnSlot(index);
        } catch { /* fallback handled by enqueue */ }
      }
      this.drain();
    });

    this.slots.push(slot);
  }

  private drain() {
    if (this.queue.length === 0) return;
    for (const slot of this.slots) {
      if (!slot.busy && this.queue.length > 0) {
        const task = this.queue.shift()!;
        slot.busy = true;
        slot.currentTask = task;
        slot.worker.postMessage({
          id: task.id,
          op: task.op,
          plain: task.plain,
          hashOrRounds: task.hashOrRounds,
        });
      }
    }
  }

  public run(op: 'compare' | 'hash', plain: string, hashOrRounds: string | number): Promise<any> {
    this.ensureInitialized();
    if (this.initFailed || this.slots.length === 0) {
      return op === 'compare'
        ? bcrypt.compare(plain, String(hashOrRounds))
        : bcrypt.hash(plain, typeof hashOrRounds === 'number' ? hashOrRounds : 10);
    }

    return new Promise((resolve, reject) => {
      this.queue.push({
        id: this.nextId++,
        op,
        plain,
        hashOrRounds,
        resolve,
        reject,
      });
      this.drain();
    });
  }
}

const pool = new PasswordWorkerPool();

/**
 * Verifies a plaintext password against a bcrypt hash off the main event loop.
 */
export const verifyPasswordAsync = (plain: string, hash: string): Promise<boolean> =>
  pool.run('compare', String(plain), String(hash));

/**
 * Hashes a plaintext password with bcrypt off the main event loop.
 */
export const hashPasswordAsync = (plain: string, rounds = 10): Promise<string> =>
  pool.run('hash', String(plain), rounds);
