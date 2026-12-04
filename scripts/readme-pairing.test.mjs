import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { pairingErrorMessage, WIRE_CODES, WireError } from "../src/wire/errors.ts";

test.each([
  ["README.md", "en"],
  ["README.ja.md", "ja"],
  ["README.zh.md", "zh"],
])("%s documents the pairing error codes and messages", (file, lang) => {
  const readme = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");

  for (const code of [WIRE_CODES.INVALID_PAIRING_CODE, WIRE_CODES.EXPIRED, WIRE_CODES.AUTH_FAILED]) {
    const message = pairingErrorMessage(new WireError(code), lang);
    const row = readme.split(/\r?\n/).find((line) => line.startsWith(`| \`${code}\``));
    const [, , documentedMessage, recovery] = row?.split("|").map((cell) => cell.trim()) ?? [];
    expect(documentedMessage, code).toBe(message);
    expect(recovery, code).toBeTruthy();
  }
});
