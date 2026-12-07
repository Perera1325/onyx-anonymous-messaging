import { beforeAll, describe, expect, it } from 'vitest';
import { GroupChannel } from '../../src/shared/crypto/groupChannel.js';
import type { KeySignal } from '../../src/shared/crypto/groupChannel.js';
import type { RosterEntry } from '../../src/shared/protocol.js';
import type { Sodium } from '../../src/shared/crypto/sodium.js';
import { CryptoError, fromB64, loadSodium, toB64 } from '../../src/shared/crypto/sodium.js';

let s: Sodium;
beforeAll(async () => {
  s = await loadSodium();
});

const ROOM = 'R'.repeat(22);
const ids = ['AAAAAAAAAAA', 'BBBBBBBBBBB', 'CCCCCCCCCCC', 'DDDDDDDDDDD'];

class Room {
  members = new Map<string, GroupChannel>();
  order = new Map<string, number>();
  next = 1;

  join(id: string): GroupChannel {
    const ch = new GroupChannel(s, ROOM, id);
    this.members.set(id, ch);
    this.order.set(id, this.next++);
    this.broadcastRoster();
    return ch;
  }

  leave(id: string): void {
    this.members.get(id)?.destroy();
    this.members.delete(id);
    this.order.delete(id);
    this.broadcastRoster();
  }

  roster(): RosterEntry[] {
    return [...this.members].map(([memberId, ch]) => ({
      memberId,
      order: this.order.get(memberId) ?? 0,
      boxPk: ch.boxPublicKey,
      signPk: ch.signPublicKey,
    }));
  }

  /** Mimics the server: roster first to everyone, then leader's signals. */
  broadcastRoster(): void {
    const roster = this.roster();
    const all: { from: string; signals: KeySignal[] }[] = [];
    for (const [id, ch] of this.members) all.push({ from: id, signals: ch.updateRoster(roster) });
    for (const { from, signals } of all) this.deliver(from, signals);
  }

  deliver(from: string, signals: KeySignal[]): void {
    for (const sig of signals) this.members.get(sig.to)?.handleSignal(from, sig.payload);
  }
}

describe('GroupChannel', () => {
  it('distributes an epoch key to all members and exchanges signed messages', () => {
    const room = new Room();
    const [a, b, c] = ids.slice(0, 3).map((id) => room.join(id)) as [
      GroupChannel,
      GroupChannel,
      GroupChannel,
    ];
    for (const ch of [a, b, c]) expect(ch.ready).toBe(true);
    expect(new Set([a, b, c].map((ch) => ch.epoch)).size).toBe(1);
    const env = b.encryptText('hello room', 2000);
    expect(a.decrypt(ids[1]!, env, null)).toEqual({ status: 'ok', text: 'hello room' });
    expect(c.decrypt(ids[1]!, env, null)).toEqual({ status: 'ok', text: 'hello room' });
    expect(a.rosterFingerprint).toBe(c.rosterFingerprint);
  });

  it('rotates the key on every membership change', () => {
    const room = new Room();
    const a = room.join(ids[0]!);
    const e1 = a.epoch;
    room.join(ids[1]!);
    expect(a.epoch).toBeGreaterThan(e1);
    const e2 = a.epoch;
    room.join(ids[2]!);
    expect(a.epoch).toBeGreaterThan(e2);
  });

  it('prevents a removed member from decrypting future messages', () => {
    const room = new Room();
    const a = room.join(ids[0]!);
    const b = room.join(ids[1]!);
    const c = room.join(ids[2]!);
    const before = a.encryptText('before removal', 2000);
    expect(c.decrypt(ids[0]!, before, null).status).toBe('ok');
    const removedHandle = c;
    // Keep the removed member's object alive to model a malicious client that retains its keys.
    room.members.delete(ids[2]!);
    room.order.delete(ids[2]!);
    room.broadcastRoster();
    const after = a.encryptText('after removal', 2000);
    expect(b.decrypt(ids[0]!, after, null)).toEqual({ status: 'ok', text: 'after removal' });
    // The removed member only has older epochs; the new epoch key was never sent to it.
    expect(removedHandle.epoch).toBeLessThan(a.epoch);
    const r = removedHandle.decrypt(ids[0]!, after, null);
    expect(r.status).toBe('pending'); // queued waiting for a key that will never come
    expect(removedHandle.drainPending()).toEqual([]);
  });

  it('elects a new leader and rotates when the leader leaves', () => {
    const room = new Room();
    const a = room.join(ids[0]!);
    const b = room.join(ids[1]!);
    const c = room.join(ids[2]!);
    const epoch = a.epoch;
    room.leave(ids[0]!);
    expect(b.isLeader).toBe(true);
    expect(b.epoch).toBeGreaterThan(epoch);
    expect(c.epoch).toBe(b.epoch);
    expect(c.decrypt(ids[1]!, b.encryptText('new leader', 2000), null).status).toBe('ok');
    void a;
  });

  it('rejects key updates not sent by the current leader', () => {
    const room = new Room();
    room.join(ids[0]!);
    const b = room.join(ids[1]!);
    const c = room.join(ids[2]!);
    // B (not the leader) tries to push a key to C.
    const rogue = b as unknown as { rotate: () => KeySignal[] };
    const signals = rogue.rotate();
    const toC = signals.find((x) => x.to === ids[2])!;
    expect(() => c.handleSignal(ids[1]!, toC.payload)).toThrow(/leader/);
  });

  it('rejects replayed (stale) key updates', () => {
    const room = new Room();
    const a = room.join(ids[0]!);
    const b = room.join(ids[1]!);
    const sigs = (a as unknown as { rotate: () => KeySignal[] }).rotate();
    const old = sigs.find((x) => x.to === ids[1])!;
    b.handleSignal(ids[0]!, old.payload);
    expect(() => b.handleSignal(ids[0]!, old.payload)).toThrow(CryptoError);
  });

  it('rejects tampered key updates and messages', () => {
    const room = new Room();
    const a = room.join(ids[0]!);
    const b = room.join(ids[1]!);
    const bytes = fromB64(s, a.encryptText('integrity', 2000));
    for (const i of [8, 20, 50, bytes.length - 70, bytes.length - 1]) {
      const copy = bytes.slice();
      copy[i] = (copy[i] ?? 0) ^ 1;
      expect(() => b.decrypt(ids[0]!, toB64(s, copy), null)).toThrow(CryptoError);
    }
  });

  it('never decrypts a message whose epoch field was altered to a future epoch', () => {
    const room = new Room();
    const a = room.join(ids[0]!);
    const b = room.join(ids[1]!);
    const bytes = fromB64(s, a.encryptText('epoch games', 2000));
    bytes[3] = (bytes[3] ?? 0) ^ 1; // epoch becomes huge: queued, can never authenticate
    expect(b.decrypt(ids[0]!, toB64(s, bytes), null)).toEqual({ status: 'pending' });
    room.join(ids[2]!); // rotation happens; the queued forgery still must not open
    expect(
      b.drainPending().every((r) => r.result instanceof CryptoError || r.result.status !== 'ok'),
    ).toBe(true);
  });

  it('rejects messages replayed or attributed to another sender', () => {
    const room = new Room();
    const a = room.join(ids[0]!);
    const b = room.join(ids[1]!);
    const c = room.join(ids[2]!);
    const env = a.encryptText('mine', 2000);
    expect(b.decrypt(ids[0]!, env, null).status).toBe('ok');
    expect(() => b.decrypt(ids[0]!, env, null)).toThrow(/replay/);
    // C claims A's message came from B: signature/AAD binding must fail.
    expect(() => c.decrypt(ids[1]!, env, null)).toThrow(CryptoError);
  });

  it('prevents a member from forging messages as another member', () => {
    const room = new Room();
    const a = room.join(ids[0]!);
    const b = room.join(ids[1]!);
    const c = room.join(ids[2]!);
    // B has the group key but signs with its own key while claiming to be A.
    const forgedAsA = new GroupChannel(s, ROOM, ids[0]!);
    const stolen = (b as unknown as { epochs: Map<number, { key: Uint8Array; sendSeq: number }> })
      .epochs;
    (forgedAsA as unknown as { epochs: typeof stolen }).epochs = stolen;
    (forgedAsA as unknown as { currentEpoch: number }).currentEpoch = b.epoch;
    const forged = forgedAsA.encryptText('I am A', 2000);
    expect(() => c.decrypt(ids[0]!, forged, null)).toThrow(/signature/);
    void a;
  });

  it('queues messages for a not-yet-delivered epoch and delivers them after the key arrives', () => {
    const room = new Room();
    const a = room.join(ids[0]!);
    const b = room.join(ids[1]!);
    const late = new GroupChannel(s, ROOM, ids[2]!);
    room.members.set(ids[2]!, late);
    room.order.set(ids[2]!, room.next++);
    const roster = room.roster();
    const aSignals = a.updateRoster(roster); // leader rotates; late has not seen anything yet
    b.updateRoster(roster);
    for (const sig of aSignals) if (sig.to === ids[1]) b.handleSignal(ids[0]!, sig.payload);
    const env = a.encryptText('early bird', 2000);
    late.updateRoster(roster);
    expect(late.decrypt(ids[0]!, env, 'ctx')).toEqual({ status: 'pending' });
    for (const sig of aSignals) if (sig.to === ids[2]) late.handleSignal(ids[0]!, sig.payload);
    const drained = late.drainPending();
    expect(drained).toHaveLength(1);
    expect(drained[0]?.ctx).toBe('ctx');
    expect(drained[0]?.result).toEqual({ status: 'ok', text: 'early bird' });
  });

  it('cannot encrypt before a key exists and fails closed after destroy', () => {
    const lone = new GroupChannel(s, ROOM, ids[0]!);
    expect(() => lone.encryptText('x', 2000)).toThrow(/no group key/);
    lone.destroy();
    expect(() => lone.updateRoster([])).toThrow(CryptoError);
  });

  it('tolerates malformed roster entries without breaking key distribution (audit H-1)', () => {
    const leader = new GroupChannel(s, ROOM, ids[0]!);
    const bob = new GroupChannel(s, ROOM, ids[1]!);
    const lowOrder = toB64(s, new Uint8Array(32)); // identity point: crypto_box must fail
    const nonCanonical = 'A'.repeat(42) + 'B'; // spare bits set: fromB64 rejects it
    const roster: RosterEntry[] = [
      { memberId: ids[0]!, order: 1, boxPk: leader.boxPublicKey, signPk: leader.signPublicKey },
      { memberId: ids[2]!, order: 2, boxPk: lowOrder, signPk: nonCanonical },
      { memberId: ids[3]!, order: 3 },
      { memberId: ids[1]!, order: 4, boxPk: bob.boxPublicKey, signPk: bob.signPublicKey },
    ];
    let signals: KeySignal[] = [];
    expect(() => (signals = leader.updateRoster(roster))).not.toThrow();
    expect(() => bob.updateRoster(roster)).not.toThrow();
    // Only the one member with a usable key gets a key update; the others are reported.
    expect(signals.map((x) => x.to)).toEqual([ids[1]]);
    expect(leader.membersWithoutKey).toEqual([ids[2], ids[3]]);
    bob.handleSignal(ids[0]!, signals[0]!.payload);
    expect(bob.ready).toBe(true);
    const text = bob.decrypt(ids[0]!, leader.encryptText('still works', 2000), undefined);
    expect(text).toEqual({ status: 'ok', text: 'still works' });
  });
});
