import { KEY_BYTES, PROTOCOL_VERSION } from '../constants.js';
import {
  KIND_CONFIRM,
  KIND_TEXT,
  TYPE_PRIVATE,
  decodeText,
  open,
  parse,
  seal,
  validateText,
} from './envelope.js';
import type { Sodium } from './sodium.js';
import { CryptoError, bytesEqual, concat, fromB64, toB64, utf8, wipe } from './sodium.js';

/**
 * One-to-one channel.
 *
 * Authenticated key exchange built only from libsodium primitives:
 *  1. Both sides hold the invitation secret (32 random bytes) delivered out of band.
 *  2. Each side creates an ephemeral X25519 key pair and sends its public key together with an
 *     HMAC-SHA-512-256 (crypto_auth) tag, keyed by a subkey of the invitation secret, over
 *     (label, roomId, role, senderId, publicKey). A relay without the secret cannot forge it.
 *  3. Session keys come from crypto_kx (X25519 + BLAKE2b, directional rx/tx keys) and are then
 *     bound to the invitation secret and the transcript with keyed BLAKE2b (crypto_generichash).
 *  4. Messages use XChaCha20-Poly1305 with direction-specific keys and strictly increasing counters.
 *
 * Properties: peer authentication relies on the invitation secret staying secret (see
 * docs/threat-model.md); ephemeral keys give forward secrecy against later leakage of the secret,
 * provided the endpoint has discarded the ephemeral keys. There is no post-compromise security.
 */
export type Role = 'creator' | 'joiner';
const ROLE_BYTE: Record<Role, number> = { creator: 1, joiner: 2 };
const HS_LABEL = utf8('onyx/v1/hs');
const KEY_LABEL = utf8('onyx/v1/priv-key');
const CODE_LABEL = utf8('onyx/v1/priv-code');
const HANDSHAKE_LEN = 2 + 32 + 32;

/**
 * `missed` counts messages the peer sent that never reached us (a gap in the strictly increasing
 * sequence). The relay can drop messages undetectably otherwise; a gap can also be legitimate
 * (messages expired while this client was offline), so it is reported, not treated as fatal.
 */
export type PrivateMessage =
  { kind: 'text'; text: string; missed: number } | { kind: 'confirm'; missed: number };

export interface PrivateChannelParams {
  roomId: string;
  role: Role;
  selfId: string;
  macKey: Uint8Array;
  pskKey: Uint8Array;
}

export class PrivateChannel {
  private readonly kx: { publicKey: Uint8Array; privateKey: Uint8Array };
  private sendKey?: Uint8Array;
  private recvKey?: Uint8Array;
  private peerId?: string;
  private peerPk?: Uint8Array;
  private sendSeq = 0;
  private lastRecvSeq = -1;
  private code = '';
  private destroyed = false;

  constructor(
    private readonly s: Sodium,
    private readonly p: PrivateChannelParams,
  ) {
    this.kx = s.crypto_kx_keypair();
  }

  get established(): boolean {
    return this.sendKey !== undefined;
  }

  /** Short code both users can compare over a separate channel to detect a man in the middle. */
  get verificationCode(): string {
    return this.code;
  }

  private macInput(role: number, senderId: string, pk: Uint8Array): Uint8Array {
    return concat(HS_LABEL, utf8(this.p.roomId), Uint8Array.of(role), utf8(senderId), pk);
  }

  /** Handshake message to relay to the peer: ver | role | ephemeral pk | MAC. */
  makeHandshake(): string {
    this.assertLive();
    const role = ROLE_BYTE[this.p.role];
    const mac = this.s.crypto_auth(
      this.macInput(role, this.p.selfId, this.kx.publicKey),
      this.p.macKey,
    );
    return toB64(this.s, concat(Uint8Array.of(PROTOCOL_VERSION, role), this.kx.publicKey, mac));
  }

  /** Verifies the peer's handshake and derives session keys. Throws on any failure (fail closed). */
  acceptHandshake(from: string, handshake: string): void {
    this.assertLive();
    const s = this.s;
    const bytes = fromB64(s, handshake);
    if (bytes.length !== HANDSHAKE_LEN) throw new CryptoError('BAD_FORMAT', 'handshake length');
    if (bytes[0] !== PROTOCOL_VERSION) throw new CryptoError('BAD_VERSION', 'handshake version');
    const role = bytes[1] ?? 0;
    if (role !== ROLE_BYTE[this.p.role === 'creator' ? 'joiner' : 'creator']) {
      throw new CryptoError('AUTH_FAILED', 'unexpected role');
    }
    const pk = bytes.slice(2, 34);
    const mac = bytes.slice(34);
    if (!s.crypto_auth_verify(mac, this.macInput(role, from, pk), this.p.macKey)) {
      throw new CryptoError('AUTH_FAILED', 'handshake authentication failed');
    }
    if (this.peerPk) {
      if (this.peerId === from && bytesEqual(s, this.peerPk, pk)) return; // idempotent duplicate
      throw new CryptoError('BAD_STATE', 'peer key changed');
    }
    const creatorPk = this.p.role === 'creator' ? this.kx.publicKey : pk;
    const joinerPk = this.p.role === 'creator' ? pk : this.kx.publicKey;
    const keys =
      this.p.role === 'creator'
        ? s.crypto_kx_server_session_keys(this.kx.publicKey, this.kx.privateKey, pk)
        : s.crypto_kx_client_session_keys(this.kx.publicKey, this.kx.privateKey, pk);
    const bind = (kxKey: Uint8Array): Uint8Array =>
      s.crypto_generichash(
        KEY_BYTES,
        concat(KEY_LABEL, utf8(this.p.roomId), creatorPk, joinerPk, kxKey),
        this.p.pskKey,
      );
    this.sendKey = bind(keys.sharedTx);
    this.recvKey = bind(keys.sharedRx);
    wipe(s, keys.sharedRx, keys.sharedTx);
    this.peerId = from;
    this.peerPk = pk;
    const digest = s.crypto_generichash(10, concat(CODE_LABEL, creatorPk, joinerPk), null);
    this.code = (s.to_hex(digest).match(/.{4}/g) ?? []).join(' ');
  }

  private seal(kind: number, payload: Uint8Array): string {
    this.assertLive();
    if (!this.sendKey) throw new CryptoError('BAD_STATE', 'channel not established');
    const header = { type: TYPE_PRIVATE, epoch: 0, seq: this.sendSeq };
    const envelope = seal(this.s, {
      roomId: this.p.roomId,
      senderId: this.p.selfId,
      header,
      key: this.sendKey,
      kind,
      payload,
    });
    this.sendSeq += 1;
    return envelope;
  }

  /** First message each side sends: proves possession of the derived key (key confirmation). */
  encryptConfirm(): string {
    return this.seal(KIND_CONFIRM, new Uint8Array(0));
  }

  encryptText(text: string, maxChars: number): string {
    return this.seal(KIND_TEXT, validateText(text, maxChars));
  }

  decrypt(from: string, envelope: string): PrivateMessage {
    this.assertLive();
    if (!this.recvKey || !this.peerId)
      throw new CryptoError('BAD_STATE', 'channel not established');
    if (from !== this.peerId) throw new CryptoError('AUTH_FAILED', 'unexpected sender');
    const parsed = parse(this.s, envelope);
    if (parsed.header.type !== TYPE_PRIVATE) throw new CryptoError('BAD_FORMAT', 'wrong type');
    if (parsed.header.seq <= this.lastRecvSeq)
      throw new CryptoError('REPLAY', 'replayed or reordered');
    const { kind, payload } = open(this.s, parsed, this.p.roomId, from, this.recvKey);
    const missed = parsed.header.seq - (this.lastRecvSeq + 1);
    this.lastRecvSeq = parsed.header.seq; // advance only after authentication succeeded
    if (kind === KIND_CONFIRM) return { kind: 'confirm', missed };
    if (kind === KIND_TEXT) return { kind: 'text', text: decodeText(payload), missed };
    throw new CryptoError('BAD_FORMAT', 'unknown frame kind');
  }

  destroy(): void {
    if (this.destroyed) return;
    wipe(this.s, this.kx.privateKey, this.sendKey, this.recvKey, this.p.macKey, this.p.pskKey);
    this.destroyed = true;
  }

  private assertLive(): void {
    if (this.destroyed) throw new CryptoError('BAD_STATE', 'channel destroyed');
  }
}
