export const WIRE_CODES = {
  INVALID_MESSAGE: "INVALID_MESSAGE", LIMIT: "LIMIT", AUTH_FAILED: "AUTH_FAILED",
  EXPIRED: "EXPIRED", REPLAY: "REPLAY", FRAME_CONFLICT: "FRAME_CONFLICT",
  SESSION_CLOSED: "SESSION_CLOSED",
  INVALID_PAIRING_CODE: "INVALID_PAIRING_CODE",
} as const;
export type WireErrorCode = typeof WIRE_CODES[keyof typeof WIRE_CODES];
export class WireError extends Error {
  constructor(readonly code: WireErrorCode, message: string = code) { super(message); this.name = "WireError"; }
}
const pairingMessages = {
  en: {
    invalid: "Check the code you typed and try again.",
    failed: "Pairing failed. Get a fresh code from mistl and try again.",
  },
  ja: {
    invalid: "入力したコードを確認して再試行してください。",
    failed: "ペアリングに失敗しました。mistl で新しいコードを取得して再試行してください。",
  },
  zh: {
    invalid: "请检查输入的配对码后重试。",
    failed: "配对失败。请从 mistl 获取新的配对码后重试。",
  },
};

/** Return pairing recovery guidance in English, Japanese, or Chinese. */
export function pairingErrorMessage(error: unknown, lang: string): string {
  const [language] = lang.toLowerCase().split("-", 1);
  const messages = language === "ja" || language === "zh" ? pairingMessages[language] : pairingMessages.en;
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  return code === WIRE_CODES.INVALID_PAIRING_CODE ? messages.invalid : messages.failed;
}

export const RPC_CODES = {
  PARSE_ERROR: -32700, INVALID_REQUEST: -32600, METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602, INTERNAL_ERROR: -32603, DENIED: -32001,
  BUSY: -32002, TIMEOUT: -32003, CANCELLED: -32004, RESULT_UNKNOWN: -32005,
  SESSION_EXHAUSTED: -32006,
} as const;
