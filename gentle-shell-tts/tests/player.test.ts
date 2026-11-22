import { EventEmitter } from "node:events";
import { test } from "node:test";
import assert from "node:assert/strict";

import { SpeechPlayer, type ChildHandle, type Track } from "../lib/player.ts";

type Behavior = { exitCode?: number | null; signal?: string; hold?: boolean };

class FakeChild implements ChildHandle {
  readonly signals: string[] = [];
  private listeners = new Map<string, Array<(value?: unknown, signal?: unknown) => void>>();

  kill(signal?: NodeJS.Signals): boolean {
    this.signals.push(signal ?? "SIGTERM");
    if (signal === "SIGKILL") setTimeout(() => this.emit("exit", null), 0);
    return true;
  }

  once(event: "exit" | "error", listener: (value?: unknown) => void): unknown {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
    return this;
  }

  emit(event: "exit" | "error", value?: unknown, signal?: string): void {
    for (const listener of this.listeners.get(event) ?? []) listener(value, signal);
  }
}

/** One fake player process per file, following the scripted behavior. */
function makePlayer(behaviors: Behavior[]) {
  const children: FakeChild[] = [];
  const spawns: string[][] = [];

  const player = new SpeechPlayer({
    player: { command: "pw-play", args: [], signalControl: true },
    env: {},
    spawnPlayback: (_command, args) => {
      const behavior = behaviors[children.length] ?? {};
      const child = new FakeChild();
      children.push(child);
      spawns.push(args);
      if (behavior.hold !== true) {
        setTimeout(() => child.emit("exit", behavior.exitCode === undefined ? 0 : behavior.exitCode, behavior.signal), 0);
      }
      return child;
    },
  });

  return { player, children, spawns };
}

async function* files(...names: string[]): AsyncGenerator<Track> {
  for (const name of names) yield { kind: "wav-file", path: name };
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

test("files are played in order", async () => {
  const { player, spawns } = makePlayer([{}, {}, {}]);
  const result = await player.play(files("a.wav", "b.wav", "c.wav"));

  assert.deepEqual(result, { played: 3, stopped: false });
  assert.deepEqual(spawns.map((args) => args.at(-1)), ["a.wav", "b.wav", "c.wav"]);
  assert.equal(player.getState(), "idle");
});

test("pause stops the running player and resume continues it", async () => {
  const { player, children } = makePlayer([{ hold: true }]);

  const playback = player.play(files("only.wav"));
  await settle();
  const child = children[0];

  assert.equal(player.pause(), true);
  assert.deepEqual(child?.signals, ["SIGSTOP"]);
  assert.equal(player.getState(), "paused");

  assert.equal(player.resume(), true);
  assert.deepEqual(child?.signals, ["SIGSTOP", "SIGCONT"]);
  assert.equal(player.getState(), "speaking");

  child?.emit("exit", 0);
  const result = await playback;

  assert.equal(result.played, 1);
  assert.equal(player.getState(), "idle");
});

test("the state listener sees speaking, paused, speaking, idle", async () => {
  const states: string[] = [];
  const player = new SpeechPlayer({
    player: { command: "pw-play", args: [], signalControl: true },
    env: {},
    onState: (state) => states.push(state),
    spawnPlayback: () => {
      const child = new FakeChild();
      setTimeout(() => child.emit("exit", 0), 5);
      return child;
    },
  });

  const playback = player.play(files("a.wav"));
  await new Promise((resolve) => setTimeout(resolve, 1));
  player.pause();
  player.resume();
  await playback;

  assert.deepEqual(states, ["speaking", "paused", "speaking", "idle"]);
});

test("stop kills the player and ends the queue", async () => {
  const { player, children } = makePlayer([{ hold: true }, { hold: true }]);

  const playback = player.play(files("a.wav", "b.wav"));
  await settle();

  player.stop();
  const result = await playback;

  assert.deepEqual(children[0]?.signals, ["SIGKILL"]);
  assert.equal(result.stopped, true);
  assert.equal(result.played, 1);
  assert.equal(player.getState(), "idle");
});

test("a player that cannot pause reports it instead of pretending", async () => {
  const child = new FakeChild();
  const player = new SpeechPlayer({
    player: { command: "spd-say", args: ["-w"], signalControl: false },
    env: {},
    spawnPlayback: () => child,
  });

  const playback = player.play(files("texto"));
  await settle();

  assert.equal(player.pause(), false);
  assert.deepEqual(child.signals, []);

  player.stop();
  await playback;
});

test("a failing player surfaces the error and stops the queue", async () => {
  const { player } = makePlayer([{ exitCode: 2 }, {}]);
  const result = await player.play(files("a.wav", "b.wav"));

  assert.equal(result.played, 1);
  assert.equal(result.error, "pw-play exited with code 2");
});

test("a player killed by a signal fails the read unless stop killed it", async () => {
  const outOfMemory = makePlayer([{ exitCode: null, signal: "SIGKILL" }]);
  const killed = await outOfMemory.player.play(files("a.wav", "b.wav"));

  assert.equal(killed.stopped, false);
  assert.equal(killed.error, "pw-play was terminated by SIGKILL", "a killed player must not read as a success");
  assert.equal(killed.played, 1, "a killed player must end the queue");

  const anonymous = makePlayer([{ exitCode: null }]);
  assert.equal((await anonymous.player.play(files("a.wav"))).error, "pw-play was terminated by a signal");

  const stopped = makePlayer([{ hold: true }]);
  const playback = stopped.player.play(files("a.wav", "b.wav"));
  await settle();
  stopped.player.stop();

  assert.deepEqual(await playback, { played: 1, stopped: true }, "a stop that kills the player is still a stop");
});

/* --------------------------------------------------- source ownership (I3) */

/**
 * A source that records every close of its iterator, so the test can tell a
 * released iterator from an abandoned one. `failAfter` makes `next()` throw
 * once that many tracks were handed out.
 */
function trackedSource(tracks: Track[], options: { failAfter?: number } = {}) {
  const closes: number[] = [];
  let handedOut = 0;
  const iterator: AsyncIterator<Track> = {
    async next(): Promise<IteratorResult<Track>> {
      if (options.failAfter !== undefined && handedOut >= options.failAfter) {
        throw new Error("synthesizer failed");
      }
      const track = tracks[handedOut];
      if (track === undefined) return { done: true, value: undefined };
      handedOut += 1;
      return { done: false, value: track };
    },
    async return(): Promise<IteratorResult<Track>> {
      closes.push(handedOut);
      return { done: true, value: undefined };
    },
  };
  return { source: { [Symbol.asyncIterator]: (): AsyncIterator<Track> => iterator }, closes };
}

const wav = (name: string): Track => ({ kind: "wav-file", path: name });

test("play closes the source iterator once the queue is exhausted", async () => {
  const { player } = makePlayer([{}, {}]);
  const { source, closes } = trackedSource([wav("a.wav"), wav("b.wav")]);

  const result = await player.play(source);
  await settle();

  assert.equal(result.played, 2);
  assert.deepEqual(closes, [2], "a finished source must still be closed once");
});

test("play closes the source iterator when stop ends the run", async () => {
  const { player } = makePlayer([{ hold: true }]);
  const { source, closes } = trackedSource([wav("a.wav"), wav("b.wav"), wav("c.wav")]);

  const playback = player.play(source);
  await settle();
  player.stop();
  const result = await playback;
  await settle();

  assert.equal(result.stopped, true);
  assert.equal(closes.length, 1, "a stopped run must close the source exactly once");
});

test("play closes the source iterator when playback fails", async () => {
  const { player } = makePlayer([{ exitCode: 2 }]);
  const { source, closes } = trackedSource([wav("a.wav"), wav("b.wav")]);

  const result = await player.play(source);
  await settle();

  assert.equal(result.error, "pw-play exited with code 2");
  assert.equal(closes.length, 1, "a failed run must close the source exactly once");
});

test("play closes the source iterator when the source itself throws", async () => {
  const { player } = makePlayer([{}, {}]);
  const { source, closes } = trackedSource([wav("a.wav"), wav("b.wav")], { failAfter: 1 });

  const result = await player.play(source);
  await settle();

  assert.equal(result.error, "synthesizer failed");
  assert.equal(closes.length, 1, "a throwing source must still be closed exactly once");
});

test("the producing generator runs its own cleanup exactly once", async () => {
  const { player } = makePlayer([{ hold: true }]);
  const cleanups: number[] = [];
  const generator = async function* (): AsyncGenerator<Track> {
    try {
      yield wav("a.wav");
      yield wav("b.wav");
    } finally {
      cleanups.push(1);
    }
  };

  const playback = player.play(generator());
  await settle();
  player.stop();
  await playback;
  await settle();

  assert.deepEqual(cleanups, [1], "closing the iterator must run the generator's cleanup, and only once");
});

/* ------------------------------------------- answer on stdin (D3) */

/** A stdin stream like the one `spd-say -e` gets: it can fail. */
function fakeStdin(): EventEmitter & { write(chunk: string): boolean; end(): void } {
  return Object.assign(new EventEmitter(), { write: (_chunk: string): boolean => true, end: (): void => {} });
}

test("a player whose stdin fails resolves with an error instead of throwing", async () => {
  const stdin = fakeStdin();
  const player = new SpeechPlayer({
    player: { command: "spd-say", args: ["-w", "-e"], signalControl: false, textDelivery: { kind: "stdin" } },
    env: {},
    spawnPlayback: (): ChildHandle => {
      // The player exits before reading the answer, so the write reports EPIPE.
      setTimeout(() => stdin.emit("error", new Error("write EPIPE")), 0);
      return { stdin, kill: () => true, once: () => undefined };
    },
  });
  async function* text(): AsyncGenerator<Track> {
    yield { kind: "text", text: "Hola." };
  }

  const result = await player.play(text());

  assert.equal(result.error, "write EPIPE", "the failed write must be a playback error, not a crash");
  assert.equal(player.getState(), "idle");
});
