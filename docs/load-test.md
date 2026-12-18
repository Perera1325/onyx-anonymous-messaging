# Local load probe (evidence, not a guarantee)

`scripts/loadtest.mjs` starts a throwaway server in-process with the **staging caps** (`MAX_ROOMS=50`,
`MAX_SESSIONS=100`, `MAX_CONNECTIONS=100`, per-address limits on) and drives it with synthetic clients over
loopback. Run it with `npm run build:server && node scripts/loadtest.mjs [clients] [seconds]`.

## Result (one run each, 2026-12-18, one sandbox machine)

| Run                      | Connected | Rooms | Accepted msgs | Delivered | Refusals                               | Ack p50 / p95 / p99 | RSS growth |
| ------------------------ | --------- | ----- | ------------- | --------- | -------------------------------------- | ------------------- | ---------- |
| 100 clients, 20 s        | 100       | 10    | 4,900         | 44,100    | `RATE_LIMITED` 5,001                   | 1.3 / 6.9 / 28.5 ms | ~37 MB     |
| 150 clients, 8 s (> cap) | 100       | 10    | 2,500         | 22,500    | 50 connections refused, `RATE_LIMITED` | 1.6 / 21.7 / 41 ms  | ~36 MB     |

Each client tried about 5 messages per second; the server accepts about 2 per second per session, and refused
the rest cleanly. Delivered is 9x accepted because each message goes to the other nine room members.

## What this does and does not show

- It shows the staging caps hold without a crash and with bounded memory at this size, and that clients over
  the connection cap are refused instead of degrading the others.
- It does **not** show behaviour on real hardware, through Cloudflare or Tor, with real browsers, with many
  small rooms, or under a hostile client. The load generator shares the process, so latencies are pessimistic
  and CPU figures are not meaningful.
- It does not tune the per-address limits: every synthetic client had its own address.
