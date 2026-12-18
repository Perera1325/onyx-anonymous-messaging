import { afterEach, describe, expect, it } from 'vitest';
import { newClient, startTestServer } from '../helpers/harness.js';
import type { TestServer } from '../helpers/harness.js';

let ts: TestServer | undefined;
afterEach(async () => {
  await ts?.close();
  ts = undefined;
});

describe('member id cap through real sockets', () => {
  it('retires a room that has used every id: clear error, off the list, members keep chatting', async () => {
    ts = await startTestServer({
      MAX_MEMBER_IDS_PER_ROOM: '16',
      MEMBER_ID_RESERVE: '2',
      JOIN_BURST: '1000',
      ROOM_CHURN_BURST: '1000',
      SIGNAL_BURST: '1000',
    });
    const leader = await newClient(ts.url);
    const stayer = await newClient(ts.url);
    const churner = await newClient(ts.url);
    const { roomId } = await leader.client.createPublicRoom('cap test');
    await stayer.client.joinPublicRoom(roomId); // 2 ids
    for (let i = 0; i < 14; i++) {
      await churner.client.joinPublicRoom(roomId);
      await churner.client.leave(roomId);
    }
    const late = await newClient(ts.url);
    await expect(late.client.joinPublicRoom(roomId)).rejects.toMatchObject({
      code: 'ROOM_RETIRED',
    });
    expect((await late.client.listPublicRooms()).map((r) => r.roomId)).not.toContain(roomId);
    // Members already inside are unaffected.
    await expect(leader.client.send(roomId, 'still here')).resolves.toBeDefined();
  });
});
