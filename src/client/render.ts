/**
 * DOM rendering helpers. Untrusted data (message text, room titles, member ids) is only ever
 * written through textContent / createTextNode; HTML-parsing sinks are banned by ESLint in this project.
 */
import type { ChatMessage, RoomSnapshot } from '../shared/client/onyxClient.js';
import type { RoomSummary } from '../shared/protocol.js';

export const labelFor = (memberId: string): string => `anon-${memberId.slice(0, 6)}`;

export function formatRemaining(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function el<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function renderMessage(doc: Document, msg: ChatMessage, selfId: string): HTMLLIElement {
  const li = el(doc, 'li', msg.own ? 'own' : 'other');
  li.dataset['id'] = String(msg.id);
  li.dataset['expires'] = String(msg.expiresAt);
  li.dataset['from'] = msg.from;
  const meta = el(doc, 'div', 'who');
  meta.textContent = `${msg.from === selfId ? 'you' : labelFor(msg.from)} · ${new Date(msg.ts).toLocaleTimeString()} · expires in `;
  const timer = el(doc, 'span', 'timer', formatRemaining(msg.expiresAt - Date.now()));
  meta.append(timer);
  const body = el(doc, 'div', 'body', msg.text); // textContent: never parsed as HTML
  li.append(meta, body);
  return li;
}

export function renderSystem(doc: Document, text: string): HTMLLIElement {
  return el(doc, 'li', 'system', text);
}

/** Removes expired messages and refreshes the countdowns. Returns how many were removed. */
export function tickExpiry(log: HTMLElement, now: number): number {
  let removed = 0;
  for (const li of Array.from(log.querySelectorAll<HTMLElement>('li[data-expires]'))) {
    const remaining = Number(li.dataset['expires']) - now;
    if (remaining <= 0) {
      li.remove();
      removed += 1;
    } else {
      const t = li.querySelector('.timer');
      if (t) t.textContent = formatRemaining(remaining);
    }
  }
  return removed;
}

export function removeUpTo(log: HTMLElement, upToId: number): void {
  for (const li of Array.from(log.querySelectorAll<HTMLElement>('li[data-id]'))) {
    if (Number(li.dataset['id']) <= upToId) li.remove();
  }
}

export function renderPublicList(
  doc: Document,
  list: HTMLElement,
  rooms: RoomSummary[],
  onJoin: (room: RoomSummary) => void,
): void {
  list.replaceChildren();
  for (const room of rooms) {
    const li = el(doc, 'li');
    li.append(
      el(doc, 'span', 'title', `${room.title ?? '(untitled)'} · ${room.members}/${room.capacity}`),
    );
    const btn = el(doc, 'button', undefined, 'Join');
    btn.type = 'button';
    btn.addEventListener('click', () => onJoin(room));
    li.append(' ', btn);
    list.append(li);
  }
}

export function renderMembers(
  doc: Document,
  list: HTMLElement,
  snap: RoomSnapshot,
  onKick: (memberId: string) => void,
): void {
  list.replaceChildren();
  const iAmLeader = snap.kind === 'public' && snap.leader === snap.selfId;
  for (const m of snap.members) {
    const li = el(doc, 'li');
    const tags = [
      m.memberId === snap.selfId ? 'you' : '',
      m.memberId === snap.leader && snap.kind === 'public' ? 'leader' : '',
    ]
      .filter(Boolean)
      .join(', ');
    li.append(el(doc, 'span', undefined, `${labelFor(m.memberId)}${tags ? ` (${tags})` : ''}`));
    if (iAmLeader && m.memberId !== snap.selfId) {
      const btn = el(doc, 'button', undefined, 'Remove');
      btn.type = 'button';
      btn.addEventListener('click', () => onKick(m.memberId));
      li.append(' ', btn);
    }
    list.append(li);
  }
}

export function describeRoom(snap: RoomSnapshot): string {
  const peers = snap.members.length;
  if (snap.kind === 'private') {
    if (peers < 2) return 'Waiting for the other person to join with your invitation…';
    return snap.secure
      ? 'Secure channel established. Compare the verification code with your contact.'
      : 'Establishing the secure channel…';
  }
  if (!snap.secure) return 'Waiting for the group key…';
  return `Group key active. ${peers} participant${peers === 1 ? '' : 's'}. The server can see room titles and membership, not messages.`;
}

/** Parses either a full invitation link or a bare secret. Returns undefined if no secret is found. */
export function extractInvite(input: string): string | undefined {
  const trimmed = input.trim();
  const fromFragment = /#join=([A-Za-z0-9_-]{43})$/.exec(trimmed);
  if (fromFragment) return fromFragment[1];
  return /^[A-Za-z0-9_-]{43}$/.test(trimmed) ? trimmed : undefined;
}
