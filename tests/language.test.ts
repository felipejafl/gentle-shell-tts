import { test } from "node:test";
import assert from "node:assert/strict";

import { detectLanguage, resolveLanguage } from "../lib/language.ts";

test("a Spanish answer is detected as Spanish", () => {
  const guess = detectLanguage(
    "La respuesta que tenés que mirar no está en el archivo, pero podés buscarla en el índice del proyecto.",
  );
  assert.equal(guess.language, "es");
  assert.equal(guess.confidence > 0.5, true);
});

test("an English answer is detected as English", () => {
  const guess = detectLanguage(
    "The parser that you should read is not in the file, and it is not in the index of this project either.",
  );
  assert.equal(guess.language, "en");
  assert.equal(guess.confidence > 0.5, true);
});

test("diacritics alone are enough to lean Spanish", () => {
  const guess = detectLanguage("¿Está ñoño? ¡Sí!");
  assert.equal(guess.language, "es");
});

test("no usable signal yields an empty guess", () => {
  assert.deepEqual(detectLanguage("1234 !!! ----"), { language: "", confidence: 0 });
});

test("a configured language wins over detection", () => {
  assert.equal(
    resolveLanguage("The answer is in English here.", { language: "es", fallbackLanguage: "es" }),
    "es",
  );
});

test("auto uses detection, and the fallback when unsure", () => {
  assert.equal(
    resolveLanguage("this is clearly an english sentence with the words of the language", {
      language: "auto",
      fallbackLanguage: "es",
    }),
    "en",
  );

  assert.equal(
    resolveLanguage("x", { language: "auto", fallbackLanguage: "es" }),
    "es",
  );
});
