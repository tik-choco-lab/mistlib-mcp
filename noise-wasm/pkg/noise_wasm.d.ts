/* tslint:disable */
/* eslint-disable */

export class Handshake {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    close(): void;
    handshake_hash(): Uint8Array;
    /**
     * `remote_public`, `psk` and `psk_position` may be `undefined`.
     */
    static initiator(pattern: string, prologue: Uint8Array | number[], local_private: Uint8Array | number[], remote_public?: Uint8Array | number[] | null, psk?: Uint8Array | number[] | null, psk_position?: number | null): Handshake;
    /**
     * Consumes the handshake (it becomes closed) and returns the transport.
     */
    into_transport(): Transport;
    is_closed(): boolean;
    is_finished(): boolean;
    is_my_turn(): boolean;
    read_message(message: Uint8Array | number[]): Uint8Array;
    /**
     * Remote static public key, once known (`undefined` before that).
     */
    remote_static(): Uint8Array | undefined;
    static responder(pattern: string, prologue: Uint8Array | number[], local_private: Uint8Array | number[], remote_public?: Uint8Array | number[] | null, psk?: Uint8Array | number[] | null, psk_position?: number | null): Handshake;
    write_message(payload: Uint8Array | number[]): Uint8Array;
}

export class Transport {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    close(): void;
    decrypt(ciphertext: Uint8Array | number[]): Uint8Array;
    /**
     * One Noise transport message; the nonce is snow's internal counter.
     */
    encrypt(plaintext: Uint8Array | number[]): Uint8Array;
    is_closed(): boolean;
}

/**
 * Returns 64 bytes: private key (32) || public key (32), X25519.
 */
export function generate_keypair(): Uint8Array;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_handshake_free: (a: number, b: number) => void;
    readonly __wbg_transport_free: (a: number, b: number) => void;
    readonly generate_keypair: (a: number) => void;
    readonly handshake_close: (a: number) => void;
    readonly handshake_handshake_hash: (a: number, b: number) => void;
    readonly handshake_initiator: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number) => void;
    readonly handshake_into_transport: (a: number, b: number) => void;
    readonly handshake_is_closed: (a: number) => number;
    readonly handshake_is_finished: (a: number) => number;
    readonly handshake_is_my_turn: (a: number) => number;
    readonly handshake_read_message: (a: number, b: number, c: number, d: number) => void;
    readonly handshake_remote_static: (a: number, b: number) => void;
    readonly handshake_responder: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number) => void;
    readonly handshake_write_message: (a: number, b: number, c: number, d: number) => void;
    readonly transport_close: (a: number) => void;
    readonly transport_decrypt: (a: number, b: number, c: number, d: number) => void;
    readonly transport_encrypt: (a: number, b: number, c: number, d: number) => void;
    readonly transport_is_closed: (a: number) => number;
    readonly __wbindgen_export: (a: number) => void;
    readonly __wbindgen_export2: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_add_to_stack_pointer: (a: number) => number;
    readonly __wbindgen_export3: (a: number) => void;
    readonly __wbindgen_export4: (a: number, b: number, c: number) => void;
    readonly __wbindgen_export5: (a: number, b: number) => number;
    readonly __wbindgen_export6: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
