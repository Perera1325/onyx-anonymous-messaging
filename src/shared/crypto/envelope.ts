import {
  MAX_ENVELOPE_CHARS,
  MAX_PLAINTEXT_BYTES,
  NONCE_BYTES,
  PAD_BLOCK_BYTES,
  PROTOCOL_VERSION,
  SIGNATURE_BYTES,
} from '../constants.js';
import type { Sodium } from './sodium.js';
import {
  CryptoError,
  concat,
  fromB64,
  lengthPrefixed,
  readU32,
  readU64,
  toB64,
  u32,
  u64,
  utf8,
} from './sodium.js';

/**
 * Versioned message envelopes (see docs/cryptographic-design.md).
 *
 *   private: ver(1) type(1)=1                 seq(8)  nonce(24) ciphertext
 *   group:   ver(1) type(1)=2 epoch(4)        seq(8)  nonce(24) ciphertext signature(64)
 *
 * roomId and senderId are NOT transmitted inside the envelope; they are bound as AEAD associated
 * data, so an envelope replayed into another room or attributed to another sender fails to verify.
 */
export const TYPE_PRIVATE = 1;
export const TYPE_GROUP = 2;
export const KIND_CONFIRM = 0;
export const KIND_TEXT = 1;

const AAD_LABEL = utf8('onyx/v1/msg');
const PRIVATE_HEADER = 2 + 8 + NONCE_BYTES;
const GROUP_HEADER = 2 + 4 + 8 + NONCE_BYTES;
const TAG_BYTES = 16;

export interface Header {
  type: number;
  epoch: number;
  seq: number;
}

export function buildAad(roomId: string, senderId: string, h: Header): Uint8Array {
  return concat(
    AAD_LABEL,
    Uint8Array.of(0, PROTOCOL_VERSION, h.type),
    lengthPrefixed(utf8(roomId)),
    lengthPrefixed(utf8(senderId)),
    u32(h.epoch),
    u64(h.seq),
  );
}

/** Frame + ISO/IEC 7816-4 pad (hides exact length to a 64-byte granularity). */
export function frameAndPad(s: Sodium, kind: number, payload: Uint8Array): Uint8Array {
  const framed = concat(Uint8Array.of(kind), payload);
  if (framed.length > MAX_PLAINTEXT_BYTES + 1) throw new CryptoError('BAD_FORMAT', 'too large');
  return s.pad(framed, PAD_BLOCK_BYTES);
}

export function unpadAndUnframe(
  s: Sodium,
  padded: Uint8Array,
): { kind: number; payload: Uint8Array } {
  let framed: Uint8Array;
  try {
    framed = s.unpad(padded, PAD_BLOCK_BYTES);
  } catch {
    throw new CryptoError('BAD_FORMAT', 'bad padding');
  }
  const kind = framed[0];
  if (kind === undefined) throw new CryptoError('BAD_FORMAT', 'empty frame');
  return { kind, payload: framed.subarray(1) };
}

export function countCodePoints(text: string): number {
  let n = 0;
  for (const _ of text) n++; // eslint-disable-line @typescript-eslint/no-unused-vars
  return n;
}

export function validateText(text: string, maxChars: number): Uint8Array {
  if (text.length === 0 || countCodePoints(text) > maxChars) {
    throw new CryptoError('BAD_FORMAT', 'text length');
  }
  const bytes = utf8(text);
  if (bytes.length > MAX_PLAINTEXT_BYTES) throw new CryptoError('BAD_FORMAT', 'text bytes');
  return bytes;
}

export function decodeText(payload: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(payload);
  } catch {
    throw new CryptoError('BAD_FORMAT', 'invalid utf-8');
  }
}

export interface SealParams {
  roomId: string;
  senderId: string;
  header: Header;
  key: Uint8Array;
  kind: number;
  payload: Uint8Array;
  /** Group envelopes are additionally signed (Ed25519) so members cannot impersonate each other. */
  signSecretKey?: Uint8Array;
}

export function seal(s: Sodium, p: SealParams): string {
  const nonce = s.randombytes_buf(NONCE_BYTES);
  const aad = buildAad(p.roomId, p.senderId, p.header);
  const ct = s.crypto_aead_xchacha20poly1305_ietf_encrypt(
    frameAndPad(s, p.kind, p.payload),
    aad,
    null,
    nonce,
    p.key,
  );
  const head =
    p.header.type === TYPE_GROUP
      ? concat(
          Uint8Array.of(PROTOCOL_VERSION, TYPE_GROUP),
          u32(p.header.epoch),
          u64(p.header.seq),
          nonce,
        )
      : concat(Uint8Array.of(PROTOCOL_VERSION, TYPE_PRIVATE), u64(p.header.seq), nonce);
  let bytes = concat(head, ct);
  if (p.header.type === TYPE_GROUP) {
    if (!p.signSecretKey) throw new CryptoError('BAD_STATE', 'missing signing key');
    bytes = concat(bytes, s.crypto_sign_detached(concat(aad, nonce, ct), p.signSecretKey));
  }
  const text = toB64(s, bytes);
  if (text.length > MAX_ENVELOPE_CHARS) throw new CryptoError('BAD_FORMAT', 'envelope too large');
  return text;
}

export interface Parsed {
  header: Header;
  nonce: Uint8Array;
  ciphertext: Uint8Array;
  signature?: Uint8Array;
}

export function parse(s: Sodium, envelope: string): Parsed {
  if (envelope.length > MAX_ENVELOPE_CHARS)
    throw new CryptoError('BAD_FORMAT', 'envelope too large');
  const bytes = fromB64(s, envelope);
  const version = bytes[0];
  const type = bytes[1];
  if (version !== PROTOCOL_VERSION) throw new CryptoError('BAD_VERSION', 'unsupported version');
  if (type === TYPE_PRIVATE) {
    if (bytes.length < PRIVATE_HEADER + TAG_BYTES) throw new CryptoError('BAD_FORMAT', 'short');
    return {
      header: { type, epoch: 0, seq: readU64(bytes, 2) },
      nonce: bytes.subarray(10, 10 + NONCE_BYTES),
      ciphertext: bytes.subarray(PRIVATE_HEADER),
    };
  }
  if (type === TYPE_GROUP) {
    if (bytes.length < GROUP_HEADER + TAG_BYTES + SIGNATURE_BYTES) {
      throw new CryptoError('BAD_FORMAT', 'short');
    }
    const end = bytes.length - SIGNATURE_BYTES;
    return {
      header: { type, epoch: readU32(bytes, 2), seq: readU64(bytes, 6) },
      nonce: bytes.subarray(14, 14 + NONCE_BYTES),
      ciphertext: bytes.subarray(GROUP_HEADER, end),
      signature: bytes.subarray(end),
    };
  }
  throw new CryptoError('BAD_VERSION', 'unknown message type');
}

/** Authenticates and decrypts. Throws AUTH_FAILED without revealing any plaintext on failure. */
export function open(
  s: Sodium,
  parsed: Parsed,
  roomId: string,
  senderId: string,
  key: Uint8Array,
): { kind: number; payload: Uint8Array } {
  const aad = buildAad(roomId, senderId, parsed.header);
  let padded: Uint8Array;
  try {
    padded = s.crypto_aead_xchacha20poly1305_ietf_decrypt(
      null,
      parsed.ciphertext,
      aad,
      parsed.nonce,
      key,
    );
  } catch {
    throw new CryptoError('AUTH_FAILED', 'authentication failed');
  }
  return unpadAndUnframe(s, padded);
}

export function verifyGroupSignature(
  s: Sodium,
  parsed: Parsed,
  roomId: string,
  senderId: string,
  signPk: Uint8Array,
): void {
  if (!parsed.signature) throw new CryptoError('BAD_SIGNATURE', 'missing signature');
  const aad = buildAad(roomId, senderId, parsed.header);
  const ok = s.crypto_sign_verify_detached(
    parsed.signature,
    concat(aad, parsed.nonce, parsed.ciphertext),
    signPk,
  );
  if (!ok) throw new CryptoError('BAD_SIGNATURE', 'bad signature');
}
