/**
 * Isolated end-to-end smoke test (S6).
 *
 * This is the proof that the finished package really works, run in a throwaway
 * instance: a fresh `mkdtemp` directory becomes `GENTLE_TTS_HOME`, the runtime
 * and one voice are installed there, and the real controller drives the real
 * Piper worker and the real audio player. The user's global Gentle Shell config
 * and session are never read or written.
 *
 * Run it with:
 *
 *   cd /path/to/a/gentle-shell-tts/checkout && node --experimental-strip-types scripts/smoke.ts
 *
 * Audio plays through the machine speakers on purpose. Any failed assertion
 * exits non-zero with the reason.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { TtsController } from "../lib/controller.ts";
import { resolveTtsHome, TTS_HOME_ENV, ttsPaths, voiceModelPath } from "../lib/home.ts";
import { installRuntime, installVoice } from "../lib/install.ts";
import type { ChildHandle } from "../lib/player.ts";
import { splitSentences, toSpeakable } from "../lib/sanitize.ts";
import { DEFAULT_SETTINGS, type TtsSettings } from "../lib/settings.ts";
import { findVoice } from "../lib/voice-catalog.ts";
import { PiperWorker } from "../lib/worker.ts";

const SPEECH =
  "Hola, esto es una prueba de la voz. Gentle Shell puede leer su última respuesta en voz alta. " +
  "La reproducción se puede pausar o detener en cualquier momento.";

const CONTROL_SPEECH =
  "Uno. Vamos a probar la pausa y la reanudación. La reproducción debe continuar donde se quedó. " +
  "Después vamos a detenerla del todo. Este es el último trozo de la prueba.";

const VOICE_ID = "es_ES-carlfm-x_low";

type PlayedFile = { path: string; outDir: string; seconds: number };

class SmokeFailure extends Error {}

function check(condition: boolean, message: string): asserts condition {
  if (!condition) throw new SmokeFailure(message);
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((done) => setTimeout(done, milliseconds));
}

async function waitFor(predicate: () => boolean, description: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(20);
  }
  throw new SmokeFailure(`timed out after ${timeoutMs} ms waiting for ${description}`);
}

/** Read a PPM/WAV file's duration from its RIFF header, asserting it is real audio. */
function wavSeconds(path: string): number {
  const bytes = readFileSync(path);
  check(bytes.length > 44, `sentence file ${path} is too small to be a WAV`);
  check(bytes.toString("ascii", 0, 4) === "RIFF", `sentence file ${path} is not a RIFF file`);
  check(bytes.toString("ascii", 8, 12) === "WAVE", `sentence file ${path} is not a WAV file`);

  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const id = bytes.toString("ascii", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    if (id === "data") {
      const byteRate = bytes.readUInt32LE(28);
      check(byteRate > 0, `sentence file ${path} has a zero byte rate`);
      return size / byteRate;
    }
    offset += 8 + size + (size % 2);
  }

  throw new SmokeFailure(`sentence file ${path} has no data chunk`);
}

function seconds(value: number): string {
  return `${value.toFixed(2)} s`;
}

async function main(): Promise<void> {
  const started = performance.now();

  const isolatedHomeDir = mkdtempSync(join(tmpdir(), "gentle-tts-smoke-"));
  const env: NodeJS.ProcessEnv = { ...process.env, [TTS_HOME_ENV]: isolatedHomeDir };
  const isolatedHome = resolveTtsHome(env);

  // The isolated instance must be this temp directory and never the real one.
  check(
    resolve(isolatedHome) === resolve(isolatedHomeDir),
    `${TTS_HOME_ENV} did not resolve to the temp directory (${isolatedHome})`,
  );
  check(isolatedHome.startsWith(tmpdir()), `the isolated home ${isolatedHome} is outside ${tmpdir()}`);
  check(
    isolatedHome !== resolveTtsHome(process.env),
    `the isolated home ${isolatedHome} is the real TTS home`,
  );

  const workerScript = fileURLToPath(new URL("./tts-worker.py", import.meta.url));
  check(existsSync(workerScript), `the bundled worker script is missing: ${workerScript}`);

  const paths = ttsPaths(isolatedHome, workerScript);
  check(paths.workerScript === workerScript, "ttsPaths did not keep the worker script path");

  const voice = findVoice(VOICE_ID);
  check(voice !== null, `voice ${VOICE_ID} is not in the pinned catalog`);

  const settings: TtsSettings = {
    ...DEFAULT_SETTINGS,
    language: "auto",
    voices: { es: voice.id },
    lookahead: 2,
  };

  const progress = (message: string): void => {
    console.log(`[install] ${message}`);
  };

  console.log(`gentle-shell-tts smoke — isolated instance at ${isolatedHome}`);
  console.log(`[install] voice ${voice.id} (${Math.round(voice.modelBytes / 1_000_000)} MB)`);

  const installStarted = performance.now();
  await installRuntime({ paths, env, progress });
  const voiceDownloadedNow = await installVoice({ paths, env, progress }, voice);
  const installMs = Math.round(performance.now() - installStarted);

  check(existsSync(paths.venvPython), `the isolated runtime is missing: ${paths.venvPython}`);
  const modelPath = voiceModelPath(paths.voices, voice.id);
  check(existsSync(modelPath), `the voice model was not installed at ${modelPath}`);
  check(
    statSync(modelPath).size === voice.modelBytes,
    `the voice model has ${statSync(modelPath).size} bytes, expected ${voice.modelBytes}`,
  );
  console.log(`[install] runtime and ${voice.id} ready in ${installMs} ms (voice downloaded: ${voiceDownloadedNow})`);

  // Everything handed to the player is recorded and measured while it still
  // exists, because the controller removes its output directory afterwards.
  const played: PlayedFile[] = [];
  const playersUsed = new Set<string>();

  const recordAndPlay = (command: string, args: string[], childEnv: NodeJS.ProcessEnv): ChildHandle => {
    const file = args[args.length - 1];
    check(file !== undefined, `playback command ${command} started without a file`);
    check(/s\d{4}\.wav$/.test(file), `playback got an unexpected file name: ${file}`);
    const length = wavSeconds(file);
    check(length > 0.05, `sentence file ${file} is empty (${length}s)`);
    played.push({ path: file, outDir: dirname(file), seconds: length });
    playersUsed.add(command);
    return spawn(command, args, { env: childEnv, stdio: "ignore" }) as unknown as ChildHandle;
  };

  const worker = new PiperWorker({ scriptPath: paths.workerScript, pythonPath: paths.venvPython, env });
  const controller = new TtsController({ paths, env, worker, spawnPlayback: recordAndPlay });

  let exitCode = 0;
  let report = "";

  try {
    // ---- 1. A normal answer: synthesize every sentence, play them in order.
    const beforeFirst = played.length;
    const speakStarted = performance.now();
    const outcome = await controller.speak(SPEECH, settings);
    const speakMs = Math.round(performance.now() - speakStarted);
    const firstRun = played.slice(beforeFirst);

    check(outcome.ok, `speaking failed: ${outcome.message}`);
    check(outcome.language === "es", `expected Spanish, detected "${outcome.language}"`);
    check(outcome.voice === voice.id, `expected ${voice.id}, got ${outcome.voice}`);
    check(worker.running, "the piper worker never started");
    check(firstRun.length >= 2, `only ${firstRun.length} sentence WAV file(s) reached the player`);
    check(
      firstRun.length === outcome.sentences,
      `${firstRun.length} WAV files played but ${outcome.sentences} sentence(s) reported`,
    );
    check(
      new Set(firstRun.map((file) => file.path)).size === firstRun.length,
      "the same sentence file was played twice",
    );

    const audioSeconds = firstRun.reduce((total, file) => total + file.seconds, 0);
    check(audioSeconds > 1, `only ${seconds(audioSeconds)} of audio was produced`);
    const expectedSentences = splitSentences(
      toSpeakable(SPEECH, { maxChars: settings.maxChars, skipCodeBlocks: settings.skipCodeBlocks }),
      settings.chunkChars,
    ).length;
    check(
      outcome.sentences === expectedSentences,
      `read ${outcome.sentences} sentence(s), expected ${expectedSentences}`,
    );

    // ---- 2. The playback controls, exercised while audio is really running.
    const beforeControls = played.length;
    const controlRun = controller.speak(CONTROL_SPEECH, settings);
    await waitFor(() => controller.state === "speaking", "playback to start");

    const pauseResult = controller.pause();
    check(
      pauseResult.ok && controller.state === "paused",
      `pause failed: ${pauseResult.message} (state ${controller.state})`,
    );
    await sleep(400);

    const resumeResult = controller.resume();
    check(
      resumeResult.ok && controller.state === "speaking",
      `resume failed: ${resumeResult.message} (state ${controller.state})`,
    );
    await waitFor(
      () => played.length > beforeControls + 1,
      "a second sentence to play after resume",
      30_000,
    );

    const stopResult = controller.stop();
    check(stopResult.ok, `stop failed: ${stopResult.message}`);
    check(controller.state === "idle", `stop left playback in state ${controller.state}`);

    const controlOutcome = await controlRun;
    check(controlOutcome.ok, `the interrupted run failed: ${controlOutcome.message}`);
    check(
      controlOutcome.message === "Stopped.",
      `expected stop to end the run, got "${controlOutcome.message}"`,
    );
    check(controller.busy === false, "the controller is still busy after stop");

    const controlSentences = splitSentences(
      toSpeakable(CONTROL_SPEECH, { maxChars: settings.maxChars, skipCodeBlocks: settings.skipCodeBlocks }),
      settings.chunkChars,
    ).length;
    check(
      controlOutcome.sentences < controlSentences,
      `stop did not end the run early (${controlOutcome.sentences}/${controlSentences} sentences)`,
    );

    // ---- 3. Every temporary output directory is gone.
    for (const file of played) {
      check(!existsSync(file.outDir), `temporary output directory was not removed: ${file.outDir}`);
    }

    const totalMs = Math.round(performance.now() - started);
    report = [
      "",
      "gentle-shell-tts smoke — passed",
      `  install:            ${installMs} ms (runtime + ${voice.id})`,
      `  speak:              ${speakMs} ms, ${outcome.sentences} sentence(s), ${seconds(audioSeconds)} of audio`,
      `  player:             ${[...playersUsed].join(", ")} (real playback, exit 0 for every file)`,
      `  pause:              ${pauseResult.ok ? "ok" : "FAILED"} — ${pauseResult.message}`,
      `  resume:             ${resumeResult.ok ? "ok" : "FAILED"} — ${resumeResult.message}`,
      `  stop:               ${stopResult.ok ? "ok" : "FAILED"} — ${stopResult.message}, run ended early at ${controlOutcome.sentences}/${controlSentences} sentences`,
      `  temporary output:    removed (${new Set(played.map((file) => file.outDir)).size} directory(ies))`,
      `  total:              ${totalMs} ms`,
      `  isolated home:      ${isolatedHome}`,
    ].join("\n");
  } catch (error) {
    exitCode = 1;
    const message = error instanceof Error ? error.message : String(error);
    report = [
      "",
      `gentle-shell-tts smoke — FAILED: ${message}`,
      `  install:            ${installMs} ms`,
      `  isolated home:      ${isolatedHome}`,
    ].join("\n");
  } finally {
    controller.dispose();
  }

  console.log(report);
  if (exitCode !== 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(`gentle-shell-tts smoke — FAILED before setup: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  process.exitCode = 1;
});
