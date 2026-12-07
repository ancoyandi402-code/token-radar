# Token Radar — pre-token protocols ranked by fitted implied value

[![Token Radar](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01)
[![Rank](https://make.fun/badge/token-radar-01/ancoyandi402-code/token-radar/rank.svg)](https://make.fun/bounty/token-radar-01)
[![Reward](https://make.fun/badge/token-radar-01/ancoyandi402-code/token-radar/reward.svg)](https://make.fun/bounty/token-radar-01)

A token launch radar for make.fun's `token-radar-01` bounty. One program reads a
sealed snapshot of the DefiLlama protocol universe and hands in a dashboard: a
board of pre-token protocols ranked by implied value, a detail view for each
protocol, a live-token view set aside from the ranking, and a farm plan with
costs for every row.

## The model (v3 — MODEL_VERSION radar-4)

Implied value is the if-launches value times the launch odds. The if-launches
value is the market cap the fitted size curve gives a protocol: a Huber
log-log regression of market cap on TVL, fitted at run time on the snapshot's
own token protocols (104 of them, whose market-cap-to-TVL multiple sits inside
0.02–5), with a category-shrunk intercept — each category's mean residual
shrunk toward zero with a pseudo-count of 10. On this snapshot the curve is

```
if-launches = 10 ^ (1.9001 + category adjustment + 0.6791 x log10(tvl_usd))
implied = if-launches x launch odds
```

with an in-sample RMSE of 0.577, a 5-fold cross-validated RMSE of 0.587 and a
time-split RMSE of 0.576 (log10 dollars). The category shrink is the one curve
term that survived both held-out tests: it cuts the median miss from ×3.07 to
×2.84 leave-one-out and from ×3.02 to ×2.84 walk-forward. Growth and age terms
were fitted and **dropped**: neither beat the TVL-only model on both the 5-fold
and the time-split test, so they do not move the multiple. They drive the
launch odds instead — a separate logit on all 758 protocols, P(records a token)
from log TVL, growth, log age in years, the category's fitted token rate — the
share of protocols in the category that record a token, shrunk toward the
overall rate with a pseudo-count of 10 — and the off-list flag (pre-token, at
or above the $50M floor, not on the watchlist — exactly the 20 off-list rows).
Brier 0.150 in-sample, 0.164 5-fold, 0.225 time-split, AUC 0.86 in-sample,
0.83 5-fold, 0.75 time-split. The odds are the share of peer protocols with
these features that record a token. The model is weakest on the time split: it
degrades on newer-listed protocols, so the odds on the youngest rows are the
least certain numbers on the board.

Tried and dropped: chain count (adds 0.001 AUC — inside noise), a ridge
penalty on the logit, a squared log-TVL term, and excluding the non-comparable
categories from the curve fit (worse on the walk-forward test). Four of nine
candidate terms survived both held-out tests.

Each row also carries a 90% value interval and a rank range from 200 bootstrap
refits of the curve on a fixed seed, and costed farm economics: gas, hold time,
the opportunity cost at the 4.5% T-bill rate, an expected value under the stated
assumption that 5% of the implied value reaches farmers, and the net dollars
per hour. The board turns the net per hour into a verdict — FARM at $25,000/hr
or more, MARGINAL at $5,000/hr or more, SKIP below that — and the dashboard
lets the reader re-run every verdict live with their own deposit, drop share
and hold.

The board ranks 198 rows: the snapshot's 40 watchlist protocols, every
rankable pre-token protocol below the $50M floor (138 of them), and the 20
off-list protocols above the floor that pass the same rule, badged OFF-LIST.
No protocol name is special-cased anywhere.

## Run it

```sh
mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input <snapshot.json|directory>
```

Node 22, standard library only. The run is deterministic — no clock, no
randomness — so two runs write the same bytes. It writes `board.json`,
`data.js`, `dashboard/`, `screenshots/` and `dossier.json` to the output
directory.

## Layout

- `main.ts` — the program: snapshot parsing, the fits, the board, the farm
  plans, the dossier.
- `vendor/makefun-board.ts` — the kit's dossier library, unchanged.
- `dashboard/` — the page: `index.html`, `app.css`, `app.js`. Static, no
  network; it reads `data.js` beside it.
- `screenshots/` — three screenshots of the page: the board, a protocol
  detail, and a filtered view.

## Honesty notes

- Implied value is a fitted estimate, not a price and not a prediction that a
  token will launch, or when.
- A protocol is called "pre-token" when its DefiLlama record carries no token;
  the record is not proof it has none.
- The 5% farmer share in the farm economics is an assumption, stated on the
  page, not a fact from the snapshot.
