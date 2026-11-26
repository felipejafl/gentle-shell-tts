/**
 * Playback state machine: speak, pause, resume, stop.
 *
 * The player never receives a live audio stream. It receives finished WAV files
 * one by one, because a live pipe underruns whenever synthesis is slower than
 * playback and every underrun is audible as a click. Pause and resume are POSIX
 * signals to the running player; stop kills it and abandons the queue.
 *
 * A text-only player (the system voice) never gets the answer in its argv: the
 * process list is public, and a leading `-` would be read as an option. It gets
 * a track of kind `text`, delivered on stdin or through an owner-only file.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { TextDelivery } from "./audio.ts";

export type PlayerState = "idle" | "speaking" | "paused";

/** One thing to say: a finished WAV file, or the text itself. */
export type Track =
  | { kind: "wav-file"; path: string }
  | { kind: "text"; text: string };

export type ChildHandle = {
  pid?: number;
  /** Present when the child was spawned with a writable stdin. */
  stdin?: {
    write(chunk: string): unknown;
    end(): unknown;
    on?(event: "error", listener: (error: Error) => void): unknown;
  } | null;
  kill(signal?: NodeJS.Signals): boolean;
  once(event: "exit" | "error", listener: (value?: unknown, signal?: unknown) => void): unknown;
};

export type SpawnPlayback = (
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  /** True when the answer text is fed on stdin, so the child needs a pipe. */
  feedStdin: boolean,
) => ChildHandle;

export type PlayerCommandLike = {
  command: string;
  args: string[];
  signalControl: boolean;
  textDelivery?: TextDelivery;
};

export type PlayResult = {
  /** Tracks handed to the player. */
  played: number;
  /** True when `stop()` ended the playback early. */
  stopped: boolean;
  /** First playback error, if any. */
  error?: string;
  /** True when pause/resume were unavailable for this player. */
  signalUnsupported?: boolean;
};

export type SpeechPlayerDeps = {
  spawnPlayback: SpawnPlayback;
  player: PlayerCommandLike;
  env: NodeJS.ProcessEnv;
  onState?: (state: PlayerState) => void;
  debug?: (message: string) => void;
};

export class SpeechPlayer {
  private readonly deps: SpeechPlayerDeps;
  private state: PlayerState = "idle";
  private child: ChildHandle | null = null;
  private cancelled = false;
  private resumeWaiters: Array<() => void> = [];

  constructor(deps: SpeechPlayerDeps) {
    this.deps = deps;
  }

  getState(): PlayerState {
    return this.state;
  }

  private setState(state: PlayerState): void {
    if (this.state === state) return;
    this.state = state;
    this.deps.onState?.(state);
  }

  /**
   * Play every track the source yields, in order.
   *
   * The next `lookahead` tracks are requested from the source before the current
   * one plays, so a source that synthesizes as it is pulled keeps working while
   * the speaker is busy: pulling one track at a time synthesized the rest only
   * after the previous audio had ended. Resolves when the queue is exhausted,
   * stopped, cancelled or failed; it never throws.
   *
   * The source is closed exactly once however playback ends, so the producer can
   * release what it was holding (a worker request behind a stopped run, for
   * example) instead of leaking it.
   */
  async play(tracks: AsyncIterable<Track>, lookahead = 1): Promise<PlayResult> {
    this.cancelled = false;
    let played = 0;
    let error: string | undefined;
    let signalUnsupported: boolean | undefined;
    const source = tracks[Symbol.asyncIterator]();
    let closed = false;
    /**
     * Ask the source to finish. Closing is a request, not a wait: a source
     * suspended on a worker that never answers would otherwise hold the result
     * hostage, and the caller still gets its answer on time.
     */
    const closeSource = (): void => {
      if (closed) return;
      closed = true;
      try {
        void Promise.resolve(source.return?.()).catch(() => {});
      } catch {
        this.deps.debug?.("the source threw while closing");
      }
    };
    const ahead: Array<Promise<IteratorResult<Track>>> = [];
    const fill = (): void => {
      for (let index = ahead.length; index < Math.max(1, lookahead); index += 1) {
        const pending = source.next();
        // A pull can reject while a track is still playing, which would be an
        // unhandled rejection: keep it handled here and let the loop below
        // surface it as the playback error when it waits on it.
        pending.catch(() => {});
        ahead.push(pending);
      }
    };

    try {
      fill();
      while (ahead.length > 0) {
        const step = (await ahead.shift()) as IteratorResult<Track>;
        if (step.done === true || this.cancelled) break;

        await this.waitWhilePaused();
        if (this.cancelled) break;

        fill();
        const failure = await this.playTrack(step.value);
        played += 1;
        if (failure.kind === "error") {
          error = failure.message;
          break;
        }
        if (failure.kind === "stopped") break;
      }
    } catch (caught) {
      error = caught instanceof Error ? caught.message : String(caught);
    } finally {
      // Requests left ahead of a stopped or failed run are abandoned here; the
      // source rejects them when its worker is cancelled.
      closeSource();
      for (const pending of ahead) void pending.catch(() => {});
      this.child = null;
      this.setState("idle");
      this.resumeWaiters = [];
    }

    return {
      played,
      stopped: this.cancelled,
      ...(error === undefined ? {} : { error }),
      ...(signalUnsupported === undefined ? {} : { signalUnsupported }),
    };
  }

  /** Speak one track: a WAV file, or text delivered the way the player expects. */
  private async playTrack(
    track: Track,
  ): Promise<{ kind: "ok" } | { kind: "stopped" } | { kind: "error"; message: string }> {
    if (track.kind === "wav-file") {
      return this.playArgs([...this.deps.player.args, track.path], null);
    }

    const delivery = this.deps.player.textDelivery;
    if (delivery === undefined) {
      return { kind: "error", message: `${this.deps.player.command} cannot read text` };
    }
    if (delivery.kind === "stdin") {
      return this.playArgs(this.deps.player.args, track.text);
    }

    // `say -f <file>`: the path is public, the text is not. The private
    // directory and file keep the answer unreadable to other accounts, and the
    // cleanup runs after playback, a stop or an error alike.
    const directory = mkdtempSync(join(tmpdir(), "gentle-tts-text-"));
    const file = join(directory, "answer.txt");
    try {
      writeFileSync(file, track.text, { mode: 0o600 });
      return await this.playArgs([...this.deps.player.args, delivery.flag, file], null);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }

  /** Spawn the player once and wait for it to exit. */
  private async playArgs(
    args: string[],
    stdinText: string | null,
  ): Promise<{ kind: "ok" } | { kind: "stopped" } | { kind: "error"; message: string }> {
    const { spawnPlayback, player, env } = this.deps;

    const exit = await new Promise<{ code: number | null; signal: string | null; error?: string }>((resolve) => {
      let settled = false;
      const finish = (code: number | null, failed?: string, signal: string | null = null): void => {
        if (settled) return;
        settled = true;
        resolve({ code, signal, error: failed });
      };

      let child: ChildHandle;
      try {
        child = spawnPlayback(player.command, args, env, stdinText !== null);
      } catch (caught) {
        finish(null, caught instanceof Error ? caught.message : String(caught));
        return;
      }

      this.child = child;
      this.setState("speaking");

      child.once("exit", (code, signal) =>
        finish(typeof code === "number" ? code : null, undefined, typeof signal === "string" ? signal : null),
      );
      child.once("error", (value) =>
        finish(null, value instanceof Error ? value.message : String(value)),
      );

      if (stdinText !== null) {
        const stdin = child.stdin;
        if (stdin === null || stdin === undefined) {
          child.kill("SIGKILL");
          finish(null, `${player.command} was not spawned with a stdin for the text`);
          return;
        }
        // A player that exits before reading the answer (`say` killed, `spd-say`
        // refusing the text) makes the write fail with EPIPE. The stream has no
        // listener without this one, and that failure becomes an uncaught
        // exception that takes the host down: report it as a playback error.
        stdin.on?.("error", (error: Error) =>
          finish(null, error instanceof Error ? error.message : String(error)),
        );
        stdin.write(stdinText);
        stdin.end();
      }
    });

    this.child = null;

    if (this.cancelled) return { kind: "stopped" };
    if (exit.error !== undefined) return { kind: "error", message: exit.error };
    // No exit code and no stop: a signal (an OOM kill, another process) ended the
    // player, so reporting a finished read would hide a real failure.
    if (exit.code === null) {
      return {
        kind: "error",
        message: `${this.deps.player.command} was terminated by ${exit.signal ?? "a signal"}`,
      };
    }
    if (exit.code !== 0) {
      return { kind: "error", message: `${this.deps.player.command} exited with code ${exit.code}` };
    }
    return { kind: "ok" };
  }

  /** Pause the running player. Returns false when nothing was paused. */
  pause(): boolean {
    if (this.state !== "speaking") return false;
    if (!this.deps.player.signalControl) return false;

    if (this.child !== null) {
      this.child.kill("SIGSTOP");
      this.deps.debug?.("paused playback");
    }
    this.setState("paused");
    return true;
  }

  /** Resume a paused player. Returns false when nothing was paused. */
  resume(): boolean {
    if (this.state !== "paused") return false;

    if (this.child !== null) {
      this.child.kill("SIGCONT");
      this.deps.debug?.("resumed playback");
    }
    this.setState("speaking");

    const waiters = this.resumeWaiters;
    this.resumeWaiters = [];
    for (const waiter of waiters) waiter();

    return true;
  }

  /** Stop everything: kill the player, drop the queue. */
  stop(): void {
    this.cancelled = true;
    const child = this.child;
    this.child = null;
    if (child !== null) {
      child.kill("SIGKILL");
      this.deps.debug?.("stopped playback");
    }

    const waiters = this.resumeWaiters;
    this.resumeWaiters = [];
    for (const waiter of waiters) waiter();

    this.setState("idle");
  }

  private waitWhilePaused(): Promise<void> {
    if (this.state !== "paused") return Promise.resolve();
    return new Promise((resolve) => {
      this.resumeWaiters.push(resolve);
    });
  }
}
