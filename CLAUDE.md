# Critical Mass — AI Contributor Guide

## System Context & Engineering Principles
- **Single-user local trading system:** Runs on one operator's machine (native PM2 or Docker/Umbrel on localhost / LAN / Tailscale) — **not** a public multi-tenant internet service.
- **Avoid over-engineering:** Do not add enterprise/public-internet defenses (e.g., cloud-metadata SSRF blocking that breaks local Ollama/LM Studio, multi-tenant auth friction, multi-checkbox confirmation rituals, or bespoke multi-job CI harnesses) for scenarios that cannot happen here. Prefer simple, direct, maintainable solutions.
- **Human vs. AI docs:** Only `README.md` and the admin UI (`admin/`) are for humans. `CLAUDE.md`, `UPGRADE.md`, and `docs/*.md` are engineering/AI references — never expose internal `docs/*.md` paths in UI copy.

## Architecture Map
- `server.js` — Express 5 API gateway (`:5570`), realtime WebSocket hub (`/realtime`), static admin UI (`admin/dist`), DCA scheduler, backup/restore, notifications, BTC 1s feed, UpDown, Sentinel, Arbitrage.
- `engines/` — Per-exchange PM2 engine processes (`exchange-engine.js` `:5572` Coinbase, `gemini-engine.js` `:5573`, `cryptocom-engine.js` `:5574`), reached by the gateway over loopback IPC WebSockets (`src/ipc/`).
- `src/` — Core backend modules: regime engine (`regime-*.js`, `celestial-hierarchy.js`, `order-executor.js`), fill accounting (`fill-ledger*.js`, `closed-trades.js`, `apy-calculator.js`), adapters (`adapters/{coinbase,gemini,cryptocom}/`), HTTP routes (`routes/`), UpDown prediction (`updown/`), Sentinel (`sentinel/`), Arbitrage (`arbitrage/`), BTC 1s feed (`btc-feed/`), Simple DCA (`dca-*.js`, off by default via `global.simpleDcaEnabled`).
- `shared/` — Pure ESM (`.mjs`) modules shared between Node backend (loaded synchronously) and React admin UI (`cycle-pairing.mjs`, `regime-fill-aggregates.mjs`, `transactions-regime-pnl.mjs`, `celestial-tiers.mjs`, `signal-actions.mjs`, etc.).
- `admin/` — React 19 + Vite + Tailwind + Three.js (`@react-three/fiber`) UI. Owned chart primitives (`admin/src/components/charts/primitives/`, `admin/src/lib/chart-math.js`) and local Three.js helpers (`admin/src/components/celestial/`).
- `scripts/` — Test runner (`test.js`), typecheck ratchet (`typecheck.js`), PM2/dev launchers (`pm2-stack.js`, `dev.js`), changelog folder (`fold-changelog.js`), and offline backtest/audit tools.

## Verification & Development Commands
Node major is pinned in `.nvmrc` (`26`). Always run tests through the repo wrapper (never bare `node --test`, which lacks data-dir isolation and preloads):
- `npm test` — full backend suite (disposable temp `CRITICAL_MASS_DATA_DIR`, quiet-console & skip-fsync preloads)
- `npm test -- tests/<file>.test.js` — run one test file (supports `--test-name-pattern="..."`)
- `npm run test:changed` — run tests related to branch changes
- `npm run test:admin` — Vitest admin UI suite (`admin/tests/`)
- `npm run lint:admin` — ESLint on `admin/`
- `npm run typecheck` — `tsc --noEmit -p jsconfig.json` ratcheted against `typecheck-baseline.json` (run `npm run typecheck -- --update` after fixing errors to lower the baseline; never raise it without justification)
- `npm run build` — build production admin UI to `admin/dist`
- `npm run check` — full gate (`test:all` + `lint:admin` + `typecheck` + `build`)

New `src/` files should begin with `// @ts-check` and introduce zero typecheck errors.

## Bug Fixing
When fixing bugs, always verify you're editing the correct code path (e.g., derivatives/UpDown vs. regime vs. simple DCA funds, server vs. client) before making changes. Ask for clarification if the affected module is ambiguous.

## Changelog
Each PR adds one fragment, `.changelogs/next-<slug>.md` (`next-issue-<N>.md` for issue work), with its user-facing bullet(s). Never edit `CHANGELOG.md` (it is a pointer only) or add to another contributor's fragment. The release step runs `scripts/fold-changelog.js`, which folds fragments into `.changelogs/vX.Y.Z.md` and deletes them; see `.changelogs/README.md`.

## Runtime State
**ALWAYS stop the associated engine (PM2) BEFORE modifying any state or data files** (e.g., `regime-state.json`, `fill-ledger.json`). Running engines periodically save state and will silently overwrite your changes. Drain the gateway before stopping the engine, following [UPGRADE.md](UPGRADE.md), then edit and validate state before restarting. For a Gemini key with **Requires Heartbeat** enabled, its open orders can be auto-cancelled about five minutes after the last heartbeat. The adapter shares heartbeat ownership across live funds; a running PM2 process alone does not prove a fund holds it. Account for that window when planning a repair or placing manual orders. Keys without that option do not require heartbeat to keep orders open.

## Financial Calculations
For P&L and APY calculations, always trace the full data flow from raw fills → aggregation → server calculation → client display. Verify denominator values (day counts, cost basis, `depositedCapital`) are correct before fixing numerator/formatting issues.

## P&L Model — Read Before Changing `fill-ledger*.js`, `regime-engine.js`, or Filled Orders UI

This engine flips buy orders profitably. The accounting unit is the **cycle**, structured as **buy(n) → sell(1)**: many buys accumulate, then one TP sell closes them. **Cycles are atomic** — a sell only consumes its own cycle's buys (the one cross-cycle exception is the operator-triggered "Collapse All" merge action). Do NOT model this as FIFO over the global ledger; the FIFO replay (`computeFifoRealized` in `fill-ledger.js`) is retained only for diagnostics.

**Holdback is the design, not a partial fill.** A body buys X asset, then the engine places a TP for `body.assetOnOrder = X − planned_holdback`. The TP fills 100% of `assetOnOrder` and the remainder (`body.assetQty − summary.totalSize`) is intentionally retained as asset-side profit. This is why `summary.totalSize === body.assetQty` is NEVER true on a healthy fill, and why `classifyTpFill` in `src/regime-sell-booking.js` prorates cost basis: `proratedCostBasis = body.costBasis × (summary.totalSize / body.assetQty)`. The "partial fill" case worth guarding against is `summary.totalSize < body.assetOnOrder` (TP placed for X, exchange filled <X) — distinct from designed holdback.

**Source of truth (`refreshRealizedFromCyclePairs` in `regime-engine.js` → `computeRealizedFromCyclePairs` in `src/fill-ledger-realized.js`)** is per-sell `bodyPnl`/`satellitePnl` annotations on the fill ledger, summed once per `orderId` (annotations are written to every partial-fill row of the same `orderId` — taking the value once, not summing across partials, is essential):
- `realizedPnL` = Σ per-sell `bodyPnl` (= sell proceeds − prorated cost)
- `realizedAssetPnL` = Σ per-sell `bodyHoldbackAsset` − Σ `bodyReservesSoldAsset` (zero-cost reserves)
- `heldOpenBuyCostBasis` = per buy order, the unconsumed remainder `cost × (size − Σ consumedBy) / size`, where `consumedBy` is the per-sell consumption record (sold + booked holdback) that every body sale writes, keyed by sell order. Orders with no record fall back to the legacy rule: cost over buys whose `sellOrderId` is absent **or has no sell fills in the ledger**.

**Total P&L display** = `realizedPnL` (USD) + `realizedAssetPnL × current_price` (reserves marked-to-market). Reserves are treated as zero-cost: their cost basis was attributed to the paired sell, and going forward they are pure profit-in-asset. The UI's per-cycle rows and the grand-total header are both derived from this same pairing, so they always agree.

**Don't:** re-introduce FIFO as the source of truth (it ignores cycle boundaries and over-counts), don't sum `bodyPnl` across an `orderId`'s partial fill rows (it multiplies pnl by N), don't conflate `body.assetQty` with the planned TP size, and don't add `+=` accumulators on `positionState.realizedPnL`/`realizedAssetPnL` (R1 inflation bug — see `docs/pnl-architecture.md`).

## Reference Docs (`docs/`)
- **Accounting & execution:** `docs/pnl-architecture.md`, `docs/fill-ledger-sell-linkage.md`, `docs/buy-fill-booking.md`, `docs/regime-fill-read-api.md`
- **Strategy & tuning:** `docs/adaptive-stale-timeout.md`, `docs/auto-aggressiveness.md`, `docs/simulation-limits.md`
- **Prediction & monitors:** `docs/updown-up-dip-setup.md`, `docs/updown-validation.md`, `docs/scorecard-backfill.md`, `docs/arbitrage-monitor.md`
- **Process, UI & ops:** `docs/pm2-architecture.md`, `docs/gateway-http-dependency.md`, `docs/admin-react19-migration.md`, `docs/perf-route-audit.md`, `docs/RELEASING.md`, `UPGRADE.md`
