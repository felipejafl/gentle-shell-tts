import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";

import type { AudioPlan } from "../lib/audio.ts";
import { TtsController } from "../lib/controller.ts";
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

function fixture(
  options: {
    voiceInstalled?: boolean;
    runtimeInstalled?: boolean | (() => Promise<boolean>);
    holdPlayback?: boolean;
    platform?: NodeJS.Platform;
    worker?: object;
    resolvePlan?: () => AudioPlan | null;
    inspectSpawn?: (args: string[]) => void;
  } = {},
) {
  const directory = mkdtempSync(join(tmpdir(), "tts-controller-"));
  const paths: TtsPaths = ttsPaths(directory, "/pkg/scripts/tts-worker.py");
  const worker = new FakeWorker();
  const spawned: Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv; stdin: boolean }> = [];
  const children: RecordingChild[] = [];
  const probe = options.runtimeInstalled;
  const controller = new TtsController({
    paths,
    platform: options.platform ?? "linux",
    worker: (options.worker ?? worker) as never,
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
    await new Promise((resolve) => setTimeout(resolve, 60));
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
