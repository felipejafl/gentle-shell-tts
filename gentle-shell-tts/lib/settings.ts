/**
 * Settings file (`settings.json`) for gentle-shell-tts.
 *
 * The schema mirrors the gentle-pi voice settings convention: a versioned
 * `schema` field, a tolerant parser that never throws on malformed input, and
 * an atomic write with owner-only permissions.
 */
import { closeSync, mkdirSync, openSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { currentUid, isPrivateDirectory, isPrivateFile, statReal, type StatFn } from "./trust.ts";

export const TTS_SETTINGS_SCHEMA = "gentle-shell-tts.settings/v1";

/** Largest settings file accepted; a real one is a few kilobytes. */
export const MAX_SETTINGS_BYTES = 64 * 1024;

export type TtsBackend = "piper" | "system";

export type TtsSettings = {
  schema: string;
  /** `piper`: offline neural voices. `system`: the OS voice (`say`, `spd-say`). */
  backend: TtsBackend;
  /** `auto` detects the language of the text being read. */
  language: string;
  /** Language used when detection is not confident enough. */
  fallbackLanguage: string;
  /** Language → catalog voice id. Empty means "use the catalog default". */
  voices: Record<string, string>;
  /** Piper speed: < 1 faster, > 1 slower. */
  lengthScale: number;
  /** Characters read at most; the rest is dropped without reading it. */
  maxChars: number;
  /** Sentence pieces are not split further than this. */
  chunkChars: number;
  /** Skip fenced code blocks instead of reading them. */
  skipCodeBlocks: boolean;
  /** How many sentence files to synthesize ahead of playback. */
  lookahead: number;
};

export const DEFAULT_SETTINGS: TtsSettings = {
  schema: TTS_SETTINGS_SCHEMA,
  backend: "piper",
  language: "auto",
  fallbackLanguage: "es",
  voices: {},
  lengthScale: 1,
  maxChars: 6000,
  chunkChars: 320,
  skipCodeBlocks: true,
  lookahead: 2,
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function pickNumber(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max
    ? value
    : fallback;
}

function pickString(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : fallback;
}

/** Tolerant parse: any unusable field falls back to its default. */
export function parseSettings(raw: unknown): TtsSettings {
  const record = asRecord(raw);
  if (record === null) return { ...DEFAULT_SETTINGS };

  const backend: TtsBackend = record.backend === "system" ? "system" : "piper";

  const voices: Record<string, string> = {};
  const rawVoices = asRecord(record.voices);
  if (rawVoices !== null) {
    for (const [language, voice] of Object.entries(rawVoices)) {
      if (typeof voice === "string" && voice.trim().length > 0) {
        voices[language] = voice.trim();
      }
    }
  }

  return {
    schema: TTS_SETTINGS_SCHEMA,
    backend,
    language: pickString(record.language, DEFAULT_SETTINGS.language),
    fallbackLanguage: pickString(record.fallbackLanguage, DEFAULT_SETTINGS.fallbackLanguage),
    voices,
    lengthScale: pickNumber(record.lengthScale, DEFAULT_SETTINGS.lengthScale, 0.5, 2),
    maxChars: Math.round(pickNumber(record.maxChars, DEFAULT_SETTINGS.maxChars, 200, 40000)),
    chunkChars: Math.round(pickNumber(record.chunkChars, DEFAULT_SETTINGS.chunkChars, 60, 2000)),
    skipCodeBlocks: record.skipCodeBlocks !== false,
    lookahead: Math.round(pickNumber(record.lookahead, DEFAULT_SETTINGS.lookahead, 1, 4)),
  };
}

/** Injected so a test can read as another account without a real one. */
export type ReadSettingsDeps = {
  stat?: StatFn;
  uid?: number;
};

/** Read at most `MAX_SETTINGS_BYTES`, so a device or a huge file is never consumed. */
function readBounded(path: string): string {
  const buffer = Buffer.alloc(MAX_SETTINGS_BYTES + 1);
  const descriptor = openSync(path, "r");
  try {
    const bytes = readSync(descriptor, buffer, 0, buffer.length, 0);
    if (bytes > MAX_SETTINGS_BYTES) throw new Error(`${path} is larger than ${MAX_SETTINGS_BYTES} bytes`);
    return buffer.toString("utf8", 0, bytes);
  } finally {
    closeSync(descriptor);
  }
}

/**
 * Read settings; a missing, untrusted, oversized or malformed file yields the
 * defaults. The directory must be private before anything is looked at: a
 * shared home would let another account point the path at a file of its own.
 */
export function readSettings(path: string, deps: ReadSettingsDeps = {}): TtsSettings {
  const stat = deps.stat ?? statReal;
  const uid = deps.uid ?? currentUid();
  try {
    if (!isPrivateDirectory(dirname(path), uid, stat) || !isPrivateFile(path, uid, stat)) {
      return { ...DEFAULT_SETTINGS };
    }
    return parseSettings(JSON.parse(readBounded(path)));
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

/** Injected so a test can act as another account without a real one. */
export type WriteSettingsDeps = {
  stat?: StatFn;
  uid?: number;
};

/**
 * Atomic write: a temp file beside the target, then one rename.
 *
 * The directory must be private first: an attacker in a writable TTS home can
 * pre-create the predictable temp path as a symlink and have the write land on
 * an arbitrary file of the user's. Creating it exclusively (`wx`) makes such an
 * entry fail the write instead of being followed.
 */
export function writeSettings(path: string, settings: TtsSettings, deps: WriteSettingsDeps = {}): void {
  const stat = deps.stat ?? statReal;
  const uid = deps.uid ?? currentUid();
  const directory = dirname(path);

  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!isPrivateDirectory(directory, uid, stat)) {
    throw new Error(
      `refusing to write ${path}: ${directory} is not a private directory owned by this user`,
    );
  }

  const temporary = `${path}.tmp-${process.pid}`;
  let created = false;
  try {
    writeFileSync(temporary, `${JSON.stringify(settings, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    created = true;
    renameSync(temporary, path);
  } catch (error) {
    // Only a temp file this call really created is ours to remove: anything
    // already at that path belongs to whoever put it there.
    if (created) rmSync(temporary, { force: true });
    throw error;
  }
}
