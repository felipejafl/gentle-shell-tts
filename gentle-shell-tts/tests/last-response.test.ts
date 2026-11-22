import { test } from "node:test";
import assert from "node:assert/strict";

import { lastAssistantText, messageText } from "../lib/last-response.ts";

function assistant(textParts: string[]): unknown {
  return {
    type: "message",
    message: { role: "assistant", content: textParts.map((text) => ({ type: "text", text })) },
  };
}

test("the newest assistant message with text wins", () => {
  const branch = [
    { type: "message", message: { role: "user", content: [{ type: "text", text: "pregunta" }] } },
    assistant(["primera respuesta"]),
    { type: "message", message: { role: "user", content: [{ type: "text", text: "otra" }] } },
    assistant(["segunda respuesta"]),
  ];

  assert.equal(lastAssistantText(branch as never), "segunda respuesta");
});

test("tool-only messages are skipped", () => {
  const branch = [
    assistant(["respuesta con texto"]),
    {
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", name: "bash", arguments: {} }],
      },
    },
  ];

  assert.equal(lastAssistantText(branch as never), "respuesta con texto");
});

test("multiple text parts are joined", () => {
  assert.equal(messageText([{ type: "text", text: "uno" }, { type: "text", text: "dos" }]), "uno\n\ndos");
});

test("plain string content is accepted", () => {
  assert.equal(messageText("hola"), "hola");
});

test("no assistant message yields null", () => {
  const branch = [
    { type: "message", message: { role: "user", content: [{ type: "text", text: "pregunta" }] } },
    { type: "summary", summary: "resumen" },
  ];

  assert.equal(lastAssistantText(branch as never), null);
});
