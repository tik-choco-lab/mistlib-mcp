import { expect, test } from "vitest";
import { statusMessage, type ProviderStatus } from "../index.js";

test.each<{ state: ProviderStatus["state"]; en: string; ja: string; zh: string }>([
  { state: "unpaired", en: "Unpaired", ja: "未ペアリング", zh: "未配对" },
  { state: "connecting", en: "Connecting…", ja: "接続中…", zh: "正在连接…" },
  { state: "connected", en: "Connected to mistl", ja: "mistl に接続済み", zh: "已连接到 mistl" },
  { state: "error", en: "Connection error", ja: "接続エラー", zh: "连接错误" },
])("localizes the $state status and falls back to English", ({ state, en, ja, zh }) => {
  expect(statusMessage({ state }, "en")).toBe(en);
  expect(statusMessage({ state }, "ja")).toBe(ja);
  expect(statusMessage({ state }, "zh")).toBe(zh);
  expect(statusMessage({ state }, "fr")).toBe(en);
  expect(statusMessage({ state }, "ja-JP")).toBe(ja);
  expect(statusMessage({ state }, "zh-CN")).toBe(zh);
  expect(statusMessage({ state }, "zh-Hans")).toBe(zh);
  expect(statusMessage({ state }, "fr-FR")).toBe(en);
});
