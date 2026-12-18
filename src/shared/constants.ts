/** Protocol-wide constants shared by the server, the browser client and the tests. */

export const PROTOCOL_VERSION = 1;

export const KEY_BYTES = 32;
export const NONCE_BYTES = 24; // XChaCha20-Poly1305 (IETF) nonce
export const SIGNATURE_BYTES = 64; // Ed25519
export const PAD_BLOCK_BYTES = 64;

/** Maximum UTF-8 size of one plaintext message (2,000 code points * 4 bytes). */
export const MAX_PLAINTEXT_BYTES = 8000;
export const DEFAULT_MAX_TEXT_CHARS = 2000;

/** Envelope = base64url(binary). Upper bound derived in docs/cryptographic-design.md. */
export const MAX_ENVELOPE_CHARS = 12000;
export const MAX_SIGNAL_CHARS = 1024;
export const MAX_HANDSHAKE_BYTES = 128;

export const ROOM_ID_PATTERN = /^[A-Za-z0-9_-]{22}$/; // 16 random bytes, base64url
export const MEMBER_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/; // 8 random bytes, base64url
export const B64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
export const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/; // 32 random bytes, base64url
export const TITLE_MAX_CHARS = 40;

export const PRIVATE_ROOM_CAPACITY = 2;

export const ERROR_CODES = [
  'INVALID_PAYLOAD',
  'UNAUTHENTICATED',
  'SESSION_EXPIRED',
  'RATE_LIMITED',
  'JOIN_DENIED',
  'ROOM_NOT_FOUND',
  'ROOM_FULL',
  'ROOM_RETIRED',
  'RECOVERY_LIMIT',
  'ROOM_EXISTS',
  'NOT_A_MEMBER',
  'FORBIDDEN',
  'CAPACITY',
  'INTERNAL',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];
