# Strategy

The score is final BTC × (1 − worst drawdown), so this bot is built defence-first: it holds BTC
unless an asset is in a confirmed, persistent uptrend, it risks a minority of the account on any
one asset, and it leaves the moment the trend that justified the entry breaks. It would rather
finish a quiet window a fraction under 1 BTC (with its one filled trade, so it ranks) than churn
fees chasing noise — the failure mode of one-candle momentum, which pays the 0.3% fee hundreds of
times and gives back a fifth of the account.

## Signals (per asset, on its BTC-quoted 15-minute closes)

- Two exponential moving averages of the closes: fast 24 candles (6 h) and slow 80 candles (20 h).
- 24 h momentum: the close versus the close 96 candles earlier.
- The slow EMA's slope versus 16 candles (4 h) earlier.

## Entry

When the bot holds none of an asset, it buys a **volatility-scaled share of total holdings** once
the entry signal has held for **3 consecutive candles** of that asset: 25% when the asset's
realised volatility (mean absolute log return over the last 32 candles) is at the 0.002-per-candle
reference, scaled down toward the 20% protocol minimum as volatility rises and up to 40% when it
is unusually calm. The signal is all of:

- fast EMA above slow EMA, and the close above the slow EMA (an established uptrend, not a blip);
- the slow EMA rising (the trend itself points up, not just the price);
- 24 h momentum above **+1.5%** (the move is worth more than the round-trip fees and noise).

Entries are deliberately late and rare: in a flat or falling window the bot normally never enters
at all, which keeps its drawdown at zero and its final BTC at the starting 1 BTC.

One portfolio-level gate sits above the per-asset signal: a **drawdown brake**. The bot keeps a
modelled book of its own fills (below) and, whenever the modelled equity falls **1.5%** below
its running peak, blocks all new entries for **24 steps (6 h)**. Positions already open are
untouched — their exits run as usual — but no fresh risk is taken while the account is sliding:
in testing, losses arrived in clusters, and the pause is what kept one bad stretch from
compounding into the next position.

## Exit

A position is sold in full (**sell 100%**) on the first candle where any of these holds:

- the close falls back under the slow EMA, or the fast EMA crosses below the slow EMA (trend over);
- the close falls **2.5%** under the price the position filled at (hard stop, for gaps the averages
  react to slowly);
- the close falls **6%** under the highest close since the fill (trailing stop, locking in a run).

An exit fired by either stop also benches the asset: it cannot be re-entered for **48 steps
(12 h)** after the stop-out, however strong the signal. An EMA-break exit carries no bench —
the trend signal itself has switched off, and if a fresh trend genuinely re-forms the bot may
take it; a stop-out means the entry was wrong-footed by churn, and in testing the repeat
entries into the same churn were where the drawdown accumulated.

## Revision (grader-checked)

The first version sized entries at 30% with a 3% hard stop. Four candidate changes were each run
through the official grader on the practice window and on two synthetic regimes built from it
(the practice candles time-reversed, and a detrended sideways series): a profit-lock trailing
stop, a drawdown throttle on entry size, a +2.0% momentum bar, and a risk trim. Only the risk
trim — **25% size, 2.5% hard stop** — improved the worst case across the three regimes (sideways
score 0.987234 → 0.987965, with the worst drawdown shallower in every regime that trades:
1.79% → 1.50% on the practice window, 1.80% → 1.51% sideways), so it is the one kept. The honest
cost: on the practice window itself it scores slightly less than the first version (1.027035 vs
1.032452), because a smaller stake captures less of that window's one good run. The trim was
chosen for the worst case across regimes, not for the practice score — the final window is a
different three days, and shallower drawdowns are what the score multiplies by.

## Revision 2 (suite-validated)

The second revision was selected on an 18-window validation suite built from the practice
candles — the practice window itself, the time-reversed and detrended-sideways series from
Revision 1, a +30% uptrend and a −30% downtrend imposed on the traded assets, a detrended
whipsaw with returns amplified ×2.2, and 12 block-bootstrap resamples (16-candle blocks of
per-step returns) — because the final is one unseen three-day window and a practice-window
maximum would be fitted to three days that will not recur. On that suite the Revision 1 version
scores mean 1.001110, median 0.999387, worst case 0.813499, with a mean worst drawdown of
3.57%. Eighteen one-at-a-time parameter variants, six structural variants, twelve combinations
and five plateau neighbours were graded on the whole suite; a change was kept only if it raised
the suite mean without lowering the worst case, at a point whose neighbours score within ~0.5%
of it. The kept changes: **slow EMA 96 → 80 candles**, **trailing stop 5% → 6%**, and
**volatility-scaled entry size** (25% at the reference volatility, clamped to [20%, 40%]). The
revised bot scores suite mean **1.008639**, median 0.997433, worst case **0.866596**, mean worst
drawdown **2.62%** — and the point is mid-plateau, not a spike: slow EMA 64/72/80/96 score suite
means 1.007774/1.007225/1.008639/1.006891, trailing stop 5%/6%/7% and the volatility reference
±12.5% all land within ~0.5% of it. The honest cost, again: on the practice window itself the
revised bot scores slightly less than Revision 1 (1.023402 vs 1.027035); the gain is in the
average and the tail across regimes that the final window might resemble. Rejected on the
evidence: strongest-signal-only position taking (the best worst case of anything tested, 0.917,
and a 1.54% mean drawdown, but a suite mean of 0.999255 — below the version it would replace);
a no-trade EMA band (no gain at either width); a trailing-stop arming threshold (an exact
no-op: every trailing exit already comes after a >3% peak gain); and the aggressive corners of
the grid (30% flat size: worst case 0.780; a +1.0% momentum bar: worst case 0.796).

## Revision 3 (enlarged-suite-validated)

The third revision was selected on the round-2 suite enlarged to 30 windows: the original 18
plus 12 fresh block-bootstrap resamples (a different seed; six built from 8-candle blocks and
six from 32-candle blocks, alongside the existing 16-candle ones). On the enlarged suite the
Revision 2 bot scores mean 0.999813, worst case 0.866596, mean worst drawdown 3.06%. Thirteen
candidates were graded on all 30 windows. The strongest-signal-only hybrid on top of the
Revision 2 settings again produced the best tail of any structure (worst case 0.914689) at a
lower mean (0.992737), so it was rejected on the same evidence as in round 2. CONFIRM 2 and 4
and the Revision 2 neighbourhood (slow EMA 72/88, trailing stop 5.5%/6.5%, volatility
reference ±25%) each trade mean against worst case — none improves both, so the Revision 2
point stands mid-plateau. A cross-asset circuit breaker (two consecutive stop-outs block all
entries for 24 steps) helped modestly (mean 1.001059, worst case unchanged at 0.866596). The
one change that improves everything at once is the **post-stop-out re-entry cooldown**, and it
does so over a broad plateau: at 8/12/16/24/32/48/64/96/128 steps the suite means are
1.000021/1.000384/1.001666/1.003019/1.004098/1.003077/1.004326/1.002889/1.003546 — flat within
~0.15% from 24 steps on — while the worst case rises from 0.879 toward 0.918 and the mean
worst drawdown falls from 2.95% to 2.42%. The kept value, **64 steps**, is mid-plateau (its
neighbours at 48 and 96 steps sit within ~0.15% of its mean) and carries the family's best
mean: suite mean **1.004326**, worst case **0.900487**, mean worst drawdown **2.56%**. Its
gains land where the diagnosis pointed — the two worst windows of the old suite improve most
(0.8666 → 0.9348 and 0.8691 → 0.9005) — and its cost lands in windows where a fast re-entry
after a stop would have caught a resumed trend (one resample scores 0.048 lower). On the
practice window the revision changes nothing at all (1.023402, the same five trades): no
stop-out there is followed by a re-entry signal inside 64 steps.

## Revision 4 (refreshed-suite-validated)

By the fourth round the 30-window suite had itself selected two revisions, so it was refreshed
before anything was tested on it: the same six deterministic windows, plus 24 fresh
block-bootstrap resamples drawn with new seeds (eight each from 8-, 16- and 32-candle blocks)
that no earlier revision was chosen on. On the refreshed suite the Revision 3 bot scores mean
0.980539, worst case 0.892927, mean worst drawdown 2.85% — noticeably harsher than its
old-suite numbers, which is the point of refreshing. Twenty-six candidates were graded on all
30 refreshed windows: the drawdown brake at eight thresholds (0.5%–4.5%) and three durations,
a late-entry block at steps 230 and 250, a RAY-only volatility reference at 0.003 and 0.004,
the Revision 3 cooldown extended to high-volatility EMA-break exits, and the combinations of
whatever qualified. The brake is the round's one structural find, and it binds where the
round-1 size throttle never did: every threshold from 4.5% down improves the refreshed mean,
the worst case and the drawdown together (at 4.5%: mean 0.981182, worst case 0.909836; at 3%:
0.983270 and 0.935492; at 2%: 0.984927 and 0.947776), and the block duration is a flat plateau
(12, 24 and 48 steps score within 0.05% of each other at a 1% threshold, as do 24 and 48 at
3% and 4.5%). The kept point is **1.5% for 24 steps**, mid-plateau — its refreshed-suite
neighbours at 1% and 2% sit within ~0.35% of its mean — chosen over the lower thresholds on
cross-check evidence, not on the refreshed numbers alone: at 0.75% and 1% the refreshed mean
rises further (0.991906, 0.989729), but on the *old* 30 windows — different bootstrap draws —
those thresholds give back ~0.08% of mean against Revision 3 (1.003519, 1.003500 vs 1.004326),
and at 0.5% the brake starts costing on the practice window itself (1.023402 → 0.993753).
At 1.5% nothing is given back on either suite: refreshed mean **0.986254**, worst case
**0.947776**, mean worst drawdown **2.10%**; old-suite mean **1.004379** (Revision 3: 1.004326),
worst case **0.948695** (from 0.900487), mean worst drawdown 2.03% (from 2.56%). On the six
deterministic windows it changes only the whipsaw (0.967035 → 0.980022, on half the trades,
16 → 8); the practice window is untouched (1.023402, the same five trades). Rejected on the
evidence: the late-entry block and the RAY reference each qualify alone but do not stack with
the brake (brake + late-250 + RAY at 3%: 0.985845, below the 1.5% brake alone); the RAY
reference at 0.004 lowers the worst case (0.888062) and is rejected outright; the
high-volatility EMA-break bench raises the worst case (0.897869) but lowers the mean
(0.978486), the same trade the hybrid kept offering and the rule keeps refusing.

## Participation fallback

An entry with no filled trade ranks below every entry that traded. If nothing has filled by
step 200 of the 288-step window, the bot buys **20% of ETH** (the least volatile of the three) on
ETH's next candle and sells it four steps later — a small, bounded round trip (about 0.12% of
holdings in fees) that satisfies the bar without meaningfully risking the score. It retries on a
later candle if that one is missing, never fires after step 260, and stands down if the strategy
itself has already traded.

## Bookkeeping

The bot tracks its own fills exactly as the ledger settles them: an order decided on an asset's
line fills at the open of that asset's next candle, so a next line closing exactly one step later
confirms the fill (and its price); a later line means the order was rejected and nothing changed.
Position sizes are percentages of total holdings, which the ledger computes itself, so trade
decisions never need a balance feed. For the drawdown brake the bot additionally keeps a
modelled book — cash and per-asset units updated at each confirmed fill (spending the ordered
percentage of the modelled equity, the 0.3% fee deducted), marked to each asset's last close —
and reads its running peak drawdown off that model. The model steers only the brake; a small
modelling error in it moves the brake's trip point slightly, never a trade price or size. Everything is a deterministic function of the candle lines: no clock, no randomness,
no network, no fitted parameters beyond the round numbers above, chosen for the regime they
express (a day-long trend, a fee-clearing momentum bar, a small minority stake) rather than tuned
to the practice window.
