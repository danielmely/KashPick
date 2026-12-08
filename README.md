# KashPick

Scans every open Kalshi market and suggests the single best bet. Paper trading only; no real orders.

- `npm start` runs the scanner and web UI (port from `PORT`, default 3000)
- `npm run mock` runs it on fixture data
- `npm test` runs the tests

Env: `SCAN_SECONDS` (default 120), `PAPER_BANKROLL` (default 1000), `DATA_DIR` (ledger location; mount a volume here on Railway to keep history across deploys).
