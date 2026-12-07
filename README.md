# Token Radar — pre-token protocols ranked by fitted implied value

[![Token Radar](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01)
[![Rank](https://make.fun/badge/token-radar-01/ancoyandi402-code/token-radar/rank.svg)](https://make.fun/bounty/token-radar-01)
[![Reward](https://make.fun/badge/token-radar-01/ancoyandi402-code/token-radar/reward.svg)](https://make.fun/bounty/token-radar-01)

A token launch radar for make.fun's `token-radar-01` bounty. One program reads a
sealed snapshot of the DefiLlama protocol universe and hands in a dashboard: a
board of pre-token protocols ranked by implied value, a detail view for each
protocol, a live-token view set aside from the ranking, and a farm plan with
costs for every row.

## The model

Implied value is the market cap the fitted size curve gives a protocol: a Huber
log-log regression of market cap on TVL, fitted at run time on the snapshot's
own token protocols (104 of them, whose market-cap-to-TVL multiple sits inside
0.02–5). On this snapshot the curve is

```
implied = 10 ^ (1.9001 + 0.6791 x log10(tvl_usd))
```

with an in-sample RMSE of 0.577, a 5-fold cross-validated RMSE of 0.587 and a
time-split RMSE of 0.576 (log10 dollars).

Every term is kept only when it passes two held-out tests. Growth and age terms
were fitted and **dropped**: neither beat the TVL-only model on both the 5-fold
and the time-split test, so they do not move the multiple. They drive the
launch odds instead — a separate logit on all 758 protocols, P(records a token)
from log TVL, growth, log age and the category's fitted token rate — the share
of protocols in the category that record a token, shrunk toward the overall
rate with a pseudo-count of 10 (Brier 0.194 in-sample, 0.213 5-fold, 0.258
time-split, AUC 0.77 in-sample, 0.72 5-fold, 0.62 time-split). The odds are
the share of peer protocols with these features that record a token. The
model is weakest on the time split: it degrades on newer-listed protocols.

Each row also carries a 90% value interval and a rank range from 200 bootstrap
refits of the curve on a fixed seed, and costed farm economics: gas, hold time,
the opportunity cost at the 4.5% T-bill rate, an expected value under the stated
assumption that 5% of the implied value reaches farmers, and the net dollars
per hour.

The board ranks 178 rows: the snapshot's 40 watchlist protocols plus every
rankable pre-token protocol below the $50M floor (138 of them). No protocol
name is special-cased anywhere.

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
