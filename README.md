# KashPick

Scans every open Kalshi market and suggests the single best bet. Paper trading only; no real orders.

- `npm start` runs the scanner and web UI (port from `PORT`, default 3000)
- `npm run mock` runs it on fixture data
- `npm test` runs the tests

Env: `SCAN_SECONDS` (default 60, full sweep of every open market), `CHECK_SECONDS` (default 5, quick re-price of the top picks), `PAPER_BANKROLL` (default 1000), `DATA_DIR` (ledger location; mount a volume here on Railway to keep history across deploys).

## Real orders (off by default)

Connections → Real orders. Arming needs a connected Kalshi key. Single bets only (two-leg locks stay paper-only), one tap at a time with a confirmation, a per-order cap and a daily cap (Eastern time). Before sending, the server re-fetches the price and refuses if it moved more than 2c or the edge is gone. Orders are limit, immediate-or-cancel, and written to `live.json` before they are sent. `KALSHI_ORDER_PATH` (default `/portfolio/events/orders`, Kalshi V2: YES-leg bid/ask) and `KALSHI_AUTH_BASE` can be changed, e.g. to point at Kalshi's demo environment for a dry run.

## Risk management
Real orders are guarded by: daily loss stop, open-exposure cap, % of balance per order, one open order per market, and a losing-streak breaker that switches real orders off (Telegram alert). Defaults: $10 daily loss, $15 open, 10% of balance, pause after 3 losses in a row. Settled real orders are tracked automatically; days roll over at midnight Eastern.

## Profit calculator
The home screen has a calculator: enter price (cents), amount and your win chance to see contracts, fees, profit if win, loss if lose, break-even chance and expected profit. "Use current pick" fills it from the live suggestion.

## Backtest
Menu → Backtest. Pulls recently settled markets (whole events, so ladders work), loads hourly price history, replays the scoring engine every 3 hours taking the single best bet, and compares it with how each market settled (fees included). Shows win rate, profit, worst dip, model-vs-actual calibration and a profit curve. It samples events and uses hourly snapshots, so treat it as indicative. History is cached in `backtest_cache.json` under `DATA_DIR`. `BACKTEST_PAUSE_MS` (default 350) spaces out Kalshi requests.

Open bets limit: up to 10 real bets can be open at once (setting, 1-10, default 10), still one per market and still bounded by the open-exposure dollar cap. The Paper trades page holds the paper bankroll, P/L, win rate, open and settled paper trades. The Backtest page covers up to 180 days and 1500 events (bigger samples take longer; history is cached on the server so reruns are fast).

## Cash out
Risk management → Auto cash-out (Off / 50% / 75%): when an open real bet is worth that much more than you paid, after the exit fee at the current best bid, it is sold automatically (checked every `CHECK_SECONDS`). Each open real trade on the calculator page also has a Cash out button (with a confirmation) that works at any return. Sells are reduce-only, fill-or-cancel orders, so they can never open a new position; an unconfirmed sell is never retried automatically.

## Auto-trading and whole-account rules

Both are on the Risk page. **Auto-trading** (off by default) places single bets that clear your minimum return and confidence, up to the auto amount, inside every limit, with no confirmation tap; it never re-enters a market it already traded and switches itself off if an order cannot be confirmed. A red banner on the home page has a Turn off button. **Stop-loss** sells a bet that is down 30% or 50% after fees. **Apply to every bet on my account** (on by default) reads your Kalshi positions every 15 seconds and adopts bets placed outside KashPick, so they count toward the open-bets and exposure limits and the cash-out and stop-loss rules sell them too. Turn it off to cover only KashPick's own bets.

## Best bet filters

The "Best bet filters" page sets what counts as a best bet: minimum expected profit, minimum profit if it wins, minimum confidence, price range, time to close (up to 48h), widest bid/ask gap, minimum 24h trading, and whether two-leg locks are allowed. Saved in `filters.json` under DATA_DIR and applied to the shared scoring config, so the home page, runner-ups, auto-trading and the backtest all follow them (the backtest's own "Min net return" box overrides the expected-profit setting for that run).

## Learning model

`src/learn.js` is a logistic model that starts out equal to the market price and learns, from settled markets, where prices are systematically off: price level, time to close, spread, volume, open interest and 3h/12h momentum. Run a backtest with **Learning: Compare** to train it and test it honestly (walk-forward: each period is traded by a model trained only on earlier periods, then compared with the built-in rules and with the market price on prediction error). That run saves `model.json` under DATA_DIR. **Use the learning model** on the Best bet filters page swaps it in for the built-in price rules on the live best bet; it can move a price by at most 10 points. Retrain by running the comparison again. Momentum in live mode builds up from scans since the server started.

## Multi-leg locks

When an event allows only one winner, buying NO on every market in it pays at least N-1 dollars. If that costs less after fees, the scanner shows it as an "N-leg lock" (paper only, never placed as a real order, since a partial fill would leave a plain bet). The forward test tracks these as "Multi-leg lock".

## Resting entries and sell targets (Risk page, admin)

- **Entry type:** Instant (default) buys at the ask. Resting posts a post-only limit order one cent above the best bid, with an expiry (2-60 min, always before the market closes). Fills are read from your Kalshi positions every 15 seconds; at expiry the rest is cancelled and the order is closed out as filled, partly filled or unfilled. A resting order counts toward the limits while it waits.
- **Sell targets:** when on, half of a position is sold once the best bid is 75% of the way from your cost to 99c; the rest is sold at 99c or held to settle (your choice). A single contract is sold whole. It replaces the single auto cash-out; stop-loss still applies.

## Chart screener (admin)

Side menu page that scans the most traded markets (closing in 20 minutes to 48 hours) for candle patterns on 5, 10 and 15 minute charts, built from Kalshi's 1-minute candles: doji (dragonfly, gravestone, long-legged), hammer, hanging man, inverted hammer, shooting star, marubozu, spinning top, engulfing, piercing line, dark cloud cover, morning and evening star. Candles with under a 2c range are ignored. Behind the passcode; scans at most once a minute, only while the page is open. It shows signals only and places no orders.

Screener alerts: with "Telegram alerts" on, the screener scans every minute and sends one short message per setup: `Bet YES/NO (price)`, the patterns and time frames, and a confidence score (30-90). Bullish patterns mean YES, bearish mean NO, and indecision candles (doji) bet on the turn against the move before them. Confidence comes from the pattern type, trend before it, volume, candle size, time frame and how many time frames agree. It is a rough score, not a win probability. Each setup is sent once, with no repeat on the same market and side within 15 minutes, up to 60 a day.
