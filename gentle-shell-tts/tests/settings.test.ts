import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";

import { DEFAULT_SETTINGS, MAX_SETTINGS_BYTES, parseSettings, readSettings, writeSettings } from "../lib/settings.ts";
import { resolveTtsHome, ttsPaths } from "../lib/home.ts";
import { defaultVoiceFor, findVoice, voicesForLanguage } from "../lib/voice-catalog.ts";
import { pickPlayer, playerCandidates, resolveAudioPlan, resolveRuntimeDir } from "../lib/audio.ts";

test("malformed settings fall back to defaults field by field", () => {
  const parsed = parseSettings({
    backend: "nope",
    language: 42,
    maxChars: -5,
    chunkChars: 999999,
    lookahead: 99,
    voices: { es: "es_MX-claude-high", bad: 7 },
  });

  assert.equal(parsed.backend, "piper");
  assert.equal(parsed.language, DEFAULT_SETTINGS.language);
  assert.equal(parsed.maxChars, DEFAULT_SETTINGS.maxChars);
  assert.equal(parsed.chunkChars, DEFAULT_SETTINGS.chunkChars);
  assert.equal(parsed.lookahead, DEFAULT_SETTINGS.lookahead);
  assert.deepEqual(parsed.voices, { es: "es_MX-claude-high" });
});

test("settings round-trip with owner-only permissions", () => {
  const directory = mkdtempSync(join(tmpdir(), "tts-settings-"));
  const path = join(directory, "settings.json");

  try {
    writeSettings(path, { ...DEFAULT_SETTINGS, backend: "system", voices: { es: "es_ES-davefx-medium" } });
    const read = readSettings(path);

    assert.equal(read.backend, "system");
    assert.deepEqual(read.voices, { es: "es_ES-davefx-medium" });
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(readFileSync(path, "utf8").includes("gentle-shell-tts.settings/v1"), true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a missing settings file yields defaults", () => {
  const read = readSettings(join(tmpdir(), "tts-does-not-exist", "settings.json"));
  assert.deepEqual(read, DEFAULT_SETTINGS);
});

test("a link to an oversized settings file yields the defaults", () => {
  const directory = mkdtempSync(join(tmpdir(), "tts-settings-large-"));
  const path = join(directory, "settings.json");
  const big = join(directory, "big.json");

  try {
    const padding = "x".repeat(MAX_SETTINGS_BYTES);
    writeFileSync(big, `{"backend":"system","padding":"${padding}"}`, { mode: 0o600 });
    symlinkSync(big, path);

    assert.deepEqual(readSettings(path), DEFAULT_SETTINGS, "a file above the maximum is never parsed");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("settings in a directory another account owns are never read", () => {
  const directory = mkdtempSync(join(tmpdir(), "tts-settings-foreign-read-"));
  const path = join(directory, "settings.json");

  try {
    writeSettings(path, { ...DEFAULT_SETTINGS, backend: "system" });

    assert.equal(readSettings(path).backend, "system", "a private directory is read normally");
    assert.deepEqual(
      readSettings(path, { uid: userInfo().uid + 1 }),
      DEFAULT_SETTINGS,
      "another account's entry yields the defaults without being read",
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the TTS home follows the isolated override first", () => {
  assert.equal(resolveTtsHome({ GENTLE_TTS_HOME: "/tmp/tts-trial" }), "/tmp/tts-trial");

  const underConfig = resolveTtsHome({ GENTLE_PI_CONFIG_HOME: "/opt/config" });
  assert.equal(underConfig, "/opt/config/tts");

  const paths = ttsPaths("/home/user/tts", "/pkg/scripts/tts-worker.py");
  assert.equal(paths.settings, "/home/user/tts/settings.json");
  assert.equal(paths.workerScript, "/pkg/scripts/tts-worker.py");
});

test("an empty config-home variable falls through to the next candidate", () => {
  const fallback = join(homedir(), ".pi", "gentle-ai", "tts");

  assert.equal(resolveTtsHome({ GENTLE_PI_CONFIG_HOME: "", PI_CODING_AGENT_DIR: "/opt/config" }), "/opt/config/tts");
  assert.equal(resolveTtsHome({ GENTLE_PI_CONFIG_HOME: "  ", PI_CODING_AGENT_DIR: "/opt/config" }), "/opt/config/tts");
  assert.equal(resolveTtsHome({ GENTLE_PI_CONFIG_HOME: "", PI_CODING_AGENT_DIR: " " }), fallback);
  assert.equal(resolveTtsHome({ GENTLE_TTS_HOME: " " }), fallback);
});

test("every catalog voice is pinned by digest and size", () => {
  for (const voice of voicesForLanguage("es")) {
    assert.match(voice.modelSha256, /^[0-9a-f]{64}$/);
    assert.match(voice.configSha256, /^[0-9a-f]{64}$/);
    assert.equal(voice.modelBytes > 1_000_000, true, `${voice.id} has no pinned size`);
    assert.equal(voice.configBytes > 0, true, `${voice.id} has no pinned config size`);
    assert.match(voice.modelUrl, /^https:\/\//);
  }
});

test("the default Spanish voice is the configured one, else the best quality", () => {
  assert.equal(defaultVoiceFor("es")?.id, "es_MX-claude-high");
  assert.equal(defaultVoiceFor("es", { es: "es_ES-davefx-medium" })?.id, "es_ES-davefx-medium");
  assert.equal(defaultVoiceFor("es", { es: "not-a-voice" })?.id, "es_MX-claude-high");
  assert.equal(defaultVoiceFor("ja"), null);
  assert.equal(findVoice("es_ES-carlfm-x_low")?.quality, "x_low");
});

test("the audio player is chosen per platform", () => {
  assert.equal(pickPlayer("darwin", () => "/usr/bin/afplay")?.command, "afplay");
  assert.equal(
    pickPlayer("linux", (command) => (command === "aplay" ? "/usr/bin/aplay" : null))?.command,
    "aplay",
  );
  assert.deepEqual(
    playerCandidates("darwin").map((entry) => entry.command),
    ["afplay", "ffplay"],
  );
  assert.equal(pickPlayer("linux", () => null), null);
});

test("a missing runtime directory is resolved to null without sockets", () => {
  assert.equal(resolveRuntimeDir({ XDG_RUNTIME_DIR: "/nonexistent-tts" }, 1), null);
});

type DirFact = { uid: number; mode: number; kind: "dir" | "socket" | "file" };

/** Fake `stat` so the runtime-dir rules are tested without touching a real one. */
function fakeStat(entries: Record<string, DirFact>) {
  return (path: string) => {
    const fact = entries[path];
    if (fact === undefined) return null;
    return {
      uid: fact.uid,
      mode: fact.mode,
      isDirectory: () => fact.kind === "dir",
      isSocket: () => fact.kind === "socket",
    };
  };
}

test("a world-writable or foreign runtime dir is never trusted", () => {
  const uid = 1000;
  const worldWritable = fakeStat({
    "/tmp": { uid, mode: 0o1777, kind: "dir" },
    "/tmp/pipewire-0": { uid, mode: 0o600, kind: "socket" },
  });
  assert.equal(
    resolveRuntimeDir({ XDG_RUNTIME_DIR: "/tmp" }, uid, worldWritable),
    null,
    "a world-writable directory lets a local attacker plant the socket",
  );

  const privateTmp = fakeStat({
    "/tmp": { uid, mode: 0o700, kind: "dir" },
    "/tmp/pipewire-0": { uid, mode: 0o600, kind: "socket" },
  });
  assert.equal(
    resolveRuntimeDir({ XDG_RUNTIME_DIR: "/tmp" }, uid, privateTmp),
    "/tmp",
    "the injected stat must decide, not the real filesystem",
  );

  const groupWritable = fakeStat({
    "/run/user/1000": { uid, mode: 0o770, kind: "dir" },
    "/run/user/1000/pulse/native": { uid, mode: 0o600, kind: "socket" },
  });
  assert.equal(
    resolveRuntimeDir({}, uid, groupWritable),
    null,
    "a group-writable directory is reachable by other accounts",
  );

  const foreign = fakeStat({
    "/run/user/1000": { uid: 1001, mode: 0o700, kind: "dir" },
    "/run/user/1000/pulse/native": { uid: 1001, mode: 0o600, kind: "socket" },
  });
  assert.equal(resolveRuntimeDir({}, uid, foreign), null, "another account's runtime dir is not ours");

  const notADirectory = fakeStat({
    "/run/user/1000": { uid, mode: 0o644, kind: "file" },
    "/run/user/1000/pipewire-0": { uid, mode: 0o600, kind: "socket" },
  });
  assert.equal(resolveRuntimeDir({}, uid, notADirectory), null, "a candidate must be a directory");
});

test("an untrusted runtime dir never reaches the player environment", () => {
  const uid = 1000;
  const locate = (command: string) => (command === "pw-play" ? "/usr/bin/pw-play" : null);
  const untrusted = fakeStat({
    "/nonexistent-tts/run": { uid, mode: 0o1777, kind: "dir" },
    "/nonexistent-tts/run/pipewire-0": { uid, mode: 0o600, kind: "socket" },
  });

  const plan = resolveAudioPlan({ XDG_RUNTIME_DIR: "/nonexistent-tts/run" }, "linux", locate, untrusted, uid);

  assert.ok(plan !== null);
  assert.equal(
    "XDG_RUNTIME_DIR" in plan.env,
    false,
    "a rejected runtime dir must be dropped, not handed to the player",
  );
  assert.match(plan.note ?? "", /XDG_RUNTIME_DIR/);
  assert.match(plan.note ?? "", /no PipeWire or PulseAudio socket found/);
});

test("a trusted runtime dir is kept in the player environment", () => {
  const uid = 1000;
  const locate = (command: string) => (command === "pw-play" ? "/usr/bin/pw-play" : null);
  const trusted = fakeStat({
    "/nonexistent-tts/run": { uid, mode: 0o700, kind: "dir" },
    "/nonexistent-tts/run/pulse/native": { uid, mode: 0o600, kind: "socket" },
  });

  const plan = resolveAudioPlan({ XDG_RUNTIME_DIR: "/nonexistent-tts/run" }, "linux", locate, trusted, uid);

  assert.equal(plan?.env.XDG_RUNTIME_DIR, "/nonexistent-tts/run");
  assert.equal(plan?.note, undefined);
});

test("an owned, private runtime dir with a sound socket is accepted", () => {
  const uid = 1000;
  const pipewire = fakeStat({
    "/run/user/1000": { uid, mode: 0o700, kind: "dir" },
    "/run/user/1000/pipewire-0": { uid, mode: 0o600, kind: "socket" },
  });
  assert.equal(resolveRuntimeDir({}, uid, pipewire), "/run/user/1000");

  const pulse = fakeStat({
    "/run/user/1000/tts": { uid, mode: 0o700, kind: "dir" },
    "/run/user/1000/tts/pulse/native": { uid, mode: 0o600, kind: "socket" },
  });
  assert.equal(resolveRuntimeDir({ XDG_RUNTIME_DIR: "/run/user/1000/tts" }, uid, pulse), "/run/user/1000/tts");

  const noSocket = fakeStat({ "/run/user/1000": { uid, mode: 0o700, kind: "dir" } });
  assert.equal(resolveRuntimeDir({}, uid, noSocket), null, "a socket is still required");
});

/* ------------------------------------------------------------------ B2 */

test("settings are refused in a directory another account can write", () => {
  const directory = mkdtempSync(join(tmpdir(), "tts-settings-open-"));
  const path = join(directory, "settings.json");

  try {
    chmodSync(directory, 0o777);

    assert.throws(
      () => writeSettings(path, DEFAULT_SETTINGS),
      /private directory owned by this user/,
      "a world-writable directory lets an attacker pre-create the temp path",
    );
    assert.deepEqual(readdirSync(directory), [], "a refused write must not create anything");
  } finally {
    chmodSync(directory, 0o700);
    rmSync(directory, { recursive: true, force: true });
  }
});

test("settings are refused in a directory owned by another account", () => {
  const directory = mkdtempSync(join(tmpdir(), "tts-settings-foreign-"));
  const path = join(directory, "settings.json");

  try {
    assert.throws(
      () => writeSettings(path, DEFAULT_SETTINGS, { uid: userInfo().uid + 1 }),
      /private directory owned by this user/,
    );
    assert.deepEqual(readdirSync(directory), [], "a refused write must not create anything");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a pre-existing temp path is never followed", () => {
  const directory = mkdtempSync(join(tmpdir(), "tts-settings-symlink-"));
  const path = join(directory, "settings.json");
  const victim = join(directory, "victim.txt");
  const temporary = `${path}.tmp-${process.pid}`;

  try {
    writeFileSync(victim, "private notes\n", { mode: 0o600 });
    symlinkSync(victim, temporary);

    assert.throws(() => writeSettings(path, DEFAULT_SETTINGS), /EEXIST/);
    assert.equal(readFileSync(victim, "utf8"), "private notes\n", "the link target must be untouched");
    assert.equal(existsSync(path), false, "no settings file may be published");
    assert.equal(lstatSync(temporary).isSymbolicLink(), true, "another account's entry is left alone");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
