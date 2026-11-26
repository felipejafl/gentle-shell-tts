import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PassThrough } from "node:stream";

import { PiperWorker, type SynthesizeRequest, type WorkerReady, type WorkerSentence } from "../lib/worker.ts";

type WorkerEventPayload = Record<string, unknown>;

class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly requests: string[] = [];
  readonly signals: string[] = [];
  /** A stream, so a test can emit the `error` a dead worker's stdin raises. */
  readonly stdin: EventEmitter & { write: (line: string) => boolean };
  onRequest: ((child: FakeChild, requestId: string) => void) | null = null;

  constructor() {
    super();
    this.stdin = Object.assign(new EventEmitter(), {
      write: (line: string): boolean => {
        this.requests.push(line);
        const parsed = JSON.parse(line) as { id: string; event?: string };
        if (parsed.event === undefined) this.onRequest?.(this, parsed.id);
        return true;
      },
    });
  }

  emitEvent(payload: WorkerEventPayload): void {
    this.stdout.write(`${JSON.stringify(payload)}\n`);
  }

  kill(signal?: NodeJS.Signals): boolean {
    this.signals.push(signal ?? "SIGTERM");
    return true;
  }
}

const request: SynthesizeRequest = {
  text: "Uno. Dos.",
  voiceId: "es_ES-carlfm-x_low",
  voicePath: "/voices/es_ES-carlfm-x_low.onnx",
  outDir: "/tmp/tts-worker-test",
  lengthScale: 1,
};

function workerWith(child?: FakeChild, cancelTimeoutMs = 2000, spawn = () => child as never): PiperWorker {
  return new PiperWorker({
    scriptPath: "/pkg/scripts/tts-worker.py",
    pythonPath: "/venv/bin/python",
    env: {},
    spawn,
    cancelTimeoutMs,
  });
}

function nextTick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** Request id the worker assigned to the last line it wrote, e.g. `r1`. */
function lastRequestId(child: FakeChild): string {
  const line = child.requests[child.requests.length - 1];
  assert.ok(line !== undefined, "the worker did not send a request");
  return (JSON.parse(line) as { id: string }).id;
}

/** Drain an async generator of sentences and return its final ready info. */
async function drain(
  generator: AsyncGenerator<WorkerSentence, WorkerReady | null>,
): Promise<{ sentences: WorkerSentence[]; ready: WorkerReady | null }> {
  const sentences: WorkerSentence[] = [];
  let step = await generator.next();
  while (step.done !== true) {
    sentences.push(step.value);
    step = await generator.next();
  }
  return { sentences, ready: step.value };
}

test("events that arrive before the consumer asks for them are kept, not dropped", { timeout: 3000 }, async () => {
  const child = new FakeChild();
  // The worker answers the whole request in one chunk, while the caller has not
  // pulled yet: this is what happens when audio playback is slower than
  // synthesis, and dropping those events used to stall the stream forever.
  child.onRequest = (self, requestId) => {
    self.emitEvent({ id: requestId, event: "ready", sampleRate: 16000, voice: "es_ES-carlfm-x_low", loadMs: 10 });
    self.emitEvent({ id: requestId, event: "sentence", index: 0, path: "/tmp/s0000.wav", durationMs: 900 });
    self.emitEvent({ id: requestId, event: "sentence", index: 1, path: "/tmp/s0001.wav", durationMs: 800 });
    self.emitEvent({ id: requestId, event: "done", sentences: 2 });
  };

  const worker = workerWith(child);
  try {
    const { sentences, ready } = await drain(worker.synthesize(request));

    assert.deepEqual(sentences.map((sentence) => sentence.index), [0, 1]);
    assert.deepEqual(
      sentences.map((sentence) => sentence.path),
      ["/tmp/s0000.wav", "/tmp/s0001.wav"],
    );
    assert.equal(ready?.sampleRate, 16000);
  } finally {
    worker.dispose();
  }
});

test("events delivered one per pull still stream in order and finish with ready info", async () => {
  const child = new FakeChild();
  const worker = workerWith(child);

  try {
    const generator = worker.synthesize(request);

    const first = generator.next();
    const requestId = lastRequestId(child);
    child.emitEvent({ id: requestId, event: "ready", sampleRate: 16000, voice: "es_ES-carlfm-x_low", loadMs: 10 });
    await nextTick();
    child.emitEvent({ id: requestId, event: "sentence", index: 0, path: "/tmp/s0000.wav", durationMs: 900 });

    const sentence = await first;
    assert.equal(sentence.done, false);
    assert.deepEqual(sentence.done === false ? sentence.value : null, {
      index: 0,
      path: "/tmp/s0000.wav",
      durationMs: 900,
    });

    const second = generator.next();
    await nextTick();
    child.emitEvent({ id: requestId, event: "sentence", index: 1, path: "/tmp/s0001.wav", durationMs: 800 });
    assert.equal((await second).done, false);

    const last = generator.next();
    await nextTick();
    child.emitEvent({ id: requestId, event: "done", sentences: 2 });
    const finished = await last;

    assert.equal(finished.done, true);
    assert.equal(finished.done === true ? finished.value?.sampleRate : null, 16000);
  } finally {
    worker.dispose();
  }
});

test("a queue longer than 64 events keeps every sentence in order", { timeout: 3000 }, async () => {
  const child = new FakeChild();
  const count = 80;
  child.onRequest = (self, requestId) => {
    for (let index = 0; index < count; index += 1) {
      self.emitEvent({ id: requestId, event: "sentence", index, path: `/tmp/s${index}.wav`, durationMs: 100 });
    }
    self.emitEvent({ id: requestId, event: "done", sentences: count });
  };

  const worker = workerWith(child);
  try {
    const { sentences } = await drain(worker.synthesize(request));
    assert.deepEqual(sentences.map((sentence) => sentence.index), [...Array(count).keys()], "no sentence may be dropped");
  } finally {
    worker.dispose();
  }
});

test("dispose and a cancel timeout reject the pending pull instead of hanging", { timeout: 3000 }, async () => {
  const terminals: Array<[RegExp, (worker: PiperWorker) => void | Promise<void>]> = [
    [/tts worker was disposed/, (worker) => worker.dispose()],
    [/tts worker did not cancel in time/, (worker) => worker.cancel()],
  ];

  for (const [reason, terminate] of terminals) {
    const worker = workerWith(new FakeChild(), 20);
    try {
      const pull = worker.synthesize(request).next();
      await terminate(worker);
      await assert.rejects(pull, reason);
    } finally {
      worker.dispose();
    }
  }
});

test("a cancel timeout kills the wedged worker so the next request starts fresh", { timeout: 3000 }, async () => {
  const children: FakeChild[] = [];
  const worker = workerWith(undefined, 20, () => {
    children.push(new FakeChild());
    return children.at(-1) as never;
  });

  try {
    const pull = worker.synthesize(request).next();
    await worker.cancel();
    await assert.rejects(pull, /tts worker did not cancel in time/, "the in-flight speak must fail, not hang");
    assert.deepEqual(children[0]?.signals, ["SIGKILL"], "a worker that ignores the cancel must be killed");

    const first = worker.synthesize(request).next();
    await nextTick();
    assert.equal(children.length, 2, "the next request must start a fresh worker");
    const child = children[1] as FakeChild;
    child.emitEvent({ id: lastRequestId(child), event: "done", sentences: 0 });
    await first;
  } finally {
    worker.dispose();
  }
});

test("a cancelled request ends the stream without throwing", async () => {
  const child = new FakeChild();
  const worker = workerWith(child);

  try {
    const generator = worker.synthesize(request);

    const first = generator.next();
    const requestId = lastRequestId(child);
    child.emitEvent({ id: requestId, event: "ready", sampleRate: 22050, voice: "es_MX-claude-high", loadMs: 10 });
    await nextTick();
    child.emitEvent({ id: requestId, event: "cancelled", sentences: 0 });

    const result = await first;
    assert.equal(result.done, true);
    assert.equal(result.done === true ? result.value?.sampleRate : null, 22050);
  } finally {
    worker.dispose();
  }
});

/* --------------------------------------------------- abandoned requests */

/** Resolve after a real timer turn, so streamed lines have been delivered. */
function flush(ms = 20): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Send a request and pull its first sentence, leaving the consumer busy.
 * That is the state in which a cancel timeout or a worker crash arrives.
 */
async function pullFirstSentence(
  worker: PiperWorker,
  child: FakeChild,
): Promise<{ generator: AsyncGenerator<WorkerSentence, WorkerReady | null>; id: string }> {
  const generator = worker.synthesize(request);
  const pull = generator.next();
  const id = lastRequestId(child);
  child.emitEvent({ id, event: "ready", sampleRate: 22050, voice: "es_MX-claude-high", loadMs: 10 });
  await nextTick();
  child.emitEvent({ id, event: "sentence", index: 0, path: "/tmp/s0000.wav", durationMs: 900 });
  assert.equal((await pull).done, false);
  return { generator, id };
}

test("events for an abandoned request are dropped instead of buffered", { timeout: 3000 }, async () => {
  const child = new FakeChild();
  const worker = workerWith(child, 20);

  try {
    const { generator, id } = await pullFirstSentence(worker, child);

    await worker.cancel();

    // A wedged worker keeps synthesizing for a request nobody owns any more.
    for (let index = 1; index <= 500; index += 1) {
      child.emitEvent({ id, event: "sentence", index, path: `/tmp/s${index}.wav`, durationMs: 10 });
    }
    await flush();

    await assert.rejects(
      generator.next(),
      /tts worker did not cancel in time/,
      "a late event must never resurrect an abandoned request",
    );
  } finally {
    worker.dispose();
  }
});

test("a pull after a terminal path rejects promptly instead of waiting forever", { timeout: 3000 }, async () => {
  const cases: Array<[RegExp, (child: FakeChild, worker: PiperWorker) => Promise<void>]> = [
    [/tts worker exited \(1\)/, async (child) => {
      child.emit("exit", 1);
    }],
    [/tts worker did not cancel in time/, async (_child, worker) => {
      await worker.cancel();
    }],
  ];

  for (const [reason, terminate] of cases) {
    const child = new FakeChild();
    const worker = workerWith(child, 20);
    try {
      const { generator } = await pullFirstSentence(worker, child);
      await flush(0);
      await terminate(child, worker);
      await assert.rejects(generator.next(), reason);
    } finally {
      worker.dispose();
    }
  }
});

test("closing the generator early releases its request once the worker acknowledges", { timeout: 3000 }, async () => {
  const child = new FakeChild();
  const worker = workerWith(child, 200);

  try {
    const { generator, id } = await pullFirstSentence(worker, child);
    // Playback was stopped while a WAV was playing: the consumer just closes.
    let released = false;
    const closing = generator.return(null).then(() => {
      released = true;
    });
    await nextTick();

    assert.equal(released, false, "the request must not be released before the worker answers");
    assert.match(child.requests.at(-1) ?? "", /"cancel"/, "the abandoned request must be cancelled, not left running");

    child.emitEvent({ id, event: "cancelled", sentences: 1 });
    await closing;
    await worker.cancel();

    assert.equal(released, true, "the acknowledgement must release the request");
    assert.deepEqual(child.signals, [], "an acknowledged close must not let the cancel timeout kill the worker");
  } finally {
    worker.dispose();
  }
});

test("a closed request the worker never acknowledges still hits the cancel timeout", { timeout: 3000 }, async () => {
  const child = new FakeChild();
  const worker = workerWith(child, 20);

  try {
    const { generator } = await pullFirstSentence(worker, child);
    await generator.return(null);

    assert.deepEqual(child.signals, ["SIGKILL"], "a wedged worker must still be killed");
  } finally {
    worker.dispose();
  }
});

test("the worker runs isolated so a hostile PYTHONPATH cannot shadow piper", async () => {
  const child = new FakeChild();
  child.onRequest = (self, requestId) => self.emitEvent({ id: requestId, event: "done", sentences: 0 });
  const spawned: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = [];
  const worker = new PiperWorker({
    scriptPath: "/pkg/scripts/tts-worker.py",
    pythonPath: "/venv/bin/python",
    env: { PATH: "/usr/bin", PYTHONPATH: "/tmp/writable-piper" },
    spawn: (_command, args, options) => {
      spawned.push({ args, env: options.env });
      return child as never;
    },
  });

  try {
    await drain(worker.synthesize(request));
    const first = spawned[0] ?? assert.fail("the worker must be spawned");
    assert.deepEqual(first.args, ["-I", "/pkg/scripts/tts-worker.py"], "`-I` before the script, which stays explicit");
    assert.equal(first.env.PYTHONPATH, undefined, "no writable import path may be inherited");
    assert.equal(first.env.PATH, "/usr/bin", "the environment audio needs must survive");
  } finally {
    worker.dispose();
  }
});

test("a stdin error fails the in-flight request and the next one starts a fresh worker", { timeout: 3000 }, async () => {
  const children: FakeChild[] = [];
  const worker = workerWith(undefined, 2000, () => {
    children.push(new FakeChild());
    return children.at(-1) as never;
  });

  try {
    const pull = worker.synthesize(request).next();
    // The worker died between requests, so the write reports EPIPE on stdin.
    (children[0] as FakeChild).stdin.emit("error", new Error("write EPIPE"));
    await assert.rejects(pull, /write EPIPE/, "the request must fail instead of crashing the host");

    const next = worker.synthesize(request).next();
    await nextTick();
    assert.equal(children.length, 2, "the next request must start a fresh worker");
    const fresh = children[1] as FakeChild;
    fresh.emitEvent({ id: lastRequestId(fresh), event: "done", sentences: 0 });
    await next;
  } finally {
    worker.dispose();
  }
});

/* ------------------------------------------------- worker protocol (python) */

/** A stand-in for the real `piper` package: no model, no audio, three chunks. */
const FAKE_PIPER = `
class _Samples:
    def __init__(self, count):
        self._data = b"\\x00\\x00" * count

    def __len__(self):
        return len(self._data) // 2

    def tobytes(self):
        return self._data


class _Chunk:
    def __init__(self):
        self.sample_rate = 22050
        self.audio_int16_array = _Samples(110)


class _VoiceConfig:
    sample_rate = 22050


class PiperVoice:
    def __init__(self):
        self.config = _VoiceConfig()

    @classmethod
    def load(cls, path):
        return cls()

    def synthesize(self, text, syn_config=None):
        for _ in range(3):
            yield _Chunk()


class SynthesisConfig:
    def __init__(self, length_scale=1.0):
        self.length_scale = length_scale
`;

/** Drive the real worker module: queue a request, then cancel it, then handle it. */
const WORKER_DRIVER = `
import importlib.util
import io
import json
import queue
import sys

worker_path = sys.argv[1]
request = json.loads(sys.argv[2])

spec = importlib.util.spec_from_file_location("tts_worker", worker_path)
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)

# Both lines are already on stdin before anything is handled: the cancel of a
# queued request must still win.
sys.stdin = io.StringIO(json.dumps(request) + "\\n" + json.dumps({"id": request["id"], "event": "cancel"}) + "\\n")
requests = queue.Queue()
worker.read_stdin(requests)
worker.handle(requests.get())
`;

function pythonAvailable(): boolean {
  return spawnSync("python3", ["--version"], { encoding: "utf8" }).status === 0;
}

test("a cancel that arrives before the request is handled still stops synthesis", async (t) => {
  if (!pythonAvailable()) {
    t.skip("python3 is not available");
    return;
  }

  const root = mkdtempSync(join(tmpdir(), "tts-worker-python-"));
  try {
    const fakePiper = join(root, "fake-piper");
    mkdirSync(join(fakePiper, "piper"), { recursive: true });
    writeFileSync(join(fakePiper, "piper", "__init__.py"), FAKE_PIPER, "utf8");

    const driver = join(root, "driver.py");
    writeFileSync(driver, WORKER_DRIVER, "utf8");

    const voicePath = join(root, "voice.onnx");
    writeFileSync(voicePath, "not a real voice", "utf8");
    const outDir = join(root, "out");

    const scriptPath = fileURLToPath(new URL("../scripts/tts-worker.py", import.meta.url));
    const payload = JSON.stringify({
      id: "r1",
      text: "Uno. Dos.",
      voiceId: "es_ES-carlfm-x_low",
      voicePath,
      outDir,
      lengthScale: 1,
    });

    const completed = spawnSync("python3", [driver, scriptPath, payload], {
      encoding: "utf8",
      timeout: 20000,
      // No bytecode cache: the real script is imported from the repository, and
      // a stray `__pycache__` must never appear in the working tree.
      env: { ...process.env, PYTHONPATH: fakePiper, PYTHONDONTWRITEBYTECODE: "1" },
    });

    assert.equal(completed.status, 0, `worker driver failed: ${completed.stderr}`);
    const events = completed.stdout
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as { event: string; sentences?: number });

    assert.deepEqual(
      events.map((event) => event.event),
      ["ready", "cancelled"],
      "an early cancel must stop synthesis before the first chunk",
    );
    assert.equal(events[1]?.sentences, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
