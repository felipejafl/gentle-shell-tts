/**
 * Settings file (`settings.json`) for gentle-shell-tts.
 *
 * The schema mirrors the gentle-pi voice settings convention: a versioned
 * `schema` field, a tolerant parser that never throws on malformed input, and
 * an atomic write with owner-only permissions.
 */
import { renameSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { mkdirSync } from "node:fs";

export const TTS_SETTINGS_SCHEMA = "gentle-shell-tts.settings/v1";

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

/** Read settings; a missing or malformed file yields the defaults. */
export function readSettings(path: string): TtsSettings {
  try {
    return parseSettings(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

/** Atomic write: a temp file beside the target, then one rename. */
export function writeSettings(path: string, settings: TtsSettings): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp-${process.pid}`;
  try {
    writeFileSync(temporary, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}
