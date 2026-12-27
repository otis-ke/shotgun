# Autopilot

Autopilot scans every open Deriv market, ranks setups by expected value at Deriv's quoted payout, waits for the
setup to appear and trades it. Code: `frontend/src/engine/autopilot.js`; practice account: `frontend/src/engine/paper.js`.

## How it decides
1. **Scan**: recent ticks and 5-minute candles for each open market. History accumulates while it runs.
2. **Measure**: the chosen bot's contracts, each with several entry setups.
   The oldest 60% of data picks a setup, the newest 40% checks it.
3. **Quote**: Deriv's live payout replaces the assumed one. A setup Deriv does not quote is never tradable or proven.
4. **Prove**: z >= 2 on the older data, then a Bonferroni-corrected 95% test on the newer data that is never
   looser than z >= 4, because repeated scans give luck repeated chances.
5. **Trade**: one position at a time through the normal execution path, so every limit in Settings applies.

Real accounts trade **proven** setups only, need the typed real-money authorization and Full auto mode. Demo and
practice accounts may also trade the best-ranked unproven setups.

## Bots and Deriv's cut
A bot is a set of contracts (`BOTS`). Deriv's cut differs by contract, market and stake, and it is the only part of the
result that can be chosen. Quotes of 26 December 2026, stake 10:

| Contract | Volatility 10, Jump 25 | Volatility 100, 1HZ100V |
|---|---|---|
| Over 0, Under 9, Over 1, Under 8 | 1.4% | 2.2-2.4% |
| Over 2, Under 7 | 1.7% | 2.8% |
| Even, Odd, Over 4, Under 5 | 2.4% | 3.9% |
| Matches | 10.7% | 16.7% |

At the 0.35 minimum stake the cut on 1HZ10V is 5-6%, so low-payout bots never stake less than 1 (high-payout bots: 0.70, where Even still pays 94%). Unproven setups trade only on markets within
0.3 points of the lowest cut for that contract. Setups picked on the oldest 60%, traded on the newest 40%:

| Bot (flat stake) | Win rate | Result per 1 staked (standard error) | 200-trade sessions in profit |
|---|---|---|---|
| Low-Cost Digits | 90.1% | -0.012 (0.001) | 31% |
| Over/Under | 61.4% | -0.016 (0.002) | 37% |
| Full Scanner | 54.1% | -0.018 (0.005) | 38% |
| Even/Odd Reader | 50.1% | -0.021 (0.005) | 37% |
| Rise/Fall Sprint | 50.0% | -0.035 (0.008) | 30% |
| Price Action | 46.3% | -0.072 (0.013) | 4% |

No bot is profitable. Low-Cost Digits loses most slowly for the money it stakes. The default since 27 December is 95% Payout with martingale (below). **Digit Analyser** (`engine/digits.js`) shows one
market's digits live, predicts even or odd for the next tick from earlier ticks only, and scores its last 500 predictions.

## Staking
Autopilot trades in rounds. When a round starts, its first stake (0.2%), take profit (2%) and stop loss (2%) are computed
from the balance at that moment. Hitting either one ends the round; Autopilot rescans every market, resizes to the new
balance and starts the next round. There is no losing-streak cooldown and no daily profit target for Autopilot.

Staking is flat, or martingale with 1-8 raises. Raises are dropped automatically until a full losing run fits inside the
stop loss, the maximum stake and the exposure limit. A stake never exceeds what is left of the stop loss. Martingale skips
payouts below 0.8. If even one minimum stake (0.35) does not fit, Autopilot refuses to start.

The run ends at the daily loss limit or drawdown limit in Settings (a round's stop loss also shrinks to what is left of
the day), at its trade or time limit, or when stopped by hand. The trades-per-hour limit in Settings still applies.

## Evidence (26 December 2026, public Deriv feed)
About 1.4 million ticks and 5-minute candles for every market. 3,534 market/setup combinations had a real quote and enough trades.

| Test | Result |
|---|---|
| Average result of betting blindly, per 1 staked | -0.02 to -0.06 by contract type (Matches -0.17) |
| Setups passing on older data (177 expected if bets were fair) | 4 |
| Of those, statistically confirmed on newer data | 0 |

Martingale, 4,000 simulated Even/Odd sessions per row on the recorded ticks (payout 1.953):

| Plan | Sessions reaching target | Average session |
|---|---|---|
| Flat 1, target +20, stop -20 | 27% | -8.73 |
| 2 raises, +20 / -20 | 41% | -3.32 |
| 4 raises, +20 / -40 | 61% | -2.94 |
| 5 raises, +50 / -100 | 57% | -13.58 |
| 5 raises, +10 / -100 | 88% | -2.81 |

Martingale changes how often a session wins, not the average, which stays at about -0.02 per 1 staked.

Some markets look unbeatable because their last digit hardly moves (Jump 100, Step Index). Deriv does not sell digit
contracts there, which is why step 3 exists.

Live practice session before rounds were added (live prices and quotes, stake 1, martingale with 2 raises):

| Session | Trades | Won | Staked | Result | Per 1 staked |
|---|---|---|---|---|---|
| 7.5 minutes, 49 markets | 200 | 110 (55%) | 338.30 | -6.87 | -0.020 |

It won more trades than the 51.2% needed and still lost, because the raised stakes lost more than their share. No setup was proven.
One session is too short to measure an average; the tables above do that.

### Every volatility index
All 13 indices (V10-V100, 1s and standard): one full day of ticks (Deriv keeps about 24 hours) and 35 days of 5-minute
candles, 988 setups, 14 million simulated trades at Deriv's quoted payouts. Setup chosen on the oldest 60%, scored on the newest 40%.

| Result | Value |
|---|---|
| Setups proven profitable | 0 |
| Average per 1 staked, by index | -0.029 to -0.040 |
| Setups profitable on older data / still profitable on newer data | 53 / 8 |
| Best setup of each index, traded on newer data | -0.069 per 1 staked; 12 of 13 lost |

Take profit / stop loss ratios of 2:2, 1:2, 2:1, 4:2 and 1:3 (% of a 1,000 account, 3% daily limit, best tick setup per
index, 30 overlapping 400-trade days each) all lost on average, 5 to 10 per day, with 20-37% of days profitable. The
sample is too small to rank the ratios. They decide how a loss or win arrives, not whether the average is positive.

Live practice run with rounds: 3.5 minutes, 70 trades, 12 rounds (8 take profit, 4 stop loss), +198 on 10,000, lowest
point -151. That is luck of a short run, not evidence of an edge.

## Limits
- Forex, stock indices and metals were closed during the test, so their payouts were not measured. Autopilot scans them when open.
- The practice account settles from the public tick feed. Deriv's own settlement decides real contracts.
- Autopilot stops when the tab closes, and does not start by itself when the tab is opened again.

## Real markets test (26 Dec 2026): nothing passed

Rules were fixed before the results: choose on the oldest 60% (z ≥ 2 after cost), test once on the newest 40%, and pass only if profitable after cost and significant after correcting for the number of finalists.

| Data | Markets | Setups | Simulated trades | Finalists | Profitable on newer data | Passed |
|---|---|---|---|---|---|---|
| Deriv hourly, 1 year | 31 (25 forex, 4 metals, 2 crypto) | 3,032 | 3,573,173 | 9 | 3 | **0** |
| ECB daily rates, 27 years | 17 forex | 874 | 1,954,391 | 10 | 5 | **0** |

- Strategies: follow, fade, moving averages, breakouts, RSI, always up/down; time of day on the hourly data only.
- Costs: Bitcoin 0.034% and Ethereum 0.066% are Deriv's quoted multiplier commissions. Forex and metals were closed, so 0.01% is an assumption, not a quote.
- The best newer-data win rate among Deriv finalists was 52.5%. Higher rates (up to 67%) appear only when picking after seeing the results.
- Control: the same script found an edge planted in artificial prices and passed nothing on random prices.
- Not tested: news, stock indices, holds under an hour, stop-loss/take-profit exits and overnight costs.

Script: `docs/research/real-markets-backtest.mjs` (expects downloaded prices in `fx/` and `ecb/`).

## Digit Analyser bot (26 Dec 2026)

Run/Stop on the Digit Analyser page trades the best bet on the market being watched: one trade at a time, flat or martingale stake (flat only for low-paying strategies), take profit / stop loss rounds, daily loss limit. It refuses real accounts, because its picks are not proven, and it cannot run at the same time as Autopilot.

Backtest: 23,647 decisions on Volatility 10 and 42,701 on Volatility 10 (1s), each using only the 1,000 ticks before it, at the payouts Deriv quoted for a stake of 10. The two markets are pooled:

| Strategy | Result per 100 bet |
|---|---|
| Smart pick (default) | −1.3 |
| High win rate (Over 0/1, Under 8/9) | −1.3 |
| Even / Odd | −2.1 |
| Over 4 / Under 5 | −2.5 |

- Smart pick first lost 1.8 to 2.5: it believed recent digits too much and chased luck into bets with a bigger cut. The weight of recent digits was then reduced (`BET_PRIOR` 5000) and it was measured again on the same ticks.
- A filter that traded only when the estimate beat the payout did not reliably help, so it was left out.

## High-payout modes (27 Dec 2026)

The old default won about 0.09 per 1 staked and lost 1, so one loss cost about 11 wins. These modes pay more per win. Every trade now shows its margin (profit / stake).

Deriv's quotes at stake 2, profit per win / Deriv's cut:

| Markets | Even, Odd, Over 4, Under 5 | Over 5, Under 4 | Over 6, Under 3 | Over 7, Under 2 |
|---|---|---|---|---|
| Volatility 10, 25, 50, 75; 15, 25, 30, 90 (1s); Jump 10, 25, 50 | +96% / 2.3% | +143% / 3.0% | +221% / 3.9% | +372% / 5.7% |
| Volatility 50, 75 (1s) | +93% / 3.5% | +139% / 4.4% | +215% / 5.7% | +359% / 8.3% |
| Volatility 100, 100 (1s) | +93% / 3.8% | +138% / 4.8% | +213% / 6.3% | +355% / 9.1% |
| Volatility 10 (1s) | +92% / 4.3% | +137% / 5.2% | +211% / 6.9% | +351% / 9.9% |

Quotes change: Volatility 10 (1s) was among the cheapest on 26 December. Autopilot asks for fresh quotes and trades unproven setups only where the cut is lowest.

Backtest: the 12 best setups per mode were chosen on one day of ticks and traded on the next 24 hours (all 13 volatility indices, no gaps).

| Mode | Win rate | Per 100 bet (standard error) | Setups still profitable |
|---|---|---|---|
| 95% Payout | 49.9% | -2.5 (0.3) | 0 of 12 |
| Big Win | 37.6% | -3.3 (0.2) | 0 of 12 |
| Jackpot | 20.0% | -5.9 (0.3) | 0 of 12 |

One round on a balance of 1,000, first stake 2, take profit 20, stop loss 20:

| Mode | Staking | Rounds reaching take profit | Average round |
|---|---|---|---|
| 95% Payout | flat | 35% | -5.09 |
| 95% Payout | martingale, 2 raises | 42% | -1.99 |
| Big Win | martingale, 2 raises | 41% | -2.43 |
| Jackpot | martingale, 2 raises | 40% | -2.59 |

With 2 raises a round is shorter (28 trades instead of 102), so less money passes Deriv's cut. A bigger payout per win does not make the average positive: the win rate falls by more. Digit Analyser strategies on 62,313 decisions of the same day: 95% payout -2.4, Big win -3.4, Jackpot -5.8 per 100 bet.

Script: `docs/research/high-payout-backtest.mjs`.

## Trade page: manual trading (27 Dec 2026)

`frontend/src/trade/Trade.jsx`, `engine/catalogue.js` (what each contract needs), `engine/paper.js` (practice settlement). A market offers only what Deriv's `contracts_for` lists. Payouts are live quotes, asked again every 3 seconds; a purchase is refused if the payout fell more than 5%. Risk limits apply, except the losing-streak cooldown and daily profit target. Real accounts confirm every trade.

- Types: Rise/Fall (also with equal wins), Higher/Lower, Touch/No Touch, Even/Odd, Over/Under, Matches/Differs, Ends In/Out, Stays In/Goes Out, Asian, High/Low Tick, Only Ups/Downs, Reset, Accumulators, Multipliers, Turbos, Vanillas. Not offered: deal cancellation, take profit on turbos.
- Practice settlement was replayed on a day of Volatility 10 ticks: the fixed-payout types returned 0 to 11 less than each 100 staked, as Deriv's cut predicts. Multipliers match Deriv's quoted take profit, stop loss and stop out prices. Accumulator growth is assumed to start on the first tick after entry; Deriv's own settlement decides on demo and real accounts.
- Data check: price and last-1,000-digit shares on screen were identical to a separate Deriv request, 5 of 5 times. Every price, quote and candle comes from `api.derivws.com`; "Live from Deriv" shows the age of the newest one.
- Tested with practice money. Buying and closing on a signed-in Deriv demo account is not tested yet.

## Stake and stop loss only (27 Dec 2026)

This replaces every older statement about limits above. At the owner's request, the only money settings are **stake** and **stop loss**, in the account's currency.

- Removed: maximum stake, trades per hour, open trades, exposure, daily loss, drawdown, losing-streak cooldown, daily profit target, trade and time limits, and the unvalidated/unproven tags. Take profit is optional.
- Autopilot, the Digit Analyser bot and the Rise/Fall bot each ask for their own. With "start the next round" on, the stop loss counts per round and total losses are unlimited; off, it ends the run.
- Bot Center bots share one stake and one stop loss per UTC day (Settings). Trades by hand have neither.
- Still refused: stake below 0.35 or above the balance, a second order while one is unresolved, anything after Emergency Stop.
- Real accounts, unchanged: Autopilot trades only setups that pass the test on newer data, Bot Center bots only validated versions, the Digit Analyser and Rise/Fall bots refuse.

## Rise/Fall bot on the Trade page

`engine/risefall.js`, `trade/RiseFallBot.jsx`. Four readers (trend, momentum, reversal, RSI) on the live ticks; Auto re-tests them on the last 2,000 ticks and uses the best one with a signal.

Payout per win, stake 1: +88% on most volatility indices, +90% on Volatility 10 (1s) and 100 (1s), +92% on Volatility 100 (ticks). Even/Odd pays about +96%, so Rise/Fall has the bigger Deriv cut.

Auto on about 43,000 ticks of each of 13 volatility indices:

| Trade length | Win rate | Per 100 bet | Volatility 100 only |
|---|---|---|---|
| 1 tick | 49.6% | -6.6 | -11.1 |
| 3 ticks | 49.6% | -6.5 | -5.3 |
| 5 ticks | 49.9% | -5.8 | -2.1 (3,930 trades, so ±3) |
| 10 ticks | 49.4% | -6.8 | -2.9 |

No reader beat 50.3% at any length; 52.1% to 53.2% is needed. Script: `docs/research/rise-fall-backtest.mjs`.

## Earning from other users

Deriv's API terms allow customers to use the app. Deriv documents an app markup of up to 3% of the payout and partner commission (repository variable `DERIV_AFFILIATE_TOKEN` adds the partner token to "Create a Deriv account"). It documents no share of users' profits. Its terms limit caching of its data to 24 hours, and its partner guide forbids promising income or profit.
