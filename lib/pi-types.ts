/**
 * Minimal structural view of the host extension API.
 *
 * The package deliberately does not import host types: it is an external
 * extension, it must load even when the host package cannot be resolved, and
 * every member used here is documented in the Pi extension contract.
 */
import type { SessionEntry } from "./last-response.ts";

export type NotifyKind = "info" | "warning" | "error";

export type UiApi = {
  notify(message: string, kind?: NotifyKind): void;
  select(title: string, options: string[]): Promise<string | undefined>;
  confirm(title: string, message: string): Promise<boolean>;
  setStatus(key: string, text: string | undefined): void;
};

export type SessionManagerLike = {
  getBranch(): SessionEntry[];
};

export type ExtensionCommandContext = {
  /** "tui" in an interactive session, "rpc", "print" or "json" otherwise. */
  mode?: string;
  hasUI?: boolean;
  ui: UiApi;
  sessionManager: SessionManagerLike;
};

export type ExtensionApi = {
  registerCommand(
    name: string,
    options: {
      description?: string;
      handler(args: string, ctx: ExtensionCommandContext): Promise<void> | void;
    },
  ): void;
  on?(event: "session_shutdown", handler: () => Promise<void> | void): void;
};
