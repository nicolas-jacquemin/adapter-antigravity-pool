/**
 * Paperclip UI stdout parser for antigravity_local (/adapters/antigravity_local/ui-parser.js)
 * Formats JSON stream lines and pool failover logs cleanly in the Paperclip UI.
 */
export function parseStdoutLine(line) {
  if (!line || typeof line !== "string") return null;
  const trimmed = line.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("[antigravity-pool]")) {
    return {
      kind: "system",
      text: trimmed,
      ts: new Date().toISOString(),
    };
  }

  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object") {
      return {
        kind: parsed.type || "event",
        text: parsed.message || parsed.content || parsed.text || trimmed,
        raw: parsed,
        ts: parsed.timestamp || new Date().toISOString(),
      };
    }
  } catch {
    // Plain text line
  }

  return {
    kind: "stdout",
    text: line,
    ts: new Date().toISOString(),
  };
}

export default { parseStdoutLine };
