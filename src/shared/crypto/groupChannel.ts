import { NONCE_BYTES, PROTOCOL_VERSION } from '../constants.js';
import type { RosterEntry } from '../protocol.js';
import {
  KIND_TEXT,
  TYPE_GROUP,
  decodeText,
  open,
  parse,
  seal,
  validateText,
  verifyGroupSignature,
} from './envelope.js';
import type { Sodium } from './sodium.js';
import { CryptoError, concat, fromB64, readU32, toB64, u32, utf8, wipe } from './sodium.js';

/**
 * Small-room group channel (default <= 10 members). Design summary (full text in
 * docs/cryptographic-design.md):
 *
 *  - Every member generates, per room and per session, an X25519 key pair (crypto_box) and an
 *    Ed25519 key pair (crypto_sign); public keys are published in the roster.
 *  - The leader (lowest join order, as reported by the server) generates a random 256-bit epoch key
 *    on EVERY roster change and sends it to each current member individually, encrypted with
 *    crypto_box (authenticated pairwise encryption from the leader's key). The payload carries the
 *    epoch number and a hash of the roster, so a member only accepts a key for the roster it sees.
 *  - Messages are XChaCha20-Poly1305 under the epoch key, signed by the sender's Ed25519 key.
 *  - Removed or departed members never receive later epoch keys, so they cannot read later
 *    messages. There is NO forward secrecy for past epochs (members keep old keys in memory) and no
 *    post-compromise security; a malicious server can add a fake member to the roster, which is why
 *    a roster fingerprint is exposed for out-of-band comparison.
 */
const ROSTER_LABEL = utf8('onyx/v1/roster');
const MAX_KEPT_EPOCHS = 16;
const MAX_PENDING_KEYS = 8;
const MAX_PENDING_MESSAGES = 32;
const MAX_DIRECTORY = 256;
const KEY_UPDATE_PLAINTEXT = 4 + 32 + 32;

interface EpochKey {
  key: Uint8Array;
  sendSeq: number;
}
interface PendingKey {
  epoch: number;
  key: Uint8Array;
  rosterHash: string;
}
export interface Pending<C> {
  from: string;
  envelope: string;
  ctx: C;
}
export type GroupDecrypt = { status: 'ok'; text: string } | { status: 'pending' };

export interface KeySignal {
  to: string;
  payload: string;
}

export interface GroupIdentity {
  box: { publicKey: Uint8Array; privateKey: Uint8Array };
  sign: { publicKey: Uint8Array; privateKey: Uint8Array };
}

/** Fresh per-room, per-session identity keys (never reused across rooms or sessions). */
export function generateGroupIdentity(s: Sodium): GroupIdentity {
  return { box: s.crypto_box_keypair(), sign: s.crypto_sign_keypair() };
}

export function groupIdentityPublic(
  s: Sodium,
  id: GroupIdentity,
): { boxPk: string; signPk: string } {
  return { boxPk: toB64(s, id.box.publicKey), signPk: toB64(s, id.sign.publicKey) };
}

export class GroupChannel<C = unknown> {
  private readonly box: GroupIdentity['box'];
  private readonly sign: GroupIdentity['sign'];
  private roster: RosterEntry[] = [];
  private rosterHash = '';
  private lastRotatedHash = '';
  private epochs = new Map<number, EpochKey>();
  private currentEpoch = 0;
  private pendingKeys: PendingKey[] = [];
  private pendingMessages: Pending<C>[] = [];
  private signers = new Map<string, Uint8Array>();
  private lastSeq = new Map<string, number>();
  private destroyed = false;
  private skippedMembers: string[] = [];

  constructor(
    private readonly s: Sodium,
    private readonly roomId: string,
    private readonly selfId: string,
    identity: GroupIdentity = generateGroupIdentity(s),
  ) {
    this.box = identity.box;
    this.sign = identity.sign;
  }

  get boxPublicKey(): string {
    return toB64(this.s, this.box.publicKey);
  }
  get signPublicKey(): string {
    return toB64(this.s, this.sign.publicKey);
  }
  get epoch(): number {
    return this.currentEpoch;
  }
  get ready(): boolean {
    return this.epochs.has(this.currentEpoch) && this.currentEpoch > 0;
  }
  /** Members the leader could not deliver a key to because their public key is unusable. */
  get membersWithoutKey(): readonly string[] {
    return this.skippedMembers;
  }
  get leaderId(): string | undefined {
    return this.roster[0]?.memberId;
  }
  get isLeader(): boolean {
    return this.leaderId === this.selfId;
  }

  /** Short fingerprint of the roster (member IDs + public keys) for out-of-band comparison. */
  get rosterFingerprint(): string {
    const digest = this.s.crypto_generichash(
      10,
      concat(ROSTER_LABEL, fromB64(this.s, this.rosterHash)),
      null,
    );
    return (this.s.to_hex(digest).match(/.{4}/g) ?? []).join(' ');
  }

  private hashRoster(roster: RosterEntry[]): string {
    const parts: Uint8Array[] = [ROSTER_LABEL, utf8(this.roomId)];
    for (const m of roster) {
      parts.push(utf8(m.memberId), utf8(m.boxPk ?? ''), utf8(m.signPk ?? ''), Uint8Array.of(0));
    }
    return toB64(this.s, this.s.crypto_generichash(32, concat(...parts), null));
  }

  /** Applies a server roster. If we are the leader this rotates the epoch key (see class doc). */
  updateRoster(roster: RosterEntry[]): KeySignal[] {
    this.assertLive();
    const sorted = [...roster].sort((a, b) => a.order - b.order);
    // A malformed entry (the server validates keys, but it is not trusted) must never stop the
    // roster from being applied for everyone: that member simply cannot sign or receive keys.
    for (const m of sorted) {
      try {
        if (!m.signPk) throw new CryptoError('BAD_FORMAT', 'roster entry without signing key');
        const pk = fromB64(this.s, m.signPk);
        if (pk.length !== 32) throw new CryptoError('BAD_FORMAT', 'signing key size');
        this.signers.set(m.memberId, pk);
      } catch {
        this.signers.delete(m.memberId);
        continue;
      }
      if (this.signers.size > MAX_DIRECTORY) {
        const oldest = this.signers.keys().next().value;
        if (oldest !== undefined) this.signers.delete(oldest);
      }
    }
    this.roster = sorted;
    this.rosterHash = this.hashRoster(sorted);
    const signals = this.isLeader && this.rosterHash !== this.lastRotatedHash ? this.rotate() : [];
    this.applyPendingKeys();
    return signals;
  }

  private rotate(): KeySignal[] {
    const s = this.s;
    const epoch = Math.max(this.currentEpoch, ...[...this.epochs.keys()], 0) + 1;
    const key = s.crypto_aead_xchacha20poly1305_ietf_keygen();
    const signals: KeySignal[] = [];
    const plaintext = concat(u32(epoch), key, fromB64(s, this.rosterHash));
    const skipped: string[] = [];
    for (const m of this.roster) {
      if (m.memberId === this.selfId) continue;
      let ct: Uint8Array;
      const nonce = s.randombytes_buf(NONCE_BYTES);
      try {
        if (!m.boxPk) throw new CryptoError('BAD_FORMAT', 'no box key');
        ct = s.crypto_box_easy(plaintext, nonce, fromB64(s, m.boxPk), this.box.privateKey);
      } catch {
        // Unusable key (malformed or low-order point): this member gets no key, everyone else does.
        skipped.push(m.memberId);
        continue;
      }
      signals.push({
        to: m.memberId,
        payload: toB64(s, concat(Uint8Array.of(PROTOCOL_VERSION), nonce, ct)),
      });
    }
    wipe(s, plaintext);
    this.installEpoch(epoch, key);
    this.lastRotatedHash = this.rosterHash;
    this.skippedMembers = skipped;
    return signals;
  }

  private installEpoch(epoch: number, key: Uint8Array): void {
    this.epochs.set(epoch, { key, sendSeq: 0 });
    this.currentEpoch = Math.max(this.currentEpoch, epoch);
    const kept = [...this.epochs.keys()].sort((a, b) => a - b);
    while (kept.length > MAX_KEPT_EPOCHS) {
      const old = kept.shift();
      if (old === undefined) break;
      const e = this.epochs.get(old);
      if (e) wipe(this.s, e.key);
      this.epochs.delete(old);
    }
  }

  /** Handles a key update relayed by the server. Only the current leader's updates are accepted. */
  handleSignal(from: string, payload: string): void {
    this.assertLive();
    const s = this.s;
    const leader = this.roster[0];
    if (!leader || leader.memberId !== from || !leader.boxPk) {
      throw new CryptoError('AUTH_FAILED', 'key update not from the current leader');
    }
    const bytes = fromB64(s, payload);
    if (bytes[0] !== PROTOCOL_VERSION) throw new CryptoError('BAD_VERSION', 'key update version');
    if (bytes.length < 1 + NONCE_BYTES + 16)
      throw new CryptoError('BAD_FORMAT', 'key update short');
    const nonce = bytes.subarray(1, 1 + NONCE_BYTES);
    let plaintext: Uint8Array;
    try {
      plaintext = s.crypto_box_open_easy(
        bytes.subarray(1 + NONCE_BYTES),
        nonce,
        fromB64(s, leader.boxPk),
        this.box.privateKey,
      );
    } catch {
      throw new CryptoError('AUTH_FAILED', 'key update authentication failed');
    }
    if (plaintext.length !== KEY_UPDATE_PLAINTEXT)
      throw new CryptoError('BAD_FORMAT', 'key update size');
    const epoch = readU32(plaintext, 0);
    if (epoch <= this.currentEpoch) {
      wipe(s, plaintext);
      throw new CryptoError('REPLAY', 'stale or replayed key update');
    }
    this.pendingKeys.push({
      epoch,
      key: plaintext.slice(4, 36),
      rosterHash: toB64(s, plaintext.slice(36)),
    });
    wipe(s, plaintext);
    if (this.pendingKeys.length > MAX_PENDING_KEYS) {
      const dropped = this.pendingKeys.shift();
      if (dropped) wipe(s, dropped.key);
    }
    this.applyPendingKeys();
  }

  private applyPendingKeys(): void {
    const matching = this.pendingKeys
      .filter((k) => k.rosterHash === this.rosterHash && k.epoch > this.currentEpoch)
      .sort((a, b) => b.epoch - a.epoch)[0];
    if (matching) this.installEpoch(matching.epoch, matching.key);
    this.pendingKeys = this.pendingKeys.filter((k) => {
      const keep = k.epoch > this.currentEpoch;
      if (!keep && k !== matching) wipe(this.s, k.key);
      return keep;
    });
  }

  encryptText(text: string, maxChars: number): string {
    this.assertLive();
    const payload = validateText(text, maxChars);
    const e = this.epochs.get(this.currentEpoch);
    if (!e || this.currentEpoch === 0) throw new CryptoError('NO_KEY', 'no group key yet');
    const envelope = seal(this.s, {
      roomId: this.roomId,
      senderId: this.selfId,
      header: { type: TYPE_GROUP, epoch: this.currentEpoch, seq: e.sendSeq },
      key: e.key,
      kind: KIND_TEXT,
      payload,
      signSecretKey: this.sign.privateKey,
    });
    e.sendSeq += 1;
    return envelope;
  }

  /**
   * Decrypts a relayed envelope. A message for an epoch whose key has not arrived yet is queued
   * (bounded) and returned by drainPending() once the key is installed.
   */
  decrypt(from: string, envelope: string, ctx: C): GroupDecrypt {
    this.assertLive();
    const parsed = parse(this.s, envelope);
    if (parsed.header.type !== TYPE_GROUP) throw new CryptoError('BAD_FORMAT', 'wrong type');
    const e = this.epochs.get(parsed.header.epoch);
    if (!e) {
      if (parsed.header.epoch > this.currentEpoch) {
        this.pendingMessages.push({ from, envelope, ctx });
        if (this.pendingMessages.length > MAX_PENDING_MESSAGES) this.pendingMessages.shift();
        return { status: 'pending' };
      }
      throw new CryptoError('NO_KEY', 'no key for this epoch');
    }
    const signPk = this.signers.get(from);
    if (!signPk) throw new CryptoError('BAD_SIGNATURE', 'unknown sender');
    verifyGroupSignature(this.s, parsed, this.roomId, from, signPk);
    const seqKey = `${from}/${parsed.header.epoch}`;
    if (parsed.header.seq <= (this.lastSeq.get(seqKey) ?? -1)) {
      throw new CryptoError('REPLAY', 'replayed or reordered');
    }
    const { kind, payload } = open(this.s, parsed, this.roomId, from, e.key);
    this.lastSeq.set(seqKey, parsed.header.seq);
    if (kind !== KIND_TEXT) throw new CryptoError('BAD_FORMAT', 'unknown frame kind');
    return { status: 'ok', text: decodeText(payload) };
  }

  /** Retries queued messages after a key or roster change. */
  drainPending(): { ctx: C; from: string; result: GroupDecrypt | CryptoError }[] {
    const queued = this.pendingMessages;
    this.pendingMessages = [];
    const out: { ctx: C; from: string; result: GroupDecrypt | CryptoError }[] = [];
    for (const m of queued) {
      try {
        const result = this.decrypt(m.from, m.envelope, m.ctx);
        if (result.status === 'ok') out.push({ ctx: m.ctx, from: m.from, result });
      } catch (err) {
        if (err instanceof CryptoError) out.push({ ctx: m.ctx, from: m.from, result: err });
        else throw err;
      }
    }
    return out;
  }

  destroy(): void {
    if (this.destroyed) return;
    for (const e of this.epochs.values()) wipe(this.s, e.key);
    for (const k of this.pendingKeys) wipe(this.s, k.key);
    wipe(this.s, this.box.privateKey, this.sign.privateKey);
    this.epochs.clear();
    this.pendingKeys = [];
    this.pendingMessages = [];
    this.destroyed = true;
  }

  private assertLive(): void {
    if (this.destroyed) throw new CryptoError('BAD_STATE', 'channel destroyed');
  }
}
