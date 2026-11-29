import { ed25519PublicKeyFromDidKey, webCryptoBindingSigner } from "../wire/noise-session.js";
import type { BindingSigner } from "../wire/noise-session.js";

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function ed25519DidKey(raw: Uint8Array): string {
  if (raw.length !== 32) throw new TypeError("Invalid Ed25519 public key");
  let n = 0n;
  for (const b of [0xed, 1, ...raw]) n = (n << 8n) | BigInt(b);
  let encoded = "";
  while (n) { encoded = ALPHABET[Number(n % 58n)] + encoded; n /= 58n; }
  return "did:key:z" + encoded;
}

interface Leaf { did: string; privateKey: CryptoKey }
function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open("mist-mcp-provider-v1", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("identity");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
// Read then conditionally insert in one readwrite transaction. Concurrent tabs
// may generate candidates, but only the first committed leaf is ever returned.
function loadOrInsert(db: IDBDatabase, candidate: Leaf): Promise<Leaf> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction("identity", "readwrite");
    const store = tx.objectStore("identity");
    const req = store.get("leaf");
    let leaf: Leaf;
    req.onsuccess = () => {
      leaf = req.result ?? candidate;
      if (req.result === undefined) store.add(candidate, "leaf");
    };
    tx.oncomplete = () => resolve(leaf);
    tx.onabort = () => reject(tx.error ?? new Error("Identity transaction aborted"));
    tx.onerror = () => reject(tx.error);
  });
}
/** Origin-scoped Ed25519 leaf; the private CryptoKey is never exported. */
export async function createOriginSigner(): Promise<BindingSigner> {
  const db = await openDatabase();
  try {
    const keys = await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"]) as CryptoKeyPair;
    const did = ed25519DidKey(new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey)));
    const leaf = await loadOrInsert(db, { did, privateKey: keys.privateKey });
    if (!ed25519PublicKeyFromDidKey(leaf.did) || leaf.privateKey.extractable ||
      leaf.privateKey.type !== "private" || leaf.privateKey.algorithm.name !== "Ed25519" || !leaf.privateKey.usages.includes("sign"))
      throw new Error("Invalid stored provider identity");
    return webCryptoBindingSigner(leaf.did, leaf.privateKey);
  } finally { db.close(); }
}
