/**
 * The `/gentle:tts` command: on-demand reading, playback control, voice choice.
 *
 * Nothing here speaks on its own. Every entry point is the user's explicit
 * invocation, which keeps the extension out of the way of the session.
 */
import type { TtsPaths } from "./home.ts";
import { TtsController } from "./controller.ts";
import type { ExtensionCommandContext } from "./pi-types.ts";
import { ensureReady, isRuntimeInstalled, isVoiceInstalled, PIPER_VERSION } from "./install.ts";
import { lastAssistantText } from "./last-response.ts";
import { readSettings, writeSettings, type TtsSettings } from "./settings.ts";
import { VOICE_CATALOG, defaultVoiceFor, findVoice, type VoiceEntry } from "./voice-catalog.ts";

export const TTS_COMMAND_NAME = "gentle:tts";
export const TTS_STATUS_KEY = "gentle-shell-tts";

const MENU_ENTRIES = {
  speak: "Speak the last answer",
  pause: "Pause or resume playback",
  stop: "Stop playback",
  voice: "Choose voice",
  install: "Install or update voices",
  status: "Show status",
} as const;

const SYSTEM_VOICE_CHOICE = "System voice (no download)";

export type TtsCommandDeps = {
  paths: TtsPaths;
  controller: TtsController;
  env?: NodeJS.ProcessEnv;
};

function usage(): string {
  return [
    "Usage: /gentle:tts [speak|pause|resume|stop|voice|install|status|help]",
    "  speak   read the last assistant answer aloud (alias: read)",
    "  pause   pause the current playback",
    "  resume  resume the paused playback",
    "  stop    stop the current playback",
    "  voice   choose the voice used for each language",
    "  install download the offline runtime and the configured voices",
    "  status  show backend, voice, install state and audio output",
    "  help    show this help",
  ].join("\n");
}

export type VoiceInstallResult = {
  voiceId: string;
  downloaded: boolean;
};

/**
 * Every voice `install` has to fetch.
 *
 * A configured voice is reachable only when its own language is installed, so
 * one target is derived per configured language instead of the fallback alone:
 * choosing English while the language is `auto` used to download Spanish. With
 * `auto` the reader may pick any catalog language, so every one of them is a
 * target: anything less leaves the selected voice missing for ever.
 */
export function installTargets(settings: TtsSettings): VoiceEntry[] {
  const languages = new Set(Object.keys(settings.voices));
  if (settings.language === "auto") {
    for (const voice of VOICE_CATALOG) languages.add(voice.language);
  } else {
    languages.add(settings.language);
  }

  const targets: VoiceEntry[] = [];
  for (const language of [...languages].sort()) {
    const voice = defaultVoiceFor(language, settings.voices);
    if (voice !== null && !targets.some((target) => target.id === voice.id)) targets.push(voice);
  }
  return targets;
}

/** One line naming the runtime and every voice the run downloaded or found. */
export function installReport(runtimeInstalled: boolean, results: readonly VoiceInstallResult[]): string {
  const voices = results.map(
    (result) => `${result.voiceId}: ${result.downloaded ? "downloaded" : "already present"}`,
  );
  const runtime = runtimeInstalled ? "runtime already present" : "runtime installed";
  return `Ready (${runtime}). Voices: ${voices.join(", ")}.`;
}

export function createTtsCommand(deps: TtsCommandDeps) {
  const env = deps.env ?? process.env;

  async function speakLast(ctx: ExtensionCommandContext, settings: TtsSettings): Promise<void> {
    const text = lastAssistantText(ctx.sessionManager.getBranch());
    if (text === null) {
      ctx.ui.notify("No assistant answer in this session yet.", "info");
      return;
    }

    ctx.ui.setStatus(TTS_STATUS_KEY, "Preparing speech…");
    try {
      const outcome = await deps.controller.speak(text, settings);
      ctx.ui.notify(outcome.message, outcome.ok ? "info" : "warning");
    } finally {
      ctx.ui.setStatus(TTS_STATUS_KEY, undefined);
    }
  }

  async function chooseVoice(ctx: ExtensionCommandContext, settings: TtsSettings): Promise<void> {
    const languages = [...new Set(VOICE_CATALOG.map((entry) => entry.language))].sort();
    const languageChoice = await ctx.ui.select("Language to configure:", languages);
    if (languageChoice === undefined) return;

    const voices = VOICE_CATALOG.filter((entry) => entry.language === languageChoice);
    const current = defaultVoiceFor(languageChoice, settings.voices);
    const labels = voices.map((entry) => `${entry.label} — ${entry.id}${entry.id === current?.id ? " (current)" : ""}`);
    const chosen = await ctx.ui.select(`Voice for "${languageChoice}":`, [...labels, SYSTEM_VOICE_CHOICE]);
    if (chosen === undefined) return;

    if (chosen === SYSTEM_VOICE_CHOICE) {
      writeSettings(deps.paths.settings, { ...settings, backend: "system" });
      ctx.ui.notify("Using the system voice for every language.", "info");
      return;
    }

    const index = labels.indexOf(chosen);
    const voice = voices[index];
    if (voice === undefined) return;

    writeSettings(deps.paths.settings, {
      ...settings,
      backend: "piper",
      voices: { ...settings.voices, [languageChoice]: voice.id },
    });
    ctx.ui.notify(`Voice for "${languageChoice}" set to ${voice.id}.`, "info");
  }

  async function installVoices(ctx: ExtensionCommandContext, settings: TtsSettings): Promise<void> {
    const targets = installTargets(settings);
    if (targets.length === 0) {
      const language = settings.language === "auto" ? settings.fallbackLanguage : settings.language;
      ctx.ui.notify(`No pinned offline voice for language "${language}".`, "warning");
      return;
    }

    const totalMb = Math.round(targets.reduce((total, voice) => total + voice.modelBytes, 0) / 1_000_000);
    const confirmed = await ctx.ui.confirm(
      "Install offline speech",
      [
        `Voices: ${targets.map((voice) => `${voice.id} (${voice.label})`).join(", ")}`,
        `Model size: ${totalMb} MB`,
        `Python package: piper-tts ${PIPER_VERSION} (about 50 MB, in a private virtual environment)`,
        "",
        "Nothing is installed system-wide, and the download can be cancelled with Esc.",
      ].join("\n"),
    );
    if (!confirmed) return;

    const progress = (message: string): void => {
      ctx.ui.setStatus(TTS_STATUS_KEY, message.length > 80 ? `${message.slice(0, 77)}…` : message);
    };

    try {
      const results: VoiceInstallResult[] = [];
      let runtimeInstalled = true;
      for (const voice of targets) {
        const result = await ensureReady({ paths: deps.paths, progress, env }, voice);
        if (results.length === 0) runtimeInstalled = result.runtimeInstalled;
        results.push({ voiceId: voice.id, downloaded: result.voiceInstalledNow });
      }
      ctx.ui.notify(installReport(runtimeInstalled, results), "info");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(`Install failed: ${message}`, "error");
    } finally {
      ctx.ui.setStatus(TTS_STATUS_KEY, undefined);
    }
  }

  async function showStatus(ctx: ExtensionCommandContext, settings: TtsSettings): Promise<void> {
    const text = lastAssistantText(ctx.sessionManager.getBranch()) ?? "";
    const readiness = await deps.controller.readiness(settings, text);
    const lines = [
      `Backend: ${settings.backend}`,
      `Language: ${settings.language === "auto" ? `auto (detected: ${readiness.language || "unknown"})` : settings.language}`,
      `Voice: ${readiness.voice?.id ?? "none for this language"}`,
      `Runtime installed: ${readiness.runtime ? "yes" : "no"}`,
      `Voice installed: ${readiness.voiceInstalled ? "yes" : "no"}`,
      `Audio player: ${readiness.plan?.player.command ?? "none found"}`,
      `Playback: ${deps.controller.state}`,
      `Data directory: ${deps.paths.home}`,
    ];
    if (readiness.plan?.note !== undefined) lines.push(`Note: ${readiness.plan.note}`);

    ctx.ui.notify(lines.join("\n"), "info");
  }

  async function openMenu(ctx: ExtensionCommandContext, settings: TtsSettings): Promise<void> {
    const choice = await ctx.ui.select(
      "Read answers aloud (on demand):",
      Object.values(MENU_ENTRIES),
    );
    if (choice === undefined) return;

    switch (choice) {
      case MENU_ENTRIES.speak:
        await speakLast(ctx, settings);
        return;
      case MENU_ENTRIES.pause: {
        const result = deps.controller.togglePause();
        ctx.ui.notify(result.message, result.ok ? "info" : "info");
        return;
      }
      case MENU_ENTRIES.stop: {
        const result = deps.controller.stop();
        ctx.ui.notify(result.message, "info");
        return;
      }
      case MENU_ENTRIES.voice:
        await chooseVoice(ctx, settings);
        return;
      case MENU_ENTRIES.install:
        await installVoices(ctx, settings);
        return;
      case MENU_ENTRIES.status:
        await showStatus(ctx, settings);
        return;
      default:
        return;
    }
  }

  return async function handler(args: string, ctx: ExtensionCommandContext): Promise<void> {
    const settings = readSettings(deps.paths.settings);
    const command = args.trim().toLowerCase();

    const subcommand = command.split(/\s+/)[0];

    if (ctx.hasUI !== true) {
      // The menu, the voice picker and the install confirmation need a dialog;
      // everything else works from a headless or scripted caller.
      if (command === "" || subcommand === "voice" || subcommand === "install") {
        ctx.ui.notify(`${usage()}\n\n"voice" and "install" need an interactive terminal.`, "warning");
        return;
      }
    }

    switch (subcommand) {
      case "":
        await openMenu(ctx, settings);
        return;
      case "speak":
      case "read":
        await speakLast(ctx, settings);
        return;
      case "pause": {
        const result = deps.controller.pause();
        ctx.ui.notify(result.message, "info");
        return;
      }
      case "resume": {
        const result = deps.controller.resume();
        ctx.ui.notify(result.message, "info");
        return;
      }
      case "stop": {
        const result = deps.controller.stop();
        ctx.ui.notify(result.message, "info");
        return;
      }
      case "voice":
        await chooseVoice(ctx, settings);
        return;
      case "install":
        await installVoices(ctx, settings);
        return;
      case "status":
        await showStatus(ctx, settings);
        return;
      case "help":
        ctx.ui.notify(usage(), "info");
        return;
      default:
        ctx.ui.notify(`${usage()}`, "warning");
        return;
    }
  };
}

/** Small helper used by the extension entry and by tests. */
export function installedVoiceIds(paths: TtsPaths): string[] {
  return VOICE_CATALOG.filter((voice) => isVoiceInstalled(paths, voice)).map((voice) => voice.id);
}

export { findVoice, isRuntimeInstalled };
