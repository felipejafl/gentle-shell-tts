/**
 * Pinned Piper voices.
 *
 * Every model and its config are pinned by URL, byte size and SHA-256, and the
 * installer refuses anything else. Adding a voice means adding the digests here,
 * verified against a real download; an unverified voice does not enter this list.
 */

export type VoiceEntry = {
  /** Catalog id, also the model file base name. */
  id: string;
  /** ISO language subtag used for detection and system-voice fallback. */
  language: string;
  /** Human-facing name shown in the menu. */
  label: string;
  /** Piper quality tier. */
  quality: "x_low" | "low" | "medium" | "high";
  modelUrl: string;
  configUrl: string;
  modelSha256: string;
  modelBytes: number;
  /** Digest of the voice config JSON, checked with the model. */
  configSha256: string;
  /** Exact byte size of that config, so an unbounded body is never written. */
  configBytes: number;
};

type PinnedVoice = Omit<VoiceEntry, "modelUrl" | "configUrl"> & { path: string };

const VOICES_BASE = "https://huggingface.co/rhasspy/piper-voices/resolve/main";

const PINNED: readonly PinnedVoice[] = [
  {
    id: "es_MX-claude-high",
    language: "es",
    label: "Spanish, Latin America (female, high quality)",
    quality: "high",
    path: "es/es_MX/claude/high/es_MX-claude-high",
    modelSha256: "3ef40a71ea63852cd8ab7e6fa7d2ecdcfa67a0b47c9c48e3f10e02ee02083ea0",
    modelBytes: 63122309,
    configSha256: "1afc81f703c0e4cb3b4d7c0dca096b8b54a98806807f0170cf5eb5557723c12d",
    configBytes: 4963,
  },
  {
    id: "es_MX-ald-medium",
    language: "es",
    label: "Spanish, Latin America (male)",
    quality: "medium",
    path: "es/es_MX/ald/medium/es_MX-ald-medium",
    modelSha256: "6ca4b9bc22b3fa19792c212822186fa0f34cb73c1bdced6be83e4038aa946e10",
    modelBytes: 63221984,
    configSha256: "94bd0137c7736b2b13ec5c04943e4a0a121b2793ad4bf20c64d625365839edc9",
    configBytes: 6173,
  },
  {
    id: "es_ES-carlfm-x_low",
    language: "es",
    label: "Spanish, Spain (male, fastest)",
    quality: "x_low",
    path: "es/es_ES/carlfm/x_low/es_ES-carlfm-x_low",
    modelSha256: "d69677323a907cd4963f42b29c20a98b5d6bfa7f3e64df339915e4650c00d125",
    modelBytes: 28130791,
    configSha256: "d9bdfa9ff01eb2bc9e62e7d2593939d1e4c4d8eb7cf75f972731539d12399966",
    configBytes: 4159,
  },
  {
    id: "es_ES-davefx-medium",
    language: "es",
    label: "Spanish, Spain (male)",
    quality: "medium",
    path: "es/es_ES/davefx/medium/es_ES-davefx-medium",
    modelSha256: "d2c9224e122321aac3c33343957fff4d0f465226cb74c66b0f520ca3f8c0dd07",
    modelBytes: 63221984,
    configSha256: "7d82d069eccca0f87963bd23c33166fe1ef6d24a6b231543931bfe692397f256",
    configBytes: 6175,
  },
  {
    id: "es_ES-sharvard-medium",
    language: "es",
    label: "Spanish, Spain (female)",
    quality: "medium",
    path: "es/es_ES/sharvard/medium/es_ES-sharvard-medium",
    modelSha256: "234dc4cf0fdb53ccb76b9b2c4d7ef1330364762674c1b78c1b62d8608c528a54",
    modelBytes: 76753841,
    configSha256: "c3d92a576c2fb5ac5120c9feeb6dd09e6577a564e20c75b91981ee1ceb441a90",
    configBytes: 6160,
  },
  {
    id: "en_US-lessac-medium",
    language: "en",
    label: "English (US, female)",
    quality: "medium",
    path: "en/en_US/lessac/medium/en_US-lessac-medium",
    modelSha256: "5efe09e69902187827af646e1a6e9d269dee769f9877d17b16b1b46eeaaf019f",
    modelBytes: 63201294,
    configSha256: "efe19c417bed055f2d69908248c6ba650fa135bc868b0e6abb3da181dab690a0",
    configBytes: 4885,
  },
];

export const VOICE_CATALOG: readonly VoiceEntry[] = PINNED.map((entry) => ({
  id: entry.id,
  language: entry.language,
  label: entry.label,
  quality: entry.quality,
  modelSha256: entry.modelSha256,
  modelBytes: entry.modelBytes,
  configSha256: entry.configSha256,
  configBytes: entry.configBytes,
  modelUrl: `${VOICES_BASE}/${entry.path}.onnx`,
  configUrl: `${VOICES_BASE}/${entry.path}.onnx.json`,
}));

/** Raw download paths, kept for the installer's progress messages. */
export const VOICE_SOURCES: Readonly<Record<string, string>> = Object.fromEntries(
  PINNED.map((entry) => [entry.id, entry.path]),
);

export function findVoice(voiceId: string): VoiceEntry | null {
  return VOICE_CATALOG.find((entry) => entry.id === voiceId) ?? null;
}

export function voicesForLanguage(language: string): VoiceEntry[] {
  return VOICE_CATALOG.filter((entry) => entry.language === language);
}

const QUALITY_RANK: Record<VoiceEntry["quality"], number> = {
  high: 4,
  medium: 3,
  low: 2,
  x_low: 1,
};

/**
 * Default voice for a language: the configured one when it exists and matches,
 * otherwise the highest-quality catalog entry for that language.
 */
export function defaultVoiceFor(
  language: string,
  configured: Record<string, string> = {},
): VoiceEntry | null {
  const configuredId = configured[language];
  if (configuredId !== undefined) {
    const entry = findVoice(configuredId);
    if (entry !== null && entry.language === language) return entry;
  }

  const candidates = voicesForLanguage(language);
  if (candidates.length === 0) return null;

  return [...candidates].sort(
    (left, right) => QUALITY_RANK[right.quality] - QUALITY_RANK[left.quality],
  )[0];
}

/** The catalog's best voice overall, for a language the catalog cannot read. */
export function bestCatalogVoice(): VoiceEntry | null {
  return [...VOICE_CATALOG].sort(
    (left, right) => QUALITY_RANK[right.quality] - QUALITY_RANK[left.quality],
  )[0] ?? null;
}

/** Languages the neural backend can read today. */
export function supportedLanguages(): string[] {
  return [...new Set(VOICE_CATALOG.map((entry) => entry.language))].sort();
}
