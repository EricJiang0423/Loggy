import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { runTask, type Task } from './tasks.js';

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
}

/** A worker with nothing to do is stopped after this long: parsing big logs leaves it holding memory. */
const IDLE_MS = 30_000;
/** A worker that never gets that idle is replaced once it is this old. */
const MAX_AGE_MS = 10 * 60_000;

/** Small worker pool, started on demand. Runs tasks inline when no worker script is available. */
export class Pool {
  private workers = new Map<Worker, number>();
  private idle: Worker[] = [];
  private retire = new Map<Worker, NodeJS.Timeout>();
  /** Configuration sent to every worker, including those started later. */
  private setup: Task[] = [];
  private readonly workerUrl?: URL;
  private queue: { id: number; task: Task; priority: boolean }[] = [];
  private pending = new Map<number, Pending>();
  private busy = new Map<Worker, number>();
  private nextId = 1;

  constructor(workerUrl: URL | undefined, readonly size = Math.max(1, Math.min((os.availableParallelism?.() ?? os.cpus().length) - 1, 6))) {
    if (workerUrl && fs.existsSync(fileURLToPath(workerUrl))) this.workerUrl = workerUrl;
  }

  private spawn(): Worker {
    const w = new Worker(this.workerUrl!);
    w.on('message', (msg: { id: number; result?: unknown; error?: string }) => {
      const p = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (p) {
        if (msg.error !== undefined) p.reject(new Error(msg.error));
        else p.resolve(msg.result);
      }
      if (this.busy.get(w) !== msg.id) return;
      this.busy.delete(w);
      this.idle.push(w);
      this.pump();
      if (this.busy.has(w)) return;
      const old = Date.now() - this.workers.get(w)! > MAX_AGE_MS;
      this.retire.set(w, setTimeout(() => this.drop(w), old ? 0 : IDLE_MS).unref());
    });
    w.on('error', (err) => {
      const id = this.busy.get(w);
      this.drop(w);
      if (id !== undefined) {
        this.pending.get(id)?.reject(err);
        this.pending.delete(id);
      }
      this.pump();
    });
    w.unref();
    for (const task of this.setup) w.postMessage({ id: 0, task });
    this.workers.set(w, Date.now());
    return w;
  }

  private drop(w: Worker): void {
    clearTimeout(this.retire.get(w));
    this.retire.delete(w);
    this.workers.delete(w);
    this.busy.delete(w);
    this.idle = this.idle.filter((x) => x !== w);
    void w.terminate();
  }

  /** Priority tasks (e.g. a detail request from the UI) jump the queue. */
  run<T>(task: Task, priority = false): Promise<T> {
    if (!this.workerUrl) {
      return new Promise((resolve, reject) => {
        setImmediate(() => {
          try {
            resolve(runTask(task) as T);
          } catch (e) {
            reject(e as Error);
          }
        });
      });
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      if (priority) this.queue.unshift({ id, task, priority });
      else this.queue.push({ id, task, priority });
      this.pump();
    });
  }

  /** Runs a configuration task here and in every worker, before anything else it is given. */
  configure(task: Task): void {
    runTask(task);
    this.setup.push(task);
    for (const w of this.workers.keys()) w.postMessage({ id: 0, task });
  }

  private pump(): void {
    while (this.queue.length) {
      const w = this.idle.pop() ?? (this.workers.size < this.size ? this.spawn() : undefined);
      if (!w) return;
      clearTimeout(this.retire.get(w));
      const job = this.queue.shift()!;
      this.busy.set(w, job.id);
      w.postMessage({ id: job.id, task: job.task });
    }
  }

  async close(): Promise<void> {
    for (const t of this.retire.values()) clearTimeout(t);
    await Promise.all([...this.workers.keys()].map((w) => w.terminate()));
  }
}
