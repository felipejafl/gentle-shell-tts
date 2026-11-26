/**
 * Local filesystem layout for gentle-shell-tts.
 *
 * Everything the extension owns lives under one directory so that an isolated
 * trial (`GENTLE_TTS_HOME=/tmp/tts-trial ...`) never touches the user's real
 * configuration. Nothing here is read or created at import time.
 */
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** Overrides the whole TTS home. Also used by the isolated trial instance. */
export const TTS_HOME_ENV = "GENTLE_TTS_HOME";

export type TtsPaths = {
  home: string;
  settings: string;
  installMarker: string;
  venvPython: string;
  venvPip: string;
  voices: string;
  workerScript: string;
};

/**
 * Resolve the TTS home without touching the filesystem.
 *
 * Order: `GENTLE_TTS_HOME` → `<gentle-pi config home>/tts`. The gentle-pi config
 * home itself follows the harness (`GENTLE_PI_CONFIG_HOME`, then
 * `PI_CODING_AGENT_DIR`, then `~/.pi/gentle-ai`), so a relocated Gentle Shell
 * keeps its TTS data next to its own settings.
 */
export function resolveTtsHome(env: NodeJS.ProcessEnv = process.env): string {
  const override = env[TTS_HOME_ENV];
  if (override !== undefined && override.trim().length > 0) {
    return resolve(override.trim());
  }

  const configHome =
    envPath(env, "GENTLE_PI_CONFIG_HOME") ??
    envPath(env, "PI_CODING_AGENT_DIR") ??
    join(homedir(), ".pi", "gentle-ai");

  return join(resolve(configHome), "tts");
}

/** A path variable's value, or null when it is unset, empty or only spaces. */
function envPath(env: NodeJS.ProcessEnv, name: string): string | null {
  const value = env[name]?.trim() ?? "";
  return value.length > 0 ? value : null;
}

export function ttsPaths(home: string, workerScript: string): TtsPaths {
  const binDir = process.platform === "win32" ? "Scripts" : "bin";
  const python = process.platform === "win32" ? "python.exe" : "python";

  return {
    home,
    settings: join(home, "settings.json"),
    installMarker: join(home, "install.json"),
    venvPython: join(home, "venv", binDir, python),
    venvPip: join(home, "venv", binDir, process.platform === "win32" ? "pip.exe" : "pip"),
    voices: join(home, "voices"),
    workerScript,
  };
}

/** Voice model file name for a catalog id, e.g. `es_MX-claude-high.onnx`. */
export function voiceModelPath(voicesDir: string, voiceId: string): string {
  return join(voicesDir, `${voiceId}.onnx`);
}

/** Voice config file name for a catalog id, e.g. `es_MX-claude-high.onnx.json`. */
export function voiceConfigPath(voicesDir: string, voiceId: string): string {
  return join(voicesDir, `${voiceId}.onnx.json`);
}
