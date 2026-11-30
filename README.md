# live-activity

A real-time activity dashboard for creator drops (mints, claims, failures), built around a
snapshot-plus-delta WebSocket protocol that stays correct through gaps, reconnects and slow
clients.

[![CI](https://github.com/jwin345-spec/live-activity/actions/workflows/ci.yml/badge.svg)](https://github.com/jwin345-spec/live-activity/actions/workflows/ci.yml)

## Why it exists

Live dashboards usually start as "push every event to every socket" and work fine in a demo.
Then a phone drops off Wi-Fi for three seconds, a laptop wakes from sleep, or one client on a
bad connection stops reading, and the counters are quietly wrong, or the server's memory
grows until it falls over. The fix is not complicated, but it has to be designed in: every
event needs a position, clients need to notice when they missed one, and the server needs a
cheap way to bring them back to a known-good state.

This project is a small, complete version of that design: a Node `ws` server, a React 19
client hook, and one shared protocol package, with tests aimed at the parts that usually go
wrong.

## Features

- **Per-channel sequence numbers.** Clients subscribe to a creator (`creator:<id>`) or a drop
  (`drop:<id>`). Every event lands on both of its channels, and each channel numbers its
  events 1, 2, 3, ... independently.
- **Snapshot, then deltas.** Subscribing returns the channel's full state with its `seq`; the
  next delta is guaranteed to carry `seq + 1`.
- **Gap detection and resync.** The client applies a delta only if it is exactly the next
  one. Duplicates and late (older) deltas are ignored. A jump in `seq` stops all applying and
  sends a `resync`; the client keeps showing its last known data, marked stale, until the
  fresh snapshot arrives.
- **Reconnect with exponential backoff and jitter.** Equal-jitter backoff (delay drawn from
  the upper half of a doubling, capped ceiling), reset only after a snapshot actually lands.
- **Dead-connection detection on both ends.** The server pings and terminates clients that
  miss a pong. It also sends app-level heartbeats, because browsers cannot see pings; the
  client replaces a socket that has been silent for 2.5x the announced interval.
- **Backpressure guard.** If a socket's `bufferedAmount` would exceed a threshold (1 MiB by
  default), the server terminates that client instead of buffering without limit. The client
  reconnects and resyncs from a snapshot, which is cheaper than replaying a backlog.
- **Optimistic actions, server wins.** "Mint 1" / "Claim 1" shows a pending row immediately.
  It resolves when the server's confirmed event arrives (which may be a failure such as
  `sold_out`), or on ack, rejection or timeout. Actions carry a `clientRef`, the server dedupes
  on it, so resending unconfirmed actions after a reconnect cannot mint twice.
- **Validated frames everywhere.** Zod schemas for every message, used by the server for
  input and by the client for what it receives. Bad JSON, unknown types, extra fields, binary
  frames and oversize payloads are all handled; a connection that keeps sending garbage is
  closed with 1008.
- **A realistic simulator.** Demo traffic goes through the same ledger as real clients, so
  sell-outs, wallet limits and reverted transactions emerge naturally. It is seedable and
  deterministic under test.

## Architecture

```mermaid
flowchart LR
  subgraph server["server/ (Node, ws)"]
    SIM[Simulator] --> LEDGER
    WSS[WebSocket server] -- action --> LEDGER[DropLedger<br/>supply, wallet limits,<br/>clientRef dedupe]
    LEDGER -- event --> BUS[EventBus<br/>seq + folded state<br/>per channel]
    BUS -- delta --> WSS
    WSS -- snapshot --> BUS
  end
  subgraph web["web/ (React 19 + Vite)"]
    HOOK[useChannel] --> SESSION[ChannelSession<br/>socket, backoff, stale timer,<br/>pending actions]
    SESSION --> VIEW[applySnapshot / applyDelta]
  end
  SHARED[shared/<br/>zod protocol, reduceEvent,<br/>sync state machine]
  WSS <-- JSON over WebSocket --> SESSION
  SHARED -.-> server
  SHARED -.-> web
```

A resync after a lost delta:

```mermaid
sequenceDiagram
  participant C as Client
  participant S as Server
  C->>S: subscribe drop:aurora-genesis
  S-->>C: snapshot seq=41
  S-->>C: delta seq=42 (applied)
  Note over C,S: delta 43 is lost
  S-->>C: delta seq=44
  Note over C: gap: stop applying, mark stale
  C->>S: resync lastSeq=42
  S-->>C: delta seq=45 (ignored while resyncing)
  S-->>C: snapshot seq=45
  Note over C: live again, state equals the server's
```

The same pure `reduceEvent` function folds events on the server (to build snapshots) and on
the client (to apply deltas). That is what makes "snapshot at N plus deltas N+1..M" equal to
"snapshot at M", and a test checks exactly that.

## Key design decisions and trade-offs

- **Snapshots instead of replay.** On a gap or reconnect the server sends the current state,
  not the missed events. This needs no per-client history and is O(state), not O(backlog). The
  cost is that a client cannot animate the exact events it missed; it just sees the new totals
  and the latest 50 events.
- **Synchronous fan-out in one process.** The bus delivers in the same tick it assigns a seq,
  so the server can take a snapshot and register a subscriber atomically with no locking. It
  also means one Node process is the sequencer. Scaling out would need a shared sequencer (for
  example Redis streams or Postgres) and is not built.
- **Drop slow clients, don't buffer for them.** Terminating a lagging socket feels harsh, but
  the client recovers on its own with a snapshot, and the server's memory stays bounded.
  `terminate()` rather than `close()` because a close frame would wait behind the backlog.
- **Serialize once per channel.** A delta is stringified once and the same frame is written to
  every subscriber.
- **Snapshots always win.** The client accepts a snapshot even when its `seq` is lower than
  the one it holds, which is what happens after a server restart. There is no epoch number;
  every new connection starts with a snapshot anyway.
- **Idempotency is first-write-wins, bounded.** The ledger remembers the last 10,000
  `clientRef`s. A retry returns the original outcome; a retry older than that window would be
  treated as new.
- **Framework-agnostic session, thin hook.** `ChannelSession` holds all the logic and is
  exposed to React through `useSyncExternalStore`. It can be started, stopped and restarted,
  which keeps StrictMode's double effects harmless (tested).

## Quickstart

Requires Node 20.19+ (CI runs Node 20 and 22).

```bash
npm install
npm run dev
```

This starts the server on `127.0.0.1:8787` with the simulator running, and the dashboard on
<http://127.0.0.1:5173>. Vite proxies `/ws` to the server, so the browser stays same-origin.

Pick a creator or a drop to watch, and press **Mint 1** or **Claim 1** to see an optimistic
row get replaced by the server's verdict. Stop the server for a few seconds to watch the badge
go to "Reconnecting in Ns" and recover.

Server environment variables:

| Variable          | Default     | Meaning                                   |
| ----------------- | ----------- | ----------------------------------------- |
| `PORT`            | `8787`      | HTTP and WebSocket port                   |
| `HOST`            | `127.0.0.1` | Bind address                              |
| `HEARTBEAT_MS`    | `10000`     | Ping and heartbeat interval               |
| `SIM_INTERVAL_MS` | `700`       | Mean time between simulated actions       |
| `SIMULATOR`       | on          | Set to `off` to disable simulated traffic |
| `SEED`            | time-based  | Seed for the simulator's random generator |

The dashboard reads `VITE_WS_URL` if you want to point it at a server elsewhere.

## Running tests

```bash
npm test          # all workspaces
npm run lint      # eslint + prettier --check
npm run typecheck
npm run build
```

- `shared/test`: the reducer and the sync state machine (snapshot, contiguous deltas,
  duplicates, out-of-order deltas, gaps, lower-seq snapshots after a restart, convergence with
  the server's state) and message validation.
- `server/test`: bus, ledger and simulator units, plus integration tests with real `ws`
  clients on an ephemeral port: subscribe, fan-out, independent creator/drop sequences,
  resync, idempotent actions, validation, subscription and payload limits, heartbeat
  termination (a client with `autoPong: false`), and a slow-consumer test that pauses one
  client's TCP socket and checks it is dropped while a fast client keeps a gap-free stream.
- `web/test`: backoff math, the `useChannel` hook driven by a mock socket under fake timers
  (reconnect timing, stale detection, gap resync, ignoring a replaced socket, StrictMode,
  pending reconciliation, resend after reconnect, rejection, timeout) and the `App` component.

## Project layout

```
shared/   protocol schemas, channel ids, reduceEvent, client sync state machine, demo catalog
server/   EventBus, DropLedger, WebSocket server, Simulator, entry point
web/      useChannel hook, ChannelSession, socket adapter, backoff, dashboard components
```

## Limitations and what's not done

- In-memory only. Restarting the server resets all supply, counters and sequence numbers.
- Single process. There is no horizontal scaling or shared sequencer.
- No authentication or per-channel authorization; any client can watch any channel and submit
  actions. A real deployment would put this behind auth and rate limits.
- Drops, creators and wallets are fictional demo data. Nothing touches a blockchain.
- No browser end-to-end tests; the client is tested through the hook and component tests with
  a mock socket, and the server with real sockets.
- Snapshots carry only the latest 50 events per channel; older activity survives only in the
  counters.

## License

MIT, see [LICENSE](LICENSE).
