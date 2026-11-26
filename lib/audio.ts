/**
 * Audio output: which external player to use, and the environment it needs.
 *
 * The extension never talks to the sound server itself; it plays WAV files with
 * the platform player. On Linux that player usually needs `XDG_RUNTIME_DIR`,
 * which a sandboxed parent process does not always inherit, so the directory is
 * resolved from the live PipeWire/PulseAudio socket when the variable is missing.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";

import { currentUid, isPrivateDirectory, statReal, type StatFn } from "./trust.ts";

export type { StatFn, StatLike } from "./trust.ts";

/** How a text-only player receives the answer, never as an argv word. */
export type TextDelivery =
  | { kind: "stdin" }
  | { kind: "file"; flag: string };

export type PlayerCommand = {
  /** Executable name, resolved through PATH. */
  command: string;
  /** Arguments before the path handed to the player. */
  args: string[];
  /** True when pause/resume can be implemented with POSIX signals. */
  signalControl: boolean;
  /** Set only for players that read text instead of a finished WAV file. */
  textDelivery?: TextDelivery;
};

export type AudioPlan = {
  player: PlayerCommand;
  /** Environment passed to the player and synthesizer children. */
  env: NodeJS.ProcessEnv;
  /** Human-readable note, e.g. that a fallback player was chosen. */
  note?: string;
};

/** The stat function is injected so tests never probe a real filesystem. */
function isSocket(path: string, stat: StatFn): boolean {
  const facts = stat(path);
  return facts !== null && facts.isSocket();
}

/**
 * A runtime directory is usable only when it is a real directory owned by `uid`
 * that no other account can write to. World-writable `/tmp` is not on the list:
 * a local account could plant `pipewire-0` there and capture the playback.
 */
function isTrustedRuntimeDir(path: string, uid: number, stat: StatFn): boolean {
  return isPrivateDirectory(path, uid, stat);
}

/** Best guess for a usable runtime directory on Linux. */
export function resolveRuntimeDir(
  env: NodeJS.ProcessEnv,
  uid: number,
  stat: StatFn = statReal,
): string | null {
  const candidates = [
    env.XDG_RUNTIME_DIR,
    `/run/user/${uid}`,
  ].filter((value): value is string => typeof value === "string" && value.length > 0);

  for (const candidate of candidates) {
    if (!isTrustedRuntimeDir(candidate, uid, stat)) continue;
    if (isSocket(join(candidate, "pipewire-0"), stat) || isSocket(join(candidate, "pulse", "native"), stat)) {
      return candidate;
    }
  }

  return null;
}

const LINUX_PLAYERS: PlayerCommand[] = [
  { command: "pw-play", args: [], signalControl: true },
  { command: "paplay", args: [], signalControl: true },
  { command: "aplay", args: ["-q"], signalControl: true },
  { command: "ffplay", args: ["-nodisp", "-autoexit", "-loglevel", "quiet"], signalControl: true },
];

const MACOS_PLAYERS: PlayerCommand[] = [
  { command: "afplay", args: [], signalControl: true },
  { command: "ffplay", args: ["-nodisp", "-autoexit", "-loglevel", "quiet"], signalControl: true },
];

/** Candidate players in preference order for a platform. */
export function playerCandidates(platform: NodeJS.Platform): PlayerCommand[] {
  if (platform === "darwin") return MACOS_PLAYERS;
  if (platform === "linux") return LINUX_PLAYERS;
  return [];
}

/**
 * Pick the first player present on PATH.
 *
 * `locate` is injected so tests never touch the real filesystem.
 */
export function pickPlayer(
  platform: NodeJS.Platform,
  locate: (command: string) => string | null,
): PlayerCommand | null {
  for (const candidate of playerCandidates(platform)) {
    if (locate(candidate.command) !== null) return candidate;
  }
  return null;
}

/** Resolve PATH lookup through the filesystem, without spawning anything. */
export function locateOnPath(command: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const pathValue = env.PATH ?? "";
  for (const directory of pathValue.split(":")) {
    if (directory.length === 0) continue;
    const candidate = join(directory, command);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * The environment a text-capable player inherits: on Linux, only a runtime
 * directory that passed the trust check survives, and the note says why when it
 * does not. Shared by the neural and the system voice, so neither can hand a
 * planted socket to a player.
 */
export function trustedPlaybackEnv(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  stat: StatFn = statReal,
  uid: number = currentUid(),
): { env: NodeJS.ProcessEnv; note?: string } {
  const nextEnv: NodeJS.ProcessEnv = { ...env };
  if (platform !== "linux") return { env: nextEnv };

  const runtimeDir = resolveRuntimeDir(nextEnv, uid, stat);
  if (runtimeDir === null) {
    // Never hand a directory that failed the trust check to the player: an
    // inherited, attacker-controlled `XDG_RUNTIME_DIR` would let a local
    // account plant the socket. Dropping it makes the player fail loudly.
    const rejected = nextEnv.XDG_RUNTIME_DIR;
    delete nextEnv.XDG_RUNTIME_DIR;
    return {
      env: nextEnv,
      note:
        rejected === undefined
          ? "no PipeWire or PulseAudio socket found"
          : `ignoring XDG_RUNTIME_DIR ${rejected}: not trusted for audio playback; no PipeWire or PulseAudio socket found`,
    };
  }

  const note =
    nextEnv.XDG_RUNTIME_DIR === runtimeDir
      ? undefined
      : `XDG_RUNTIME_DIR set to ${runtimeDir} for audio playback`;
  nextEnv.XDG_RUNTIME_DIR = runtimeDir;

  return note === undefined ? { env: nextEnv } : { env: nextEnv, note };
}

/**
 * Build the playback plan: player, environment and any note worth showing.
 * Returns null when the platform has no supported player.
 */
export function resolveAudioPlan(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  locate: (command: string) => string | null = (command) => locateOnPath(command, env),
  stat: StatFn = statReal,
  uid: number = currentUid(),
): AudioPlan | null {
  const player = pickPlayer(platform, locate);
  if (player === null) return null;

  if (platform !== "linux" && platform !== "darwin") {
    return { player, env: { ...env }, note: `unsupported platform: ${platform}` };
  }

  const playback = trustedPlaybackEnv(env, platform, stat, uid);
  return playback.note === undefined
    ? { player, env: playback.env }
    : { player, env: playback.env, note: playback.note };
}

/** Full argv for playing one WAV file. */
export function playerArgv(player: PlayerCommand, file: string): string[] {
  return [...player.args, file];
}
