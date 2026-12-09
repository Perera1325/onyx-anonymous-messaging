import { io } from 'socket.io-client';
import { OnyxClient, OnyxError } from '../shared/client/onyxClient.js';
import type { ClientSocket, RoomSnapshot } from '../shared/client/onyxClient.js';
import { DEFAULT_MAX_TEXT_CHARS } from '../shared/constants.js';
import {
  describeRoom,
  extractInvite,
  removeUpTo,
  renderMembers,
  renderMessage,
  renderPublicList,
  renderSystem,
  tickExpiry,
} from './render.js';

const $ = <T extends HTMLElement>(id: string): T => {
  const node = document.getElementById(id);
  if (!node) throw new Error(`missing #${id}`);
  return node as T;
};

/** Reads the invitation from the URL fragment once and removes it from the address bar/history. */
function takeInviteFromUrl(): string | undefined {
  const secret = extractInvite(location.hash.startsWith('#join=') ? location.hash : '');
  if (location.hash) history.replaceState(null, '', location.pathname + location.search);
  return secret;
}

async function main(): Promise<void> {
  let pendingInvite = takeInviteFromUrl(); // lives only in this variable
  let activeRoom: string | undefined;
  let selfId = '';
  // In-flight tracking per kind of request. A read-only list refresh must never swallow a Join/Create
  // click: with one shared flag, a slow refresh (seconds over Tor) made the Join button silently do nothing.
  const inFlight = new Set<'action' | 'refresh'>();

  const socket = io({
    transports: ['websocket'],
    autoConnect: false,
    reconnection: true,
    reconnectionDelay: 1000,
    reconnectionDelayMax: 10_000,
  }) as unknown as ClientSocket;
  // Onion services need far longer to answer (circuit and rendezvous setup); clearnet keeps the short bound.
  const onion = location.hostname.endsWith('.onion');
  const client = await OnyxClient.create(socket, DEFAULT_MAX_TEXT_CHARS, {
    requestTimeoutMs: onion ? 45_000 : 10_000,
    keyWaitMs: onion ? 45_000 : 20_000,
  });

  const showError = (text: string): void => {
    const box = $('error');
    box.textContent = text;
    box.hidden = text === '';
  };
  const guard = async (
    fn: () => Promise<void>,
    kind: 'action' | 'refresh' = 'action',
  ): Promise<void> => {
    if (inFlight.has(kind)) {
      // Never drop a user action silently: say why nothing happened.
      if (kind === 'action')
        showError('Still working on your previous request. Please wait a moment.');
      return;
    }
    inFlight.add(kind);
    if (kind === 'action') showError('');
    try {
      await fn();
    } catch (err) {
      showError(err instanceof OnyxError ? err.message : 'Something went wrong.');
    } finally {
      inFlight.delete(kind);
    }
  };

  const show = (view: 'start' | 'chat'): void => {
    $('start').hidden = view !== 'start';
    $('chat').hidden = view !== 'chat';
  };

  const resetChat = (): void => {
    activeRoom = undefined;
    $('log').replaceChildren();
    $('invite-box').hidden = true;
    ($('invite-link') as HTMLInputElement).value = '';
    $('verify').hidden = true;
    show('start');
  };

  const applySnapshot = (snap: RoomSnapshot): void => {
    selfId = snap.selfId;
    $('chat-h').textContent =
      snap.title ?? (snap.kind === 'private' ? 'Private room' : 'Public room');
    $('room-status').textContent = describeRoom(snap);
    $('member-count').textContent = String(snap.members.length);
    renderMembers(
      document,
      $('members'),
      snap,
      (memberId) => void guard(() => client.kick(snap.roomId, memberId)),
    );
    const code = snap.verification ?? '';
    $('verify').hidden = code === '';
    $('verification').textContent = code;
    ($('text-input') as HTMLTextAreaElement).disabled = !snap.secure;
    ($('send') as HTMLButtonElement).disabled = !snap.secure;
  };

  const enterRoom = (roomId: string): void => {
    activeRoom = roomId;
    show('chat');
    const snap = client.snapshot(roomId);
    if (snap) applySnapshot(snap);
    ($('text-input') as HTMLTextAreaElement).focus();
  };

  // ------------------------------------------------------------------ client events
  client.on('status', ({ state }) => {
    const labels = {
      connecting: 'Connecting…',
      connected: 'Connected',
      reconnecting: 'Connection lost. Reconnecting…',
      expired: 'Session expired. Reload to start a new session.',
      closed: 'Session cleared.',
    } as const;
    $('conn').textContent = labels[state];
    if (state === 'expired') {
      resetChat();
      showError('Your session expired. Keys and messages were discarded.');
    }
  });
  client.on('room', (snap) => {
    if (snap.roomId === activeRoom) applySnapshot(snap);
  });
  client.on('message', (msg) => {
    if (msg.roomId === activeRoom) {
      $('log').append(renderMessage(document, msg, selfId));
      $('log').scrollTop = $('log').scrollHeight;
    }
  });
  client.on('expired', ({ roomId, upToId }) => {
    if (roomId === activeRoom) removeUpTo($('log'), upToId);
  });
  client.on('notice', ({ level, text }) => {
    if (level === 'error') showError(text);
    else if (activeRoom) $('log').append(renderSystem(document, text));
  });
  client.on('closed', ({ roomId, reason }) => {
    if (roomId !== activeRoom) return;
    const texts: Record<string, string> = {
      expired: 'The room expired.',
      peer_left: 'The other person left. The room is closed.',
      removed: 'You were removed from the room.',
      locked: 'The room was locked after too many failed join attempts.',
      shutdown: 'The server is shutting down.',
      left: '',
      session_ended: 'Session ended.',
    };
    resetChat();
    const text = texts[reason] ?? '';
    if (text) showError(text);
  });

  // ------------------------------------------------------------------ actions
  const refreshPublic = async (): Promise<void> => {
    const rooms = await client.listPublicRooms();
    renderPublicList(
      document,
      $('public-list'),
      rooms,
      (room) =>
        void guard(async () => {
          await client.joinPublicRoom(room.roomId, room.title);
          enterRoom(room.roomId);
        }),
    );
    $('public-empty').hidden = rooms.length > 0;
  };

  const joinPrivate = (secret: string): Promise<void> =>
    guard(async () => {
      const { roomId } = await client.joinPrivateRoom(secret);
      pendingInvite = undefined;
      $('invite-banner').hidden = true;
      enterRoom(roomId);
    });

  $('create-private').addEventListener(
    'click',
    () =>
      void guard(async () => {
        const { roomId, inviteSecret } = await client.createPrivateRoom();
        const link = `${location.origin}${location.pathname}#join=${inviteSecret}`;
        ($('invite-link') as HTMLInputElement).value = link;
        $('invite-box').hidden = false;
        enterRoom(roomId);
      }),
  );
  $('copy-invite').addEventListener('click', () => {
    const input = $('invite-link') as HTMLInputElement;
    input.select();
    navigator.clipboard?.writeText(input.value).catch(() => document.execCommand('copy'));
  });
  $('join-private-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('invite-input') as HTMLInputElement;
    const secret = extractInvite(input.value);
    input.value = '';
    if (!secret) return showError('That does not look like a valid invitation.');
    void joinPrivate(secret);
  });
  $('accept-invite').addEventListener('click', () => {
    if (pendingInvite) void joinPrivate(pendingInvite);
  });
  $('refresh-public').addEventListener('click', () => void guard(refreshPublic, 'refresh'));
  $('create-public-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const title = ($('title-input') as HTMLInputElement).value.trim();
    const listed = ($('listed-input') as HTMLInputElement).checked;
    void guard(async () => {
      const { roomId } = await client.createPublicRoom(title, listed);
      ($('title-input') as HTMLInputElement).value = '';
      enterRoom(roomId);
    });
  });

  const sendForm = $('send-form') as HTMLFormElement;
  const textInput = $('text-input') as HTMLTextAreaElement;
  textInput.addEventListener('input', () => {
    $('chars-left').textContent = String(DEFAULT_MAX_TEXT_CHARS - [...textInput.value].length);
  });
  textInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendForm.requestSubmit();
    }
  });
  sendForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = textInput.value;
    if (!activeRoom || text.trim() === '') return;
    const roomId = activeRoom;
    void guard(async () => {
      const msg = await client.send(roomId, text);
      textInput.value = '';
      $('chars-left').textContent = String(DEFAULT_MAX_TEXT_CHARS);
      $('log').append(renderMessage(document, msg, selfId));
      $('log').scrollTop = $('log').scrollHeight;
    });
  });

  $('leave').addEventListener(
    'click',
    () =>
      void guard(async () => {
        if (activeRoom) await client.leave(activeRoom);
        resetChat();
      }),
  );
  $('clear').addEventListener('click', () => {
    void client.endSession().finally(() => {
      $('log').replaceChildren();
      history.replaceState(null, '', location.pathname);
      location.reload(); // fresh page, fresh keys
    });
  });

  setInterval(() => tickExpiry($('log'), Date.now()), 1000);

  // ------------------------------------------------------------------ boot
  if (pendingInvite) $('invite-banner').hidden = false;
  try {
    await client.start();
    await refreshPublic();
  } catch (err) {
    showError(err instanceof OnyxError ? err.message : 'Could not connect to the server.');
  }
}

void main();
