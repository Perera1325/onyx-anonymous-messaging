import { beforeAll, describe, expect, it } from 'vitest';
import { parse } from '../../src/shared/crypto/envelope.js';
import { deriveInviteKeys, generateInviteSecret } from '../../src/shared/crypto/kdf.js';
import { PrivateChannel } from '../../src/shared/crypto/privateChannel.js';
import type { Sodium } from '../../src/shared/crypto/sodium.js';
import { CryptoError, fromB64, loadSodium, toB64 } from '../../src/shared/crypto/sodium.js';

let s: Sodium;
beforeAll(async () => {
  s = await loadSodium();
});

const A = 'AAAAAAAAAAA';
const B = 'BBBBBBBBBBB';

function pair(secret = generateInviteSecret(s)) {
  const k1 = deriveInviteKeys(s, secret);
  const k2 = deriveInviteKeys(s, secret);
  const alice = new PrivateChannel(s, {
    roomId: k1.roomId,
    role: 'creator',
    selfId: A,
    macKey: k1.macKey,
    pskKey: k1.pskKey,
  });
  const bob = new PrivateChannel(s, {
    roomId: k2.roomId,
    role: 'joiner',
    selfId: B,
    macKey: k2.macKey,
    pskKey: k2.pskKey,
  });
  return { alice, bob, roomId: k1.roomId };
}

function establish() {
  const p = pair();
  p.alice.acceptHandshake(B, p.bob.makeHandshake());
  p.bob.acceptHandshake(A, p.alice.makeHandshake());
  return p;
}

const err = (fn: () => unknown): CryptoError => {
  try {
    fn();
  } catch (e) {
    if (e instanceof CryptoError) return e;
    throw e;
  }
  throw new Error('expected CryptoError');
};

describe('PrivateChannel', () => {
  it('derives matching keys and exchanges messages both ways', () => {
    const { alice, bob } = establish();
    expect(alice.verificationCode).toBe(bob.verificationCode);
    expect(alice.verificationCode).toMatch(/^([0-9a-f]{4} ){4}[0-9a-f]{4}$/);
    expect(bob.decrypt(A, alice.encryptConfirm())).toEqual({ kind: 'confirm', missed: 0 });
    expect(bob.decrypt(A, alice.encryptText('hello 👋', 2000))).toEqual({
      kind: 'text',
      text: 'hello 👋',
      missed: 0,
    });
    expect(alice.decrypt(B, bob.encryptText('hi back', 2000))).toEqual({
      kind: 'text',
      text: 'hi back',
      missed: 0,
    });
  });

  it('rejects a handshake made with a different invitation secret (unauthorized join)', () => {
    const real = pair();
    const impostor = pair();
    // Same room id forced to match so only the secret differs.
    const intruder = new PrivateChannel(s, {
      roomId: real.roomId,
      role: 'joiner',
      selfId: B,
      macKey: deriveInviteKeys(s, generateInviteSecret(s)).macKey,
      pskKey: deriveInviteKeys(s, generateInviteSecret(s)).pskKey,
    });
    expect(err(() => real.alice.acceptHandshake(B, intruder.makeHandshake())).code).toBe(
      'AUTH_FAILED',
    );
    expect(err(() => real.alice.acceptHandshake(B, impostor.bob.makeHandshake())).code).toBe(
      'AUTH_FAILED',
    );
    expect(real.alice.established).toBe(false);
  });

  it('rejects a handshake whose sender id or public key was altered by the relay', () => {
    const { alice, bob } = pair();
    const hs = bob.makeHandshake();
    expect(err(() => alice.acceptHandshake('CCCCCCCCCCC', hs)).code).toBe('AUTH_FAILED');
    const bytes = fromB64(s, hs);
    bytes[10] = (bytes[10] ?? 0) ^ 1;
    expect(err(() => alice.acceptHandshake(B, toB64(s, bytes))).code).toBe('AUTH_FAILED');
  });

  it('binds the handshake to the room (cross-room replay fails)', () => {
    const secret = generateInviteSecret(s);
    const k = deriveInviteKeys(s, secret);
    const bobOther = new PrivateChannel(s, {
      roomId: 'Z'.repeat(22),
      role: 'joiner',
      selfId: B,
      macKey: k.macKey,
      pskKey: k.pskKey,
    });
    const alice = new PrivateChannel(s, {
      roomId: k.roomId,
      role: 'creator',
      selfId: A,
      macKey: deriveInviteKeys(s, secret).macKey,
      pskKey: deriveInviteKeys(s, secret).pskKey,
    });
    expect(err(() => alice.acceptHandshake(B, bobOther.makeHandshake())).code).toBe('AUTH_FAILED');
  });

  it('rejects a reflected handshake (same role) and a changed peer key', () => {
    const secret = generateInviteSecret(s);
    const { alice, bob, roomId } = pair(secret);
    expect(err(() => alice.acceptHandshake(A, alice.makeHandshake())).code).toBe('AUTH_FAILED');
    alice.acceptHandshake(B, bob.makeHandshake());
    alice.acceptHandshake(B, bob.makeHandshake()); // idempotent duplicate is accepted
    const k = deriveInviteKeys(s, secret);
    const bobAgain = new PrivateChannel(s, {
      roomId,
      role: 'joiner',
      selfId: B,
      macKey: k.macKey,
      pskKey: k.pskKey,
    });
    expect(err(() => alice.acceptHandshake(B, bobAgain.makeHandshake())).code).toBe('BAD_STATE');
  });

  it('detects tampering with any byte of an envelope', () => {
    const { alice, bob } = establish();
    const env = alice.encryptText('secret', 2000);
    const bytes = fromB64(s, env);
    for (const i of [0, 1, 5, 12, 20, 40, bytes.length - 1]) {
      const copy = bytes.slice();
      copy[i] = (copy[i] ?? 0) ^ 0x01;
      expect(() => bob.decrypt(A, toB64(s, copy))).toThrow(CryptoError);
    }
    expect(bob.decrypt(A, env)).toEqual({ kind: 'text', text: 'secret', missed: 0 });
  });

  it('rejects replayed and reordered envelopes', () => {
    const { alice, bob } = establish();
    const e0 = alice.encryptText('one', 2000);
    const e1 = alice.encryptText('two', 2000);
    bob.decrypt(A, e1);
    expect(err(() => bob.decrypt(A, e1)).code).toBe('REPLAY');
    expect(err(() => bob.decrypt(A, e0)).code).toBe('REPLAY');
  });

  it('does not decrypt an envelope attributed to another sender or room', () => {
    const { alice, bob } = establish();
    const env = alice.encryptText('x', 2000);
    expect(err(() => bob.decrypt(B, env)).code).toBe('AUTH_FAILED');
    expect(err(() => bob.decrypt('CCCCCCCCCCC', env)).code).toBe('AUTH_FAILED');
  });

  it('refuses reflected ciphertext (direction-separated keys)', () => {
    const { alice } = establish();
    const env = alice.encryptText('mirror', 2000);
    expect(() => alice.decrypt(B, env)).toThrow(CryptoError);
  });

  it('rejects unknown versions and types (downgrade protection)', () => {
    const { alice, bob } = establish();
    const bytes = fromB64(s, alice.encryptText('v', 2000));
    const v2 = bytes.slice();
    v2[0] = 2;
    expect(err(() => bob.decrypt(A, toB64(s, v2))).code).toBe('BAD_VERSION');
    const t9 = bytes.slice();
    t9[1] = 9;
    expect(err(() => parse(s, toB64(s, t9))).code).toBe('BAD_VERSION');
  });

  it('enforces the text length limit by code points and rejects empty text', () => {
    const { alice } = establish();
    expect(() => alice.encryptText('a'.repeat(2001), 2000)).toThrow(CryptoError);
    expect(() => alice.encryptText('', 2000)).toThrow(CryptoError);
    expect(() => alice.encryptText('😀'.repeat(2000), 2000)).not.toThrow();
    expect(() => alice.encryptText('😀'.repeat(2001), 2000)).toThrow(CryptoError);
  });

  it('pads plaintext so equal-bucket messages have equal length', () => {
    const { alice } = establish();
    expect(alice.encryptText('a', 2000).length).toBe(alice.encryptText('bbbbbbbb', 2000).length);
  });

  it('fails closed before the handshake and after destroy', () => {
    const { alice } = pair();
    expect(err(() => alice.encryptText('x', 2000)).code).toBe('BAD_STATE');
    alice.destroy();
    expect(err(() => alice.makeHandshake()).code).toBe('BAD_STATE');
  });

  it('ciphertext never contains the plaintext', () => {
    const { alice } = establish();
    const env = alice.encryptText('PLAINTEXT-MARKER-1234', 2000);
    expect(env).not.toContain('PLAINTEXT');
    expect(new TextDecoder().decode(fromB64(s, env))).not.toContain('PLAINTEXT-MARKER');
  });

  it('reports messages the relay dropped (gap in the sequence) without failing', () => {
    const { alice, bob } = establish();
    bob.decrypt(A, alice.encryptConfirm());
    alice.encryptText('dropped one', 2000);
    alice.encryptText('dropped two', 2000);
    const out = bob.decrypt(A, alice.encryptText('arrives', 2000));
    expect(out).toEqual({ kind: 'text', text: 'arrives', missed: 2 });
  });
});
