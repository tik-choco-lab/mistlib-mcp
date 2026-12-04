import type { ProviderStatus } from "./types.js";

const statusMessages = {
  en: {
    unpaired: "Unpaired",
    connecting: "Connecting…",
    connected: "Connected to mistl",
    error: "Connection error",
  },
  ja: {
    unpaired: "未ペアリング",
    connecting: "接続中…",
    connected: "mistl に接続済み",
    error: "接続エラー",
  },
  zh: {
    unpaired: "未配对",
    connecting: "正在连接…",
    connected: "已连接到 mistl",
    error: "连接错误",
  },
} satisfies Record<string, Record<ProviderStatus["state"], string>>;

/** Return a localized connection status label, defaulting to English. */
export function statusMessage(status: ProviderStatus, lang: string): string {
  const messages = lang === "ja" || lang === "zh" ? statusMessages[lang] : statusMessages.en;
  return messages[status.state];
}
