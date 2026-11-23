/**
 * Installer: the Python runtime with Piper, and the pinned voice models.
 *
 * Everything is explicit and verifiable: a virtual environment instead of the
 * system Python, an exact piper version, and voice files whose size and SHA-256
 * must match the catalog before they are published. Nothing is installed at
 * import time; the user starts an install from the command.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, type WriteStream } from "node:fs";
import { dirname, join } from "node:path";
import { finished, pipeline } from "node:stream/promises";

import type { TtsPaths } from "./home.ts";
import { voiceConfigPath, voiceModelPath } from "./home.ts";
import { currentUid, isPrivateDirectory, isPrivateFile, readBoundedFile, statReal, type StatFn } from "./trust.ts";
import type { VoiceEntry } from "./voice-catalog.ts";

export const INSTALL_MARKER_SCHEMA = "gentle-shell-tts.install/v1";
export const PIPER_VERSION = "1.8.0";

/** Largest install marker accepted; a real one is a few kilobytes. */
export const MAX_MARKER_BYTES = 64 * 1024;

export type RunResult = {
  code: number;
  stdout: string;
  stderr: string;
  /** Set when the process was killed by a signal instead of exiting. */
  signal?: string | null;
};

export type RunFn = (
  command: string,
  args: string[],
  options?: { env?: NodeJS.ProcessEnv; cwd?: string; onLine?: (line: string) => void },
) => Promise<RunResult>;

export type InstallDeps = {
  paths: TtsPaths;
  run?: RunFn;
  fetchImpl?: typeof fetch;
  progress?: (message: string) => void;
  /** Interpreter used to create the virtual environment. */
  pythonCommand?: string;
  piperVersion?: string;
  /** Ambient environment the pip step is pinned on top of. */
  env?: NodeJS.ProcessEnv;
  /** Injected so the interpreter trust check never probes the real filesystem. */
  stat?: StatFn;
};

export type InstallMarker = {
  schema: string;
  piperVersion: string;
  installedAt: string;
  voices: Record<string, { modelSha256: string; modelBytes: number }>;
};

/** Injected so a test can read a marker as another account without a real one. */
export type ReadMarkerDeps = {
  stat?: StatFn;
  uid?: number;
};

/** Run one command, streaming stdout and stderr lines to `onLine`. */
export const runCommand: RunFn = (command, args, options = {}) =>
  new Promise<RunResult>((resolve, reject) => {
    const child = spawn(command, args, { env: options.env ?? process.env, cwd: options.cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";

    child.stdout?.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      stdout += text;
      for (const line of text.split("\n")) {
        if (line.trim().length > 0) options.onLine?.(line.trim());
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      stderr += text;
      for (const line of text.split("\n")) {
        if (line.trim().length > 0) options.onLine?.(line.trim());
      }
    });

    child.once("error", reject);
    child.once("exit", (code, signal) => {
      resolve({ code: code ?? 1, stdout, stderr, signal });
    });
  });

export function readInstallMarker(paths: TtsPaths, deps: ReadMarkerDeps = {}): InstallMarker | null {
  const stat = deps.stat ?? statReal;
  const uid = deps.uid ?? currentUid();
  try {
    // The same treatment settings get: a shared home would let another account
    // point the path at a file of its own, so nothing is read before the check,
    // and never more than a real marker could weigh.
    if (!isPrivateDirectory(paths.home, uid, stat) || !isPrivateFile(paths.installMarker, uid, stat)) {
      return null;
    }
    const parsed = JSON.parse(readBoundedFile(paths.installMarker, MAX_MARKER_BYTES)) as InstallMarker;
    if (parsed.schema !== INSTALL_MARKER_SCHEMA || typeof parsed.piperVersion !== "string") return null;
    return { ...parsed, voices: parsed.voices ?? {} };
  } catch {
    return null;
  }
}

function writeJsonAtomically(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp-${process.pid}`;
  try {
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

// `-I` plus a working directory outside the repository: else the current
// directory is on `sys.path` and a `piper.py` beside the source would run as us.

/** True when the virtual environment already has an importable `piper`. */
export async function isRuntimeInstalled(
  paths: TtsPaths,
  run: RunFn = runCommand,
  stat: StatFn = statReal,
): Promise<boolean> {
  if (stat(paths.venvPython) === null) return false;
  assertTrustedExecutable(paths, paths.venvPython, "an interpreter", stat);
  return run(paths.venvPython, ["-I", "-c", "import piper, onnxruntime"], { cwd: paths.home })
    .then((result) => result.code === 0)
    .catch(() => false);
}

/**
 * Why an executable inside the venv must not run, or null when it is safe.
 *
 * The interpreter sits at a predictable path (`$GENTLE_TTS_HOME/venv/bin/python`),
 * and an isolated trial often points the home at a shared temp directory, so
 * another local account could plant it and run code as this user.
 */
function trustReason(
  paths: TtsPaths,
  executable: string,
  stat: StatFn,
  uid: number,
): string | null {
  const venvDir = dirname(dirname(executable));
  if (!isPrivateDirectory(paths.home, uid, stat)) {
    return `the TTS home ${paths.home} is not a private directory owned by this user`;
  }
  if (!isPrivateDirectory(venvDir, uid, stat)) {
    return `the virtual environment ${venvDir} is not a private directory owned by this user`;
  }
  if (!isPrivateFile(executable, uid, stat)) {
    return `the file ${executable} is not private and owned by this user`;
  }
  return null;
}

/**
 * Refuse to run an executable from an untrusted directory.
 *
 * A missing file is not a risk (nothing can run), so only an existing one is
 * checked: the caller's spawn then fails for the missing file as before.
 */
function assertTrustedExecutable(
  paths: TtsPaths,
  executable: string,
  what: string,
  stat: StatFn,
  uid: number = currentUid(),
): void {
  if (stat(executable) === null) return;
  const reason = trustReason(paths, executable, stat, uid);
  if (reason !== null) {
    throw new Error(`refusing to run ${what} from an untrusted directory: ${reason}`);
  }
}

/** Run a venv executable only after its directory passed the trust check. */
function runVenvExecutable(
  paths: TtsPaths,
  executable: string,
  what: string,
  args: string[],
  run: RunFn,
  stat: StatFn,
  options?: { env?: NodeJS.ProcessEnv; onLine?: (line: string) => void },
): Promise<RunResult> {
  assertTrustedExecutable(paths, executable, what, stat);
  return run(executable, args, options);
}

/**
 * What the virtual environment probe found.
 *
 * `broken` is a real, repairable state: the interpreter cannot run or has no
 * pip. `failed` means the probe itself did not run (a spawn error, an
 * OOM-killed child), which says nothing about the environment it probed.
 */
type VenvProbe = "usable" | "broken" | "failed";

/** True when the virtual environment really works: it runs and pip is importable. */
async function probeVenv(paths: TtsPaths, run: RunFn, stat: StatFn): Promise<VenvProbe> {
  if (stat(paths.venvPython) === null) return "broken";
  assertTrustedExecutable(paths, paths.venvPython, "an interpreter", stat);
  try {
    const result = await run(paths.venvPython, ["-I", "-c", "import pip"], { cwd: paths.home });
    if (result.signal != null) return "failed";
    return result.code === 0 ? "usable" : "broken";
  } catch {
    return "failed";
  }
}

/** Drop `<tts home>/venv`, the only directory this can ever remove. */
function removeVenv(paths: TtsPaths): void {
  rmSync(join(paths.home, "venv"), { recursive: true, force: true });
}

/**
 * Create the TTS home private and keep it that way.
 *
 * `mkdir` obeys the umask, so a common 002 leaves a new home at 0775 and every
 * later install would refuse it. This is the extension's own data directory, so
 * one our user owns is tightened instead; only another account's is refused.
 */
function prepareHome(paths: TtsPaths, stat: StatFn): void {
  const uid = currentUid();
  const refused = `refusing to install into an untrusted directory: ${paths.home} is not private and owned by this user`;
  mkdirSync(paths.home, { recursive: true, mode: 0o700 });

  const facts = stat(paths.home);
  // A link is somebody else's directory, and a chmod would follow it.
  if (facts === null || !facts.isDirectory() || facts.uid !== uid) throw new Error(refused);
  if (!isPrivateDirectory(paths.home, uid, stat)) chmodSync(paths.home, 0o700);
  if (!isPrivateDirectory(paths.home, uid, stat)) throw new Error(refused);
}

/** Create the virtual environment and install the pinned Piper version. */
export async function installRuntime(deps: InstallDeps): Promise<void> {
  const run = deps.run ?? runCommand;
  const stat = deps.stat ?? statReal;
  const progress = deps.progress ?? (() => {});
  const piperVersion = deps.piperVersion ?? PIPER_VERSION;
  const python = deps.pythonCommand ?? "python3";

  prepareHome(deps.paths, stat);

  // A `python3 -m venv` that failed halfway (no python3-venv, a full disk) leaves
  // an interpreter that later runs mistake for installed and then fail at pip for
  // ever: remove it and say why, so the next attempt recreates it. A probe that
  // could not run proves nothing, so it never deletes a working environment.
  if (existsSync(deps.paths.venvPython)) {
    const venvDir = join(deps.paths.home, "venv");
    const probe = await probeVenv(deps.paths, run, stat);
    if (probe === "broken") {
      removeVenv(deps.paths);
      throw new Error(
        `the Python environment in ${venvDir} is not usable (its interpreter or pip is broken); it was removed, run the install again`,
      );
    }
    if (probe === "failed") {
      throw new Error(
        `could not check the Python environment in ${venvDir}: the probe did not run; nothing was removed, run the install again`,
      );
    }
  }

  if (!existsSync(deps.paths.venvPython)) {
    progress(`Creating Python environment in ${join(deps.paths.home, "venv")}`);
    const created = await run(python, ["-I", "-m", "venv", join(deps.paths.home, "venv")], {
      cwd: deps.paths.home,
      onLine: (line) => progress(line),
    });
    if (created.code !== 0) {
      removeVenv(deps.paths);
      throw new Error(
        `could not create the Python environment; install python3 with venv support (Ubuntu: python3-venv). ${created.stderr.trim()}`,
      );
    }
  }

  const marker = readInstallMarker(deps.paths, { stat });
  if (marker?.piperVersion === piperVersion && (await isRuntimeInstalled(deps.paths, run, stat))) {
    progress(`Piper ${piperVersion} already installed`);
    return;
  }

  progress(`Installing piper-tts ${piperVersion} (one time, about 50 MB)`);
  // Never let pip keep a download cache in the user's home, and never let it
  // build from a source distribution: both are unpinned and unreproducible.
  const pipCache = join(deps.paths.home, "pip-cache");
  mkdirSync(pipCache, { recursive: true });
  const installed = await runVenvExecutable(
    deps.paths,
    deps.paths.venvPython,
    "an interpreter",
    [
      "-I",
      "-m",
      "pip",
      "install",
      "--disable-pip-version-check",
      "--no-input",
      "--only-binary=:all:",
      `piper-tts==${piperVersion}`,
    ],
    run,
    stat,
    {
      env: { ...(deps.env ?? process.env), PIP_NO_CACHE_DIR: "1", XDG_CACHE_HOME: pipCache },
      cwd: deps.paths.home,
      onLine: (line) => progress(line),
    },
  );
  if (installed.code !== 0) {
    throw new Error(`pip install piper-tts failed: ${installed.stderr.trim() || installed.stdout.trim()}`);
  }

  const check = await runVenvExecutable(
    deps.paths,
    deps.paths.venvPython,
    "an interpreter",
    ["-I", "-c", "import piper, onnxruntime"],
    run,
    stat,
    { cwd: deps.paths.home },
  );
  if (check.code !== 0) {
    // pip exited 0 but the package does not import: keeping the environment
    // would make every later install see pip as satisfied and repeat this
    // failure for ever, so drop it and let the next attempt start clean.
    removeVenv(deps.paths);
    throw new Error(
      `installed piper is not importable in ${join(deps.paths.home, "venv")}: it was removed, run the install again. ${check.stderr.trim()}`,
    );
  }

  writeJsonAtomically(deps.paths.installMarker, {
    ...(marker ?? {}),
    schema: INSTALL_MARKER_SCHEMA,
    piperVersion,
    installedAt: new Date().toISOString(),
    voices: marker?.voices ?? {},
  } satisfies InstallMarker);
}

/** Delete one partial download once its write stream has really closed. */
async function removePartial(path: string, sink: WriteStream): Promise<void> {
  // A write stream that is still opening recreates the file after it was
  // removed, so wait for it to close before dropping the partial download.
  await finished(sink).catch(() => {});
  rmSync(path, { force: true });
}

async function downloadVerified(
  url: string,
  destination: string,
  expected: { bytes: number | null; sha256: string },
  fetchImpl: typeof fetch,
  progress: (message: string) => void,
): Promise<void> {
  mkdirSync(dirname(destination), { recursive: true });
  const temporary = `${destination}.part-${process.pid}`;

  const response = await fetchImpl(url);
  if (!response.ok || response.body === null) {
    throw new Error(`download failed (${response.status}) for ${url}`);
  }

  progress(`Downloading ${url.split("/").pop()}`);
  const hash = createHash("sha256");
  let received = 0;

  // `fetch` returns a web ReadableStream, which has no `on`/`destroy`; count
  // and hash in one async iterator that both stream flavours support, and drop
  // a partial file when the download is abandoned for any reason.
  const source = response.body as unknown as AsyncIterable<Uint8Array>;
  // `wx` and an owner-only mode: the path is predictable, so a link or a file
  // another account planted there must make the write fail instead of being
  // followed into an arbitrary file of this user.
  const sink = createWriteStream(temporary, { flags: "wx", mode: 0o600 });

  try {
    await pipeline(
      async function* (): AsyncGenerator<Uint8Array> {
        for await (const chunk of source) {
          received += chunk.byteLength;
          if (expected.bytes !== null && received > expected.bytes) {
            throw new Error(`download exceeded its pinned size for ${url}`);
          }
          hash.update(chunk);
          yield chunk;
        }
      },
      sink,
    );
  } catch (error) {
    await removePartial(temporary, sink);
    throw error;
  }

  const digest = hash.digest("hex");
  if (expected.bytes !== null && received !== expected.bytes) {
    rmSync(temporary, { force: true });
    throw new Error(`size mismatch for ${url}: expected ${expected.bytes} bytes, received ${received}`);
  }
  if (digest !== expected.sha256) {
    rmSync(temporary, { force: true });
    throw new Error(`digest mismatch for ${url}: expected ${expected.sha256}, received ${digest}`);
  }

  renameSync(temporary, destination);
}

/** True when a verified voice is present at its final paths. */
export function isVoiceInstalled(paths: TtsPaths, voice: VoiceEntry): boolean {
  const model = voiceModelPath(paths.voices, voice.id);
  const config = voiceConfigPath(paths.voices, voice.id);
  if (!existsSync(model) || !existsSync(config)) return false;

  try {
    return statSync(model).size === voice.modelBytes;
  } catch {
    return false;
  }
}

/** Drop `<file>.part-*` leftovers from downloads that were interrupted. */
function sweepPartialDownloads(voicesDir: string): void {
  let names: string[];
  try {
    names = readdirSync(voicesDir);
  } catch {
    return;
  }
  for (const name of names) {
    if (name.includes(".part-")) rmSync(join(voicesDir, name), { force: true });
  }
}

/** Download and verify one voice; returns true when it downloaded now. */
export async function installVoice(deps: InstallDeps, voice: VoiceEntry): Promise<boolean> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const progress = deps.progress ?? (() => {});

  if (isVoiceInstalled(deps.paths, voice)) return false;

  // The voices directory is where a planted entry turns the next download into
  // a write somewhere else, so it must be ours and private before any write.
  mkdirSync(deps.paths.voices, { recursive: true, mode: 0o700 });
  if (!isPrivateDirectory(deps.paths.voices, currentUid(), deps.stat ?? statReal)) {
    throw new Error(
      `refusing to download into an untrusted directory: ${deps.paths.voices} is not a private directory owned by this user`,
    );
  }

  sweepPartialDownloads(deps.paths.voices);

  const configPath = voiceConfigPath(deps.paths.voices, voice.id);
  const modelPath = voiceModelPath(deps.paths.voices, voice.id);

  await downloadVerified(
    voice.configUrl,
    configPath,
    { bytes: voice.configBytes, sha256: voice.configSha256 },
    fetchImpl,
    progress,
  );

  try {
    await downloadVerified(
      voice.modelUrl,
      modelPath,
      { bytes: voice.modelBytes, sha256: voice.modelSha256 },
      fetchImpl,
      progress,
    );
  } catch (error) {
    // The config was published first: leaving it behind would make the next run
    // look half installed instead of starting from a clean directory.
    rmSync(configPath, { force: true });
    throw error;
  }

  const marker = readInstallMarker(deps.paths, { stat: deps.stat ?? statReal }) ?? {
    schema: INSTALL_MARKER_SCHEMA,
    piperVersion: PIPER_VERSION,
    installedAt: new Date().toISOString(),
    voices: {},
  };
  marker.voices[voice.id] = { modelSha256: voice.modelSha256, modelBytes: voice.modelBytes };
  writeJsonAtomically(deps.paths.installMarker, marker);

  return true;
}

/** Both the runtime and one voice ready to speak. */
export async function ensureReady(
  deps: InstallDeps,
  voice: VoiceEntry,
): Promise<{ runtimeInstalled: boolean; voiceInstalledNow: boolean }> {
  const run = deps.run ?? runCommand;
  const stat = deps.stat ?? statReal;
  const piperVersion = deps.piperVersion ?? PIPER_VERSION;
  // The import probe proves `piper` loads, not which version is installed: an
  // older, importable runtime would be reported ready and never reach the
  // version check inside the installer, so the marker's pinned version decides.
  const marker = readInstallMarker(deps.paths, { stat });
  const runtimeInstalled =
    marker?.piperVersion === piperVersion && (await isRuntimeInstalled(deps.paths, run, stat));
  if (!runtimeInstalled) await installRuntime(deps);
  const voiceInstalledNow = await installVoice(deps, voice);
  return { runtimeInstalled, voiceInstalledNow };
}
