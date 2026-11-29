const part = /^[A-Za-z0-9_.-]+$/;
export const isNamespace = (v: unknown): v is string => typeof v === "string" && /^[a-z0-9-]{1,48}$/.test(v);
export const isLocalName = (v: unknown): v is string => typeof v === "string" && v.length <= 45 && part.test(v) && !v.includes("__");
export function publicToolName(namespace: string, localName: string): string {
  if (!isNamespace(namespace) || !isLocalName(localName)) throw new TypeError("Invalid tool name");
  return namespace + "__" + localName;
}
export function isPublicToolName(v: unknown): v is string {
  if (typeof v !== "string" || v.length > 128) return false;
  const i = v.indexOf("__");
  return i > 0 && isNamespace(v.slice(0, i)) && isLocalName(v.slice(i + 2));
}
