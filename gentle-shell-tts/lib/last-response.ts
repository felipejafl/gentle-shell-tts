/**
 * Extract the last assistant answer from the current session branch.
 *
 * Pi exposes the live branch through `ctx.sessionManager.getBranch()`. The shape
 * used here is the documented session entry: `{ type: "message", message: {
 * role: "assistant", content: [{ type: "text", text }] } }`.
 */
export type SessionEntry = {
  type?: string;
  message?: {
    role?: string;
    content?: unknown;
  };
};

/** Concatenate the text parts of any message content shape. */
export function messageText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";

  const parts: string[] = [];
  for (const part of content) {
    if (typeof part === "string") {
      parts.push(part);
      continue;
    }
    if (typeof part === "object" && part !== null) {
      const candidate = part as { type?: unknown; text?: unknown };
      if (candidate.type === "text" && typeof candidate.text === "string") {
        parts.push(candidate.text);
      }
    }
  }

  return parts.join("\n\n").trim();
}

/**
 * Walk the branch backwards and return the newest assistant message that has
 * text. Messages with only tool calls or thinking blocks are skipped.
 */
export function lastAssistantText(entries: readonly SessionEntry[]): string | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry?.type !== "message") continue;
    if (entry.message?.role !== "assistant") continue;

    const text = messageText(entry.message.content);
    if (text.length > 0) return text;
  }

  return null;
}
