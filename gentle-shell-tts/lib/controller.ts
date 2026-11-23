/**
 * Orchestration: text in, audio out.
 *
 * The controller owns the long-lived Piper worker and the playback state, and it
 * keeps the two independent: synthesis runs ahead of playback into sentence WAV
 * files, playback consumes them in order.
 *
 * One speak is one run, and the run holds the only cancellation the run obeys:
 * `stop()` and `dispose()` cancel the run in flight, every loop in the run asks
 * that signal before doing more work, and the run's temporary directory is not
 * removed until the worker acknowledged the cancel of the request it started.
 * The run does not own its source by hand: the player closes the iterable on
 * every exit path, so the producing generator releases its worker request
 * exactly once. `dispose()` is terminal — a disposed controller creates no
 * player, no worker and no run, and a speak still in flight ends instead of
 * reviving them.
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { resolveAudioPlan, trustedPlaybackEnv, type AudioPlan } from "./audio.ts";
import type { TtsPaths } from "./home.ts";
import { voiceModelPath } from "./home.ts";
import { isRuntimeInstalled, isVoiceInstalled, type RunFn, runCommand } from "./install.ts";
import { resolveLanguage } from "./language.ts";
import { SpeechPlayer, type ChildHandle, type PlayerState, type Track } from "./player.ts";
import { splitSentences, toSpeakable } from "./sanitize.ts";
import type { TtsSettings } from "./settings.ts";
import { statReal, type StatFn } from "./trust.ts";
import { defaultVoiceFor, bestCatalogVoice, findVoice, type VoiceEntry } from "./voice-catalog.ts";
import { PiperWorker } from "./worker.ts";

export type SpeakOutcome = {
  ok: boolean;
  message: string;
  sentences: number;
  language: string;
  voice: string;
};

/** The voice a text would be read with, and why a detected language was replaced. */
export type VoicePlan = {
  language: string;
  voice: VoiceEntry | null;
  note?: string;
};

export type ControllerDeps = {
  paths: TtsPaths;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  run?: RunFn;
  /** Injected in tests so nothing is spawned and no audio plays. */
  spawnPlayback?: (
    command: string,
    args: string[],
    env: NodeJS.ProcessEnv,
    feedStdin: boolean,
  ) => ChildHandle;
  /** Overrides used by tests to skip real filesystem and PATH probing. */
  runtimeInstalled?: (paths: TtsPaths) => Promise<boolean>;
  voiceInstalled?: (paths: TtsPaths, voice: VoiceEntry) => boolean;
  resolvePlan?: (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => AudioPlan | null;
  worker?: PiperWorker;
  /** Injected in tests so a run whose worker cannot be built can be exercised. */
  createWorker?: () => PiperWorker;
  /** Root of a run's temporary directory; overridden by tests. */
  tempDir?: () => string;
  onState?: (state: PlayerState) => void;
  debug?: (message: string) => void;
};

const STATUS_KEY = "gentle-shell-tts";

/** Message of every outcome a disposed controller answers with. */
const CLOSED_MESSAGE = "The session is closed; start a new session to read answers aloud.";

/** What a run needs to synthesize and play, captured once its setup succeeded. */
type RunAudio = {
  worker: PiperWorker;
  pieces: string[];
  voice: VoiceEntry;
  voicePath: string;
  outDir: string;
  settings: TtsSettings;
};

/**
 * One speak in flight: the cancellation the whole run obeys, plus the cancel it
 * sent to the worker, so the caller can wait for the worker to settle before the
 * files it may still be writing are removed.
 */
export class SpeakRun {
  private cancelled = false;
  private pendingCancel: Promise<void> | null = null;

  /** False once `stop()` or `dispose()` cancelled this run. */
  get active(): boolean {
    return !this.cancelled;
  }

  cancel(): void {
    this.cancelled = true;
  }

  /** Remember a cancel sent to the worker, without waiting for it. */
  trackCancel(pending: Promise<void> | void): void {
    this.pendingCancel = Promise.resolve(pending);
  }

  /** The cancel already requested, taken so only one cleanup waits on it. */
  takeCancel(): Promise<void> | null {
    const pending = this.pendingCancel;
    this.pendingCancel = null;
    return pending;
  }
}

/** Identity of a plan: player argv, text delivery plus the environment it needs. */
function playerKey(plan: AudioPlan): string {
  const env = ["XDG_RUNTIME_DIR", "PULSE_SERVER"].map((name) => `${name}=${plan.env[name] ?? ""}`);
  return JSON.stringify([
    plan.player.command,
    plan.player.args,
    plan.player.signalControl,
    plan.player.textDelivery ?? null,
    env,
  ]);
}

/**
 * The plan the OS voice runs with. It obeys the same trust rule as the neural
 * one: an `XDG_RUNTIME_DIR` that failed the check is dropped, with the note that
 * says why, so a planted runtime socket can never receive the spoken answer.
 */
export function systemPlayerPlan(
  language: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv = process.env,
  stat: StatFn = statReal,
): AudioPlan | null {
  if (platform === "darwin") {
    return {
      player: {
        command: "say",
        args: [],
        signalControl: true,
        textDelivery: { kind: "file", flag: "-f" },
      },
      env: { ...env },
    };
  }
  if (platform === "linux") {
    const playback = trustedPlaybackEnv(env, platform, stat);
    const notes = ["system voice: pause is unavailable, only stop", playback.note].filter(
      (note): note is string => note !== undefined,
    );
    return {
      player: {
        command: "spd-say",
        args: ["-w", "-l", language, "-e"],
        signalControl: false,
        textDelivery: { kind: "stdin" },
      },
      env: playback.env,
      note: notes.join("; "),
    };
  }
  return null;
}

export class TtsController {
  private readonly deps: ControllerDeps;
  private worker: PiperWorker | null = null;
  private player: SpeechPlayer | null = null;
  private playerKey: string | null = null;
  /** The run in flight, or null when the controller is idle. */
  private run: SpeakRun | null = null;
  /** Set by `dispose()` and never cleared: a closed session stays closed. */
  private disposed = false;

  constructor(deps: ControllerDeps) {
    this.deps = deps;
  }

  private get env(): NodeJS.ProcessEnv {
    return this.deps.env ?? process.env;
  }

  private get platform(): NodeJS.Platform {
    return this.deps.platform ?? process.platform;
  }

  get state(): PlayerState {
    return this.player?.getState() ?? "idle";
  }

  private probeRuntime(): Promise<boolean> {
    const probe = this.deps.runtimeInstalled ?? ((paths: TtsPaths) => isRuntimeInstalled(paths, this.deps.run ?? runCommand));
    return probe(this.deps.paths);
  }

  /** Message from a refused runtime probe, e.g. an untrusted interpreter. */
  private runtimeProblem(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    this.deps.debug?.(`runtime check refused: ${message}`);
    return message;
  }

  private resolvePlan(): AudioPlan | null {
    const resolver = this.deps.resolvePlan ?? resolveAudioPlan;
    return resolver(this.env, this.platform);
  }

  /** A disposed controller never creates a process again. */
  private assertUsable(): void {
    if (this.disposed) throw new Error(CLOSED_MESSAGE);
  }

  private ensureWorker(): PiperWorker {
    if (this.worker !== null) return this.worker;
    this.assertUsable();
    this.worker =
      this.deps.worker ??
      this.deps.createWorker?.() ??
      new PiperWorker({
        scriptPath: this.deps.paths.workerScript,
        pythonPath: this.deps.paths.venvPython,
        env: this.env,
        debug: this.deps.debug,
      });
    return this.worker;
  }

  private ensurePlayer(plan: AudioPlan): SpeechPlayer {
    // The command, args and environment are baked into the player: reusing a
    // stale one would send WAV paths to the system voice or text to a WAV player.
    const key = playerKey(plan);
    if (this.player !== null && this.playerKey !== key) {
      this.player.stop();
      this.player = null;
    }
    if (this.player === null) {
      this.assertUsable();
      this.playerKey = key;
      this.player = new SpeechPlayer({
        player: plan.player,
        env: plan.env,
        spawnPlayback:
          this.deps.spawnPlayback ??
          ((command, args, env, feedStdin) =>
            spawn(command, args, {
              env,
              stdio: [feedStdin ? "pipe" : "ignore", "ignore", "ignore"],
            }) as unknown as ChildHandle),
        onState: this.deps.onState,
        debug: this.deps.debug,
      });
    }
    return this.player;
  }

  /** Resolve the voice that would read this text, without installing anything. */
  planVoice(text: string, settings: TtsSettings): VoicePlan {
    const language = resolveLanguage(text, settings);
    const voice = defaultVoiceFor(language, settings.voices);
    // A pinned language and the system voice are never replaced: both can read
    // any language, and only the catalog decides what the neural one can.
    if (voice !== null || settings.language !== "auto" || settings.backend === "system") {
      return { language, voice };
    }

    // Detection can name a language the catalog cannot read (pt, fr, de, it).
    // Asking to install a voice that does not exist never produces audio, so
    // read with a language that has one and say so instead.
    const fallback = defaultVoiceFor(settings.fallbackLanguage, settings.voices) ?? bestCatalogVoice();
    if (fallback === null) return { language, voice };
    return {
      language: fallback.language,
      voice: fallback,
      note: `no ${language} voice in the catalog, read in ${fallback.language}`,
    };
  }

  /** Readiness report used by the status command and before speaking. */
  async readiness(settings: TtsSettings, text: string): Promise<{
    runtime: boolean;
    voiceInstalled: boolean;
    voice: VoiceEntry | null;
    language: string;
    plan: AudioPlan | null;
  }> {
    const { language, voice } = this.planVoice(text, settings);
    let runtime = false;
    try {
      runtime = await this.probeRuntime();
    } catch (error) {
      // A refused runtime is a report, not a crash: the status line says no.
      this.runtimeProblem(error);
    }
    const voiceInstalled =
      voice === null ? false : (this.deps.voiceInstalled ?? isVoiceInstalled)(this.deps.paths, voice);
    // Report the plan the selected backend really uses, not the neural default.
    const plan =
      settings.backend === "system"
        ? systemPlayerPlan(language, this.platform, this.env)
        : this.resolvePlan();

    return { runtime, voiceInstalled, voice, language, plan };
  }

  /**
   * Speak text: sanitize, chunk, synthesize ahead, play in order.
   *
   * Playback only starts once `lookahead` sentences exist, so a slower-than-
   * realtime synthesizer still plays without underruns. Only one speak runs at
   * a time: a second call while audio is in flight is refused, because both
   * would share one player and interleave their files.
   */
  async speak(rawText: string, settings: TtsSettings): Promise<SpeakOutcome> {
    // A closed session is not revived: this speak would have to create the
    // player and the worker that `dispose()` released.
    if (this.disposed) return this.closedOutcome("", "");
    if (this.run !== null) {
      return {
        ok: false,
        message: "Already reading; stop it first.",
        sentences: 0,
        language: "",
        voice: "",
      };
    }

    const run = new SpeakRun();
    this.run = run;
    try {
      return await this.runSpeak(run, rawText, settings);
    } finally {
      // `dispose()` already forgot the run; otherwise this speak frees itself.
      if (this.run === run) this.run = null;
    }
  }

  private get tempRoot(): string {
    const { tempDir } = this.deps;
    return tempDir === undefined ? tmpdir() : tempDir();
  }

  private async runSpeak(run: SpeakRun, rawText: string, settings: TtsSettings): Promise<SpeakOutcome> {
    const spoken = toSpeakable(rawText, {
      maxChars: settings.maxChars,
      skipCodeBlocks: settings.skipCodeBlocks,
    });

    if (spoken.trim().length === 0) {
      return { ok: false, message: "Nothing to read in the last answer.", sentences: 0, language: "", voice: "" };
    }

    const { language, voice, note: voiceNote } = this.planVoice(spoken, settings);

    if (settings.backend === "system") {
      return this.speakWithSystemVoice(run, spoken, language);
    }

    if (voice === null) {
      return {
        ok: false,
        message: `No offline voice for language "${language}". Choose the system voice backend or install one.`,
        sentences: 0,
        language,
        voice: "",
      };
    }

    let runtime: boolean;
    try {
      runtime = await this.probeRuntime();
    } catch (error) {
      // An untrusted interpreter is refused before it runs: report why instead
      // of pretending the voice is missing.
      return {
        ok: false,
        message: this.runtimeProblem(error),
        sentences: 0,
        language,
        voice: voice.id,
      };
    }
    // The probe took time: the run may have been stopped, or its session may
    // have closed, and then nothing more may start.
    const blocked = this.blockedOutcome(run, language, voice.id);
    if (blocked !== null) return blocked;

    const voiceReady = (this.deps.voiceInstalled ?? isVoiceInstalled)(this.deps.paths, voice);
    if (!runtime || !voiceReady) {
      return {
        ok: false,
        message: `Voice "${voice.id}" is not installed. Run /gentle:tts install.`,
        sentences: 0,
        language,
        voice: voice.id,
      };
    }

    const plan = this.resolvePlan();
    if (plan === null) {
      return {
        ok: false,
        message: "No audio player found. Install one of: pw-play, paplay, aplay (Linux) or use macOS afplay.",
        sentences: 0,
        language,
        voice: voice.id,
      };
    }

    const pieces = splitSentences(spoken, settings.chunkChars);
    if (pieces.length === 0) {
      return { ok: false, message: "Nothing to read in the last answer.", sentences: 0, language, voice: voice.id };
    }

    // Setup: the worker, the player and this run's own directory. A failure is
    // reported instead of thrown and leaves the controller idle, so the next
    // speak starts from the same clean state as the first one.
    let player: SpeechPlayer;
    let audio: RunAudio;
    try {
      this.assertUsable();
      const worker = this.ensureWorker();
      player = this.ensurePlayer(plan);
      audio = {
        worker,
        pieces,
        voice,
        voicePath: voiceModelPath(this.deps.paths.voices, voice.id),
        outDir: mkdtempSync(join(this.tempRoot, "gentle-tts-")),
        settings,
      };
    } catch (error) {
      return this.setupFailedOutcome(run, error, language, voice.id);
    }

    try {
      const result = await player.play(this.tracks(run, audio), settings.lookahead);

      // A stop that lands while the worker's cancel times out carries both
      // flags: the user asked to stop, so that is what is reported. A disposed
      // session keeps reporting what ended the run, as it did before.
      if (result.stopped && !this.disposed) {
        return this.stoppedOutcome(language, voice.id, result.played);
      }
      if (result.error !== undefined) {
        return {
          ok: false,
          message: `Playback failed: ${result.error}`,
          sentences: pieces.length,
          language,
          voice: voice.id,
        };
      }
      if (this.disposed) return this.closedOutcome(language, voice.id);
      const notes = [voiceNote, plan.note].filter((note): note is string => note !== undefined);
      return {
        ok: true,
        message: `Read ${result.played} sentence(s) with ${voice.id}${notes.length > 0 ? ` (${notes.join("; ")})` : ""}.`,
        sentences: result.played,
        language,
        voice: voice.id,
      };
    } finally {
      // The worker may still be writing this run's last sentence: wait for the
      // cancel it was sent (bounded by the worker) before its directory goes.
      await this.settleRun(run, audio.worker);
      rmSync(audio.outDir, { recursive: true, force: true });
    }
  }

  /**
   * The run's source: synthesize piece by piece, hold the first `lookahead`
   * sentences so playback starts with a buffer, then yield them in order.
   *
   * Every loop asks the run first, and the player closes this generator on every
   * exit path, so a cancelled run never asks the worker for another piece.
   */
  private async *tracks(run: SpeakRun, audio: RunAudio): AsyncGenerator<Track> {
    const buffered: string[] = [];
    let firstSoundSent = false;

    for (const [index, piece] of audio.pieces.entries()) {
      if (!run.active) return;
      const outDir = this.pieceDir(audio.outDir, index);
      for await (const sentence of audio.worker.synthesize({
        text: piece,
        voiceId: audio.voice.id,
        voicePath: audio.voicePath,
        outDir,
        lengthScale: audio.settings.lengthScale,
      })) {
        if (!run.active) return;
        if (!firstSoundSent && buffered.length + 1 < audio.settings.lookahead) {
          buffered.push(sentence.path);
          continue;
        }
        firstSoundSent = true;
        while (buffered.length > 0) {
          const path = buffered.shift();
          if (path !== undefined) yield { kind: "wav-file", path };
        }
        yield { kind: "wav-file", path: sentence.path };
      }
    }

    while (buffered.length > 0) {
      if (!run.active) return;
      const path = buffered.shift();
      if (path !== undefined) yield { kind: "wav-file", path };
    }
  }

  /** One directory per piece: files of two requests would otherwise collide. */
  private pieceDir(outDir: string, index: number): string {
    const directory = join(outDir, `p${index}`);
    mkdirSync(directory, { recursive: true });
    return directory;
  }

  /** Cancel the run in flight: set its one flag, then act on it once. */
  private cancelRun(run: SpeakRun): void {
    if (!run.active) return;
    run.cancel();
    this.player?.stop();
    const worker = this.worker;
    if (worker !== null) run.trackCancel(worker.cancel());
  }

  /**
   * Let the worker settle before its files are removed: wait for the cancel the
   * run already sent, or send one now when the run ended without a stop. A stop
   * that lands while this waits queues another cancel, so the loop follows it.
   */
  private async settleRun(run: SpeakRun, worker: PiperWorker | null): Promise<void> {
    let pending = run.takeCancel() ?? worker?.cancel() ?? null;
    while (pending !== null) {
      await pending;
      pending = run.takeCancel();
    }
  }

  /** Outcome of a run that must not continue, or null when it may go on. */
  private blockedOutcome(run: SpeakRun, language: string, voice: string): SpeakOutcome | null {
    if (this.disposed) return this.closedOutcome(language, voice);
    if (!run.active) return this.stoppedOutcome(language, voice, 0);
    return null;
  }

  private closedOutcome(language: string, voice: string): SpeakOutcome {
    return { ok: false, message: CLOSED_MESSAGE, sentences: 0, language, voice };
  }

  /** Report a failed setup; nothing was started, so nothing is left behind. */
  private setupFailedOutcome(run: SpeakRun, error: unknown, language: string, voice: string): SpeakOutcome {
    const message = error instanceof Error ? error.message : String(error);
    this.deps.debug?.(`speak setup failed: ${message}`);
    const blocked = this.blockedOutcome(run, language, voice);
    if (blocked !== null) return blocked;
    return { ok: false, message: `Could not start reading: ${message}`, sentences: 0, language, voice };
  }

  /** Fallback: the operating system voice, one process for the whole text. */
  private async speakWithSystemVoice(run: SpeakRun, spoken: string, language: string): Promise<SpeakOutcome> {
    const plan = systemPlayerPlan(language, this.platform, this.env);
    if (plan === null) {
      return { ok: false, message: `No system voice backend for platform ${this.platform}.`, sentences: 0, language, voice: "system" };
    }
    const blocked = this.blockedOutcome(run, language, "system");
    if (blocked !== null) return blocked;

    let player: SpeechPlayer;
    try {
      this.assertUsable();
      player = this.ensurePlayer(plan);
    } catch (error) {
      return this.setupFailedOutcome(run, error, language, "system");
    }

    const single = (async function* (): AsyncGenerator<Track> {
      yield { kind: "text", text: spoken };
    })();

    const result = await player.play(single);
    if (result.error !== undefined) {
      return { ok: false, message: `Playback failed: ${result.error}`, sentences: 0, language, voice: "system" };
    }
    if (this.disposed) return this.closedOutcome(language, "system");
    if (result.stopped) return this.stoppedOutcome(language, "system", result.played);
    return { ok: true, message: `Read with the system voice${plan.note !== undefined ? ` (${plan.note})` : ""}.`, sentences: 1, language, voice: "system" };
  }

  pause(): { ok: boolean; message: string } {
    const player = this.player;
    if (player === null || player.getState() !== "speaking") {
      return { ok: false, message: "Nothing is being read." };
    }
    if (!player.pause()) {
      return { ok: false, message: "This player cannot pause; use stop." };
    }
    return { ok: true, message: "Paused." };
  }

  resume(): { ok: boolean; message: string } {
    const player = this.player;
    if (player === null || player.getState() !== "paused") {
      return { ok: false, message: "Playback is not paused." };
    }
    player.resume();
    return { ok: true, message: "Resumed." };
  }

  togglePause(): { ok: boolean; message: string } {
    const state = this.state;
    if (state === "speaking") return this.pause();
    if (state === "paused") return this.resume();
    return { ok: false, message: "Nothing is being read." };
  }

  private stoppedOutcome(language: string, voice: string, sentences: number): SpeakOutcome {
    return { ok: true, message: "Stopped.", sentences, language, voice };
  }

  stop(): { ok: boolean; message: string } {
    const run = this.run;
    // A speak still probing the runtime has no player yet, but it is a run in
    // flight: stop must cancel it before it reaches the speaker.
    const active = run !== null || (this.player !== null && this.player.getState() !== "idle");
    if (!active) return { ok: false, message: "Nothing is being read." };

    if (run !== null) this.cancelRun(run);
    else this.player?.stop();
    return { ok: true, message: "Stopped." };
  }

  get busy(): boolean {
    return this.run !== null || this.state !== "idle";
  }

  /**
   * Release every child process and close the session for good: a disposed
   * controller creates nothing again, and a speak still in flight is cancelled
   * so it cannot revive the player or the worker it was about to use.
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const run = this.run;
    if (run !== null) this.cancelRun(run);
    this.player?.stop();
    this.worker?.dispose();
    this.run = null;
    this.player = null;
    this.playerKey = null;
    this.worker = null;
  }
}

/** Absolute path of the bundled worker script, resolved from this module. */
export function bundledWorkerScript(moduleUrl: string): string {
  return fileURLToPath(new URL("../scripts/tts-worker.py", moduleUrl));
}

export { findVoice };
