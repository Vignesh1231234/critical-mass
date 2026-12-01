# PM2 Process Architecture

## Overview

Production runs a thin API gateway and three isolated engine processes. The gateway serves the built admin UI.

```
┌──────────────────────────────────┐
│   critical-mass (:5570)          │  API gateway, realtime hub, admin UI,
│   server.js                      │  DCA scheduler, backup, notifier, settings
└────────┬─────────┬───────────────┘
    IPC WS    IPC WS
         │         │
┌────────┴──┐  ┌───┴────────────┐
│ cm-coinbase│  │ cm-gemini      │
│ IPC :5572  │  │ IPC :5573      │
│            │  │                │
│ Regime eng │  │ Thin wrapper   │
│ Market data│  │ around         │
│ Chart buf  │  │ exchange-engine│
│ CB/Gem WS  │  │                │
└────────────┘  └────────────────┘

┌─────────────┐
│ cm-cryptocom│
│ IPC :5574   │
└─────────────┘
```

## IPC Layer (`src/ipc/`)

| File | Purpose |
|---|---|
| `ipc-protocol.js` | Message types, serialization, UUID correlation |
| `ws-server.js` | Owned RFC 6455 loopback WebSocket server (handshake, framing, close handshake, Origin refusal) |
| `ipc-server.js` | WS server for engine processes (request/response) |
| `ipc-client.js` | WS client for gateway (auto-reconnect, backoff) over Node's global `WebSocket` |
| `realtime-proxy.js` | Engine-side stand-in for the gateway realtime bus, forwarding over IPC |

IPC listens only on loopback and accepts process clients only. Every WebSocket
upgrade containing an `Origin` header is rejected before connection admission,
including same-origin, `null`, and empty values. The gateway IPC client sends no
Origin header. All three engine wrappers use this shared server gate; loopback
binding alone does not prevent browser access.

Both the gateway IPC client and each engine server admit at most **32 ordinary
requests** and **4 control requests** at a time, with no waiting queue. Status,
stop/stop-all, maintenance and backup pause/resume use the control lane; all
other channels, including config updates, use ordinary capacity. Excess work
returns `{ success: false, code: "engine-busy", statusCode: 503 }`, which the
HTTP gateway preserves as a 503 response. Config updates receive correlated
acknowledgements and share the client's pending-request bound. Client deadlines
bound pending replies; engine slots remain owned until the actual handler
settles, even after timeout, disconnect or shutdown. Internal fills do not use
request slots, and engine lock/reentrancy rules are unchanged.

Gateway DCA operations admit at most **8 outstanding operations per fund**
(including running and queued operations) and **32 across the gateway**. Cycles,
recovery, sell retries, status checks, sync and consolidation share this bound.
Excess operations are refused immediately before pending-write registration or
lock chaining with a typed failure mapped to `{ success: false, code: "dca-busy", statusCode: 503 }`
and `Retry-After: 1`. Accepted operations preserve per-fund FIFO ordering and
maintenance drain ownership, and scheduled retries remain eligible within their
interval.

Each engine bounds queued output to **8 MiB per IPC peer**, including the next
UTF-8 message and its WebSocket frame header. Events, held-event replay, replies
and refusals share the bound. A peer that would exceed it is terminated immediately
so the gateway can reconnect; healthy peers and producers continue independently.
Pending send callbacks and shutdown flushes settle on disconnect or error. Events
remain best effort: acceptance into a socket is not an acknowledgement from the
gateway. A `hold:true` trade event refused by every peer stays in the existing
200-event disconnected hold (oldest dropped first); replay keeps its unaccepted
tail for the next subscribing gateway. A single frame larger than 8 MiB is
dropped with a diagnostic because it can never be replayed within the bound. The hold is bounded by event count, not bytes.

## Admin realtime bus (`src/realtime-bus.js`)

The admin UI receives live events over one WebSocket per tab at `/realtime` on
every gateway listener (primary, extra hosts and late Tailscale binds), using the
same RFC 6455 code as IPC. The upgrade is refused with 401 unless it carries an
operator session cookie or bearer password and, when an `Origin` header is
present, that origin is the gateway itself (same rule as session-cookie
mutations); it is refused with 503 while the gateway drains. Frames are JSON:
the server sends `{t:'open', id, pingInterval, pingTimeout}` and then
`{t:'event', e, p}` and `{t:'ping'}`; the client sends `{t:'sub'|'unsub', r}`
for the `coinbase`/`gemini`/`cryptocom`/`updown`/`sentinel`/`arbitrage`/`btc-feed` rooms,
`{t:'event', e, p}` for PM2 log commands, and `{t:'pong'}`. A client that misses
a heartbeat for 20 seconds is dropped. A password change closes every
connection; shutdown closes them with 1001. `admin/src/lib/realtime.js` is the
client: shared subscriptions re-sent after every reconnect, events queued while
disconnected, and 1–30 second exponential backoff.

## BTC 1s feed (`src/btc-feed/`)

The gateway itself opens three public market sockets, without keys and whatever
funds are open: Coinbase `BTC-USD` trades, the Crypto.com `BTCUSD-INDEX` and the
Crypto.com `BTC_USD` trade stream (`trade-client.js`).
Trades become 1s bars held in memory for an hour, with volume by aggressor (the
Coinbase feed converts the maker side it receives). Only an accepted trade or value counts as
liveness: a source silent for 30 seconds is replaced, at most once a minute.
`GET /api/btc-feed/seconds` and the `btc-feed` room serve the UpDown 1s chart.
Completed 1m index bars are appended to `data/btc-feed/index-YYYY-MM-DD.jsonl`
(UTC, not pruned); full backups and restores pause that writer. The Up dip paper
books and contract panel read the index.

`second-recorder.js` appends one line per second, `{t, coinbase, index, btcUsd}`,
to `data/btc-feed/seconds-YYYY-MM-DD.jsonl` (30-day retention; also paused by
backup and restore). A day's file is about 6.4 MB, so about 190 MB at 30 days, and
full backups include all of it: the per-second prices are research evidence that
can't be fetched again. `scripts/research-app-price-source.js` reads these files and
the 1m candles, read-only, to report which venue the app's fills and quotes match.

UpDown reads one price source, `global.updown.priceSource` (`coinbase` default, or
`cryptocom`), through `src/updown/price-source.js` and `updown-service.js`. The
active source drives the signal, scorecard, perp paper book, trade-log prices,
status and health. A stale selected source pauses UpDown with no fallback to the
other. Crypto.com candles come from `src/updown/cryptocom-candles.js` (index OHLC,
BTC_USD trade volume, `substitute`-flagged BTC_USD minutes where the index is thin).
`data/updown-state.json` is format v2 and stamped with the source; a stamp/setting
mismatch or an unreadable setting holds UpDown paused. `PUT /api/updown/config`
archives the scorecard directory and paper sections to
`data/updown/archive/source-<from>-<ts>/`, resets the adaptive weights, then runs on
the new source. Nothing in the feed reaches an engine or an order.

## Engine Processes (`engines/`)

| Engine | File | Env | IPC Port | Notes |
|---|---|---|---|---|
| Coinbase | `exchange-engine.js` | `EXCHANGE_NAME=coinbase` (default) | 5572 | Regime engine, market data, chart buffer |
| Gemini | `gemini-engine.js` | `EXCHANGE_NAME=gemini` | 5573 | Thin wrapper around exchange-engine |
| Crypto.com | `cryptocom-engine.js` | `EXCHANGE_NAME=cryptocom` | 5574 | Thin wrapper around exchange-engine |

## Restore recovery at startup

Before the gateway or any exchange engine loads persisted funds, its synchronous
restore guard acquires cross-process ownership of the shared data directory.
Ownership covers reading the journal, applying or rolling back files, and retiring
the journal, originals and temporary replacements. Contending starters wait up to
5 seconds, then exit without loading state so the supervisor can retry. After
ownership transfers, each starter reads the journal again; a completed recovery
cannot be replayed from another starter's stale snapshot.

Ownership atomically publishes a populated `.restore-owner-lock` directory from
a unique `.restore-owner-*` candidate. Retirement removes only the observed
owner identity and then the empty directory; it cannot remove a new owner. Only a
process confirmed dead by the operating system can have its identity reclaimed. A live owner, including a conservatively treated reused PID,
is never displaced by elapsed time. Do not delete live ownership markers or
recovery artifacts to bypass a startup refusal. Corrupt ownership markers and
unusable or unsupported journals block startup for operator investigation. These
coordination identities are excluded from backup archives and restore payloads.
Restore maintenance still quiesces writers before application; filesystem
ownership does not replace that writer drain.

## Gateway Routing

- Regime/exchange routes → IPC proxy via `exchangeIPCMap` (per-exchange routing)
- Manual and scheduled backups → share `runBackup` and the restore maintenance lock. Live funds quiesce in place, with no engine stop or cold start. Each engine closes its backup fence (`src/engine-locks.js`): every new accounting writer (fills, entries, merges and dust consolidation, ladder sweeps, reconcile ticks, dry-run fills) parks before it takes a lock, while writers already past the fence finish within a bounded wait, and the engine then flushes one generation of its files. A state save requested from outside the fence (the save timer, an executor callback) is deferred until release. Websockets, market data and resting orders stay live. A parked writer marks its tracked pending writes parked, so the process-wide drain skips exactly those and still joins every other in-flight write. Standalone market-data services of stopped funds stop and restart around the copy. Gateway services stop and accepted writes drain before an archive is copied. Failure to confirm quiescence refuses the backup without pruning existing archives and reopens the fences at once. On resume, parked writers run once, in arrival order. A standalone service that fails to restart is reported in the manual backup UI's warnings and retried with backoff. A pause is never left ownerless: if the gateway's IPC connection closes, or its maintenance window expires, before `engine:backup-resume` arrives (a gateway crash, memory restart or drain-deadline exit mid-backup), the engine runs the same resume path itself (`src/engine-backup-window.js`). Backup and restore handlers remain tracked for gateway shutdown but are excluded from their own pending-write drain. Full archives and hourly fund-state snapshots flush their copied bytes (including manifests) and publication directories before reporting success or pruning older recovery points. A flush failure refuses publication and preserves older backups; directory flushes use the shared platform compatibility policy in `fsync-dir.js`.
- Settings restore → opens restore maintenance and sends `stop-all` to every **configured** engine in parallel. Each engine joins accepted IPC commands, cancels automatic starts, fences standalone market-data consumers, stops regime producers, and joins every tracked writer before its final state/ledger flush and cache invalidation. Chart-buffer save timers and cached histories are retired before acknowledgement too. Reads and config updates are refused during restore so they cannot reload stale in-memory ledgers; restored funds remain stopped in this process until explicitly started. A drain timeout returns a negative acknowledgement while engine cleanup continues; closing the gateway window cannot reopen intake until the accepted writers settle, final snapshots flush, and caches retire. The gateway requires a positive `{ success: true, stopped: [...] }` acknowledgement from each before any file is overwritten. A rejection, IPC timeout, disconnected client, negative or malformed reply blocks the restore (HTTP 409, `code: writers-not-quiesced`) with zero destination writes; `POST` body `{ "force": true }` is the explicit operator override for an engine that is already dead. While a restore runs, `src/restore-maintenance.js` holds an exclusive lock that 503s every mutating `/api` request and skips the DCA scheduler, and the gateway's own UpDown writer is stopped before the copy and restarted after so it reloads the restored state.
- Realtime bus events → forwarded via IPC clients

## Gateway health (`GET /api/health`)

Aggregation lives in `src/runtime-health.js`. The gateway enumerates `getConfiguredFunds()` and sends an explicit pair-scoped `regime:status` request (3 s timeout) per fund, unwraps the `{ success, running, status }` envelope and reads `status.health.mode`. The response keeps `engines.<name>` summaries and adds `funds.<exchange>.<pair>` (`status`, `mode`, `reason`, `isRunning`, `enabled`).

| Fund status | Source | Roll-up |
|---|---|---|
| `ok` | mode `ACTIVE` | healthy |
| `paused` / `stopped` | mode `PAUSED` / `STOPPED` | visible, **not** an outage |
| `safe` / `auth_denied` | mode `SAFE` / `AUTH_DENIED` | `degraded` |
| `error` | `success:false`, missing `status`, malformed reply, unknown mode, IPC rejection, startup `starting` / `retrying` / `blocked` | `degraded` |
| `timeout` / `unreachable` | probe timeout / IPC not connected | `degraded` |

An exchange summary shows its worst enabled fund (failure > paused > ok > stopped). Failures of disabled funds, exchanges with no configured funds (`unconfigured`) and exchanges with no enabled fund do not degrade the roll-up. UpDown is `ok` when running with a fresh price, `degraded` when running with `priceFresh:false` (`priceAgeMs` is exposed), `stopped` otherwise (optional). Sentinel is `degraded` on `unavailable`/`degraded` feeds. Overall `status` is `degraded` if any required service fails and `critical` when every required service is down or stopped and at least one failed.

Fund health and the selected exchange summary retain `startup` (`state`, `error`, `nextRetryAt`), or `null` when supervision is unavailable. A pending or failed start reports `error` with a startup reason and `isRunning:false`, even when the engine synthesizes `STOPPED` health or exposes an `ACTIVE` object before initialization finishes. This keeps auto-resume failures visible until a successful retry or an intentional stop; normal supervised `running` / `stopped` states still follow the engine's health mode.

## PM2 Config

Production selects `critical-mass` (gateway), `critical-mass-coinbase`, `critical-mass-gemini` and `critical-mass-cryptocom` from `ecosystem.config.cjs`. Set `CRITICAL_MASS_DEV_UI=1` and select `--only critical-mass-ui` to run the development UI separately under PM2.

Native npm lifecycle commands use `scripts/pm2-stack.js`. They wait for the
gateway stop command and verify its stopped state before stopping any engine.
Start/restart recreates the stack to refresh environment settings, submits engine
starts before the gateway, and saves only when all four report online. This
PM2 status check is not a fund-readiness or migration check; upgrades still use
the explicit procedure in [UPGRADE.md](../UPGRADE.md). Stop failures abort the
sequence, and unrelated PM2 processes are left untouched. In Docker,
`pm2-runtime` runs as a child of `docker-entrypoint.sh`; see
[Docker ordered stop](#docker-ordered-stop).

## Development topology

`npm run dev` (`scripts/dev.js`) supervises only two children: the gateway (`server.js`) and the Vite UI. The engines are separate PM2 processes that the gateway connects to as IPC clients; with none running, regime commands return HTTP 503 (`Engine unavailable: IPC not connected`). Start them first with `pm2 start ecosystem.config.cjs --only critical-mass-coinbase,critical-mass-gemini,critical-mass-cryptocom` and remove them with `pm2 delete` on the same names. Use a different `PORT` for the development gateway if the production gateway is already running. Engines auto-resume configured funds, so use a separate development configuration with disabled or dry-run funds.

## Gateway startup order

The gateway binds every HTTP listener (`bindGatewayListeners` in
`src/gateway-listen.js`) before it starts anything with side effects: engine
IPC connections, the UpDown and Sentinel writers, the notifier, the backup and
DCA schedulers and the immediate DCA check. A port another gateway already owns
therefore exits with code 1 and a single `failed to bind` log line, with no
state file rewritten, no engine attached, no scheduled buy and no notification
sent — the gateway-side counterpart of the engines' IPC-bind-first rule
(issue #816). Routes and services are constructed before the bind so a request
admitted immediately afterwards finds them. `tests/gateway-startup-order.test.js`
runs the production start block against that contract.

## Gateway shutdown grace period

The gateway handles SIGTERM and SIGINT through one drain coordinator. It stops
admitting HTTP requests and realtime client commands, cancels the DCA and backup timers,
and stops the local producers (UpDown, Sentinel, log tails), which save their own
state, before it waits for accepted request handlers and scheduled DCA cycles. A
deadline exit therefore never skips the producers' final save, and UpDown's startup
lock wait, which only its stop cancels, cannot hold the drain. Producers are stopped
again after the drain in case drained work restarted one. A failed teardown step
(a producer that cannot persist, an IPC disconnect) is reported and exits 1, but
every later step, the drain and the notifier included, still runs. While a restore
holds the maintenance lock it owns UpDown and Sentinel (and keeps them stopped after
an incomplete rollback), so shutdown leaves them alone rather than persisting
pre-restore memory over restored files. An aborted HTTP client does not cancel the
handler's ownership. Accepted background jobs that answer early (AI prompt runs from
`POST /api/runs`, optimizer runs from `POST .../optimizer/run`) register their complete
terminal work with the drain through `trackBackgroundWork` (`gatewayShutdown.track`, passed
in the shared route dependencies): the run's output and terminal metadata, or the
optimizer's cache write and completion/error event, finish before the listeners close.
The 30-second deadline still applies to a job that never finishes.
IPC remains connected through that drain. IPC then disconnects, so an engine
event raised from here on is held by the engine for the next gateway instead of
reaching a notifier that has stopped listening; queued and already-sending
Telegram notifications settle before the realtime bus and every HTTP listener close.

Engines hold `trade:event` frames (fills, TP placements, SAFE-mode and fault
alerts) broadcast while no gateway is connected — an engine boot that finishes
before the gateway's reconnect backoff, or a gateway restart — and replay them
in order when the next gateway subscribes on connect (`MSG_TYPE.SUBSCRIBE`). The
hold is in memory and keeps the newest 200 events (`MAX_HELD_EVENTS` in
`src/ipc/ipc-server.js`); an engine exit discards it. An older gateway never
subscribes and an older engine ignores the subscription, so mixed versions keep
the previous drop-while-disconnected behavior.

The internal deadline is **30 seconds** (`SHUTDOWN_TIMEOUT_MS` in
`src/gateway-shutdown.js`). Deadline expiry or a teardown failure exits with code
1; it does not clear placement intents or other durable trading recovery state.
Repeated signals share the same drain and deadline. Normal completion exits 0.

The gateway's PM2 `kill_timeout` is **35000 ms** in `ecosystem.config.cjs`. Keep any
supervisor/container stop grace longer than that. The supplied Docker Compose
configuration uses `stop_grace_period: 70s` (see
[Docker ordered stop](#docker-ordered-stop)); standalone Docker runs need
`docker stop --time 70`. For an ordered whole-stack
restart, drain the gateway before stopping exchange engine processes so admitted
IPC operations can finish; stopping all engines simultaneously cannot provide
that dependency guarantee. The exchange engines (`critical-mass-coinbase`, `-gemini`, `-cryptocom`) set
`kill_timeout: 25000` (`ENGINE_KILL_TIMEOUT_MS`), above their 22 s in-process
force-exit watchdog (`SHUTDOWN_WATCHDOG_MS` in `engines/exchange-engine.js`). The watchdog
covers the bounded pre-stop steps in `src/engine-shutdown.js` (IPC drain 3 s, fund-start and
market-data-start joins 2 s each — a hung start is abandoned, not awaited), the single 10 s
flash-cancel/in-flight-fill wait that `regime-engine` `stop()` performs before saving state
(`FILL_DRAIN_MS` in `src/engine-locks.js`), and the 3 s post-stop process drain.
PM2's 1600 ms default would SIGKILL an engine mid state-save. Required ordering:
in-process deadline < PM2 `kill_timeout`, and Docker `stop_grace_period` (70 s)
> gateway `kill_timeout` + engine `kill_timeout` (35 s + 25 s, the ordered
worst case, plus margin). `tests/pm2-kill-timeout.test.js` enforces it.

### Docker ordered stop

`pm2-runtime`'s own SIGTERM handler deletes every app concurrently, which would
signal the gateway and all engines in the same tick and refuse an admitted
command with `engine-shutting-down`. `docker-entrypoint.sh` therefore runs
`pm2-runtime` as a child (not `exec`) and traps SIGTERM/SIGINT. On the signal it
runs `node scripts/pm2-stack.js stop` (gateway stop, verified stopped, then the
engines, using the in-container `pm2` CLI) and only then signals `pm2-runtime`
and waits for it. If the ordered stop fails, `pm2-runtime` is still signaled so
the container does not hang. The image copies `scripts/pm2-stack.js` for this
purpose. The worst case is 35 s + 25 s = 60 s, hence the 70 s grace; Umbrel
deployments should likewise use at least `70s`.

`scripts/docker-stop-order-smoke-test.sh` verifies this order with a Docker
engine: it runs the real entrypoint against stub `pm2-runtime`/`pm2-stack.js`,
`docker stop`s it, and asserts gateway stopped → engines stopped → `pm2-runtime`
SIGTERM with exit code 0 (it fails if the entrypoint reverts to `exec pm2-runtime`).

The gateway deadline bounds its own lifetime even
when an exchange or transport hangs.

## Process log rotation

The gateway checks the ecosystem's eight PM2 stdout and stderr logs every
30 seconds on native, Docker and Umbrel deployments. It also checks
`$PM2_HOME/pm2.log` when that environment variable is set. Docker sets
`PM2_HOME=/opt/pm2-home` and gives UID 1000 write access. Keep this image-owned
home outside the persistent `data/` and `logs/` mounts.

Each non-empty file rotates at 20 MiB or on the first check after local
midnight. The gateway publishes a timestamped gzip archive beside the log
before truncating the live file in place, and keeps five archives per file.
The gateway also copies entries appended while compression is in progress.
An attempt that cannot catch up within the copy budget leaves the live log
intact and retries on a later check. Copy-truncate still has a small race
between the final size check and truncation. Temporary archives left by an
interrupted rotation are removed during startup or a later rotation if they
are at least ten minutes old. Log bursts can exceed 20 MiB between checks. After a restart,
the newest archive date or the file's creation date supplies the initial
rollover date. Missing logs warn
once per absence, and other I/O errors warn without interrupting the gateway. Checking
starts after listener bind and stops at the start of gateway shutdown.

Native upgrades no longer install or configure PM2 modules. If this installation
previously installed `pm2-logrotate`, retire it before starting the upgraded
gateway so two rotators do not touch the same files. On a dedicated PM2 daemon,
run `pm2 uninstall pm2-logrotate` with the same PM2 user and home. For a shared
daemon, coordinate other apps' log rotation before removing the global module.

Fund `Hour:` diagnostics share the persisted hourly event gate. Repeated
negative-PnL placement skips log once per body at the same TP price; changing
the price allows another diagnostic. Neither throttle changes order decisions.
