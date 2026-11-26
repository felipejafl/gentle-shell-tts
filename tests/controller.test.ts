import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";

import type { AudioPlan } from "../lib/audio.ts";
import { systemPlayerPlan, TtsController } from "../lib/controller.ts";
import { ttsPaths, type TtsPaths } from "../lib/home.ts";
import type { ChildHandle } from "../lib/player.ts";
import { splitSentences, toSpeakable } from "../lib/sanitize.ts";
import { DEFAULT_SETTINGS, type TtsSettings } from "../lib/settings.ts";
import type { SynthesizeRequest, WorkerSentence } from "../lib/worker.ts";
import { PiperWorker } from "../lib/worker.ts";

class FakeWorker {
  readonly requests: SynthesizeRequest[] = [];
  cancelled = false;
  /** Sentence file names are unique across requests, as a real worker's are. */
  private emitted = 0;

  async *synthesize(request: SynthesizeRequest): AsyncGenerator<WorkerSentence> {
    this.requests.push(request);
    const index = this.emitted;
    this.emitted += 1;
    const path = join(request.outDir, `s${index}.wav`);
    writeFileSync(path, "RIFF");
    yield { index, path, durationMs: 120 };
  }

  cancel(): void {
    this.cancelled = true;
  }

  dispose(): void {
    // nothing to release in the fake
  }
}

class AutoExitChild implements ChildHandle {
  readonly signals: string[] = [];
  private readonly hold: boolean;
  private exitListener: ((value?: unknown) => void) | null = null;

  constructor(hold = false) {
    this.hold = hold;
  }

  kill(signal?: NodeJS.Signals): boolean {
    this.signals.push(signal ?? "SIGTERM");
    if (signal === "SIGKILL") setTimeout(() => this.exitListener?.(null), 0);
    return true;
  }

  once(event: "exit" | "error", listener: (value?: unknown) => void): unknown {
    if (event === "exit") {
      this.exitListener = listener;
      if (!this.hold) setTimeout(() => listener(0), 0);
    }
    return this;
  }
}

const plan: AudioPlan = {
  player: { command: "pw-play", args: [], signalControl: true },
  env: {},
};

/** A player child that records the text written to its stdin. */
class RecordingChild extends AutoExitChild {
  readonly written: string[] = [];
  readonly stdin = {
    write: (text: string): boolean => {
      this.written.push(text);
      return true;
    },
    end: (): void => undefined,
  };
}

function tick(ms = 5): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * A gated player child: `holdPlayback` keeps every sentence playing until the
 * test stops it, so the run stays in flight while the test acts on it.
 */
function fixture(
  options: {
    voiceInstalled?: boolean;
    runtimeInstalled?: boolean | (() => Promise<boolean>);
    holdPlayback?: boolean;
    platform?: NodeJS.Platform;
    worker?: object;
    /** Used instead of `worker` so a test can fail the worker's construction. */
    createWorker?: () => object;
    /** Overrides the root of the run's temporary directory. */
    tempDir?: () => string;
    resolvePlan?: () => AudioPlan | null;
    inspectSpawn?: (args: string[]) => void;
    /** The environment the controller was given, instead of `process.env`. */
    env?: NodeJS.ProcessEnv;
  } = {},
) {
  const directory = mkdtempSync(join(tmpdir(), "tts-controller-"));
  const paths: TtsPaths = ttsPaths(directory, "/pkg/scripts/tts-worker.py");
  const worker = new FakeWorker();
  const workerDeps =
    options.createWorker === undefined
      ? { worker: (options.worker ?? worker) as never }
      : { createWorker: options.createWorker as never };
  const spawned: Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv; stdin: boolean }> = [];
  const children: RecordingChild[] = [];
  const probe = options.runtimeInstalled;
  const controller = new TtsController({
    paths,
    platform: options.platform ?? "linux",
    ...workerDeps,
    ...(options.tempDir === undefined ? {} : { tempDir: options.tempDir }),
    ...(options.env === undefined ? {} : { env: options.env }),
    runtimeInstalled: typeof probe === "function" ? probe : async () => probe !== false,
    voiceInstalled: () => options.voiceInstalled !== false,
    resolvePlan: options.resolvePlan ?? (() => plan),
    spawnPlayback: (command, args, env, stdin) => {
      spawned.push({ command, args, env, stdin });
      options.inspectSpawn?.(args);
      const child = new RecordingChild(options.holdPlayback === true);
      children.push(child);
      return child;
    },
  });

  return { directory, paths, worker, spawned, children, controller };
}

const settings: TtsSettings = { ...DEFAULT_SETTINGS };

test("speaking synthesizes every sentence and plays them in order", async () => {
  const { directory, worker, spawned, controller } = fixture();

  try {
    const outcome = await controller.speak("Uno. Dos. Tres.", settings);

    assert.equal(outcome.ok, true, outcome.message);
    assert.equal(outcome.voice, "es_MX-claude-high");
    assert.equal(outcome.sentences, 3);
    assert.equal(spawned.length, 3);
    assert.deepEqual(
      spawned.map((entry) => entry.args.at(-1)?.split("/").at(-1)),
      ["s0.wav", "s1.wav", "s2.wav"],
    );
    assert.equal(worker.requests[0]?.voiceId, "es_MX-claude-high");
  } finally {
    controller.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("code blocks never reach the synthesizer", async () => {
  const { directory, worker, controller } = fixture();

  try {
    await controller.speak("Antes.\n\n```bash\nrm -rf /\n```\n\nDespués.", settings);
    const text = worker.requests[0]?.text ?? "";

    assert.equal(text.includes("rm -rf"), false);
    assert.match(text, /Antes/);
  } finally {
    controller.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a missing voice asks for the install command and plays nothing", async () => {
  const { directory, spawned, controller } = fixture({ voiceInstalled: false });

  try {
    const outcome = await controller.speak("Hola.", settings);

    assert.equal(outcome.ok, false);
    assert.match(outcome.message, /\/gentle:tts install/);
    assert.equal(spawned.length, 0);
  } finally {
    controller.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a missing runtime is reported before any synthesis", async () => {
  const { directory, spawned, controller } = fixture({ runtimeInstalled: false });

  try {
    const outcome = await controller.speak("Hola.", settings);
    assert.equal(outcome.ok, false);
    assert.match(outcome.message, /install/);
    assert.equal(spawned.length, 0);
  } finally {
    controller.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the system backend uses the platform voice", async () => {
  const { directory, spawned, controller } = fixture();

  try {
    const outcome = await controller.speak("Hola.", { ...settings, backend: "system" });
    assert.equal(outcome.ok, true, outcome.message);
    assert.equal(spawned[0]?.command, "spd-say");
    assert.deepEqual(spawned[0]?.args.slice(0, 3), ["-w", "-l", "es"]);
  } finally {
    controller.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});

/** Fake `lstat` for the runtime-directory trust rules. */
function runtimeStat(runtimeDir: string, uid: number) {
  return (path: string) => {
    if (path === runtimeDir) return { uid, mode: 0o700, isDirectory: () => true, isSocket: () => false };
    if (path === join(runtimeDir, "pipewire-0")) return { uid, mode: 0o600, isDirectory: () => false, isSocket: () => true };
    return null;
  };
}

test("the system voice uses the controller's environment and the runtime-directory trust rule", async () => {
  const planted = "/tmp/gentle-tts-planted";
  const { directory, spawned, controller } = fixture({
    env: { GENTLE_TTS_TEST_MARK: "injected", XDG_RUNTIME_DIR: planted },
  });

  try {
    const outcome = await controller.speak("Hola.", { ...settings, backend: "system" });
    assert.equal(outcome.ok, true, outcome.message);
    const env = spawned[0]?.env ?? {};
    assert.equal(env.GENTLE_TTS_TEST_MARK, "injected", "the injected environment must reach the player");
    assert.equal("PATH" in env, false, "the ambient process.env must not");
    assert.notEqual(env.XDG_RUNTIME_DIR, planted, "an untrusted runtime directory must never reach the player");

    const report = await controller.readiness({ ...settings, backend: "system" }, "Hola.");
    assert.notEqual(report.plan?.env.XDG_RUNTIME_DIR, planted, "status reports the same sanitized plan");
  } finally {
    controller.dispose();
    rmSync(directory, { recursive: true, force: true });
  }

  const dropped = systemPlayerPlan("es", "linux", { XDG_RUNTIME_DIR: planted }, () => null);
  assert.equal("XDG_RUNTIME_DIR" in (dropped?.env ?? {}), false, "an untrusted runtime directory is dropped");
  assert.match(dropped?.note ?? "", /ignoring XDG_RUNTIME_DIR/, "the drop is explained");

  const uid = userInfo().uid;
  const trusted = systemPlayerPlan("es", "linux", { XDG_RUNTIME_DIR: "/run/tts-test" }, runtimeStat("/run/tts-test", uid));
  assert.equal(trusted?.env.XDG_RUNTIME_DIR, "/run/tts-test", "a trusted runtime directory is kept");
  assert.match(trusted?.note ?? "", /pause is unavailable/, "the system-voice note is kept");
});

test("the system backend keeps the answer text out of argv", async () => {
  const { directory, children, spawned, controller } = fixture();
  const answer = "-5 grados bajo cero, dijo el termómetro.";

  try {
    const outcome = await controller.speak(answer, { ...settings, backend: "system" });

    assert.equal(outcome.ok, true, outcome.message);
    const argv = spawned[0]?.args ?? [];
    assert.deepEqual(
      argv.filter((arg) => arg.includes("grados")),
      [],
      "the answer text must never be an argv word: the process list is public",
    );
    assert.equal(spawned[0]?.stdin, true, "spd-say must be spawned in pipe mode");
    assert.equal(
      children[0]?.written.join(""),
      answer,
      "the answer must reach the player verbatim on stdin",
    );
  } finally {
    controller.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("macOS reads the answer from an owner-only temporary file", async () => {
  const seen: Array<{ file: string; exists: boolean; text: string; mode: number }> = [];
  const { directory, spawned, controller } = fixture({
    platform: "darwin",
    inspectSpawn: (args) => {
      const file = args.at(-1) ?? "";
      const exists = file.length > 0 && existsSync(file) && statSync(file).isFile();
      seen.push({
        file,
        exists,
        text: exists ? readFileSync(file, "utf8") : "",
        mode: exists ? statSync(file).mode & 0o777 : 0,
      });
    },
  });
  const answer = "-5 grados bajo cero, dijo el termómetro.";

  try {
    const outcome = await controller.speak(answer, { ...settings, backend: "system" });
    const spawn = seen[0];

    assert.equal(outcome.ok, true, outcome.message);
    assert.equal(spawned[0]?.command, "say");
    assert.deepEqual(
      spawned[0]?.args,
      ["-f", spawn?.file],
      "say must read the text from a file, never from argv",
    );
    assert.equal(spawn?.exists, true, "the text file must exist while the player runs");
    assert.equal(spawn?.text, answer, "the text file must hold the answer verbatim");
    assert.equal(spawn?.mode, 0o600, "the text file must be readable by its owner only");
    assert.equal(existsSync(spawn?.file ?? "missing"), false, "the text file must be removed after playback");
  } finally {
    controller.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("pause without playback says so", () => {
  const { directory, controller } = fixture();

  try {
    assert.deepEqual(controller.pause(), { ok: false, message: "Nothing is being read." });
    assert.deepEqual(controller.resume(), { ok: false, message: "Playback is not paused." });
    assert.deepEqual(controller.stop(), { ok: false, message: "Nothing is being read." });
  } finally {
    controller.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a stopped run reports the pieces it actually played", async () => {
  const { directory, controller } = fixture({ holdPlayback: true });

  try {
    const playback = controller.speak("Una. Dos. Tres. Cuatro.", settings);
    await new Promise((resolve) => setTimeout(resolve, 5));

    controller.stop();
    const outcome = await playback;

    assert.equal(outcome.message, "Stopped.");
    assert.equal(outcome.sentences, 1, "the piece that played must be counted");
  } finally {
    controller.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("stop during playback cancels both the player and the worker", async () => {
  const { directory, worker, controller } = fixture({ holdPlayback: true });

  try {
    const playback = controller.speak("Una. Dos. Tres. Cuatro.", settings);
    await new Promise((resolve) => setTimeout(resolve, 5));

    const stopped = controller.stop();
    await playback;

    assert.equal(stopped.ok, true);
    assert.equal(worker.cancelled, true);
  } finally {
    controller.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("stop during the runtime probe cancels the pending speak", async () => {
  let answerProbe: (ready: boolean) => void = () => {};
  const probe = new Promise<boolean>((resolve) => {
    answerProbe = resolve;
  });
  const { directory, spawned, controller } = fixture({ runtimeInstalled: () => probe });

  try {
    const speaking = controller.speak("Una. Dos.", settings);
    await new Promise((resolve) => setTimeout(resolve, 5));

    const stopped = controller.stop();
    assert.deepEqual(stopped, { ok: true, message: "Stopped." }, "a speak waiting on the probe is a run in flight");

    answerProbe(true);
    const outcome = await speaking;

    assert.equal(outcome.ok, true, outcome.message);
    assert.equal(outcome.message, "Stopped.");
    assert.equal(outcome.sentences, 0);
    assert.equal(spawned.length, 0, "a stopped speak must not play anything");
    assert.equal(controller.busy, false, "the stopped speak must free the controller");

    const later = await controller.speak("Tres.", settings);
    assert.equal(later.ok, true, later.message);
    assert.equal(later.sentences, 1, "a later speak must run normally");
    assert.equal(spawned.length, 1);
  } finally {
    controller.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("voice planning follows the detected language without side effects", async () => {
  const { directory, controller } = fixture();

  try {
    const spanish = controller.planVoice("La respuesta está en el archivo y no en el índice.", settings);
    assert.equal(spanish.language, "es");
    assert.equal(spanish.voice?.id, "es_MX-claude-high");

    const english = controller.planVoice(
      "The answer is in the file and not in the index of the project, and it is there.",
      settings,
    );
    assert.equal(english.language, "en");
    assert.equal(english.voice?.id, "en_US-lessac-medium");
  } finally {
    controller.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a detected language with no catalog voice reads with a supported one", async () => {
  const { directory, controller } = fixture();
  const portuguese = "Não sei se isso está certo para você, mas eu não quero que ele venha aqui com isso.";

  try {
    const outcome = await controller.speak(portuguese, settings);

    assert.equal(outcome.ok, true, outcome.message);
    assert.equal(outcome.language, "es", "the configured fallback language reads the answer");
    assert.equal(outcome.voice, "es_MX-claude-high");
    assert.match(outcome.message, /no pt voice/);
    assert.match(outcome.message, /read in es/);

    const unsupportedFallback = await controller.speak(portuguese, { ...settings, fallbackLanguage: "ja" });
    assert.equal(unsupportedFallback.voice, "es_MX-claude-high", "the catalog default reads when the fallback has no voice");
  } finally {
    controller.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("an explicitly pinned language is never substituted", async () => {
  const { directory, controller } = fixture();
  const pinned: TtsSettings = { ...settings, language: "en" };

  try {
    const outcome = await controller.speak("Não sei se isso está certo para você, mas eu não quero que ele venha aqui com isso.", pinned);

    assert.equal(outcome.ok, true, outcome.message);
    assert.equal(outcome.language, "en");
    assert.equal(outcome.voice, "en_US-lessac-medium");
    assert.doesNotMatch(outcome.message, /read in/);
  } finally {
    controller.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});

/** A worker child that never answers, so a speak waits on a pull forever. */
const silentChild = () =>
  Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: { write: () => true }, kill: () => true }) as never;

test("disposing during a speak fails it instead of hanging the controller", { timeout: 3000 }, async () => {
  const worker = new PiperWorker({ scriptPath: "/pkg/scripts/tts-worker.py", pythonPath: "/venv/bin/python", env: {}, spawn: silentChild });
  const { directory, controller } = fixture({ worker });

  try {
    const speaking = controller.speak("Uno.", settings);
    await new Promise((resolve) => setTimeout(resolve, 5));
    controller.dispose();

    const outcome = await speaking;
    assert.equal(outcome.ok, false, "a disposed worker must fail the speak, not hang it");
    assert.match(outcome.message, /tts worker was disposed/);
    assert.equal(controller.busy, false, "the failed speak must free the controller");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a backend, language or environment change rebuilds the cached player", { timeout: 5000 }, async () => {
  let runtimeDir = "/run/user/1000";
  const { directory, spawned, controller } = fixture({
    resolvePlan: () => ({ player: plan.player, env: { XDG_RUNTIME_DIR: runtimeDir } }),
  });
  const speak = async (text: string, overrides: Partial<TtsSettings> = {}) => {
    const outcome = await controller.speak(text, { ...settings, ...overrides });
    assert.equal(outcome.ok, true, outcome.message);
    return spawned.at(-1) ?? assert.fail("nothing was played");
  };

  try {
    assert.equal((await speak("Uno.")).command, "pw-play");

    runtimeDir = "/run/user/1001";
    assert.equal((await speak("Dos.")).env.XDG_RUNTIME_DIR, "/run/user/1001", "the plan environment must reach the player");

    const system = await speak("Tres.", { backend: "system" });
    assert.equal(system.command, "spd-say", "the system backend must not reuse the Piper player");
    assert.deepEqual(system.args.slice(0, 3), ["-w", "-l", "es"]);

    const english = await speak("The answer is in the file and not in the index of the project.", { backend: "system" });
    assert.deepEqual(english.args.slice(0, 3), ["-w", "-l", "en"], "a language change must not keep the first -l");

    const again = await speak("Cuatro.");
    assert.equal(again.command, "pw-play", "switching back must not send the answer text to the player");
    assert.match(again.args.at(-1) ?? "", /\.wav$/);
  } finally {
    controller.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ B3 */

/** Long enough to need several chunks, and without an inner sentence end. */
const UNPUNCTUATED =
  "Pedro camina por la calle sin prisa y sin rumbo fijo mientras piensa en la respuesta que debe dar al resto del equipo";

function piecesOf(text: string, chunkChars: number): string[] {
  return splitSentences(
    toSpeakable(text, { maxChars: settings.maxChars, skipCodeBlocks: settings.skipCodeBlocks }),
    chunkChars,
  );
}

test("chunkChars bounds what each worker request carries", async () => {
  const { directory, worker, controller } = fixture();
  const pieces = piecesOf(UNPUNCTUATED, 60);

  try {
    const outcome = await controller.speak(UNPUNCTUATED, { ...settings, chunkChars: 60 });

    assert.ok(pieces.length > 1, "the text must need more than one piece");
    assert.equal(outcome.ok, true, outcome.message);
    assert.deepEqual(
      worker.requests.map((request) => request.text),
      pieces,
      "the worker must receive the split pieces, in order, not the whole text",
    );
    assert.equal(
      new Set(worker.requests.map((request) => request.outDir)).size,
      worker.requests.length,
      "each piece needs its own output directory or its sentence files collide",
    );
    assert.equal(outcome.sentences, pieces.length, "speak reports the pieces it played");
  } finally {
    controller.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a stop whose worker cancel times out still reports the stopped outcome", { timeout: 3000 }, async () => {
  // A real worker whose child never answers: only its cancel timeout settles the
  // pull the stopped run was waiting on, and that pull fails with an error.
  const worker = new PiperWorker({
    scriptPath: "/pkg/scripts/tts-worker.py",
    pythonPath: "/venv/bin/python",
    env: {},
    spawn: silentChild,
    cancelTimeoutMs: 20,
  });
  const { directory, spawned, controller } = fixture({ worker });

  try {
    const playback = controller.speak("Una. Dos.", settings);
    await tick(10);
    assert.equal(controller.stop().ok, true);
    const outcome = await playback;

    assert.equal(outcome.ok, true, "a stop is not a playback failure");
    assert.equal(outcome.message, "Stopped.");
    assert.equal(spawned.length, 0, "the timed-out cancel must not be reported as playback");
  } finally {
    controller.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("split pieces play in the order they were synthesized", async () => {
  const { directory, worker, spawned, controller } = fixture();
  const pieces = piecesOf(UNPUNCTUATED, 60);

  try {
    const outcome = await controller.speak(UNPUNCTUATED, { ...settings, chunkChars: 60 });

    assert.equal(outcome.ok, true, outcome.message);
    assert.equal(spawned.length, pieces.length);
    assert.deepEqual(
      spawned.map((entry) => dirname(entry.args.at(-1) ?? "")),
      worker.requests.map((request) => request.outDir),
      "playback must follow the synthesis order",
    );
  } finally {
    controller.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});

/** A worker slow enough that later pieces are only ready if synthesis runs ahead. */
class SlowWorker extends FakeWorker {
  override async *synthesize(request: SynthesizeRequest): AsyncGenerator<WorkerSentence> {
    await new Promise((resolve) => setTimeout(resolve, 10));
    yield* super.synthesize(request);
  }
}

test("synthesis keeps running while the current piece plays", { timeout: 5000 }, async () => {
  const worker = new SlowWorker();
  const { directory, spawned, controller } = fixture({ holdPlayback: true, worker });
  try {
    const playback = controller.speak("Uno. Dos. Tres.", { ...settings, lookahead: 1 });
    // Wait for the condition instead of a fixed delay: scheduling jitter must not
    // decide whether this property holds.
    const deadline = Date.now() + 3000;
    while (worker.requests.length < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(worker.requests.length >= 2, true, "the second piece must be synthesized while the first plays");
    assert.equal(spawned.length, 1, "the piece playing is the only one that may have started");
    controller.stop();
    assert.equal((await playback).message, "Stopped.");
  } finally {
    controller.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("stop still ends a run split into several pieces", async () => {
  const { directory, worker, spawned, controller } = fixture({ holdPlayback: true });
  const pieces = piecesOf(UNPUNCTUATED, 40);

  try {
    const playback = controller.speak(UNPUNCTUATED, { ...settings, chunkChars: 40 });
    await new Promise((resolve) => setTimeout(resolve, 5));

    const stopped = controller.stop();
    const outcome = await playback;

    assert.equal(stopped.ok, true);
    assert.equal(outcome.ok, true, outcome.message);
    assert.equal(outcome.message, "Stopped.");
    assert.equal(controller.busy, false, "a stopped run must free the controller");
    assert.equal(spawned.length < pieces.length, true, "stop must end the run early");
    assert.equal(worker.cancelled, true, "stop must cancel the worker");
  } finally {
    controller.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});

/* ------------------------------- preserved public behaviour (PRESERVE) */

test("the played-count message is unchanged", async () => {
  const { directory, controller } = fixture();

  try {
    const outcome = await controller.speak("Uno. Dos.", settings);

    assert.equal(outcome.message, "Read 2 sentence(s) with es_MX-claude-high.");
    assert.equal(outcome.sentences, 2);
  } finally {
    controller.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("busy reports the run in flight and the idle controller", async () => {
  const { directory, controller } = fixture({ holdPlayback: true });

  try {
    assert.equal(controller.busy, false, "an untouched controller is idle");
    const playback = controller.speak("Una. Dos.", { ...settings, lookahead: 1 });
    await tick(20);
    assert.equal(controller.busy, true, "a run in flight is busy");

    controller.stop();
    await playback;
    assert.equal(controller.busy, false, "a finished run frees the controller");
  } finally {
    controller.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});

/* ------------------------------------------------- run lifecycle (I1-I5) */

/**
 * A worker that imitates the Python worker's cancellation: a cancelled request
 * ends its stream without an error, so only the run decides whether another
 * piece is asked for. Every request waits at a gate, so a test can stop the run
 * while a request is in flight.
 */
class PieceWorker extends FakeWorker {
  readonly started: SynthesizeRequest[] = [];
  private gates: Array<() => void> = [];

  override async *synthesize(request: SynthesizeRequest): AsyncGenerator<WorkerSentence> {
    this.started.push(request);
    await new Promise<void>((resolve) => this.gates.push(resolve));
    if (this.cancelled) return;
    const path = join(request.outDir, "s0.wav");
    writeFileSync(path, "RIFF");
    yield { index: 0, path, durationMs: 120 };
  }

  override cancel(): Promise<void> {
    this.cancelled = true;
    return Promise.resolve();
  }

  /** Release every request waiting at a gate. */
  open(): void {
    const gates = this.gates;
    this.gates = [];
    for (const gate of gates) gate();
  }
}

test("dispose during the readiness probe closes the run and creates nothing", async () => {
  let answerProbe: (ready: boolean) => void = () => {};
  const probe = new Promise<boolean>((resolve) => {
    answerProbe = resolve;
  });
  const worker = new FakeWorker();
  let created = 0;
  const { directory, spawned, controller } = fixture({
    runtimeInstalled: () => probe,
    createWorker: () => {
      created += 1;
      return worker;
    },
  });

  try {
    const speaking = controller.speak("Una. Dos.", settings);
    await tick();

    controller.dispose();
    answerProbe(true);
    const outcome = await speaking;

    assert.equal(outcome.ok, false, "a speak that outlived its session must fail");
    assert.match(outcome.message, /session is closed/, "it must say the session is closed");
    assert.equal(created, 0, "a disposed controller must not create a worker");
    assert.equal(worker.requests.length, 0, "no synthesis may start after dispose");
    assert.equal(spawned.length, 0, "no player may start after dispose");
    assert.equal(controller.busy, false, "the failed speak must free the controller");

    const later = await controller.speak("Tres.", settings);
    assert.equal(later.ok, false, "a disposed controller stays closed");
    assert.match(later.message, /session is closed/);
    assert.equal(spawned.length, 0);
    assert.equal(created, 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a stopped run never asks the worker for another piece", async () => {
  const worker = new PieceWorker();
  const { directory, controller } = fixture({ holdPlayback: true, worker });

  try {
    // Lookahead 1: the run pulls the next piece while the current one plays.
    const playback = controller.speak("Uno. Dos. Tres.", { ...settings, lookahead: 1 });
    await tick(20);
    assert.equal(worker.started.length, 1, "the first piece must be in flight");

    worker.open();
    await tick(10);
    assert.equal(worker.started.length, 2, "the run must pull the second piece while the first plays");

    const stopped = controller.stop();
    const requestedAtStop = worker.started.length;
    assert.deepEqual(stopped, { ok: true, message: "Stopped." });

    // The in-flight request ends the way the Python worker's cancel ends it.
    worker.open();
    const outcome = await playback;

    assert.equal(outcome.message, "Stopped.");
    assert.equal(
      worker.started.length,
      requestedAtStop,
      "after stop returns the run must not ask the worker for another piece",
    );
  } finally {
    controller.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});

/** A worker that is still writing until the test acknowledges its cancel. */
class AckWorker extends FakeWorker {
  outDir = "";
  cancels = 0;
  readonly dirExistedAtAck: boolean[] = [];
  private release: (() => void) | null = null;
  private readonly never = new Promise<void>(() => {});

  override async *synthesize(request: SynthesizeRequest): AsyncGenerator<WorkerSentence> {
    this.outDir = request.outDir;
    const path = join(request.outDir, "s0.wav");
    writeFileSync(path, "RIFF");
    yield { index: 0, path, durationMs: 120 };
    // Still writing the next sentence when the run is disposed.
    await this.never;
    yield { index: 1, path: join(request.outDir, "s1.wav"), durationMs: 120 };
  }

  override cancel(): Promise<void> {
    this.cancels += 1;
    return new Promise<void>((resolve) => {
      this.release = () => {
        this.dirExistedAtAck.push(existsSync(this.outDir));
        resolve();
      };
    });
  }

  ack(): void {
    this.release?.();
  }

  override dispose(): void {
    // nothing to release in the fake
  }
}

test("dispose keeps the run directory until the worker acknowledges the cancel", async () => {
  const worker = new AckWorker();
  const { directory, controller } = fixture({ holdPlayback: true, worker });

  try {
    const playback = controller.speak("Una. Dos.", { ...settings, lookahead: 1 });
    await tick();
    assert.equal(existsSync(worker.outDir), true);

    controller.dispose();
    assert.equal(worker.cancels, 1, "dispose must cancel the run's worker request");

    await tick(20);
    assert.equal(
      existsSync(worker.outDir),
      true,
      "the directory must survive until the worker acknowledges the cancel",
    );

    worker.ack();
    const outcome = await playback;

    assert.deepEqual(worker.dirExistedAtAck, [true], "the directory must still exist while the worker may write it");
    assert.equal(existsSync(worker.outDir), false, "the directory goes once the worker settled");
    assert.equal(outcome.ok, false, "a disposed run must not report a normal reading");
    assert.match(outcome.message, /session is closed/);
    assert.equal(controller.busy, false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a failing temporary directory leaves the controller idle", async () => {
  let failing = true;
  const { directory, spawned, controller } = fixture({
    tempDir: () => {
      if (failing) throw new Error("no temporary space left");
      return tmpdir();
    },
  });

  try {
    const failed = await controller.speak("Uno. Dos.", settings);

    assert.equal(failed.ok, false, "a run that cannot set up must report it");
    assert.match(failed.message, /no temporary space left/);
    assert.equal(spawned.length, 0, "a failed setup must not start playback");
    assert.equal(controller.busy, false, "a failed setup must leave the controller idle");
    assert.deepEqual(controller.stop(), { ok: false, message: "Nothing is being read." });

    failing = false;
    const outcome = await controller.speak("Uno. Dos.", settings);
    assert.equal(outcome.ok, true, outcome.message);
    assert.equal(outcome.sentences, 2, "a later speak must run normally");
  } finally {
    controller.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a failing worker construction leaves the controller idle", async () => {
  const worker = new FakeWorker();
  let failing = true;
  const { directory, spawned, controller } = fixture({
    createWorker: () => {
      if (failing) throw new Error("the worker cannot start");
      return worker;
    },
  });

  try {
    const failed = await controller.speak("Uno.", settings);

    assert.equal(failed.ok, false, "a run whose worker cannot start must report it");
    assert.match(failed.message, /the worker cannot start/);
    assert.equal(spawned.length, 0, "a failed setup must not start playback");
    assert.equal(controller.busy, false, "a failed setup must leave the controller idle");
    assert.deepEqual(controller.stop(), { ok: false, message: "Nothing is being read." });

    failing = false;
    const outcome = await controller.speak("Uno.", settings);
    assert.equal(outcome.ok, true, outcome.message);
    assert.equal(outcome.sentences, 1, "a later speak must run normally");
  } finally {
    controller.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});
