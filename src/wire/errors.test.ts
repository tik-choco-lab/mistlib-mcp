import { expect, test } from "vitest";
import { pairingErrorMessage, WIRE_CODES, WireError } from "../index.js";

test.each([
  ["en", "Check the code you typed and try again.", "Pairing failed. Get a fresh code from mistl and try again."],
  ["ja", "入力したコードを確認して再試行してください。", "ペアリングに失敗しました。mistl で新しいコードを取得して再試行してください。"],
  ["zh", "请检查输入的配对码后重试。", "配对失败。请从 mistl 获取新的配对码后重试。"],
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
