import { KEY_BYTES } from '../constants.js';
import type { Sodium } from './sodium.js';
import { CryptoError, toB64, wipe } from './sodium.js';

/**
 * Invitation key schedule.
 *
 * The invitation secret is 32 bytes from a CSPRNG. Four independent subkeys are derived with
 * libsodium's crypto_kdf (BLAKE2b keyed by the master key, domain-separated by context+id), so that
 * what the server learns (roomId, joinToken) reveals nothing about the MAC and PSK subkeys.
 */
export interface InviteKeys {
  roomId: string;
  joinToken: Uint8Array;
  macKey: Uint8Array;
  pskKey: Uint8Array;
}

export const KDF_CONTEXT = 'onyxinv1'; // exactly 8 bytes, required by crypto_kdf
const ID_ROOM = 1;
const ID_JOIN = 2;
const ID_MAC = 3;
const ID_PSK = 4;

export function generateInviteSecret(s: Sodium): Uint8Array {
  return s.randombytes_buf(KEY_BYTES);
}

export function deriveSubkey(
  s: Sodium,
  secret: Uint8Array,
  id: number,
  length: number,
): Uint8Array {
  if (secret.length !== KEY_BYTES) throw new CryptoError('BAD_FORMAT', 'invitation secret size');
  return s.crypto_kdf_derive_from_key(length, id, KDF_CONTEXT, secret);
}

export function deriveInviteKeys(s: Sodium, secret: Uint8Array): InviteKeys {
  return {
    roomId: toB64(s, deriveSubkey(s, secret, ID_ROOM, 16)),
    joinToken: deriveSubkey(s, secret, ID_JOIN, KEY_BYTES),
    macKey: deriveSubkey(s, secret, ID_MAC, KEY_BYTES),
    pskKey: deriveSubkey(s, secret, ID_PSK, KEY_BYTES),
  };
}

/**
 * Value the creator registers with the server; the server only ever stores this hash.
 * Unkeyed BLAKE2b-512 (libsodium crypto_generichash with outlen 64), which equals Node's
 * `blake2b512`, so the server can verify it without libsodium (see tests/unit/roomService).
 */
export function joinVerifierFor(s: Sodium, joinToken: Uint8Array): string {
  return toB64(s, s.crypto_generichash(64, joinToken, null));
}

export function wipeInviteKeys(s: Sodium, keys: InviteKeys): void {
  wipe(s, keys.joinToken, keys.macKey, keys.pskKey);
}
