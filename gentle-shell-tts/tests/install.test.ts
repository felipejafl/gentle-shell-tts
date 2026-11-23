import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

import { ensureReady, INSTALL_MARKER_SCHEMA, installRuntime, installVoice, isRuntimeInstalled, MAX_MARKER_BYTES, PIPER_VERSION, readInstallMarker, type RunFn } from "../lib/install.ts";
import { ttsPaths, voiceConfigPath, voiceModelPath, type TtsPaths } from "../lib/home.ts";
import type { VoiceEntry } from "../lib/voice-catalog.ts";

const CONFIG_BODY = '{"audio":{"sample_rate":22050}}\n';
const MODEL_BODY = Buffer.from("this is not a pinned piper model\n");

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

/** A pinned entry whose digests the test controls. */
function entry(overrides: Partial<VoiceEntry> = {}): VoiceEntry {
  return {
    id: "es_ES-carlfm-x_low",
    language: "es",
    label: "Spanish, Spain (male, fastest)",
    quality: "x_low",
    modelUrl: "https://voices.example/es/voice.onnx",
    configUrl: "https://voices.example/es/voice.onnx.json",
    modelSha256: sha256(MODEL_BODY),
    modelBytes: MODEL_BODY.byteLength,
    configSha256: sha256(CONFIG_BODY),
    configBytes: CONFIG_BODY.length,
    ...overrides,
  };
}

/** A fetch whose body is a Node stream, like a stubbed download. */
function nodeStreamFetch(modelBody: Buffer): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    const body = url.endsWith(".json") ? Readable.from([Buffer.from(CONFIG_BODY)]) : Readable.from([modelBody]);
    return { ok: true, status: 200, body } as unknown as Response;
  }) as typeof fetch;
}

function noSpawnRun(): RunFn {
  return async () => {
    throw new Error("installVoice must never run a subprocess");
  };
}

function scratch() {
  const directory = mkdtempSync(join(tmpdir(), "tts-install-"));
  return { directory, paths: ttsPaths(directory, "/pkg/scripts/tts-worker.py") };
}

function leftovers(directory: string): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory).filter((name) => name.includes(".part-"));
}

test("installVoice rejects a voice whose downloaded bytes do not match the pinned digest", async () => {
  const { directory, paths } = scratch();

  try {
    const voice = entry({ modelSha256: sha256("the pinned model bytes that never arrive") });

    await assert.rejects(
      installVoice({ paths, fetchImpl: nodeStreamFetch(MODEL_BODY), run: noSpawnRun() }, voice),
      /digest mismatch for https:\/\/voices\.example\/es\/voice\.onnx/,
    );

    assert.equal(existsSync(voiceModelPath(paths.voices, voice.id)), false, "the model must not be published");
    assert.deepEqual(leftovers(paths.voices), [], "no partial download may survive");
    assert.equal(readInstallMarker(paths)?.voices[voice.id], undefined, "a rejected voice is not recorded");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("installVoice streams and verifies the web ReadableStream that fetch really returns", async () => {
  const { directory, paths } = scratch();

  try {
    const voice = entry();
    // A real `fetch` response body is a web ReadableStream, not a Node stream.
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input);
      return new Response(url.endsWith(".json") ? CONFIG_BODY : MODEL_BODY, { status: 200 });
    }) as typeof fetch;

    const downloaded = await installVoice({ paths, fetchImpl, run: noSpawnRun() }, voice);

    assert.equal(downloaded, true);
    assert.equal(existsSync(voiceModelPath(paths.voices, voice.id)), true);
    assert.equal(existsSync(voiceConfigPath(paths.voices, voice.id)), true);
    assert.deepEqual(readInstallMarker(paths)?.voices[voice.id], {
      modelSha256: sha256(MODEL_BODY),
      modelBytes: MODEL_BODY.byteLength,
    });
    assert.deepEqual(leftovers(paths.voices), []);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a download larger than the pinned size is rejected without publishing the model", async () => {
  const { directory, paths } = scratch();

  try {
    const voice = entry({ modelBytes: MODEL_BODY.byteLength - 5 });
    const oversized = Buffer.concat([MODEL_BODY, Buffer.from("extra bytes")]);

    await assert.rejects(
      installVoice({ paths, fetchImpl: nodeStreamFetch(oversized), run: noSpawnRun() }, voice),
      /exceeded its pinned size/,
    );

    assert.equal(existsSync(voiceModelPath(paths.voices, voice.id)), false);
    assert.deepEqual(leftovers(paths.voices), []);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

type TrustFact = { uid: number; mode: number; kind: "dir" | "file" | "socket" | "symlink" };

/** Fake `lstat` so the interpreter trust rules are tested without a real home. */
function fakeStat(entries: Record<string, TrustFact>) {
  return (path: string) => {
    const fact = entries[path];
    if (fact === undefined) return null;
    return {
      uid: fact.uid,
      mode: fact.mode,
      isDirectory: () => fact.kind === "dir",
      isSocket: () => fact.kind === "socket",
      isSymbolicLink: () => fact.kind === "symlink",
    };
  };
}

/** A private, owned home with an owned interpreter, overridable per case. */
function trustedLayout(paths: TtsPaths, uid: number): Record<string, TrustFact> {
  return {
    [paths.home]: { uid, mode: 0o700, kind: "dir" },
    [join(paths.home, "venv")]: { uid, mode: 0o700, kind: "dir" },
    [paths.venvPython]: { uid, mode: 0o755, kind: "file" },
  };
}

function recordingRun(): { calls: string[][]; run: RunFn } {
  const calls: string[][] = [];
  const run: RunFn = async (command, args) => {
    calls.push([command, ...args]);
    return { code: 0, stdout: "", stderr: "" };
  };
  return { calls, run };
}

test("an interpreter under a foreign-owned or writable home is never executed", async () => {
  const uid = userInfo().uid;
  const { paths } = scratch();
  const cases: Array<[string, (layout: Record<string, TrustFact>) => void]> = [
    ["another account owns the home", (layout) => {
      layout[paths.home] = { uid: uid + 1, mode: 0o700, kind: "dir" };
    }],
    ["the home is group writable", (layout) => {
      layout[paths.home] = { uid, mode: 0o770, kind: "dir" };
    }],
    ["the venv is world writable", (layout) => {
      layout[join(paths.home, "venv")] = { uid, mode: 0o777, kind: "dir" };
    }],
    ["the interpreter is world writable", (layout) => {
      layout[paths.venvPython] = { uid, mode: 0o777, kind: "file" };
    }],
  ];

  for (const [label, breakLayout] of cases) {
    const layout = trustedLayout(paths, uid);
    breakLayout(layout);
    const { calls, run } = recordingRun();

    await assert.rejects(
      isRuntimeInstalled(paths, run, fakeStat(layout)),
      /refusing to run an interpreter from an untrusted directory/,
      label,
    );
    assert.deepEqual(calls, [], `${label}: the interpreter must not be spawned`);
  }
});

test("a private, owned interpreter with an owned home is probed once", async () => {
  const uid = userInfo().uid;
  const { paths } = scratch();
  const { calls, run } = recordingRun();

  const installed = await isRuntimeInstalled(paths, run, fakeStat(trustedLayout(paths, uid)));

  assert.equal(installed, true);
  assert.deepEqual(calls, [[paths.venvPython, "-I", "-c", "import piper, onnxruntime"]]);
});

test("every venv and pip step runs isolated, outside the repository", async () => {
  const { directory, paths } = scratch();
  const seen: Array<{ command: string; args: string[]; cwd?: string }> = [];
  const run: RunFn = async (command, args, options) => {
    seen.push({ command, args, cwd: options?.cwd });
    return { code: 0, stdout: "", stderr: "" };
  };

  try {
    await isRuntimeInstalled(paths, run, fakeStat(trustedLayout(paths, userInfo().uid)));
    await installRuntime({ paths, run });
    assert.equal(seen.length, 4, "the probe, the venv, pip and the post-install check must run");
    for (const call of seen) {
      assert.ok(call.args.includes("-I"), `${call.command} must not import a piper.py from the repository`);
      assert.equal(call.cwd, paths.home, `${call.command} must run outside the repository`);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("an absent interpreter is not installed, and nothing is spawned", async () => {
  const uid = userInfo().uid;
  const { paths } = scratch();
  const layout = trustedLayout(paths, uid);
  delete layout[paths.venvPython];
  const { calls, run } = recordingRun();

  assert.equal(await isRuntimeInstalled(paths, run, fakeStat(layout)), false);
  assert.deepEqual(calls, []);
});

/* ------------------------------------------------------------------ B1 */

/** The system interpreter the test links to; it must really belong to root. */
const SYSTEM_PYTHON = "/usr/bin/python3";

function privateVenv(paths: TtsPaths): string {
  const bin = join(paths.home, "venv", "bin");
  mkdirSync(bin, { recursive: true });
  return bin;
}

test("a symlinked interpreter owned by the user is accepted even when its target is root's", async () => {
  const uid = userInfo().uid;
  const { directory, paths } = scratch();

  try {
    const bin = privateVenv(paths);
    // A real virtualenv: bin/python -> bin/python3 -> /usr/bin/python3, which is
    // root's (0755, and itself a link). Following the link is exactly the bug.
    symlinkSync(SYSTEM_PYTHON, join(bin, "python3"));
    symlinkSync("python3", paths.venvPython);

    assert.equal(statSync(paths.venvPython).uid, 0, "the target of the link must belong to root");
    assert.equal(lstatSync(paths.venvPython).uid, uid, "the link entry belongs to this user");

    const { calls, run } = recordingRun();
    assert.equal(
      await isRuntimeInstalled(paths, run),
      true,
      "a user-owned link to the system interpreter must be trusted",
    );
    assert.deepEqual(calls, [[paths.venvPython, "-I", "-c", "import piper, onnxruntime"]]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a user-owned private directory with a regular interpreter is accepted", async () => {
  const { directory, paths } = scratch();

  try {
    const bin = privateVenv(paths);
    writeFileSync(join(bin, "python"), "#!/bin/sh\n", { mode: 0o755 });

    const { calls, run } = recordingRun();
    assert.equal(await isRuntimeInstalled(paths, run), true);
    assert.deepEqual(calls, [[paths.venvPython, "-I", "-c", "import piper, onnxruntime"]]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a world-writable link is refused as an interpreter", async () => {
  const uid = userInfo().uid;
  const { paths } = scratch();
  const layout = trustedLayout(paths, uid);
  layout[paths.venvPython] = { uid, mode: 0o120776, kind: "symlink" };
  const { calls, run } = recordingRun();

  await assert.rejects(
    isRuntimeInstalled(paths, run, fakeStat(layout)),
    /refusing to run an interpreter from an untrusted directory/,
  );
  assert.deepEqual(calls, [], "a writable link must never be executed");
});

test("a link owned by another account is refused as an interpreter", async () => {
  const uid = userInfo().uid;
  const { paths } = scratch();
  const layout = trustedLayout(paths, uid);
  layout[paths.venvPython] = { uid: uid + 1, mode: 0o120777, kind: "symlink" };
  const { calls, run } = recordingRun();

  await assert.rejects(
    isRuntimeInstalled(paths, run, fakeStat(layout)),
    /refusing to run an interpreter from an untrusted directory/,
  );
  assert.deepEqual(calls, []);
});

test("a symlinked virtual environment directory is refused", async () => {
  const uid = userInfo().uid;
  const { paths } = scratch();
  const layout = trustedLayout(paths, uid);
  layout[join(paths.home, "venv")] = { uid, mode: 0o120777, kind: "symlink" };
  const { calls, run } = recordingRun();

  await assert.rejects(
    isRuntimeInstalled(paths, run, fakeStat(layout)),
    /the virtual environment .* is not a private directory owned by this user/,
  );
  assert.deepEqual(calls, []);
});

/** A run stub whose `import pip` probe answers with the given exit code. */
function venvRun(pipCode: number): { calls: string[][]; run: RunFn } {
  const calls: string[][] = [];
  const run: RunFn = async (command, args) => {
    calls.push([command, ...args]);
    const probe = command.endsWith("python") && args.join(" ") === "-I -c import pip";
    return { code: probe ? pipCode : 0, stdout: "", stderr: "" };
  };
  return { calls, run };
}

test("a half-created venv is removed and reported instead of failing at pip", async () => {
  const { directory, paths } = scratch();

  try {
    // `python3 -m venv` that lost python3-venv halfway: an interpreter, no pip.
    writeFileSync(join(privateVenv(paths), "python"), "#!/bin/sh\n", { mode: 0o755 });
    const { calls, run } = venvRun(1);

    await assert.rejects(installRuntime({ paths, run }), /is not usable .*it was removed, run the install again/);

    assert.equal(existsSync(join(paths.home, "venv")), false, "the broken environment must be removed");
    assert.equal(calls.some((call) => call.includes("install")), false, "a broken environment must not reach pip");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a working venv is reused instead of being recreated", async () => {
  const { directory, paths } = scratch();

  try {
    writeFileSync(join(privateVenv(paths), "python"), "#!/bin/sh\n", { mode: 0o755 });
    const { calls, run } = venvRun(0);

    await installRuntime({ paths, run });

    assert.equal(calls.some((call) => call.join(" ").includes("-m venv")), false, "a usable environment is not recreated");
    assert.equal(existsSync(paths.venvPython), true, "the working interpreter stays");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

/** A venv that runs, a marker recording `piperVersion`, and one installed voice. */
function readyRuntime(paths: TtsPaths, voice: VoiceEntry, piperVersion: string): void {
  writeFileSync(join(privateVenv(paths), "python"), "#!/bin/sh\n", { mode: 0o755 });
  mkdirSync(paths.voices, { recursive: true });
  writeFileSync(voiceModelPath(paths.voices, voice.id), Buffer.alloc(voice.modelBytes));
  writeFileSync(voiceConfigPath(paths.voices, voice.id), CONFIG_BODY);
  writeFileSync(
    paths.installMarker,
    JSON.stringify({ schema: INSTALL_MARKER_SCHEMA, piperVersion, installedAt: "2024-01-01T00:00:00.000Z", voices: {} }),
  );
}

test("an importable runtime with an outdated marker is installed again", async () => {
  const { directory, paths } = scratch();

  try {
    const voice = entry();
    readyRuntime(paths, voice, "0.0.1");
    const { calls, run } = recordingRun();
    const pipSteps = () => calls.filter((call) => call.join(" ").includes("-m pip install"));

    await ensureReady({ paths, run }, voice);
    assert.equal(pipSteps().length, 1, "an outdated pinned version must not be accepted as ready");

    await ensureReady({ paths, run }, voice);
    assert.equal(pipSteps().length, 1, "a pinned marker plus an importable runtime skips the install");
    assert.equal(readInstallMarker(paths)?.piperVersion, PIPER_VERSION);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a probe that fails to execute leaves the virtual environment in place", async () => {
  const { directory, paths } = scratch();

  try {
    writeFileSync(join(privateVenv(paths), "python"), "#!/bin/sh\n", { mode: 0o755 });
    const transient: RunFn[] = [
      async () => {
        throw new Error("spawn EAGAIN");
      },
      async () => ({ code: 1, stdout: "", stderr: "", signal: "SIGKILL" }),
    ];

    for (const run of transient) {
      await assert.rejects(installRuntime({ paths, run }), /could not check .*nothing was removed/);
      assert.equal(existsSync(paths.venvPython), true, "a transient probe failure must not delete the runtime");
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

/* --------------------------------------------------- a private home (R4-001) */

test("the TTS home is created private, an owned shared one is tightened, a foreign one is refused", async () => {
  const { directory, paths } = scratch();
  const home = join(directory, "home");
  const homePaths = ttsPaths(home, paths.workerScript);
  const uid = userInfo().uid;
  const previousUmask = process.umask(0o002);

  try {
    const first = recordingRun();
    await installRuntime({ paths: homePaths, run: first.run });
    assert.equal(statSync(home).mode & 0o777, 0o700, "a permissive umask must not leave the new home group writable");
    assert.equal(first.calls.some((call) => call.join(" ").includes("-m pip install")), true, "the install proceeds");

    chmodSync(home, 0o775);
    await installRuntime({ paths: homePaths, run: recordingRun().run });
    assert.equal(statSync(home).mode & 0o777, 0o700, "an owned home left shared by the umask is tightened");

    chmodSync(home, 0o775);
    const foreign = fakeStat({ ...trustedLayout(homePaths, uid), [home]: { uid: uid + 1, mode: 0o775, kind: "dir" } });
    const refused = recordingRun();
    await assert.rejects(
      installRuntime({ paths: homePaths, run: refused.run, stat: foreign }),
      /refusing to install into an untrusted directory/,
    );
    assert.equal(statSync(home).mode & 0o777, 0o775, "another account's directory is never modified");
    assert.deepEqual(refused.calls, [], "nothing runs under an untrusted home");
  } finally {
    process.umask(previousUmask);
    rmSync(directory, { recursive: true, force: true });
  }
});

/* ------------------------------------------------ a trusted, bounded marker */

test("the install marker is read only from a private home and only up to a bound", () => {
  const { directory, paths } = scratch();
  const uid = userInfo().uid;
  const marker = { schema: INSTALL_MARKER_SCHEMA, piperVersion: PIPER_VERSION, installedAt: "2024-01-01T00:00:00.000Z", voices: {} };

  try {
    writeFileSync(paths.installMarker, JSON.stringify(marker), { mode: 0o600 });
    assert.equal(readInstallMarker(paths)?.piperVersion, PIPER_VERSION, "a normal marker round-trips");

    const shared = fakeStat({
      [paths.home]: { uid, mode: 0o777, kind: "dir" },
      [paths.installMarker]: { uid, mode: 0o600, kind: "file" },
    });
    assert.equal(readInstallMarker(paths, { stat: shared }), null, "a marker in a non-private home is never read");

    writeFileSync(paths.installMarker, JSON.stringify({ ...marker, pad: "x".repeat(MAX_MARKER_BYTES) }));
    assert.equal(readInstallMarker(paths), null, "an oversized marker is refused instead of being consumed");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

/* --------------------------------------- an unimportable runtime (R4-002) */

test("a runtime whose post-install import check fails is removed for the next attempt", async () => {
  const { directory, paths } = scratch();

  try {
    writeFileSync(join(privateVenv(paths), "python"), "#!/bin/sh\n", { mode: 0o755 });
    const broken: RunFn = async (_command, args) => {
      const check = args.join(" ") === "-I -c import piper, onnxruntime";
      return { code: check ? 1 : 0, stdout: "", stderr: check ? "ModuleNotFoundError: piper" : "" };
    };

    await assert.rejects(
      installRuntime({ paths, run: broken }),
      /is not importable in .*it was removed, run the install again/,
    );
    assert.equal(existsSync(join(paths.home, "venv")), false, "an environment that cannot import must not stay");

    writeFileSync(join(privateVenv(paths), "python"), "#!/bin/sh\n", { mode: 0o755 });
    await installRuntime({ paths, run: recordingRun().run });
    assert.equal(existsSync(paths.venvPython), true, "a successful install keeps its environment");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

/* ------------------------------------------------- partial download (D2) */

/** Plant a path after the sweep that clears leftovers, before the write opens. */
function plantingFetch(plant: () => void, modelBody: Buffer): typeof fetch {
  const download = nodeStreamFetch(modelBody);
  return (async (input: string | URL | Request) => {
    if (!String(input).endsWith(".json")) plant();
    return download(input);
  }) as typeof fetch;
}

test("a voices directory another account can write never receives a download", async () => {
  const { directory, paths } = scratch();

  try {
    mkdirSync(paths.voices, { recursive: true });
    chmodSync(paths.voices, 0o777);
    let fetched = 0;
    const fetchImpl = (async () => {
      fetched += 1;
      throw new Error("an untrusted directory must be refused before the download");
    }) as unknown as typeof fetch;

    const voice = entry();
    await assert.rejects(
      installVoice({ paths, fetchImpl, run: noSpawnRun() }, voice),
      /refusing to download into an untrusted directory: .* is not a private directory owned by this user/,
    );
    assert.equal(fetched, 0, "nothing may be fetched from an untrusted directory");
    assert.equal(existsSync(voiceModelPath(paths.voices, voice.id)), false, "no file may be written");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a symlink planted at the partial path cannot make the installer write its target", async () => {
  const { directory, paths } = scratch();

  try {
    mkdirSync(paths.voices, { recursive: true });
    const voice = entry();
    const victim = join(directory, "victim.txt");
    writeFileSync(victim, "keep me intact\n", { mode: 0o600 });
    const planted = `${voiceModelPath(paths.voices, voice.id)}.part-${process.pid}`;
    // Planted during the download, after the sweep of leftovers already ran.
    const fetchImpl = plantingFetch(() => symlinkSync(victim, planted), MODEL_BODY);

    await assert.rejects(
      installVoice({ paths, fetchImpl, run: noSpawnRun() }, voice),
      /EEXIST/,
      "an existing partial path must make the exclusive write fail",
    );
    assert.equal(readFileSync(victim, "utf8"), "keep me intact\n", "the link target must stay byte-identical");
    assert.equal(existsSync(voiceModelPath(paths.voices, voice.id)), false, "the model must not be published");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
