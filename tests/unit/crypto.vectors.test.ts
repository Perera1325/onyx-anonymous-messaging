import { beforeAll, describe, expect, it } from 'vitest';
import {
  deriveSubkey,
  generateInviteSecret,
  deriveInviteKeys,
  joinVerifierFor,
} from '../../src/shared/crypto/kdf.js';
import type { Sodium } from '../../src/shared/crypto/sodium.js';
import { loadSodium, toB64 } from '../../src/shared/crypto/sodium.js';

let s: Sodium;
beforeAll(async () => {
  s = await loadSodium();
});

// Vector source: draft-irtf-cfrg-xchacha-03 appendix A.3.1. Independently re-derived with a
// pure-Python HChaCha20 + `cryptography` ChaCha20-Poly1305 implementation (not libsodium).
describe('independent test vectors', () => {
  it('XChaCha20-Poly1305 matches the IETF draft vector', () => {
    const key = Uint8Array.from({ length: 32 }, (_, i) => 0x80 + i);
    const nonce = Uint8Array.from({ length: 24 }, (_, i) => 0x40 + i);
    const aad = s.from_hex('50515253c0c1c2c3c4c5c6c7');
    const pt = new TextEncoder().encode(
      "Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.",
    );
    const expected =
      'bd6d179d3e83d43b9576579493c0e939572a1700252bfaccbed2902c21396cbb731c7f1b0b4aa6440bf3a82f4eda7e39ae64c6708c54c216cb96b72e1213b4522f8c9ba40db5d945b11b69b982c1bb9e3f3fac2bc369488f76b2383565d3fff921f9664c97637da9768812f615c68b13b52ec0875924c1c7987947deafd8780acf49';
    const ct = s.crypto_aead_xchacha20poly1305_ietf_encrypt(pt, aad, null, nonce, key);
    expect(s.to_hex(ct)).toBe(expected);
  });

  // Expected values computed with Python hashlib.blake2b(key=master, salt=LE64(id)||0*8,
  // person=context||0*8), which is the documented construction of crypto_kdf_derive_from_key.
  it('invitation KDF matches an independent BLAKE2b computation', () => {
    const master = Uint8Array.from({ length: 32 }, (_, i) => i);
    expect(s.to_hex(deriveSubkey(s, master, 1, 16))).toBe('a8e46c274eba992bb5b14ae532e6702a');
    expect(s.to_hex(deriveSubkey(s, master, 2, 32))).toBe(
      '4ec7858ef18caf76400f358baf0dd598de723c706022b55b7f4c53e7f6bad9a5',
    );
    expect(s.to_hex(deriveSubkey(s, master, 3, 32))).toBe(
      '0ad73b3130d8eee8bc07d928c6dee6973fcc835e91afc62405da77539c516cbf',
    );
    expect(s.to_hex(deriveSubkey(s, master, 4, 32))).toBe(
      'd8ba85df14decbdc2e204c24aba427472060d13bf40535e92a9fee76841bced9',
    );
  });

  it('derives distinct, deterministic subkeys and a stable verifier', () => {
    const secret = generateInviteSecret(s);
    const a = deriveInviteKeys(s, secret);
    const b = deriveInviteKeys(s, secret);
    expect(a.roomId).toBe(b.roomId);
    expect(a.roomId).toHaveLength(22);
    expect(toB64(s, a.joinToken)).not.toBe(toB64(s, a.macKey));
    expect(toB64(s, a.macKey)).not.toBe(toB64(s, a.pskKey));
    expect(joinVerifierFor(s, a.joinToken)).toBe(joinVerifierFor(s, b.joinToken));
    expect(deriveInviteKeys(s, generateInviteSecret(s)).roomId).not.toBe(a.roomId);
  });

  it('rejects secrets of the wrong size', () => {
    expect(() => deriveInviteKeys(s, new Uint8Array(31))).toThrow();
  });
});
