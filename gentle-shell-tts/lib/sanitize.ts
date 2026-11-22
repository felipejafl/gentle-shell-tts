/**
 * Turn a Markdown assistant answer into text worth hearing.
 *
 * Rules of thumb: never read markup, never read a URL, never read a code block
 * unless asked, keep the prose order, and end each piece with punctuation so the
 * synthesizer produces a natural fall.
 */

export type SanitizeOptions = {
  /** Hard cap on characters read. */
  maxChars: number;
  /** Drop fenced code blocks entirely instead of reading their content. */
  skipCodeBlocks: boolean;
};

const ANSI_PATTERN = /\u001b\[[0-9;]*[A-Za-z]/g;
const FENCED_CODE_PATTERN = /```[^\n]*\n?[\s\S]*?```/g;
const HTML_PATTERN = /<\/?[a-z][^>]*>/gi;
const IMAGE_OR_LINK_PATTERN = /!?\[([^\]]*)\]\((?:[^)\s]+)(?:\s+"[^"]*")?\)/g;
const BARE_URL_PATTERN = /\b(?:https?:\/\/|www\.)\S+/gi;
const TABLE_SEPARATOR_PATTERN = /^\s*\|?[\s:|-]{3,}\|?\s*$/gm;
const HEADING_PATTERN = /^\s{0,3}#{1,6}\s+/gm;
const BLOCKQUOTE_PATTERN = /^\s{0,3}>\s?/gm;
const LIST_MARKER_PATTERN = /^\s{0,3}(?:[-*+]|\d+[.)])\s+/gm;
const RULE_PATTERN = /^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/gm;
const EMPHASIS_PATTERN = /(\*{1,3}|_{1,3}|~~|`)/g;

/** Collapse runs of whitespace into single spaces and trim the ends. */
function collapse(text: string): string {
  return text.replace(/[ \t\f\v]+/g, " ").replace(/\s*\n\s*/g, "\n").trim();
}

/** Keep text up to `maxChars`, ending at a sentence boundary when possible. */
export function boundText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;

  const window = text.slice(0, maxChars);
  const lastStop = Math.max(
    window.lastIndexOf(". "),
    window.lastIndexOf("! "),
    window.lastIndexOf("? "),
    window.lastIndexOf("… "),
  );

  if (lastStop > maxChars * 0.4) {
    return window.slice(0, lastStop + 1).trim();
  }

  const lastSpace = window.lastIndexOf(" ");
  return `${(lastSpace > 0 ? window.slice(0, lastSpace) : window).trim()}…`;
}

/** Markdown answer → prose for the synthesizer. */
export function toSpeakable(input: string, options: SanitizeOptions): string {
  let text = input.replace(/\r\n?/g, "\n").replace(ANSI_PATTERN, "");

  if (options.skipCodeBlocks) {
    text = text.replace(FENCED_CODE_PATTERN, "\n");
  } else {
    text = text.replace(FENCED_CODE_PATTERN, (block) =>
      block.replace(/^```[^\n]*\n?/, "").replace(/```$/, ""),
    );
  }

  text = text
    .replace(HTML_PATTERN, " ")
    .replace(IMAGE_OR_LINK_PATTERN, "$1")
    .replace(BARE_URL_PATTERN, " ")
    .replace(TABLE_SEPARATOR_PATTERN, "")
    .replace(HEADING_PATTERN, "")
    .replace(BLOCKQUOTE_PATTERN, "")
    .replace(LIST_MARKER_PATTERN, "")
    .replace(RULE_PATTERN, "")
    .replace(EMPHASIS_PATTERN, "")
    .replace(/\|/g, ", ")
    .replace(/[*•·]/g, " ")
    .replace(/[–—]/g, ", ");

  text = collapse(text).replace(/\n+/g, "\n");
  const bounded = boundText(text.trim(), options.maxChars);
  return ensureTerminalPunctuation(bounded);
}

/** Guarantee the last character asks for a sentence fall. */
export function ensureTerminalPunctuation(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length === 0) return "";
  return /[.!?…:]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

/**
 * Split prose into speakable pieces: one sentence each when possible, and a
 * longer sentence is cut at a comma or space so no single file grows unbounded.
 */
export function splitSentences(text: string, chunkChars: number): string[] {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length === 0) return [];

  const pieces: string[] = [];
  const sentences = normalized.match(/[^.!?…]+[.!?…]+[\])"']?|\S[^.!?…]*$/g) ?? [normalized];

  for (const raw of sentences) {
    let sentence = raw.trim();
    while (sentence.length > chunkChars) {
      let cut = sentence.lastIndexOf(", ", chunkChars);
      if (cut < chunkChars * 0.4) cut = sentence.lastIndexOf(" ", chunkChars);
      if (cut <= 0) cut = chunkChars;
      pieces.push(sentence.slice(0, cut + 1).trim());
      sentence = sentence.slice(cut + 1).trim();
    }
    if (sentence.length > 0) pieces.push(sentence);
  }

  return pieces.filter((piece) => /\p{L}|\p{N}/u.test(piece));
}
