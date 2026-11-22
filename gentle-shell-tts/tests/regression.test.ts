/**
 * Regressions found by independent verification of T11.
 *
 * One block per defect (D1-D6) in the task record: concurrent speaks, an
 * unbounded voice-config download, an ambient pip environment, stop racing the
 * worker, leaked worker buffers, and interrupted downloads left on disk.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { PassThrough, Readable } from "node:stream";

import type { AudioPlan } from "../lib/audio.ts";
import { TtsController, type SpeakOutcome } from "../lib/controller.ts";
import { ttsPaths, voiceConfigPath, voiceModelPath } from "../lib/home.ts";
import { installRuntime, installVoice, type RunFn } from "../lib/install.ts";
import type { ChildHandle } from "../lib/player.ts";
import { DEFAULT_SETTINGS, type TtsSettings } from "../lib/settings.ts";
import type { VoiceEntry } from "../lib/voice-catalog.ts";
import { PiperWorker, type SynthesizeRequest, type WorkerSentence } from "../lib/worker.ts";

const settings: TtsSettings = { ...DEFAULT_SETTINGS };

const plan: AudioPlan = {
  player: { command: "pw-play", args: [], signalControl: true },
  env: {},
};

function scratch(prefix: string) {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  return { directory, paths: ttsPaths(directory, "/pkg/scripts/tts-worker.py") };
}

function tick(ms = 5): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/* ------------------------------------------------------------------ D1 */

/** Synthesizes nothing until the test opens the gate, so a speak stays in flight. */
class GatedWorker {
  readonly requests: SynthesizeRequest[] = [];
  cancelled = false;
  private readonly gate: Promise<void>;
  private openGate: () => void = () => {};

  constructor() {
    this.gate = new Promise<void>((resolve) => {
      this.openGate = resolve;
    });
  }

  release(): void {
    this.openGate();
  }

  async *synthesize(request: SynthesizeRequest): AsyncGenerator<WorkerSentence> {
    this.requests.push(request);
    await this.gate;
    const path = join(request.outDir, "s0.wav");
    writeFileSync(path, "RIFF");
    yield { index: 0, path, durationMs: 120 };
  }

  cancel(): Promise<void> {
    this.cancelled = true;
    return Promise.resolve();
  }

  dispose(): void {
    // nothing to release in the fake
  }
}

class ExitingChild implements ChildHandle {
  private readonly hold: boolean;
  private exitListener: ((value?: unknown) => void) | null = null;

  constructor(hold = false) {
    this.hold = hold;
  }

  kill(signal?: NodeJS.Signals): boolean {
    if (signal === "SIGKILL") setTimeout(() => this.exitListener?.(null), 0);
    return true;
  }

  once(_event: "exit" | "error", listener: (value?: unknown) => void): unknown {
    this.exitListener = listener;
    if (!this.hold) setTimeout(() => listener(0), 0);
    return this;
  }
}

function controllerFixture(worker: object, options: { holdPlayback?: boolean } = {}) {
  const { directory, paths } = scratch("tts-regression-");
  const spawned: string[] = [];
  const controller = new TtsController({
    paths,
    platform: "linux",
    worker: worker as never,
    runtimeInstalled: async () => true,
    voiceInstalled: () => true,
    resolvePlan: () => plan,
    spawnPlayback: (command) => {
      spawned.push(command);
      return new ExitingChild(options.holdPlayback === true);
    },
  });
  return { directory, paths, spawned, controller };
}

test("D1: a second speak while one is running is refused and leaves the first alone", { timeout: 3000 }, async () => {
  const worker = new GatedWorker();
  const { directory, spawned, controller } = controllerFixture(worker);

  try {
    const first = controller.speak("Uno.", settings);
    await tick();
    assert.equal(worker.requests.length, 1, "the first speak must reach the worker");
    const outDir = worker.requests[0]?.outDir ?? "";

    const second: SpeakOutcome | null = await Promise.race([
      controller.speak("Dos.", settings),
      tick(300).then(() => null),
    ]);

    assert.ok(second !== null, "a second speak must return instead of interleaving with the running one");
    assert.equal(second.ok, false);
    assert.match(second.message, /Already reading; stop it first\./);
    assert.equal(worker.requests.length, 1, "the second speak must not reach the worker");
    assert.equal(spawned.length, 0, "the second speak must not start playback");
    assert.equal(worker.cancelled, false, "the second speak must not stop the running one");
    assert.equal(existsSync(outDir), true, "the second speak must not remove the running temp dir");

    worker.release();
    const outcome = await first;
    assert.equal(outcome.ok, true, outcome.message);
    assert.equal(outcome.sentences, 1);
    assert.equal(spawned.length, 1);
  } finally {
    controller.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ D4 */

/** A worker that stays "writing a sentence" until the test acknowledges the cancel. */
class HeldWorker {
  outDir = "";
  cancelCalls = 0;
  dirExistedWhenCancelled: boolean[] = [];
  private releaseCancel: (() => void) | null = null;
  private readonly never = new Promise<void>(() => {});

  async *synthesize(request: SynthesizeRequest): AsyncGenerator<WorkerSentence> {
    this.outDir = request.outDir;
    const path = join(request.outDir, "s0.wav");
    writeFileSync(path, "RIFF");
    yield { index: 0, path, durationMs: 120 };
    // The Python worker is still writing the next sentence here, and playback
    // was stopped, so nothing ever pulls this stream again.
    await this.never;
    yield { index: 1, path: join(request.outDir, "s1.wav"), durationMs: 120 };
  }

  cancel(): Promise<void> {
    this.cancelCalls += 1;
    return new Promise<void>((resolve) => {
      this.releaseCancel = () => {
        this.dirExistedWhenCancelled.push(existsSync(this.outDir));
        resolve();
      };
    });
  }

  releaseCancelNow(): void {
    this.releaseCancel?.();
  }

  dispose(): void {
    // nothing to release in the fake
  }
}

test("D4: stop returns at once but the temp dir lives until the worker acknowledges the cancel", { timeout: 3000 }, async () => {
  const worker = new HeldWorker();
  const { directory, controller } = controllerFixture(worker, { holdPlayback: true });
  // Lookahead 1: the first sentence is playing while the second is synthesized.
  const playback = controller.speak("Una. Dos.", { ...settings, lookahead: 1 });

  try {
    await tick();
    assert.equal(existsSync(worker.outDir), true);

    const stopped = controller.stop();
    assert.equal(stopped.ok, true);
    assert.equal(worker.cancelCalls, 1, "stop must ask the worker to cancel");
    assert.deepEqual(
      worker.dirExistedWhenCancelled,
      [],
      "stop must not wait for the worker to acknowledge the cancel",
    );

    // Playback unwinds here and the speak call reaches its cleanup path.
    await tick(20);
    assert.equal(
      existsSync(worker.outDir),
      true,
      "the temp dir must survive until the worker acknowledges the cancel",
    );

    worker.releaseCancelNow();
    await playback;

    assert.deepEqual(
      worker.dirExistedWhenCancelled,
      [true],
      "the temp dir must still exist while the worker may be writing it",
    );
    assert.equal(existsSync(worker.outDir), false, "the temp dir is removed once the worker settles");
    assert.equal(controller.busy, false);
  } finally {
    controller.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ D2, D3, D6 */

const CONFIG_BODY = '{"audio":{"sample_rate":22050}}\n';
const MODEL_BODY = Buffer.from("this is not a pinned piper model\n");

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function entry(overrides: Partial<VoiceEntry> = {}): VoiceEntry {
  return {
    id: "es_ES-carlfm-x_low",
    language: "es",
    label: "Spanish, Spain (male, fastest)",
    quality: "x_low",
    modelUrl: "https://voices.example/es/voice.onnx",
    configUrl: "https://voices.example/es/voice.onnx.json",
    modelSha256: sha256(MODEL_BODY),
    modelBytes: MODEL_BODY.byteLength,
    configSha256: sha256(CONFIG_BODY),
    configBytes: CONFIG_BODY.length,
    ...overrides,
  };
}

/** A fetch whose body is a Node stream, like a stubbed download. */
function nodeStreamFetch(modelBody: Buffer, configBody: Buffer = Buffer.from(CONFIG_BODY)): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    const body = url.endsWith(".json") ? configBody : modelBody;
    return { ok: true, status: 200, body: Readable.from([body]) } as unknown as Response;
  }) as typeof fetch;
}

function noSpawnRun(): RunFn {
  return async () => {
    throw new Error("installVoice must never run a subprocess");
  };
}

function leftovers(voices: string): string[] {
  if (!existsSync(voices)) return [];
  return readdirSync(voices).filter((name) => name.includes(".part-"));
}

test("D2: a voice config larger than its pinned size is rejected while streaming", { timeout: 5000 }, async () => {
  const { directory, paths } = scratch("tts-regression-");
  const oversized = Buffer.alloc(2 * 1024 * 1024, 0x7b);

  try {
    // The digest matches on purpose: only the pinned config size can reject it.
    const voice = entry({ configSha256: sha256(oversized), configBytes: CONFIG_BODY.length });

    await assert.rejects(
      installVoice(
        { paths, fetchImpl: nodeStreamFetch(MODEL_BODY, oversized), run: noSpawnRun() },
        voice,
      ),
      /download exceeded its pinned size for https:\/\/voices\.example\/es\/voice\.onnx\.json/,
    );

    assert.equal(existsSync(voiceConfigPath(paths.voices, voice.id)), false, "the config must not be published");
    assert.equal(existsSync(voiceModelPath(paths.voices, voice.id)), false);
    assert.deepEqual(leftovers(paths.voices), []);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("D3: the pip step is binary-only and caches inside the TTS home", async () => {
  const { directory, paths } = scratch("tts-regression-");
  const calls: Array<{ command: string; args: string[]; env?: NodeJS.ProcessEnv }> = [];
  const run: RunFn = async (command, args, options) => {
    calls.push({ command, args, env: options?.env });
    return { code: 0, stdout: "", stderr: "" };
  };

  try {
    await installRuntime({ paths, run, pythonCommand: "python3" });

    const pip = calls.find((call) => call.args[0] === "install");
    assert.ok(pip !== undefined, "the pip install step must run");
    assert.equal(pip.args.includes("--only-binary=:all:"), true, "pip must be forced to use wheels");
    assert.equal(pip.args.includes("piper-tts==1.8.0"), true, "the piper version stays pinned");
    assert.equal(pip.env?.PIP_NO_CACHE_DIR, "1", "pip must not keep a download cache");

    const cacheHome = pip.env?.XDG_CACHE_HOME ?? "";
    assert.equal(
      cacheHome.startsWith(`${paths.home}${sep}`),
      true,
      `the pip cache must live inside the TTS home, got "${cacheHome}"`,
    );
    assert.equal(existsSync(cacheHome), true, "the pip cache directory must exist");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("D6: leftover partial downloads are swept before a voice download", async () => {
  const { directory, paths } = scratch("tts-regression-");
  const voice = entry();
  const stale = join(paths.voices, `${voice.id}.onnx.part-999`);

  try {
    mkdirSync(paths.voices, { recursive: true });
    writeFileSync(stale, "half a model from an interrupted run");

    await installVoice({ paths, fetchImpl: nodeStreamFetch(MODEL_BODY), run: noSpawnRun() }, voice);

    assert.equal(existsSync(stale), false, "an interrupted download must not survive a new install");
    assert.deepEqual(leftovers(paths.voices), []);
    assert.equal(existsSync(voiceModelPath(paths.voices, voice.id)), true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("D6: a failed model download removes the config it already published", async () => {
  const { directory, paths } = scratch("tts-regression-");
  const voice = entry({ modelBytes: MODEL_BODY.byteLength - 5 });
  const oversized = Buffer.concat([MODEL_BODY, Buffer.from("extra bytes")]);

  try {
    await assert.rejects(
      installVoice({ paths, fetchImpl: nodeStreamFetch(oversized), run: noSpawnRun() }, voice),
      /exceeded its pinned size/,
    );

    assert.equal(
      existsSync(voiceConfigPath(paths.voices, voice.id)),
      false,
      "the published config must be removed when the model fails",
    );
    assert.deepEqual(leftovers(paths.voices), []);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ D5 */

type WorkerEventPayload = Record<string, unknown>;

class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly lines: string[] = [];
  readonly stdin: { write: (line: string) => boolean };
  onRequest: ((child: FakeChild, requestId: string) => void) | null = null;

  constructor() {
    super();
    this.stdin = {
      write: (line: string) => {
        this.lines.push(line);
        const parsed = JSON.parse(line) as { id: string; event?: string };
        if (parsed.event === undefined) this.onRequest?.(this, parsed.id);
        return true;
      },
    };
  }

  emitEvent(payload: WorkerEventPayload): void {
    this.stdout.write(`${JSON.stringify(payload)}\n`);
  }

  kill(): boolean {
    return true;
  }

  cancelLines(): string[] {
    return this.lines.filter((line) => line.includes('"event":"cancel"'));
  }
}

const request: SynthesizeRequest = {
  text: "Uno. Dos.",
  voiceId: "es_ES-carlfm-x_low",
  voicePath: "/voices/es_ES-carlfm-x_low.onnx",
  outDir: "/tmp/tts-regression-worker",
  lengthScale: 1,
};

function workerWith(child: FakeChild, cancelTimeoutMs = 2000): PiperWorker {
  return new PiperWorker({
    scriptPath: "/pkg/scripts/tts-worker.py",
    pythonPath: "/venv/bin/python",
    env: {},
    spawn: () => child as never,
    cancelTimeoutMs,
  });
}

function lastRequestId(child: FakeChild): string {
  const line = child.lines[child.lines.length - 1];
  assert.ok(line !== undefined, "the worker did not send a request");
  return (JSON.parse(line) as { id: string }).id;
}

test("D5: a request that errored is forgotten, so a later cancel writes nothing", async () => {
  const child = new FakeChild();
  const worker = workerWith(child);

  try {
    const generator = worker.synthesize(request);
    const first = generator.next();
    const id = lastRequestId(child);
    child.emitEvent({ id, event: "ready", sampleRate: 22050, voice: "es_ES-carlfm-x_low", loadMs: 10 });
    await tick(0);
    child.emitEvent({ id, event: "error", message: "boom" });

    await assert.rejects(first, /boom/);
    await worker.cancel();

    assert.deepEqual(child.cancelLines(), [], "a finished request must not be cancelled again");
  } finally {
    worker.dispose();
  }
});

test("D5: an abandoned request is swept on cancel instead of leaking its buffer", async () => {
  const child = new FakeChild();
  const worker = workerWith(child, 20);

  try {
    const generator = worker.synthesize(request);
    void generator.next();
    const id = lastRequestId(child);
    child.emitEvent({ id, event: "ready", sampleRate: 22050, voice: "es_ES-carlfm-x_low", loadMs: 10 });
    child.emitEvent({ id, event: "sentence", index: 0, path: "/tmp/s0000.wav", durationMs: 900 });
    await tick(0);
    // The consumer walks away: nothing pulls those buffered events ever again.

    await worker.cancel();
    assert.equal(child.cancelLines().length, 1, "cancel asks the worker to stop the in-flight request");

    await worker.cancel();
    assert.equal(child.cancelLines().length, 1, "an abandoned request must not be cancelled twice");
  } finally {
    worker.dispose();
  }
});
