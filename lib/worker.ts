/**
 * Python worker that owns the Piper model.
 *
 * Loading a voice costs seconds, so the model is loaded once per session and
 * reused for every answer. The worker speaks newline-delimited JSON over stdin
 * and answers with one line per finished sentence, so the caller can start
 * playing before the whole answer has been synthesized.
 */
import { spawn as spawnProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";

export type WorkerSentence = {
  index: number;
  path: string;
  durationMs: number;
};

export type WorkerReady = {
  sampleRate: number;
  voice: string;
  loadMs: number;
};

export type SynthesizeRequest = {
  text: string;
  voiceId: string;
  voicePath: string;
  outDir: string;
  lengthScale: number;
};

type WorkerEvent =
  | { id: string; event: "ready"; sampleRate: number; voice: string; loadMs: number }
  | { id: string; event: "sentence"; index: number; path: string; durationMs: number }
  | { id: string; event: "done"; sentences: number }
  | { id: string; event: "cancelled"; sentences: number }
  | { id: string; event: "error"; message: string }
  | { id: string; event: "log"; message: string };

type Waiter = {
  resolve: (event: WorkerEvent) => void;
  reject: (error: Error) => void;
};

export type SpawnWorker = (
  command: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; stdio: ["pipe", "pipe", "pipe"] },
) => ChildProcessWithoutNullStreams;

export type PiperWorkerDeps = {
  scriptPath: string;
  pythonPath: string;
  env: NodeJS.ProcessEnv;
  spawn?: SpawnWorker;
  debug?: (message: string) => void;
  /** How long `cancel()` waits for the worker to settle, in milliseconds. */
  cancelTimeoutMs?: number;
};

let requestCounter = 0;

/**
 * Environment for the worker process: `-I` already makes Python ignore every
 * `PYTHON*` variable, and dropping the import path here keeps a writable entry
 * from even looking usable to a reader of this spawn.
 */
function isolatedEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean = { ...env };
  delete clean.PYTHONPATH;
  delete clean.PYTHONHOME;
  return clean;
}

function nextRequestId(): string {
  requestCounter += 1;
  return `r${requestCounter}`;
}

export class PiperWorker {
  private readonly deps: PiperWorkerDeps;
  private child: ChildProcessWithoutNullStreams | null = null;
  private waiters = new Map<string, Waiter[]>();
  /** Events that arrived while no consumer was pulling, kept in order. */
  private buffered = new Map<string, WorkerEvent[]>();
  private stderrLines: string[] = [];
  private stopped = false;
  private activeIds = new Set<string>();
  /**
   * Ids that already reached a terminal path, with the error a late pull sees.
   * Kept for the lifetime of the worker: an abandoned request must never be
   * resurrected, and a pull that arrives after its terminal path must fail
   * instead of waiting for an event that will never come.
   */
  private readonly terminalIds = new Map<string, Error>();
  /** Set when the worker process itself failed; cleared by a fresh child. */
  private failure: Error | null = null;
  /** Callers of `cancel()` waiting for every in-flight request to settle. */
  private idleWaiters: Array<() => void> = [];
  private readonly cancelTimeoutMs: number;

  constructor(deps: PiperWorkerDeps) {
    this.deps = deps;
    this.cancelTimeoutMs = deps.cancelTimeoutMs ?? 2000;
  }

  get running(): boolean {
    return this.child !== null;
  }

  private ensureChild(): ChildProcessWithoutNullStreams {
    if (this.child !== null) return this.child;
    if (this.stopped) throw new Error("worker was disposed");

    const spawn = this.deps.spawn ?? spawnProcess;
    // A fresh process can serve new requests again: only ids that already ended
    // stay terminal, and those are remembered per id.
    this.failure = null;
    // `-I`: an isolated interpreter, so no user site-packages, no `PYTHONPATH`
    // and no current directory can shadow the installed package with a planted
    // `piper.py`; the script path stays the explicit argument it always was.
    const child = spawn(this.deps.pythonPath, ["-I", this.deps.scriptPath], {
      env: isolatedEnv(this.deps.env),
      stdio: ["pipe", "pipe", "pipe"],
    });

    createInterface({ input: child.stdout }).on("line", (line) => this.onLine(line));
    createInterface({ input: child.stderr }).on("line", (line) => {
      this.stderrLines.push(line);
      if (this.stderrLines.length > 40) this.stderrLines.shift();
      this.deps.debug?.(`worker: ${line}`);
    });

    child.once("exit", (code) => {
      if (this.child !== child) return; // killed by us: already forgotten
      const detail = this.stderrLines.slice(-3).join(" | ");
      const error = new Error(
        `tts worker exited (${code === null ? "signal" : code})${detail.length > 0 ? `: ${detail}` : ""}`,
      );
      this.failAll(error);
    });
    child.once("error", (error) => this.child === child && this.failAll(error));
    // A worker that died between requests makes the next write fail with
    // EPIPE. A stream without an error listener turns that into an uncaught
    // exception that takes the host down, so fail the requests it affects and
    // forget the child: the next request then starts a fresh worker. A spawner
    // that hands back a minimal child has no stream to listen on.
    child.stdin.on?.("error", (error: Error) => {
      if (this.child !== child) return;
      this.failAll(error);
    });

    this.child = child;
    return child;
  }

  private failAll(error: Error): void {
    this.failure = error;
    for (const id of this.activeIds) this.terminalIds.set(id, error);
    for (const [, queue] of this.waiters) {
      for (const waiter of queue) waiter.reject(error);
    }
    this.waiters.clear();
    this.buffered.clear();
    this.activeIds.clear();
    this.child = null;
    this.releaseIdleWaiters();
  }

  private rejectWaiters(id: string, message: string): void {
    const queue = this.waiters.get(id);
    if (queue === undefined) return;
    this.waiters.delete(id);
    for (const waiter of queue) waiter.reject(new Error(message));
  }

  /** Forget everything a finished, failed or abandoned request left behind. */
  private settle(id: string, reason = "tts worker abandoned the request"): void {
    // Already terminal: keep the reason it settled with, and never cancel twice.
    if (!this.activeIds.has(id)) return;
    this.terminalIds.set(id, new Error(reason));
    this.rejectWaiters(id, reason);
    this.activeIds.delete(id);
    this.buffered.delete(id);
    if (this.activeIds.size === 0) this.releaseIdleWaiters();
  }

  private releaseIdleWaiters(): void {
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const waiter of waiters) waiter();
  }

  private onLine(line: string): void {
    if (line.trim().length === 0) return;

    let parsed: WorkerEvent;
    try {
      parsed = JSON.parse(line) as WorkerEvent;
    } catch {
      this.deps.debug?.(`worker: unparsable line ${line.slice(0, 120)}`);
      return;
    }

    if (parsed.event === "log") {
      this.deps.debug?.(`worker: ${parsed.message}`);
      return;
    }

    if (this.terminalIds.has(parsed.id)) {
      // The request already finished, failed or was abandoned. A wedged worker
      // that keeps emitting must not grow a buffer nobody will ever drain.
      this.deps.debug?.(`worker: dropped ${parsed.event} for finished request ${parsed.id}`);
      return;
    }

    const queue = this.waiters.get(parsed.id);
    if (queue !== undefined && queue.length > 0) {
      const waiter = queue.shift();
      if (waiter === undefined) return;
      if (queue.length === 0) this.waiters.delete(parsed.id);
      waiter.resolve(parsed);
      return;
    }

    // The worker synthesizes faster than audio plays, so events routinely
    // arrive while the caller is busy with the previous sentence. Buffer them
    // instead of dropping them, or the stream stalls after the first files.
    const pending = this.buffered.get(parsed.id) ?? [];
    pending.push(parsed);
    this.buffered.set(parsed.id, pending);
  }

  private next(id: string): Promise<WorkerEvent> {
    const terminal = this.terminalIds.get(id) ?? this.failure;
    if (terminal !== null) return Promise.reject(terminal);

    const buffered = this.buffered.get(id);
    if (buffered !== undefined && buffered.length > 0) {
      const event = buffered.shift();
      if (buffered.length === 0) this.buffered.delete(id);
      if (event !== undefined) return Promise.resolve(event);
    }

    return new Promise<WorkerEvent>((resolve, reject) => {
      const queue = this.waiters.get(id) ?? [];
      queue.push({ resolve, reject });
      this.waiters.set(id, queue);
    });
  }

  private send(request: SynthesizeRequest): string {
    const child = this.ensureChild();
    const id = nextRequestId();
    const line = JSON.stringify({ id, ...request });
    this.activeIds.add(id);
    child.stdin.write(`${line}\n`);
    return id;
  }

  /** Ask the worker to abandon one request between sentences. */
  private writeCancel(id: string): void {
    const child = this.child;
    if (child === null) return;
    child.stdin.write(`${JSON.stringify({ id, event: "cancel" })}\n`);
  }

  /**
   * Ask the worker to abandon a running request between sentences.
   *
   * The cancel line is written immediately; the returned promise settles when
   * the worker reports `cancelled`/`done`/`error`, or after a short timeout so an
   * unresponsive worker cannot hold the caller forever.
   */
  cancel(): Promise<void> {
    const child = this.child;
    const pending = [...this.activeIds];
    if (child === null || pending.length === 0) return Promise.resolve();

    for (const id of pending) this.writeCancel(id);
    return this.whenIdle(pending);
  }

  private whenIdle(pending: readonly string[]): Promise<void> {
    if (this.activeIds.size === 0) return Promise.resolve();

    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        // No acknowledgement in time: fail the pending pull and forget the
        // request, so an abandoned id and its buffered events cannot leak.
        for (const id of pending) this.settle(id, "tts worker did not cancel in time");
        // A wedged worker keeps synthesizing and queues every later request
        // behind it for ever, so kill it instead of leaking it.
        this.killChild();
        resolve();
      }, this.cancelTimeoutMs);
      timer.unref?.();
      this.idleWaiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  /** Kill the running child and forget it, so the next request starts fresh. */
  private killChild(): void {
    const child = this.child;
    if (child === null) return;
    this.child = null;
    child.kill("SIGKILL");
  }

  /** Wait for a request's terminal event, dropping the sentences before it. */
  private async acknowledged(id: string): Promise<void> {
    while (true) {
      const event = await this.next(id);
      if (event.event === "done" || event.event === "cancelled" || event.event === "error") return;
    }
  }

  /**
   * Synthesize one text into per-sentence WAV files, yielding each sentence as
   * soon as it exists.
   */
  async *synthesize(
    request: SynthesizeRequest,
  ): AsyncGenerator<WorkerSentence, WorkerReady | null> {
    const id = this.send(request);
    try {
      return yield* this.stream(id);
    } finally {
      // Stopped playback closes the generator while the request is still
      // running: ask the worker to abandon it and wait for its acknowledgement
      // before the caller removes the files it may still be writing. A request
      // that already reached a terminal event is settled, so neither line runs
      // again, and the worker's own cancel timeout still bounds the wait (and
      // still kills a worker that never answers).
      if (this.activeIds.has(id)) {
        this.writeCancel(id);
        await Promise.race([this.acknowledged(id).catch(() => {}), this.whenIdle([id])]);
      }
      this.settle(id);
    }
  }

  /** Pull one request's events until a terminal one, yielding its sentences. */
  private async *stream(id: string): AsyncGenerator<WorkerSentence, WorkerReady | null> {
    const first = await this.next(id);
    if (first.event === "error") {
      this.settle(id);
      throw new Error(first.message);
    }

    let ready: WorkerReady | null = null;
    let pending = first;

    while (true) {
      if (pending.event === "ready") {
        ready = {
          sampleRate: pending.sampleRate,
          voice: pending.voice,
          loadMs: pending.loadMs,
        };
        pending = await this.next(id);
        continue;
      }

      if (pending.event === "sentence") {
        yield { index: pending.index, path: pending.path, durationMs: pending.durationMs };
        pending = await this.next(id);
        continue;
      }

      if (pending.event === "error") {
        this.settle(id);
        throw new Error(pending.message);
      }
      if (pending.event === "cancelled") {
        this.settle(id);
        return ready;
      }
      if (pending.event === "done") {
        this.settle(id);
        return ready;
      }
      pending = await this.next(id);
    }
  }

  /** Kill the worker; a later call restarts it. */
  dispose(): void {
    this.stopped = true;
    this.killChild();
    const disposed = new Error("tts worker was disposed");
    this.failure = disposed;
    for (const id of this.activeIds) this.terminalIds.set(id, disposed);
    for (const id of [...this.waiters.keys()]) this.rejectWaiters(id, "tts worker was disposed");
    this.buffered.clear();
    this.activeIds.clear();
    this.releaseIdleWaiters();
  }
}
