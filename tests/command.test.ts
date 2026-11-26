import { test } from "node:test";
import assert from "node:assert/strict";

import { installReport, installTargets } from "../lib/command.ts";
import { DEFAULT_SETTINGS } from "../lib/settings.ts";

test("install targets the voice chosen for every configured language", () => {
  const english = installTargets({
    ...DEFAULT_SETTINGS,
    language: "auto",
    voices: { en: "en_US-lessac-medium" },
  });

  assert.deepEqual(
    english.map((voice) => voice.id),
    ["en_US-lessac-medium", "es_MX-claude-high"],
    "a chosen English voice must be reachable when the language is auto",
  );

  const both = installTargets({
    ...DEFAULT_SETTINGS,
    language: "auto",
    voices: { en: "en_US-lessac-medium", es: "es_ES-carlfm-x_low" },
  });

  assert.deepEqual(
    both.map((voice) => voice.id).sort(),
    ["en_US-lessac-medium", "es_ES-carlfm-x_low"],
    "every configured language keeps its own voice",
  );
});

test("install targets every catalog language when the language is auto", () => {
  const targets = installTargets({
    ...DEFAULT_SETTINGS,
    language: "auto",
    fallbackLanguage: "es",
    voices: {},
  });

  assert.deepEqual(targets.map((voice) => voice.id), ["en_US-lessac-medium", "es_MX-claude-high"], "auto may read any catalog language");
});

test("install targets the explicit language even without a configured voice", () => {
  const targets = installTargets({
    ...DEFAULT_SETTINGS,
    language: "en",
    voices: {},
  });

  assert.deepEqual(targets.map((voice) => voice.id), ["en_US-lessac-medium"]);
});

test("a configured voice equal to the default is installed once", () => {
  const targets = installTargets({
    ...DEFAULT_SETTINGS,
    language: "en",
    fallbackLanguage: "en",
    voices: { en: "en_US-lessac-medium" },
  });

  assert.deepEqual(targets.map((voice) => voice.id), ["en_US-lessac-medium"]);
});

test("the install report says which voices downloaded and which were present", () => {
  const report = installReport(true, [
    { voiceId: "en_US-lessac-medium", downloaded: true },
    { voiceId: "es_ES-carlfm-x_low", downloaded: false },
  ]);

  assert.match(report, /runtime already present/);
  assert.match(report, /en_US-lessac-medium: downloaded/);
  assert.match(report, /es_ES-carlfm-x_low: already present/);

  const fresh = installReport(false, [{ voiceId: "en_US-lessac-medium", downloaded: true }]);
  assert.match(fresh, /runtime installed/);
});
