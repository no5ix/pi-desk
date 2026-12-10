/**
 * Format strict JSON without parsing values into JavaScript objects.
 *
 * Keeping each scalar's source spelling avoids changing large integers, exponent
 * notation, escaped strings, or duplicate object keys during a formatting-only edit.
 * Returns null for invalid JSON so callers can leave the original buffer intact.
 */
export function formatJsonDocument(source: string, indent: string): string | null {
  const hadBom = source.startsWith("\uFEFF");
  const input = hadBom ? source.slice(1) : source;
  let offset = 0;

  const fail = (): never => {
    throw new SyntaxError("Invalid JSON");
  };
  const whitespace = (): void => {
    while (offset < input.length && /[\t\n\r ]/.test(input[offset])) offset += 1;
  };
  const stringToken = (): string => {
    const start = offset;
    if (input[offset] !== '"') return fail();
    offset += 1;
    while (offset < input.length) {
      const code = input.charCodeAt(offset);
      const char = input[offset];
      if (char === '"') {
        offset += 1;
        return input.slice(start, offset);
      }
      if (code < 0x20) return fail();
      if (char === "\\") {
        offset += 1;
        const escaped = input[offset];
        if (escaped === "u") {
          if (!/^[0-9a-fA-F]{4}$/.test(input.slice(offset + 1, offset + 5))) return fail();
          offset += 5;
          continue;
        }
        if (!/^[\"\\/bfnrt]$/.test(escaped ?? "")) return fail();
      }
      offset += 1;
    }
    return fail();
  };
  const numberToken = (): string => {
    const match = input.slice(offset).match(/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/);
    if (!match) return fail();
    offset += match[0].length;
    return match[0];
  };

  const value = (depth: number): string => {
    whitespace();
    const char = input[offset];
    if (char === '"') return stringToken();
    if (char === "{") return object(depth);
    if (char === "[") return array(depth);
    if (char === "t" && input.startsWith("true", offset)) {
      offset += 4;
      return "true";
    }
    if (char === "f" && input.startsWith("false", offset)) {
      offset += 5;
      return "false";
    }
    if (char === "n" && input.startsWith("null", offset)) {
      offset += 4;
      return "null";
    }
    if (char === "-" || (char >= "0" && char <= "9")) return numberToken();
    return fail();
  };

  const object = (depth: number): string => {
    offset += 1;
    whitespace();
    if (input[offset] === "}") {
      offset += 1;
      return "{}";
    }
    const entries: string[] = [];
    while (offset < input.length) {
      whitespace();
      const key = stringToken();
      whitespace();
      if (input[offset] !== ":") return fail();
      offset += 1;
      const item = value(depth + 1);
      entries.push(`${indent.repeat(depth + 1)}${key}: ${item}`);
      whitespace();
      if (input[offset] === "}") {
        offset += 1;
        return `{\n${entries.join(",\n")}\n${indent.repeat(depth)}}`;
      }
      if (input[offset] !== ",") return fail();
      offset += 1;
    }
    return fail();
  };

  const array = (depth: number): string => {
    offset += 1;
    whitespace();
    if (input[offset] === "]") {
      offset += 1;
      return "[]";
    }
    const entries: string[] = [];
    while (offset < input.length) {
      entries.push(`${indent.repeat(depth + 1)}${value(depth + 1)}`);
      whitespace();
      if (input[offset] === "]") {
        offset += 1;
        return `[\n${entries.join(",\n")}\n${indent.repeat(depth)}]`;
      }
      if (input[offset] !== ",") return fail();
      offset += 1;
    }
    return fail();
  };

  try {
    const formatted = value(0);
    whitespace();
    if (offset !== input.length) return null;
    const eol = input.includes("\r\n") ? "\r\n" : "\n";
    const normalized = eol === "\n" ? formatted : formatted.replace(/\n/g, eol);
    const withTrailingNewline = /(?:\r?\n)$/.test(input);
    return `${hadBom ? "\uFEFF" : ""}${normalized}${withTrailingNewline ? eol : ""}`;
  } catch {
    return null;
  }
}
