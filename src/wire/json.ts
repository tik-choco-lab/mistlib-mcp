export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };
export const MAX_DEPTH = 32;
export const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
export const decodeUtf8 = (bytes: Uint8Array): string => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
export function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}
function string(value: string): string {
  if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value)) throw new TypeError("Unpaired surrogate");
  return JSON.stringify(value);
}
export function canonicalJson(value: unknown): string {
  function visit(v: unknown, depth: number): string {
    if (depth > MAX_DEPTH) throw new TypeError("JSON nesting limit");
    if (v === null || typeof v === "boolean") return String(v);
    if (typeof v === "string") return string(v);
    if (typeof v === "number" && Number.isFinite(v)) return JSON.stringify(v);
    if (Array.isArray(v)) {
      if (Object.keys(v).length !== v.length) throw new TypeError("Invalid JSON array");
      return "[" + Array.from(v, x => visit(x, depth + 1)).join(",") + "]";
    }
    if (isObject(v)) return "{" + Object.keys(v).sort().map(k => string(k) + ":" + visit(v[k], depth + 1)).join(",") + "}";
    throw new TypeError("Not a JSON value");
  }
  return visit(value, 0);
}
export const canonicalBytes = (value: unknown): Uint8Array => utf8(canonicalJson(value));
export function parseJson(bytes: Uint8Array): Json {
  const text = decodeUtf8(bytes);
  // JSON.parse validates syntax but silently overwrites duplicate members.
  const value: unknown = JSON.parse(text);
  const tokens = /"(?:[^"\\]|\\.)*"|[{}\[\]:,]|[^\s{}\[\]:,]+/gy;
  let pos = 0;
  const stack: (Set<string> | null)[] = [];
  let previous = "";
  while (pos < text.length) {
    if (/\s/.test(text[pos])) { pos++; continue; }
    tokens.lastIndex = pos;
    const match = tokens.exec(text);
    if (!match) throw new TypeError("Invalid JSON token");
    const token = match[0];
    pos = tokens.lastIndex;
    const object = stack[stack.length - 1];
    if (object && (previous === "{" || previous === ",") && token.startsWith('"')) {
      const key: string = JSON.parse(token);
      if (object.has(key)) throw new TypeError("Duplicate JSON member");
      object.add(key);
    }
    if (token === "{") stack.push(new Set());
    else if (token === "[") stack.push(null);
    else if (token === "}" || token === "]") stack.pop();
    if (stack.length > MAX_DEPTH + 1) throw new TypeError("JSON nesting limit");
    previous = token;
  }
  canonicalJson(value);
  return value as Json;
}
