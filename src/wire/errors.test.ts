import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { pairingErrorMessage, WIRE_CODES, WireError } from "../index.js";

test.each([
  ...["en", "fr-FR"].map((lang) => [lang, "Check the code you typed and try again.", "Pairing failed. Get a fresh code from mistl and try again."]),
  ...["ja", "ja-JP"].map((lang) => [lang, "入力したコードを確認して再試行してください。", "ペアリングに失敗しました。mistl で新しいコードを取得して再試行してください。"]),
  ...["zh", "zh-CN", "zh-Hans"].map((lang) => [lang, "请检查输入的配对码后重试。", "配对失败。请从 mistl 获取新的配对码后重试。"]),
])("gives pairing recovery guidance in %s", (lang, invalid, failed) => {
  expect(pairingErrorMessage(new WireError(WIRE_CODES.INVALID_PAIRING_CODE), lang)).toBe(invalid);
  expect(pairingErrorMessage(new WireError(WIRE_CODES.EXPIRED), lang)).toBe(failed);
  expect(pairingErrorMessage({ code: "UNKNOWN" }, lang)).toBe(failed);
});

test("falls back to English for an unknown language", () => {
  expect(pairingErrorMessage({ code: WIRE_CODES.INVALID_PAIRING_CODE }, "fr"))
    .toBe("Check the code you typed and try again.");
  expect(pairingErrorMessage(null, "fr")).toBe("Pairing failed. Get a fresh code from mistl and try again.");
});

test.each([
  ["README.md", "en"],
  ["README.ja.md", "ja"],
  ["README.zh.md", "zh"],
])("%s documents the pairing error codes and messages", (file, lang) => {
  const readme = readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");

  for (const code of [WIRE_CODES.INVALID_PAIRING_CODE, WIRE_CODES.EXPIRED, WIRE_CODES.AUTH_FAILED]) {
    const message = pairingErrorMessage(new WireError(code), lang);
    const row = readme.split(/\r?\n/).find((line) => line.startsWith(`| \`${code}\``));
    const [, , documentedMessage, recovery] = row?.split("|").map((cell) => cell.trim()) ?? [];
    expect(documentedMessage, code).toBe(message);
    expect(recovery, code).toBeTruthy();
  }
});
