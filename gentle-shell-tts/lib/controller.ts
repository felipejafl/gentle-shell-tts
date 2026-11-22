/**
 * Orchestration: text in, audio out.
 *
 * The controller owns the long-lived Piper worker and the playback state, and it
 * keeps the two independent: synthesis runs ahead of playback into sentence WAV
 * files, playback consumes them in order, and stop cancels both.
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { resolveAudioPlan, type AudioPlan } from "./audio.ts";
import type { TtsPaths } from "./home.ts";
import { voiceModelPath } from "./home.ts";
import { isRuntimeInstalled, isVoiceInstalled, type RunFn, runCommand } from "./install.ts";
import { resolveLanguage } from "./language.ts";
import { SpeechPlayer, type ChildHandle, type PlayerState, type Track } from "./player.ts";
import { splitSentences, toSpeakable } from "./sanitize.ts";
import type { TtsSettings } from "./settings.ts";
import { defaultVoiceFor, findVoice, type VoiceEntry } from "./voice-catalog.ts";
import { PiperWorker } from "./worker.ts";

export type SpeakOutcome = {
  ok: boolean;
  message: string;
  sentences: number;
  language: string;
  voice: string;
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
  onState?: (state: PlayerState) => void;
  debug?: (message: string) => void;
};

const STATUS_KEY = "gentle-shell-tts";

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

export function systemPlayerPlan(language: string, platform: NodeJS.Platform): AudioPlan | null {
  if (platform === "darwin") {
    return {
      player: {
        command: "say",
        args: [],
        signalControl: true,
        textDelivery: { kind: "file", flag: "-f" },
      },
      env: { ...process.env },
    };
  }
  if (platform === "linux") {
    return {
      player: {
        command: "spd-say",
        args: ["-w", "-l", language, "-e"],
        signalControl: false,
        textDelivery: { kind: "stdin" },
      },
      env: { ...process.env },
      note: "system voice: pause is unavailable, only stop",
    };
  }
  return null;
}

export class TtsController {
  private readonly deps: ControllerDeps;
  private worker: PiperWorker | null = null;
  private player: SpeechPlayer | null = null;
  private playerKey: string | null = null;
  private speaking = false;
  private synthesizing = false;
  /** Set by `stop()` so a speak still probing its runtime never starts playing. */
  private stopRequested = false;
  /** Cancel already sent to the worker, awaited before its files are removed. */
  private pendingCancel: Promise<void> | null = null;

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

  private ensureWorker(): PiperWorker {
    if (this.worker === null) {
      this.worker = this.deps.worker ?? new PiperWorker({
        scriptPath: this.deps.paths.workerScript,
        pythonPath: this.deps.paths.venvPython,
        env: this.env,
        debug: this.deps.debug,
      });
    }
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
  planVoice(text: string, settings: TtsSettings): { language: string; voice: VoiceEntry | null } {
    const language = resolveLanguage(text, settings);
    return { language, voice: defaultVoiceFor(language, settings.voices) };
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
        ? systemPlayerPlan(language, this.platform)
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
    if (this.speaking) {
      return {
        ok: false,
        message: "Already reading; stop it first.",
        sentences: 0,
        language: "",
        voice: "",
      };
    }

    this.speaking = true;
    this.stopRequested = false;
    try {
      return await this.runSpeak(rawText, settings);
    } finally {
      this.speaking = false;
      this.stopRequested = false;
    }
  }

  private async runSpeak(rawText: string, settings: TtsSettings): Promise<SpeakOutcome> {
    const spoken = toSpeakable(rawText, {
      maxChars: settings.maxChars,
      skipCodeBlocks: settings.skipCodeBlocks,
    });

    if (spoken.trim().length === 0) {
      return { ok: false, message: "Nothing to read in the last answer.", sentences: 0, language: "", voice: "" };
    }

    const { language, voice } = this.planVoice(spoken, settings);

    if (settings.backend === "system") {
      return this.speakWithSystemVoice(spoken, language);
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
    // `stop()` may have answered while the probe was in flight; the run is still
    // pending, so it must end instead of starting playback.
    if (this.stopRequested) return this.stoppedOutcome(language, voice.id);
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

    const player = this.ensurePlayer(plan);
    this.synthesizing = true;

    const outDir = mkdtempSync(join(tmpdir(), "gentle-tts-"));
    const worker = this.ensureWorker();
    const voicePath = voiceModelPath(this.deps.paths.voices, voice.id);

    // The configured chunk size decides the requests: the worker started from
    // zero on every request, so a shared directory would overwrite a sentence
    // that is still queued or playing. One directory per piece instead.
    const pieceDir = (index: number): string => {
      const directory = join(outDir, `p${index}`);
      mkdirSync(directory, { recursive: true });
      return directory;
    };

    const tracks = async function* (): AsyncGenerator<Track> {
      const buffered: string[] = [];
      let firstSoundSent = false;

      for (const [index, piece] of pieces.entries()) {
        for await (const sentence of worker.synthesize({
          text: piece,
          voiceId: voice.id,
          voicePath,
          outDir: pieceDir(index),
          lengthScale: settings.lengthScale,
        })) {
          if (!firstSoundSent && buffered.length + 1 < settings.lookahead) {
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
        const path = buffered.shift();
        if (path !== undefined) yield { kind: "wav-file", path };
      }
    };

    try {
      const result = await player.play(tracks(), settings.lookahead);

      if (result.error !== undefined) {
        return { ok: false, message: `Playback failed: ${result.error}`, sentences: pieces.length, language, voice: voice.id };
      }
      if (result.stopped) {
        return { ok: true, message: "Stopped.", sentences: result.played, language, voice: voice.id };
      }
      return {
        ok: true,
        message: `Read ${result.played} sentence(s) with ${voice.id}${plan.note !== undefined ? ` (${plan.note})` : ""}.`,
        sentences: result.played,
        language,
        voice: voice.id,
      };
    } finally {
      this.synthesizing = false;
      // The Python worker may still be writing this sentence: wait for it to
      // acknowledge the cancel (bounded) before removing its output directory.
      await this.awaitWorkerIdle();
      rmSync(outDir, { recursive: true, force: true });
    }
  }

  /** Send a cancel now, without making the caller wait for the worker. */
  private requestWorkerCancel(): Promise<void> {
    const worker = this.worker;
    if (worker === null) return Promise.resolve();
    const pending = worker.cancel();
    this.pendingCancel = pending;
    return pending;
  }

  /** Let the worker settle before its temp files are removed. */
  private async awaitWorkerIdle(): Promise<void> {
    const pending = this.pendingCancel ?? this.worker?.cancel() ?? null;
    this.pendingCancel = null;
    if (pending !== null) await pending;
  }

  /** Fallback: the operating system voice, one process for the whole text. */
  private async speakWithSystemVoice(spoken: string, language: string): Promise<SpeakOutcome> {
    const plan = systemPlayerPlan(language, this.platform);
    if (plan === null) {
      return { ok: false, message: `No system voice backend for platform ${this.platform}.`, sentences: 0, language, voice: "system" };
    }
    if (this.stopRequested) return this.stoppedOutcome(language, "system");

    const player = this.ensurePlayer(plan);
    const single = (async function* (): AsyncGenerator<Track> {
      yield { kind: "text", text: spoken };
    })();

    const result = await player.play(single);
    if (result.error !== undefined) {
      return { ok: false, message: `Playback failed: ${result.error}`, sentences: 0, language, voice: "system" };
    }
    if (result.stopped) return { ok: true, message: "Stopped.", sentences: 0, language, voice: "system" };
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

  private stoppedOutcome(language: string, voice: string): SpeakOutcome {
    return { ok: true, message: "Stopped.", sentences: 0, language, voice };
  }

  stop(): { ok: boolean; message: string } {
    const player = this.player;
    // A speak still probing the runtime has no player yet, but it is a run in
    // flight: stop must cancel it before it reaches the speaker.
    const active =
      this.speaking || this.synthesizing || (player !== null && player.getState() !== "idle");
    if (!active) return { ok: false, message: "Nothing is being read." };

    this.stopRequested = true;
    player?.stop();
    void this.requestWorkerCancel();
    return { ok: true, message: "Stopped." };
  }

  get busy(): boolean {
    return this.speaking || this.synthesizing || this.state !== "idle";
  }

  /** Release every child process; safe to call more than once. */
  dispose(): void {
    this.player?.stop();
    this.worker?.dispose();
    this.speaking = false;
    this.synthesizing = false;
    this.stopRequested = false;
    this.pendingCancel = null;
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
