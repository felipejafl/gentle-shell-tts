/**
 * Language detection for choosing the voice that reads an answer.
 *
 * The text being read is the only signal: the answer language follows the user
 * language because the assistant replies in it. Detection is a bounded
 * stopword-and-diacritics score, never a model call, and an unclear result
 * falls back to the configured language.
 */

export type LanguageGuess = {
  language: string;
  confidence: number;
};

const STOPWORDS: Record<string, string[]> = {
  es: [
    "que", "de", "no", "el", "la", "los", "las", "un", "una", "es", "y", "en", "por",
    "para", "con", "sin", "como", "pero", "más", "mas", "esto", "esta", "este", "hay",
    "se", "su", "lo", "al", "del", "muy", "ya", "vos", "tenés", "podés", "querés",
  ],
  en: [
    "the", "and", "of", "to", "in", "is", "that", "it", "for", "with", "on", "as",
    "this", "are", "be", "you", "not", "have", "but", "from", "they", "will", "can",
  ],
  pt: [
    "que", "não", "nao", "uma", "para", "com", "isso", "os", "as", "do", "da", "em",
    "por", "mais", "como", "você", "voce", "está", "esta", "são", "sao", "muito",
  ],
  fr: [
    "les", "des", "une", "est", "que", "pour", "avec", "pas", "dans", "sur", "vous",
    "nous", "cette", "sont", "mais", "plus", "comme", "être", "etre", "au", "aux",
  ],
  de: [
    "der", "die", "das", "und", "ist", "nicht", "mit", "für", "fur", "auf", "ein",
    "eine", "auch", "aber", "sind", "wird", "wie", "dem", "den", "von", "zu",
  ],
  it: [
    "che", "di", "non", "il", "la", "un", "una", "è", "e", "per", "con", "come",
    "questo", "questa", "sono", "più", "piu", "anche", "ma", "del", "della",
  ],
};

const DIACRITIC_HINTS: Array<{ language: string; pattern: RegExp; weight: number }> = [
  { language: "es", pattern: /[ñ¿¡]/g, weight: 3 },
  { language: "pt", pattern: /[ãõç]/g, weight: 3 },
  { language: "fr", pattern: /[èêëàâùûôîïœ]/g, weight: 2 },
  { language: "de", pattern: /[äöüß]/g, weight: 3 },
  { language: "it", pattern: /[ìòù]/g, weight: 2 },
];

function countWords(text: string): number {
  const words = text.toLowerCase().match(/[\p{L}\p{M}]+/gu);
  return words === null ? 0 : words.length;
}

/**
 * Score every known language and return the winner.
 *
 * `confidence` is the winner's share of the total score, so a mixed or very
 * short text scores low and the caller keeps its configured language.
 */
export function detectLanguage(text: string): LanguageGuess {
  const haystack = text.toLowerCase();
  const words = new Set(haystack.match(/[\p{L}\p{M}]+/gu) ?? []);
  const scores = new Map<string, number>();

  for (const [language, stopwords] of Object.entries(STOPWORDS)) {
    let score = 0;
    for (const word of stopwords) {
      if (words.has(word)) score += 1;
    }
    scores.set(language, score);
  }

  for (const hint of DIACRITIC_HINTS) {
    const matches = haystack.match(hint.pattern);
    if (matches !== null && scores.has(hint.language)) {
      scores.set(hint.language, (scores.get(hint.language) ?? 0) + matches.length * hint.weight);
    }
  }

  let winner = "";
  let winnerScore = 0;
  let total = 0;
  for (const [language, score] of scores) {
    total += score;
    if (score > winnerScore) {
      winner = language;
      winnerScore = score;
    }
  }

  if (winner === "" || winnerScore === 0 || total === 0) {
    return { language: "", confidence: 0 };
  }

  const confidence = winnerScore / total;
  if (countWords(text) < 4) {
    return { language: winner, confidence: confidence * 0.5 };
  }

  return { language: winner, confidence };
}

/**
 * Resolve the language to read with: the configured language wins unless it is
 * `auto`, then detection decides above the confidence threshold.
 */
export function resolveLanguage(
  text: string,
  settings: { language: string; fallbackLanguage: string },
  minimumConfidence = 0.4,
): string {
  if (settings.language !== "auto") return settings.language;

  const guess = detectLanguage(text);
  if (guess.language !== "" && guess.confidence >= minimumConfidence) {
    return guess.language;
  }

  return settings.fallbackLanguage;
}
