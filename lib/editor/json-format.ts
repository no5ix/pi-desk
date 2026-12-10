/**
 * Format a strict JSON document without changing its data.
 *
 * Returns null for invalid JSON so callers can leave the original buffer intact.
 * The caller supplies the document's current indentation unit (spaces or a tab).
 */
export function formatJsonDocument(source: string, indent: string): string | null {
  const hadBom = source.startsWith("\uFEFF");
  const input = hadBom ? source.slice(1) : source;
  try {
    const value: unknown = JSON.parse(input);
    const formatted = JSON.stringify(value, null, indent);
    if (formatted === undefined) return null;
    const eol = input.includes("\r\n") ? "\r\n" : "\n";
    const normalized = eol === "\n" ? formatted : formatted.replace(/\n/g, eol);
    const withTrailingNewline = /(?:\r?\n)$/.test(input);
    return `${hadBom ? "\uFEFF" : ""}${normalized}${withTrailingNewline ? eol : ""}`;
  } catch {
    return null;
  }
}
