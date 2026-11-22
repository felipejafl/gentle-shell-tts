/**
 * gentle-shell-tts extension entry.
 *
 * The factory registers one command and one shutdown hook. It starts no process,
 * opens no socket and reads no file: the worker and the audio player start on the
 * first speak, and `session_shutdown` releases them.
 */
import type { ExtensionApi } from "../lib/pi-types.ts";
import { createTtsCommand, TTS_COMMAND_NAME } from "../lib/command.ts";
import { bundledWorkerScript, TtsController } from "../lib/controller.ts";
import { resolveTtsHome, ttsPaths } from "../lib/home.ts";

export default function gentleShellTts(pi: ExtensionApi): void {
  const home = resolveTtsHome(process.env);
  const paths = ttsPaths(home, bundledWorkerScript(import.meta.url));
  const controller = new TtsController({ paths });

  const handler = createTtsCommand({ paths, controller });

  pi.registerCommand(TTS_COMMAND_NAME, {
    description: "Read the last answer aloud on demand (offline, pause/resume/stop)",
    handler,
  });

  pi.on?.("session_shutdown", () => {
    controller.dispose();
  });
}
