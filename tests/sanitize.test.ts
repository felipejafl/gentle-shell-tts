import { test } from "node:test";
import assert from "node:assert/strict";

import { boundText, ensureTerminalPunctuation, splitSentences, toSpeakable } from "../lib/sanitize.ts";

const baseOptions = { maxChars: 6000, skipCodeBlocks: true };

test("markdown answer loses its markup and keeps the prose", () => {
  const source = [
    "## Resumen",
    "",
    "El **parser** acepta `--verbose` y devuelve _código 0_.",
    "",
    "- primer punto",
    "- segundo punto",
    "",
    "Ver [la guía](https://example.com/guia) para más detalle.",
  ].join("\n");

  const spoken = toSpeakable(source, baseOptions);

  assert.equal(spoken.includes("**"), false);
  assert.equal(spoken.includes("`"), false);
  assert.equal(spoken.includes("##"), false);
  assert.equal(spoken.includes("https://"), false);
  assert.equal(spoken.includes("- primer"), false);
  assert.match(spoken, /la guía/);
  assert.match(spoken, /parser/);
  assert.equal(spoken.endsWith("."), true);
});

test("fenced code blocks are skipped when asked and read when not", () => {
  const source = "Antes.\n\n```bash\nnpm run build\n```\n\nDespués.";

  const skipped = toSpeakable(source, baseOptions);
  assert.equal(skipped.includes("npm run build"), false);
  assert.match(skipped, /Antes/);
  assert.match(skipped, /Después|Despues/);

  const read = toSpeakable(source, { ...baseOptions, skipCodeBlocks: false });
  assert.match(read, /npm run build/);
});

test("tables and rules do not read their pipes or dashes", () => {
  const source = ["| a | b |", "|---|---|", "| 1 | 2 |", "", "---", "Fin."].join("\n");
  const spoken = toSpeakable(source, baseOptions);

  assert.equal(spoken.includes("|"), false);
  assert.equal(spoken.includes("---"), false);
  assert.match(spoken, /Fin\./);
});

test("terminal punctuation is guaranteed once", () => {
  assert.equal(ensureTerminalPunctuation("hola"), "hola.");
  assert.equal(ensureTerminalPunctuation("hola."), "hola.");
  assert.equal(ensureTerminalPunctuation("¿qué?"), "¿qué?");
  assert.equal(ensureTerminalPunctuation("   "), "");
});

test("long text is cut at a sentence boundary", () => {
  const text = "Primera oración corta. Segunda oración que también aparece. Tercera que ya no entra.";
  const bounded = boundText(text, 40);

  assert.equal(bounded.length <= 41, true, `unexpected length ${bounded.length}`);
  assert.match(bounded, /Primera|Segunda/);
  assert.equal(/Tercera/.test(bounded), false);
});

test("sentences split on punctuation and long ones split on commas", () => {
  const pieces = splitSentences("Uno. Dos, tres, cuatro, cinco, seis, siete, ocho, nueve. Fin.", 20);

  assert.equal(pieces[0], "Uno.");
  assert.equal(pieces.at(-1), "Fin.");
  for (const piece of pieces) {
    assert.equal(piece.length <= 21, true, `piece too long: ${piece}`);
  }
});

test("a piece with no letters or digits is dropped", () => {
  assert.deepEqual(splitSentences("... --- ...", 100), []);
});
