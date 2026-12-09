import { createPublicKey, diffieHellman, generateKeyPairSync } from 'node:crypto';

/**
 * Server-side sanity checks for client-supplied public keys, so one member cannot poison key
 * distribution for a whole public room (see docs/security-audit.md, finding H-1).
 */
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
const probe = generateKeyPairSync('x25519').privateKey;

/** True if `b64` is the canonical unpadded base64url encoding of exactly `bytes` bytes. */
export function isCanonicalB64(b64: string, bytes: number): boolean {
  const raw = Buffer.from(b64, 'base64url');
  return raw.length === bytes && raw.toString('base64url') === b64;
}

/**
 * True if `b64` is a usable X25519 public key: canonical encoding, 32 bytes, and not a
 * low-order point (a Diffie-Hellman with it must give a non-zero shared secret; OpenSSL fails
 * the derivation for the identity and other small-order points).
 */
export function isUsableX25519Key(b64: string): boolean {
  if (!isCanonicalB64(b64, 32)) return false;
  try {
    const pub = createPublicKey({
      key: Buffer.concat([X25519_SPKI_PREFIX, Buffer.from(b64, 'base64url')]),
      format: 'der',
      type: 'spki',
    });
    return diffieHellman({ privateKey: probe, publicKey: pub }).some((b) => b !== 0);
  } catch {
    return false;
  }
}
