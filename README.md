# KashPick

Scans every open Kalshi market and suggests the single best bet. Paper trading only; no real orders.

- `npm start` runs the scanner and web UI (port from `PORT`, default 3000)
- `npm run mock` runs it on fixture data
- `npm test` runs the tests

Env: `SCAN_SECONDS` (default 120), `PAPER_BANKROLL` (default 1000), `DATA_DIR` (ledger location; mount a volume here on Railway to keep history across deploys).

## Real orders (off by default)

Connections → Real orders. Arming needs a connected Kalshi key. Single bets only (two-leg locks stay paper-only), one tap at a time with a confirmation, a per-order cap and a daily cap (Eastern time). Before sending, the server re-fetches the price and refuses if it moved more than 2c or the edge is gone. Orders are limit, immediate-or-cancel, and written to `live.json` before they are sent. `KALSHI_ORDER_PATH` (default `/portfolio/orders`) and `KALSHI_AUTH_BASE` can be changed, e.g. to point at Kalshi's demo environment for a dry run.
