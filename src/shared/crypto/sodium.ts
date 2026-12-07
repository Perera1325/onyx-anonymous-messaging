import _sodium from 'libsodium-wrappers';

export type Sodium = typeof _sodium;

let loading: Promise<Sodium> | undefined;

/** Loads libsodium exactly once (WASM build, same code path in Node and the browser). */
export function loadSodium(): Promise<Sodium> {
  loading ??= _sodium.ready.then(() => _sodium);
  return loading;
}

export class CryptoError extends Error {
  constructor(
    public readonly code:
      | 'BAD_FORMAT'
      | 'BAD_VERSION'
      | 'AUTH_FAILED'
      | 'REPLAY'
      | 'NO_KEY'
      | 'BAD_STATE'
      | 'BAD_SIGNATURE',
    message: string,
  ) {
    super(message);
    this.name = 'CryptoError';
  }
}

export function toB64(s: Sodium, bytes: Uint8Array): string {
  return s.to_base64(bytes, s.base64_variants.URLSAFE_NO_PADDING);
}

export function fromB64(s: Sodium, text: string): Uint8Array {
  try {
    const bytes = s.from_base64(text, s.base64_variants.URLSAFE_NO_PADDING);
    // Reject non-canonical encodings so every value has exactly one valid representation.
    if (toB64(s, bytes) !== text) throw new Error('non-canonical');
    return bytes;
  } catch {
    throw new CryptoError('BAD_FORMAT', 'invalid base64url');
  }
}

export function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

const encoder = new TextEncoder();
export const utf8 = (text: string): Uint8Array => encoder.encode(text);

export function u32(n: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, n, false);
  return out;
}

export function u64(n: number): Uint8Array {
  if (!Number.isSafeInteger(n) || n < 0) throw new CryptoError('BAD_FORMAT', 'bad counter');
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(n), false);
  return out;
}

export function readU32(bytes: Uint8Array, offset: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(offset, false);
}

export function readU64(bytes: Uint8Array, offset: number): number {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigUint64(
    offset,
    false,
  );
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new CryptoError('BAD_FORMAT', 'counter too large');
  return Number(v);
}

export function lengthPrefixed(bytes: Uint8Array): Uint8Array {
  if (bytes.length > 255) throw new CryptoError('BAD_FORMAT', 'field too long');
  return concat(Uint8Array.of(bytes.length), bytes);
}

/** Constant-time equality for equal-length secrets/MACs. */
export function bytesEqual(s: Sodium, a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && s.memcmp(a, b);
}

export function wipe(s: Sodium, ...buffers: (Uint8Array | undefined)[]): void {
  for (const b of buffers) if (b) s.memzero(b);
}
