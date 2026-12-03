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
export const RPC_CODES = {
  PARSE_ERROR: -32700, INVALID_REQUEST: -32600, METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602, INTERNAL_ERROR: -32603, DENIED: -32001,
  BUSY: -32002, TIMEOUT: -32003, CANCELLED: -32004, RESULT_UNKNOWN: -32005,
  SESSION_EXHAUSTED: -32006,
} as const;
