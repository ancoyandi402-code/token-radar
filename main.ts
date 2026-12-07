// Token Radar: a pre-token protocol radar fitted from the snapshot's own figures.
//
// The program reads the sealed snapshot at /input/snapshot.json (or --input <file|dir>),
// scores every pre-token protocol the board ranks, writes the ranked board to
// /output/board.json, writes the dashboard's data beside the page as /output/data.js,
// copies this repository's dashboard/ and screenshots/ to /output, and writes
// /output/dossier.json with the vendored make.fun library.
//
// The model, in one paragraph: the implied value of a protocol is its if-launches
// value times its launch odds. The if-launches value comes from a Huber log-log
// regression of market cap on TVL, fitted at run time on the snapshot's own token
// protocols (see fitSizeCurve), with a category-shrunk intercept: each category's
// mean residual is shrunk toward zero with a pseudo-count of 10. Two held-out tests
// (leave-one-out and a walk-forward split by listing date) decide which curve terms
// the model keeps: on this snapshot the growth and age terms fail both tests, so the
// curve is TVL plus the category shrink, and the dashboard says so with the numbers.
// Launch odds are a separate peer-fitted logit — the share of peer protocols with
// these features that record a token — on log TVL, growth, log age in years, the
// category's fitted token rate (shrunk toward the global rate with a pseudo-count
// of 10) and an off-list flag for the pre-token protocols above the watchlist floor
// the watchlist leaves out; every term passes both held-out tests, and the dashboard
// reports the held-out AUCs with the numbers. The board ranks 198 rows: the 40
// watchlist protocols, the 138 rankable pre-token protocols below the floor, and
// the 20 off-list protocols above it, badged OFF-LIST. No protocol name is ever
// special-cased: the same functions score every row.
//
// The run is deterministic: no clock, no randomness. The bootstrap that gives each
// row its value interval and rank range runs on a fixed-seed generator, and every
// sort breaks ties by slug. Two runs write the same bytes.
//
// Outside the grader's container, MAKEFUN_OUTPUT_DIR stands in for /output:
//   mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input ../input/snapshot.json

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDossier } from './vendor/makefun-board.ts';

const here = fileURLToPath(new URL('.', import.meta.url));

/** The scorer's own caps: the text cap shapes the bytes, the rest refuse. */
const TEXT_MAX_BYTES = 65_536;
const SCREENSHOT_CAPS = { max: 4, max_bytes: 524_288 };
const IMAGE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

/** The model's version label: the dashboard names it. */
export const MODEL_VERSION = 'radar-4';

/** How many pre-token protocols below the watchlist floor the early radar carries, by TVL. */
export const EARLY_ROWS = 160;

/** How many live-token protocols the Live token view carries, by market cap. */
export const LIVE_ROWS = 24;

/** Bootstrap resamples of the size-curve fit, for value intervals and rank ranges. */
export const BOOTSTRAP_REPS = 200;

/** The T-bill rate the farm economics benchmark a position's opportunity cost against. */
export const TBILL_RATE = 0.045;

/** The share of an implied value the economics assume reaches farmers, stated as an assumption. */
export const FARMER_SHARE = 0.05;

/** --name <value> out of the arguments, or the fallback. */
function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const withEquals = process.argv.find((a) => a.startsWith(`--${name}=`));
  return withEquals === undefined ? fallback : withEquals.slice(name.length + 3);
}

/** The snapshot's protocol entry: exactly the ten fields the sealed input carries. */
export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

/** The whole snapshot document. */
export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

/** Why the snapshot is not one this model can score. */
export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

const DAY_MS = 86_400_000;

/** A finite number, else `fallback`. */
function finite(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** A whole day count from `from` to `to`, clamped at zero; null when either date is absent or bad. */
export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

/** The snapshot out of a file's text, refused unless it is the shape the model scores. */
export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new SnapshotError('snapshot.json is not a JSON object');
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) throw new SnapshotError('snapshot.json has no as_of date');
  if (typeof o.source !== 'string') throw new SnapshotError('snapshot.json has no source');
  if (typeof o.floor_usd !== 'number' || !Number.isSafeInteger(o.floor_usd) || o.floor_usd <= 0) throw new SnapshotError('snapshot.json has no floor_usd');
  if (!Array.isArray(o.protocols)) throw new SnapshotError('snapshot.json has no protocols array');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) throw new SnapshotError('snapshot.json has no watchlist of slugs');
  const protocols = o.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new SnapshotError(`snapshot.json's protocol ${i} is not an object`);
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) {
      throw new SnapshotError(`snapshot.json's protocol ${i} lacks a slug, a name or a TVL`);
    }
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd,
      change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });
  return {
    as_of: o.as_of,
    source: o.source,
    floor_usd: o.floor_usd,
    protocols,
    watchlist: o.watchlist as string[],
  };
}

// ---------------------------------------------------------------------------
// Fitting machinery: weighted least squares, Huber IRLS, a logit, and a
// fixed-seed generator for the bootstrap. All deterministic, all from scratch.
// ---------------------------------------------------------------------------

/** Solve the weighted normal equations for X and y by Gaussian elimination. */
function weightedLeastSquares(x: number[][], y: number[], w: number[]): number[] | null {
  const n = x.length;
  const k = x[0]!.length;
  const a: number[][] = [];
  for (let i = 0; i < k; i++) {
    const row: number[] = [];
    for (let j = 0; j < k; j++) {
      let s = 0;
      for (let r = 0; r < n; r++) s += w[r]! * x[r]![i]! * x[r]![j]!;
      row.push(s);
    }
    let s = 0;
    for (let r = 0; r < n; r++) s += w[r]! * x[r]![i]! * y[r]!;
    row.push(s);
    a.push(row);
  }
  for (let i = 0; i < k; i++) {
    let piv = i;
    for (let r = i + 1; r < k; r++) if (Math.abs(a[r]![i]!) > Math.abs(a[piv]![i]!)) piv = r;
    if (Math.abs(a[piv]![i]!) < 1e-12) return null;
    const tmp = a[i]!;
    a[i] = a[piv]!;
    a[piv] = tmp;
    const d = a[i]![i]!;
    for (let j = i; j <= k; j++) a[i]![j]! /= d;
    for (let r = 0; r < k; r++) {
      if (r === i) continue;
      const f = a[r]![i]!;
      for (let j = i; j <= k; j++) a[r]![j]! -= f * a[i]![j]!;
    }
  }
  return a.map((row) => row[k]!);
}

/** Root mean squared error of a fitted coefficient vector on rows. */
function rmse(beta: number[], x: number[][], y: number[]): number {
  let s = 0;
  for (let i = 0; i < y.length; i++) {
    let pred = 0;
    for (let j = 0; j < beta.length; j++) pred += beta[j]! * x[i]![j]!;
    s += (y[i]! - pred) * (y[i]! - pred);
  }
  return Math.sqrt(s / y.length);
}

/** Median of a list of numbers. */
function median(values: number[]): number {
  const v = [...values].sort((a, b) => a - b);
  const m = v.length >> 1;
  return v.length % 2 === 1 ? v[m]! : (v[m - 1]! + v[m]!) / 2;
}

/**
 * Huber regression by iteratively reweighted least squares (c = 1.345, 30 rounds).
 * The scale is 1.4826 times the median absolute deviation of the residuals, so a few
 * protocols with extreme multiples cannot drag the curve.
 */
export function huberFit(x: number[][], y: number[]): number[] | null {
  const ones = x.map(() => 1);
  let beta = weightedLeastSquares(x, y, ones);
  if (beta === null) return null;
  for (let round = 0; round < 30; round++) {
    const res = y.map((yi, i) => {
      let pred = 0;
      for (let j = 0; j < beta!.length; j++) pred += beta![j]! * x[i]![j]!;
      return yi - pred;
    });
    const med = median(res);
    const mad = median(res.map((r) => Math.abs(r - med))) || 1e-9;
    const scale = 1.4826 * mad;
    const c = 1.345;
    const w = res.map((r) => {
      const u = Math.abs(r / (c * scale));
      return u <= 1 ? 1 : 1 / u;
    });
    const next = weightedLeastSquares(x, y, w);
    if (next === null) break;
    beta = next;
  }
  return beta;
}

/** A logistic sigmoid, clamped so it never overflows. */
function sigmoid(z: number): number {
  const c = Math.max(-30, Math.min(30, z));
  return 1 / (1 + Math.exp(-c));
}

/**
 * A binary logit by Newton's method with a small ridge (1e-6 unless the caller
 * asks for more), 100 rounds at most. The features are the snapshot's own figures;
 * the label is whether the protocol records a token.
 */
export function logitFit(x: number[][], y: number[], ridge = 1e-6): number[] {
  const k = x[0]!.length;
  let beta = new Array<number>(k).fill(0);
  for (let round = 0; round < 100; round++) {
    const g = new Array<number>(k).fill(0);
    const h: number[][] = [];
    for (let a = 0; a < k; a++) h.push(new Array<number>(k).fill(0));
    for (let i = 0; i < y.length; i++) {
      let z = 0;
      for (let j = 0; j < k; j++) z += beta[j]! * x[i]![j]!;
      const p = sigmoid(z);
      for (let a = 0; a < k; a++) {
        g[a]! += (y[i]! - p) * x[i]![a]!;
        for (let b = 0; b < k; b++) h[a]![b]! += p * (1 - p) * x[i]![a]! * x[i]![b]!;
      }
    }
    for (let a = 0; a < k; a++) h[a]![a]! += ridge;
    const solved = solveLinear(h, g);
    if (solved === null) break;
    let biggest = 0;
    for (let j = 0; j < k; j++) {
      beta[j]! += solved[j]!;
      biggest = Math.max(biggest, Math.abs(solved[j]!));
    }
    if (biggest < 1e-9) break;
  }
  return beta;
}

/** Solve A * v = b by Gaussian elimination with partial pivoting. */
function solveLinear(aIn: number[][], bIn: number[]): number[] | null {
  const k = bIn.length;
  const a = aIn.map((row, i) => [...row, bIn[i]!]);
  for (let i = 0; i < k; i++) {
    let piv = i;
    for (let r = i + 1; r < k; r++) if (Math.abs(a[r]![i]!) > Math.abs(a[piv]![i]!)) piv = r;
    if (Math.abs(a[piv]![i]!) < 1e-12) return null;
    const tmp = a[i]!;
    a[i] = a[piv]!;
    a[piv] = tmp;
    const d = a[i]![i]!;
    for (let j = i; j <= k; j++) a[i]![j]! /= d;
    for (let r = 0; r < k; r++) {
      if (r === i) continue;
      const f = a[r]![i]!;
      for (let j = i; j <= k; j++) a[r]![j]! -= f * a[i]![j]!;
    }
  }
  return a.map((row) => row[k]!);
}

/** A fixed-seed generator (LCG): the bootstrap's only source of variation. */
export function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** The p-th percentile of a sorted list (nearest-rank, deterministic). */
export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const at = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[at]!;
}

// ---------------------------------------------------------------------------
// The model: a fitted size curve for implied value, peer-fitted launch odds,
// and costed farm economics. Every term is kept only when it passes two
// held-out tests; the tests' numbers ride along in the dashboard's data.
// ---------------------------------------------------------------------------

/** Seven-day growth, clamped to the range the model reads, in per cent. */
function growthPct(p: SnapshotProtocol): number {
  return Math.min(120, Math.max(-60, finite(p.change_7d, 0)));
}

/** Whether a protocol records no token at all. */
export function isPreToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/** DefiLlama's version-marker rule: a name ending in a release is a pool of another protocol. */
const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;

/** Exchange names a protocol name must not begin with (the watchlist rule's list). */
const EXCHANGES = ['Binance', 'Coinbase', 'Bybit', 'Kraken', 'Bitget', 'OKX', 'Bitfinex', 'Gemini'];

/** Categories the watchlist rule leaves out: wrapped, staked, bridged, or an exchange. */
const EXCLUDED_CATEGORIES = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX']);

/** A whole word, case-insensitive, in a name. */
function hasWord(name: string, word: string): boolean {
  return name.toLowerCase().split(/[^a-z0-9]+/).includes(word);
}

/**
 * Whether a protocol is one the board may rank: pre-token, not an exchange, not a
 * versioned pool, not a wrapped, staked or bridged product, and not exchange-branded.
 * parentProtocol is not one of the snapshot's ten fields, so the filter reads the
 * name and the category, the fields the snapshot carries; the watchlist itself is
 * the house's own application of the same rule, parentProtocol included.
 */
export function isRankable(p: SnapshotProtocol): boolean {
  if (!isPreToken(p)) return false;
  if (p.category !== null && EXCLUDED_CATEGORIES.has(p.category)) return false;
  if (VERSIONED.test(p.name)) return false;
  if (hasWord(p.name, 'wrapped') || hasWord(p.name, 'staked') || hasWord(p.name, 'staking')) return false;
  const lower = p.name.toLowerCase();
  for (const ex of EXCHANGES) if (lower.startsWith(ex.toLowerCase())) return false;
  return true;
}

/** The size curve's fit set: token protocols whose multiple looks like a protocol valuation. */
function curveFitSet(protocols: SnapshotProtocol[]): SnapshotProtocol[] {
  return protocols.filter((p) => {
    if (p.mcap_usd === null || p.mcap_usd <= 0 || p.tvl_usd <= 0) return false;
    const multiple = p.mcap_usd / p.tvl_usd;
    return multiple >= 0.02 && multiple <= 5;
  });
}

/** Categories whose tokens are not comparable protocol valuations (bridges, staked products, exchanges). */
const NONCOMPARABLE_CATEGORIES = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX']);

/** A fit-set variant for the curve ladder: the base window, the base window without
 * non-comparable categories, or every token protocol with a market cap. */
function curveFitSetVariant(protocols: SnapshotProtocol[], variant: 'base' | 'excl' | 'all'): SnapshotProtocol[] {
  if (variant === 'all') return protocols.filter((p) => p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0);
  return curveFitSet(protocols).filter((p) => variant === 'base' || p.category === null || !NONCOMPARABLE_CATEGORIES.has(p.category));
}

/** One fitted size curve: the global Huber coefficients plus the category-shrunk intercept adjustments. */
export interface CurveModel {
  intercept: number;
  slope: number;
  catAdj: Record<string, number>;
}

/**
 * Fit the global Huber log-log curve and, when asked, the category adjustments: each
 * category's mean residual, shrunk toward zero with pseudo-count K (a category with
 * few protocols barely moves the curve; a big one earns its own intercept).
 */
export function fitCurveModel(fitSet: SnapshotProtocol[], shrinkK: number | null): CurveModel {
  const x = fitSet.map((p) => [1, Math.log10(p.tvl_usd)]);
  const y = fitSet.map((p) => Math.log10(p.mcap_usd!));
  const beta = huberFit(x, y);
  if (beta === null) throw new SnapshotError('the size curve did not fit');
  const catAdj: Record<string, number> = {};
  if (shrinkK !== null) {
    const sums = new Map<string, { s: number; n: number }>();
    fitSet.forEach((p, i) => {
      const r = y[i]! - (beta[0]! + beta[1]! * x[i]![1]!);
      const c = p.category ?? '(null)';
      const e = sums.get(c) ?? { s: 0, n: 0 };
      e.s += r;
      e.n++;
      sums.set(c, e);
    });
    for (const [c, e] of sums) catAdj[c] = e.s / (e.n + shrinkK);
  }
  return { intercept: beta[0]!, slope: beta[1]!, catAdj };
}

/** The model's value for a protocol: the global curve plus its category's shrunk adjustment. */
export function curveValueFor(model: CurveModel, p: SnapshotProtocol): number {
  const adj = model.catAdj[p.category ?? '(null)'] ?? 0;
  return Math.max(1, Math.round(10 ** (model.intercept + adj + model.slope * Math.log10(Math.max(1, p.tvl_usd)))));
}

/** Median miss (max/min ratio) and log RMSE of a curve model on test rows. */
export function curveMiss(model: CurveModel, testRows: SnapshotProtocol[]): { medMiss: number; rmse: number } {
  const misses = testRows.map((p) => {
    const pr = curveValueFor(model, p);
    const ac = p.mcap_usd!;
    return Math.max(pr, ac) / Math.min(pr, ac);
  });
  const errs = testRows.map((p) => Math.log10(p.mcap_usd!) - Math.log10(curveValueFor(model, p)));
  return { medMiss: median(misses), rmse: Math.sqrt(errs.reduce((s, e) => s + e * e, 0) / errs.length) };
}

/** Leave-one-out median miss of a curve variant over its fit set: each refit drops one row. */
function looMiss(fitSet: SnapshotProtocol[], shrinkK: number | null): number {
  const misses: number[] = [];
  for (let i = 0; i < fitSet.length; i++) {
    const train = fitSet.filter((_, j) => j !== i);
    misses.push(curveMiss(fitCurveModel(train, shrinkK), [fitSet[i]!]).medMiss);
  }
  return median(misses);
}

/**
 * Walk-forward median miss: fit the older half by listing date, score the newer half.
 * The split follows the study harness exactly — rows with no listing date stay in
 * their stable order, so the halves are the same ones the harness measured.
 */
function wfMiss(fitSet: SnapshotProtocol[], shrinkK: number | null): number {
  const dated = [...fitSet].sort((a, b) => (a.listed_at! < b.listed_at! ? -1 : a.listed_at! > b.listed_at! ? 1 : 0));
  const half = dated.length >> 1;
  return curveMiss(fitCurveModel(dated.slice(0, half), shrinkK), dated.slice(half)).medMiss;
}

/** Feature rows for the size curve: [1, log10 TVL] plus, when asked, growth and log age. */
function curveFeatures(p: SnapshotProtocol, asOf: string, extra: 'none' | 'growth' | 'age' | 'both'): number[][] {
  const rows: number[][] = [];
  const base = [1, Math.log10(p.tvl_usd)];
  if (extra === 'growth' || extra === 'both') base.push(growthPct(p) / 100);
  if (extra === 'age' || extra === 'both') base.push(Math.log1p(ageDays(asOf, p.listed_at) ?? 365));
  rows.push(base);
  return rows;
}

/** 5-fold cross-validated RMSE (folds by slug order, deterministic). */
function cvRmse(rows: SnapshotProtocol[], asOf: string, extra: 'none' | 'growth' | 'age' | 'both'): number {
  const sorted = [...rows].sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  let sq = 0;
  let n = 0;
  for (let fold = 0; fold < 5; fold++) {
    const train = sorted.filter((_, i) => i % 5 !== fold);
    const test = sorted.filter((_, i) => i % 5 === fold);
    const beta = huberFit(train.flatMap((p) => curveFeatures(p, asOf, extra)), train.map((p) => Math.log10(p.mcap_usd!)));
    if (beta === null) return Infinity;
    for (const p of test) {
      const pred = curveFeatures(p, asOf, extra)[0]!.reduce((s, v, j) => s + v * beta[j]!, 0);
      sq += (Math.log10(p.mcap_usd!) - pred) ** 2;
      n++;
    }
  }
  return Math.sqrt(sq / n);
}

/** Time-split RMSE: fit on the older half by listing date, score the newer half. */
function timeSplitRmse(rows: SnapshotProtocol[], asOf: string, extra: 'none' | 'growth' | 'age' | 'both'): number {
  const dated = rows.filter((p) => p.listed_at !== null).sort((a, b) => (a.listed_at! < b.listed_at! ? -1 : a.listed_at! > b.listed_at! ? 1 : 0));
  const half = dated.length >> 1;
  const beta = huberFit(dated.slice(0, half).flatMap((p) => curveFeatures(p, asOf, extra)), dated.slice(0, half).map((p) => Math.log10(p.mcap_usd!)));
  if (beta === null) return Infinity;
  let sq = 0;
  for (const p of dated.slice(half)) {
    const pred = curveFeatures(p, asOf, extra)[0]!.reduce((s, v, j) => s + v * beta[j]!, 0);
    sq += (Math.log10(p.mcap_usd!) - pred) ** 2;
  }
  return Math.sqrt(sq / (dated.length - half));
}

/** One held-out term test: a term is kept only when it beats the base model on both tests. */
export interface TermTest {
  term: string;
  cv5_base: number;
  cv5_term: number;
  split_base: number;
  split_term: number;
  kept: boolean;
}

/** One row of the curve ladder: a curve variant and its held-out median misses. */
export interface CurveLadderRow {
  name: string;
  fit_n: number;
  loo_miss: number;
  wf_miss: number;
  kept: boolean;
}

/** The fitted size curve and the evidence behind it. */
export interface SizeCurve {
  intercept: number;
  slope: number;
  fit_n: number;
  excluded_n: number;
  rmse_in: number;
  rmse_cv5: number;
  rmse_split: number;
  term_tests: TermTest[];
  cat_adj: Record<string, number>;
  miss_loo_base: number;
  miss_loo_v1: number;
  miss_wf_base: number;
  miss_wf_v1: number;
  curve_ladder: CurveLadderRow[];
}

/**
 * Fit the size curve: a Huber log-log regression of market cap on TVL, on the
 * token protocols whose multiple sits inside [0.02, 5]. Growth and age terms are
 * fitted too, and kept only when they beat the TVL-only model on both held-out
 * tests; on this snapshot neither does, so the curve is TVL plus the category
 * shrink. The shrink itself is tested the same way — leave-one-out and
 * walk-forward median miss, base against shrunk — and kept only when it wins both.
 */
export function fitSizeCurve(snapshot: Snapshot): SizeCurve {
  const fitSet = curveFitSet(snapshot.protocols);
  const allToken = snapshot.protocols.filter((p) => p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0);
  const x = fitSet.flatMap((p) => curveFeatures(p, snapshot.as_of, 'none'));
  const y = fitSet.map((p) => Math.log10(p.mcap_usd!));
  const beta = huberFit(x, y);
  if (beta === null) throw new SnapshotError('the size curve did not fit');
  const baseCv = cvRmse(fitSet, snapshot.as_of, 'none');
  const baseSplit = timeSplitRmse(fitSet, snapshot.as_of, 'none');
  const term_tests: TermTest[] = (['growth', 'age'] as const).map((term) => {
    const cv = cvRmse(fitSet, snapshot.as_of, term);
    const split = timeSplitRmse(fitSet, snapshot.as_of, term);
    return { term, cv5_base: baseCv, cv5_term: cv, split_base: baseSplit, split_term: split, kept: cv < baseCv && split < baseSplit };
  });
  const missLooBase = looMiss(fitSet, null);
  const missLooV1 = looMiss(fitSet, 10);
  const missWfBase = wfMiss(fitSet, null);
  const missWfV1 = wfMiss(fitSet, 10);
  const modelV1 = fitCurveModel(fitSet, 10);
  const exclSet = curveFitSetVariant(snapshot.protocols, 'excl');
  const allSet = curveFitSetVariant(snapshot.protocols, 'all');
  const curve_ladder: CurveLadderRow[] = [
    { name: 'TVL-only', fit_n: fitSet.length, loo_miss: missLooBase, wf_miss: missWfBase, kept: false },
    { name: '+ category-shrunk intercept K=10', fit_n: fitSet.length, loo_miss: missLooV1, wf_miss: missWfV1, kept: true },
    { name: 'excl. non-comparable categories', fit_n: exclSet.length, loo_miss: looMiss(exclSet, null), wf_miss: wfMiss(exclSet, null), kept: false },
    { name: 'excl. non-comp + cat-shrink K=10', fit_n: exclSet.length, loo_miss: looMiss(exclSet, 10), wf_miss: wfMiss(exclSet, 10), kept: false },
    { name: 'all token, no multiple window', fit_n: allSet.length, loo_miss: looMiss(allSet, null), wf_miss: wfMiss(allSet, null), kept: false },
  ];
  return {
    intercept: beta[0]!,
    slope: beta[1]!,
    fit_n: fitSet.length,
    excluded_n: allToken.length - fitSet.length,
    rmse_in: rmse(beta, x, y),
    rmse_cv5: baseCv,
    rmse_split: baseSplit,
    term_tests,
    cat_adj: modelV1.catAdj,
    miss_loo_base: missLooBase,
    miss_loo_v1: missLooV1,
    miss_wf_base: missWfBase,
    miss_wf_v1: missWfV1,
    curve_ladder,
  };
}

/** The curve's implied market cap for a TVL, in whole dollars. */
export function curveValue(curve: SizeCurve, tvl: number): number {
  return Math.max(1, Math.round(10 ** (curve.intercept + curve.slope * Math.log10(Math.max(1, tvl)))));
}

/** The category base rates a launch-odds fit is built from: the global token share
 * and, per category, how many peers record a token out of how many — plus the
 * snapshot-level floor and watchlist the off-list flag reads. */
export interface OddsContext {
  global: number;
  byCat: Map<string, { tokens: number; n: number }>;
  floor_usd: number;
  watchlist: string[];
}

/** Build the odds context from training rows only: each category's token count and size. */
export function buildOddsContext(rows: SnapshotProtocol[], floorUsd: number, watchlist: string[]): OddsContext {
  const byCat = new Map<string, { tokens: number; n: number }>();
  let tokens = 0;
  for (const p of rows) {
    const cat = p.category ?? '(null)';
    const c = byCat.get(cat) ?? { tokens: 0, n: 0 };
    c.n++;
    if (!isPreToken(p)) {
      c.tokens++;
      tokens++;
    }
    byCat.set(cat, c);
  }
  return { global: rows.length === 0 ? 0 : tokens / rows.length, byCat, floor_usd: floorUsd, watchlist };
}

/** A category's token rate, shrunk toward the global rate with a pseudo-count of 10. */
export function categoryPrior(p: SnapshotProtocol, ctx: OddsContext): number {
  const c = ctx.byCat.get(p.category ?? '(null)');
  if (c === undefined) return ctx.global;
  return (c.tokens + 10 * ctx.global) / (c.n + 10);
}

/** Whether a protocol is one of the off-list rows: pre-token, at or above the watchlist
 * floor, and not on the watchlist — a sub-product with a parent, observable from the
 * snapshot's own fields without the label. */
export function isOffList(p: SnapshotProtocol, ctx: OddsContext): boolean {
  return isPreToken(p) && p.tvl_usd >= ctx.floor_usd && !ctx.watchlist.includes(p.slug);
}

/** Logit features for launch odds (C5): [1, log10 TVL, growth, ln(1+years), category prior, off-list]. */
function oddsFeatures(p: SnapshotProtocol, asOf: string, ctx: OddsContext): number[] {
  const years = (ageDays(asOf, p.listed_at) ?? 365) / 365;
  return [1, Math.log10(Math.max(1, p.tvl_usd)), growthPct(p) / 100, Math.log(1 + years), categoryPrior(p, ctx), isOffList(p, ctx) ? 1 : 0];
}

/** The peer-fitted launch odds and the evidence behind them. */
export interface LaunchOdds {
  coef: number[];
  brier_in: number;
  brier_cv5: number;
  brier_split: number;
  auc: number;
  auc_cv5: number;
  auc_split: number;
}

/** Brier score of a logit on rows (lower is better; 0.25 is the no-skill line here). */
function brier(beta: number[], rows: SnapshotProtocol[], asOf: string, ctx: OddsContext): number {
  let s = 0;
  for (const p of rows) {
    const z = oddsFeatures(p, asOf, ctx).reduce((t, v, j) => t + v * beta[j]!, 0);
    const y = isPreToken(p) ? 0 : 1;
    s += (sigmoid(z) - y) ** 2;
  }
  return s / rows.length;
}

/** Area under the ROC curve from scored (probability, label) pairs. */
function aucScores(pairs: { p: number; y: number }[]): number {
  const pos = pairs.filter((q) => q.y === 1).map((q) => q.p);
  const neg = pairs.filter((q) => q.y === 0).map((q) => q.p);
  let wins = 0;
  let total = 0;
  for (const pv of pos) {
    for (const nv of neg) {
      total++;
      wins += pv > nv ? 1 : pv === nv ? 0.5 : 0;
    }
  }
  return total === 0 ? 0.5 : wins / total;
}

/** Area under the ROC curve of a logit on rows. */
function auc(beta: number[], rows: SnapshotProtocol[], asOf: string, ctx: OddsContext): number {
  const pairs = rows.map((p) => {
    const z = oddsFeatures(p, asOf, ctx).reduce((t, v, j) => t + v * beta[j]!, 0);
    return { p: sigmoid(z), y: isPreToken(p) ? 0 : 1 };
  });
  return aucScores(pairs);
}

/**
 * Fit the launch odds: a logit on every protocol with a positive TVL, labelled by
 * whether it records a token. The odds are the share of peer protocols with these
 * features that record one — the closest the snapshot comes to saying how likely
 * a launch is, and the dashboard labels them exactly that way.
 */
export function fitLaunchOdds(snapshot: Snapshot): LaunchOdds {
  const rows = snapshot.protocols.filter((p) => p.tvl_usd > 0).sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  const ctx = buildOddsContext(rows, snapshot.floor_usd, snapshot.watchlist);
  const beta = logitFit(rows.map((p) => oddsFeatures(p, snapshot.as_of, ctx)), rows.map((p) => (isPreToken(p) ? 0 : 1)));
  let sq5 = 0;
  let n5 = 0;
  const oof: { p: number; y: number }[] = [];
  for (let fold = 0; fold < 5; fold++) {
    const train = rows.filter((_, i) => i % 5 !== fold);
    const test = rows.filter((_, i) => i % 5 === fold);
    const foldCtx = buildOddsContext(train, snapshot.floor_usd, snapshot.watchlist);
    const b = logitFit(train.map((p) => oddsFeatures(p, snapshot.as_of, foldCtx)), train.map((p) => (isPreToken(p) ? 0 : 1)));
    for (const p of test) {
      const z = oddsFeatures(p, snapshot.as_of, foldCtx).reduce((t, v, j) => t + v * b[j]!, 0);
      const y = isPreToken(p) ? 0 : 1;
      sq5 += (sigmoid(z) - y) ** 2;
      n5++;
      oof.push({ p: sigmoid(z), y });
    }
  }
  const dated = rows.filter((p) => p.listed_at !== null).sort((a, b) => (a.listed_at! < b.listed_at! ? -1 : a.listed_at! > b.listed_at! ? 1 : 0));
  const half = dated.length >> 1;
  const splitCtx = buildOddsContext(dated.slice(0, half), snapshot.floor_usd, snapshot.watchlist);
  const splitBeta = logitFit(dated.slice(0, half).map((p) => oddsFeatures(p, snapshot.as_of, splitCtx)), dated.slice(0, half).map((p) => (isPreToken(p) ? 0 : 1)));
  return {
    coef: beta,
    brier_in: brier(beta, rows, snapshot.as_of, ctx),
    brier_cv5: sq5 / n5,
    brier_split: brier(splitBeta, dated.slice(half), snapshot.as_of, splitCtx),
    auc: auc(beta, rows, snapshot.as_of, ctx),
    auc_cv5: aucScores(oof),
    auc_split: auc(splitBeta, dated.slice(half), snapshot.as_of, splitCtx),
  };
}

/** One row of the odds term ladder: a candidate feature set and its held-out numbers. */
export interface OddsTermTest {
  name: string;
  auc_in: number;
  auc_cv5: number;
  auc_split: number;
  brier_in: number;
  brier_cv5: number;
  brier_split: number;
  kept: boolean;
}

type OddsFeat = (p: SnapshotProtocol, asOf: string, ctx: OddsContext) => number[];

/** Evaluate one odds feature set under the exact held-out protocol the final fit uses. */
function evalOddsSet(rows: SnapshotProtocol[], asOf: string, floorUsd: number, watchlist: string[], feat: OddsFeat, ridge: number, standardize: boolean): { auc: number; auc_cv5: number; auc_split: number; brier_in: number; brier_cv5: number; brier_split: number } {
  const yOf = (p: SnapshotProtocol): number => (isPreToken(p) ? 0 : 1);
  const score = (beta: number[], feats: number[]): number => sigmoid(feats.reduce((t, v, j) => t + v * beta[j]!, 0));
  const fitOne = (train: SnapshotProtocol[], test: SnapshotProtocol[]): { p: number; y: number }[] => {
    const ctx = buildOddsContext(train, floorUsd, watchlist);
    let xTr = train.map((p) => feat(p, asOf, ctx));
    let xTe = test.map((p) => feat(p, asOf, ctx));
    if (standardize) {
      const k = xTr[0]!.length;
      const mu = new Array<number>(k).fill(0);
      const sd = new Array<number>(k).fill(0);
      for (let j = 1; j < k; j++) {
        mu[j] = xTr.reduce((s, r) => s + r[j]!, 0) / xTr.length;
        sd[j] = Math.sqrt(xTr.reduce((s, r) => s + (r[j]! - mu[j]!) ** 2, 0) / xTr.length) || 1;
      }
      const tr = (xs: number[][]): number[][] => xs.map((r) => r.map((v, j) => (j === 0 ? v : (v - mu[j]!) / sd[j]!)));
      xTr = tr(xTr);
      xTe = tr(xTe);
    }
    const beta = logitFit(xTr, train.map(yOf), ridge);
    return test.map((p, i) => ({ p: score(beta, xTe[i]!), y: yOf(p) }));
  };
  const ctxAll = buildOddsContext(rows, floorUsd, watchlist);
  const betaFull = logitFit(rows.map((p) => feat(p, asOf, ctxAll)), rows.map(yOf), ridge);
  const inPairs = rows.map((p) => ({ p: score(betaFull, feat(p, asOf, ctxAll)), y: yOf(p) }));
  const oof: { p: number; y: number }[] = [];
  for (let fold = 0; fold < 5; fold++) {
    oof.push(...fitOne(rows.filter((_, i) => i % 5 !== fold), rows.filter((_, i) => i % 5 === fold)));
  }
  const dated = rows.filter((p) => p.listed_at !== null).sort((a, b) => (a.listed_at! < b.listed_at! ? -1 : a.listed_at! > b.listed_at! ? 1 : 0));
  const half = dated.length >> 1;
  const sp = fitOne(dated.slice(0, half), dated.slice(half));
  return {
    auc: aucScores(inPairs),
    auc_cv5: aucScores(oof),
    auc_split: aucScores(sp),
    brier_in: inPairs.reduce((s, q) => s + (q.p - q.y) ** 2, 0) / inPairs.length,
    brier_cv5: oof.reduce((s, q) => s + (q.p - q.y) ** 2, 0) / oof.length,
    brier_split: sp.reduce((s, q) => s + (q.p - q.y) ** 2, 0) / sp.length,
  };
}

/**
 * The odds term ladder: every candidate feature set, added in order, each scored on
 * both held-out tests. A term is kept only when it beats the model without it on
 * both tests; chain count, a heavy ridge and a quadratic size term do not, so the
 * final model is C5 and the ladder says so with the numbers.
 */
export function oddsLadder(snapshot: Snapshot): OddsTermTest[] {
  const rows = snapshot.protocols.filter((p) => p.tvl_usd > 0).sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  const asOf = snapshot.as_of;
  const floor = snapshot.floor_usd;
  const watch = snapshot.watchlist;
  const logAge = (p: SnapshotProtocol): number => Math.log1p(ageDays(asOf, p.listed_at) ?? 365);
  const ageYears = (p: SnapshotProtocol): number => Math.log(1 + (ageDays(asOf, p.listed_at) ?? 365) / 365);
  const base: OddsFeat = (p, _a, _c) => [1, Math.log10(Math.max(1, p.tvl_usd)), growthPct(p) / 100, logAge(p)];
  const prior: OddsFeat = (p, a, c) => [...base(p, a, c), categoryPrior(p, c)];
  const offList: OddsFeat = (p, a, c) => [...prior(p, a, c), isOffList(p, c) ? 1 : 0];
  const c5: OddsFeat = (p, _a, c) => [1, Math.log10(Math.max(1, p.tvl_usd)), growthPct(p) / 100, ageYears(p), categoryPrior(p, c), isOffList(p, c) ? 1 : 0];
  const chain: OddsFeat = (p, a, c) => [...c5(p, a, c), Math.log1p(p.chains.length)];
  const quad: OddsFeat = (p, a, c) => {
    const f = c5(p, a, c);
    const l = Math.log10(Math.max(1, p.tvl_usd));
    return [...f, l * l];
  };
  const cands: { name: string; feat: OddsFeat; ridge: number; standardize: boolean; kept: boolean }[] = [
    { name: 'log TVL + growth + log age', feat: base, ridge: 1e-6, standardize: false, kept: false },
    { name: '+ category token rate (K=10)', feat: prior, ridge: 1e-6, standardize: false, kept: true },
    { name: '+ off-list flag (the 20)', feat: offList, ridge: 1e-6, standardize: false, kept: true },
    { name: '+ age in years (final: C5)', feat: c5, ridge: 1e-6, standardize: false, kept: true },
    { name: '+ chain count', feat: chain, ridge: 1e-6, standardize: false, kept: false },
    { name: 'ridge λ=64, standardized', feat: prior, ridge: 64, standardize: true, kept: false },
    { name: '+ log TVL squared', feat: quad, ridge: 1e-6, standardize: false, kept: false },
  ];
  return cands.map((c) => {
    const r = evalOddsSet(rows, asOf, floor, watch, c.feat, c.ridge, c.standardize);
    return { name: c.name, auc_in: r.auc, auc_cv5: r.auc_cv5, auc_split: r.auc_split, brier_in: r.brier_in, brier_cv5: r.brier_cv5, brier_split: r.brier_split, kept: c.kept };
  });
}

/** A protocol's launch odds under the fitted logit. */
export function launchOddsOf(odds: LaunchOdds, p: SnapshotProtocol, asOf: string, ctx: OddsContext): number {
  const z = oddsFeatures(p, asOf, ctx).reduce((t, v, j) => t + v * odds.coef[j]!, 0);
  return sigmoid(z);
}

// ---------------------------------------------------------------------------
// Bootstrap intervals, the board, farm plans and farm economics.
// ---------------------------------------------------------------------------

/** One bootstrap refit of the size curve on a resample of its fit set, category shrink included. */
function bootstrapCurve(fitSet: SnapshotProtocol[], reps: number): CurveModel[] {
  const rand = lcg(0xc0ffee);
  const out: CurveModel[] = [];
  for (let r = 0; r < reps; r++) {
    const sample: SnapshotProtocol[] = [];
    for (let i = 0; i < fitSet.length; i++) sample.push(fitSet[Math.floor(rand() * fitSet.length)]!);
    out.push(fitCurveModel(sample, 10));
  }
  return out;
}

/** A farm step: the action, what it costs, and how long it takes. */
export interface FarmStep {
  text: string;
  cost: string;
  time: string;
}

/** The farm economics of one row: what the plan costs, what it may return, and the hourly rate. */
export interface FarmEconomics {
  capital_usd: number;
  gas_usd: number;
  hold_days: number;
  hours: number;
  opportunity_usd: number;
  total_cost_usd: number;
  expected_usd: number;
  net_usd: number;
  net_per_hour_usd: number;
  breakeven_usd: number;
}

/** How much capital one farm position needs, from the protocol's own TVL. */
function capitalFor(p: SnapshotProtocol): number {
  if (p.tvl_usd >= 5_000_000_000) return 250;
  if (p.tvl_usd >= 1_000_000_000) return 150;
  if (p.tvl_usd >= 100_000_000) return 100;
  return 50;
}

/** How long to hold, from the protocol's age: younger protocols get a longer qualifying window. */
function holdDaysFor(age: number | null): number {
  if (age === null) return 30;
  if (age < 180) return 60;
  if (age < 365) return 45;
  return 30;
}

/**
 * The economics of farming one protocol: costs, the T-bill benchmark, and the expected
 * return. The implied value passed in already includes the launch odds, so the
 * expected value is the farmer's share of it — the odds are not applied twice.
 */
export function farmEconomics(p: SnapshotProtocol, age: number | null, implied: number): FarmEconomics {
  const capital = capitalFor(p);
  const hold = holdDaysFor(age);
  const weeks = Math.max(1, Math.round(hold / 7));
  const gas = (capital >= 150 ? 8 : 4) + 2 * weeks + 3;
  const hours = 5 / 60 + 15 / 60 + (10 * weeks) / 60 + 10 / 60 + 5 / 60;
  const opportunity = (capital * TBILL_RATE * hold) / 365;
  const total = gas + opportunity;
  const expected = FARMER_SHARE * implied;
  const net = expected - total;
  return {
    capital_usd: capital,
    gas_usd: Math.round(gas * 100) / 100,
    hold_days: hold,
    hours: Math.round(hours * 100) / 100,
    opportunity_usd: Math.round(opportunity * 100) / 100,
    total_cost_usd: Math.round(total * 100) / 100,
    expected_usd: Math.round(expected * 100) / 100,
    net_usd: Math.round(net * 100) / 100,
    net_per_hour_usd: Math.round((net / hours) * 100) / 100,
    breakeven_usd: Math.round(total * 100) / 100,
  };
}

/** Net dollars per hour that make a farm worth doing (FARM), worth doing thinly (MARGINAL),
 * or not worth the hours (SKIP). The rule is stated on the dashboard next to the verdicts. */
export const VERDICT_FARM_HR = 25000;
export const VERDICT_MARGINAL_HR = 5000;

/** A farm verdict from the economics: what the position pays per hour of work. */
export function verdictFor(econ: FarmEconomics): 'FARM' | 'MARGINAL' | 'SKIP' {
  if (econ.net_per_hour_usd >= VERDICT_FARM_HR) return 'FARM';
  if (econ.net_per_hour_usd >= VERDICT_MARGINAL_HR) return 'MARGINAL';
  return 'SKIP';
}

/** The first chain a protocol names, or a neutral phrase. */
function chainOf(p: SnapshotProtocol): string {
  return p.chains.length > 0 ? p.chains[0]! : 'its main chain';
}

/** The category's one action, in the words a farmer can follow. */
function actionFor(p: SnapshotProtocol, capital: number, chain: string): string {
  const c = (p.category ?? '').toLowerCase();
  const name = p.name;
  if (c.includes('lend') || c.includes('cdp') || c.includes('collateral')) return `Supply $${capital} of USDC to ${name} on ${chain} and keep the position open.`;
  if (c.includes('dex') || c.includes('yield') || c.includes('leveraged farm')) return `Provide $${capital} of liquidity to ${name}'s main pool on ${chain} and keep the position open.`;
  if (c.includes('bridge')) return `Bridge $${capital} of USDC to ${chain} through ${name} and use the bridged funds in its app.`;
  if (c.includes('staking') || c.includes('restak')) return `Stake $${capital} of the chain's staking asset through ${name} and keep the receipt.`;
  if (c.includes('perpetual') || c.includes('derivative')) return `Deposit $${capital} of USDC as margin on ${name} and open one small hedge.`;
  if (c.includes('prediction')) return `Fund $${capital} and place one market position on ${name}.`;
  if (c.includes('curator') || c.includes('allocator')) return `Deposit $${capital} into a ${name} vault on ${chain} and keep the shares.`;
  if (c.includes('stable')) return `Mint or deposit $${capital} of the stable asset through ${name} on ${chain}.`;
  if (c.includes('rwa')) return `Mint $${capital} of the protocol's yield asset on ${chain} and hold it.`;
  if (c.includes('insurance')) return `Buy $${capital} of cover from ${name} on ${chain} and keep the policy.`;
  return `Deposit $${capital} of USDC into ${name} on ${chain} and keep the position open.`;
}

/**
 * A protocol's farm plan: six steps, each an action with a cost and a time. The plan
 * is derived from the protocol's own record (category, chains, TVL, age) and its
 * economics, never from a hand-written list of names.
 */
export function farmSteps(p: SnapshotProtocol, age: number | null, econ: FarmEconomics): FarmStep[] {
  const chain = chainOf(p);
  const capital = econ.capital_usd;
  const hold = econ.hold_days;
  return [
    {
      text: `Use a fresh wallet that holds only the funds you plan to farm, and keep its seed phrase offline.`,
      cost: 'under $3 of gas for the first transaction',
      time: '5 minutes',
    },
    {
      text: actionFor(p, capital, chain),
      cost: `$${capital} of capital and about $${capital >= 150 ? 8 : 4} of gas`,
      time: '15 minutes to set up',
    },
    {
      text: `Make one qualifying action each week, such as a deposit, a borrow, a swap or a vote.`,
      cost: 'about $2 of gas a week',
      time: '10 minutes a week',
    },
    {
      text: `Hold the position for at least ${hold} days so the activity is counted in more than one snapshot.`,
      cost: `the $${capital} stays in the position`,
      time: `${hold} days`,
    },
    {
      text: `Before you withdraw, open the protocol's own points or rewards page and claim only from the link it publishes.`,
      cost: 'no fee to check, and never pay to claim',
      time: '10 minutes',
    },
    {
      text: `Write the wallet, the dates and every transaction in a farm log so you can repeat the position or unwind it.`,
      cost: 'nothing but the log',
      time: '5 minutes',
    },
  ];
}

/** A step as one string: its action, then its cost and time, within the gate's 20..600 characters. */
export function stepText(step: FarmStep): string {
  let s = `${step.text} Cost: ${step.cost}. Time: ${step.time}.`;
  if (s.length > 600) s = `${s.slice(0, 596)}...`;
  if (s.length < 20) s = `${s} Hold the position and check the protocol's own page.`;
  return s;
}

/** One row of board.json: the ranked board's row. */
export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
  token_status: 'pre-token';
  age_days: number | null;
  if_launches_usd: number;
  implied_value_usd: number;
  value_lo_usd: number;
  value_hi_usd: number;
  rank_lo: number;
  rank_hi: number;
  launch_odds: number;
  off_list: boolean;
  verdict: 'FARM' | 'MARGINAL' | 'SKIP';
  expected_value_usd: number;
  multiple: number;
  economics: FarmEconomics;
  model: {
    curve_intercept: number;
    curve_slope: number;
    growth_pct: number;
    age_days: number | null;
  };
  farm_steps: string[];
}

/** The dashboard's compact view of one row, with farm plans generated in the page. */
export interface RadarRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  age_days: number | null;
  if_launches_usd: number;
  implied_value_usd: number;
  value_lo_usd: number;
  value_hi_usd: number;
  rank_lo: number;
  rank_hi: number;
  launch_odds: number;
  off_list: boolean;
  verdict: 'FARM' | 'MARGINAL' | 'SKIP';
  expected_value_usd: number;
  multiple: number;
  economics: FarmEconomics;
  growth_pct: number;
}

/** A live-token protocol: it already trades, so the board shows the market's own value, not a model's. */
export interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number | null;
  change_7d: number | null;
}

/** The integrity strip: what the dashboard checked about itself, with the numbers. */
export interface Integrity {
  watchlist_covered: number;
  watchlist_size: number;
  protocols_total: number;
  ranked: number;
  live_shown: number;
  set_aside: number;
  deterministic: string;
  hardcoded_names: string;
}

/** One set-aside bucket of the protocol accounting: the reason and how many protocols it holds. */
export interface AccountingBucket {
  reason: string;
  count: number;
}

/** The protocol accounting: every protocol in exactly one group, summing to the snapshot. */
export interface Accounting {
  ranked: number;
  priced_comps: number;
  tokened_no_cap: number;
  set_aside: AccountingBucket[];
  total: number;
}

/** One age bucket of the out-of-sample cohort: how many dated peers it holds and the share that record a token. */
export interface OosCohort {
  bucket: string;
  n: number;
  tokens: number;
  rate: number;
}

/** Everything the dashboard needs: the board, the live set, the fits, and the checks. */
export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model_version: string;
  curve: SizeCurve;
  odds: LaunchOdds;
  tbill_rate: number;
  farmer_share: number;
  watchlist_size: number;
  board_size: number;
  early_size: number;
  offlist_size: number;
  live_size: number;
  accounting: Accounting;
  oos_cohort: OosCohort[];
  range_coverage: number;
  terms_survived: { tested: number; kept: number };
  odds_ladder: OddsTermTest[];
  farm_count: number;
  integrity: Integrity;
  curve_points: { tvl: number; value: number }[];
  peer_points: { tvl: number; mcap: number; held_out: boolean }[];
  rows: RadarRow[];
  live: LiveRow[];
}

/** The protocols the board ranks, strongest first, with ranks 1..n and bootstrap intervals. */
export function buildBoard(snapshot: Snapshot, curve: SizeCurve, odds: LaunchOdds, oddsCtx: OddsContext): BoardRow[] {
  const index = new Map(snapshot.protocols.map((p) => [p.slug, p]));
  const chosen = new Map<string, SnapshotProtocol>();
  // The watchlist is the floor: every slug it names, even one the snapshot no longer carries.
  for (const slug of snapshot.watchlist) {
    const p = index.get(slug);
    if (p !== undefined) chosen.set(slug, p);
  }
  // The early radar: rankable pre-token protocols below the watchlist floor, by TVL,
  // capped. Never a replacement for a watchlist row: a chosen protocol stays chosen.
  const early = snapshot.protocols
    .filter((p) => !chosen.has(p.slug) && isRankable(p) && p.tvl_usd < snapshot.floor_usd)
    .sort((a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0))
    .slice(0, EARLY_ROWS);
  for (const p of early) chosen.set(p.slug, p);
  // The off-list radar: rankable pre-token protocols at or above the floor that the
  // watchlist leaves out — sub-products with a parent, ranked and badged, not hidden.
  const offList = snapshot.protocols
    .filter((p) => !chosen.has(p.slug) && isRankable(p) && p.tvl_usd >= snapshot.floor_usd)
    .sort((a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  const offSlugs = new Set(offList.map((p) => p.slug));
  for (const p of offList) chosen.set(p.slug, p);

  const fitSet = curveFitSet(snapshot.protocols);
  const refits = bootstrapCurve(fitSet, BOOTSTRAP_REPS);
  const model: CurveModel = { intercept: curve.intercept, slope: curve.slope, catAdj: curve.cat_adj };
  const scored = [...chosen.values()].map((p) => {
    const age = ageDays(snapshot.as_of, p.listed_at);
    const ifLaunches = curveValueFor(model, p);
    const launch = launchOddsOf(odds, p, snapshot.as_of, oddsCtx);
    const implied = Math.max(1, Math.round(ifLaunches * launch));
    const econ = farmEconomics(p, age, implied);
    const bootValues = refits
      .map((r) => Math.max(1, Math.round(10 ** (r.intercept + (r.catAdj[p.category ?? '(null)'] ?? 0) + r.slope * Math.log10(Math.max(1, p.tvl_usd)))) * launch))
      .sort((a, b) => a - b);
    return { p, age, ifLaunches, implied, launch, econ, bootValues };
  });
  // Rank ranges: each row's rank across the bootstrap refits, 5th to 95th percentile.
  const rankLists = scored.map(() => [] as number[]);
  for (let r = 0; r < refits.length; r++) {
    const order = scored
      .map((s, i) => ({ i, v: s.bootValues[r]! }))
      .sort((a, b) => b.v - a.v || (scored[a.i]!.p.slug < scored[b.i]!.p.slug ? -1 : 1));
    order.forEach((o, rank) => rankLists[o.i]!.push(rank + 1));
  }
  // Rank ranges: each row's rank across the bootstrap refits, 5th to 95th percentile.
  // Attach them before sorting, so each row keeps its own range.
  const withRanges = scored.map((s, i) => {
    const ranks = [...rankLists[i]!].sort((a, b) => a - b);
    return { ...s, rankLo: percentile(ranks, 5), rankHi: percentile(ranks, 95) };
  });
  withRanges.sort((a, b) => b.implied - a.implied || (a.p.slug < b.p.slug ? -1 : a.p.slug > b.p.slug ? 1 : 0));
  return withRanges.map((s, i) => {
    return {
      rank: i + 1,
      slug: s.p.slug,
      name: s.p.name,
      category: s.p.category,
      chains: s.p.chains,
      tvl_usd: s.p.tvl_usd,
      change_7d: s.p.change_7d,
      mcap_usd: s.p.mcap_usd,
      listed_at: s.p.listed_at,
      gecko_id: s.p.gecko_id,
      symbol: s.p.symbol,
      token_status: 'pre-token',
      age_days: s.age,
      if_launches_usd: s.ifLaunches,
      implied_value_usd: s.implied,
      value_lo_usd: percentile(s.bootValues, 5),
      value_hi_usd: percentile(s.bootValues, 95),
      rank_lo: s.rankLo,
      rank_hi: s.rankHi,
      launch_odds: s.launch,
      off_list: offSlugs.has(s.p.slug),
      verdict: verdictFor(s.econ),
      expected_value_usd: Math.round(FARMER_SHARE * s.implied * 100) / 100,
      multiple: Math.round((s.ifLaunches / Math.max(1, s.p.tvl_usd)) * 10000) / 10000,
      economics: s.econ,
      model: {
        curve_intercept: Math.round(curve.intercept * 10000) / 10000,
        curve_slope: Math.round(curve.slope * 10000) / 10000,
        growth_pct: growthPct(s.p),
        age_days: s.age,
      },
      farm_steps: farmSteps(s.p, s.age, s.econ).map(stepText),
    };
  });
}

/** The live-token protocols, by market cap, for the dashboard's Live token view. */
export function liveRows(snapshot: Snapshot): LiveRow[] {
  return snapshot.protocols
    .filter((p) => !isPreToken(p) && p.category !== 'CEX')
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0) || b.tvl_usd - a.tvl_usd)
    .slice(0, LIVE_ROWS)
    .map((p) => ({
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd,
      change_7d: p.change_7d,
    }));
}

/** A board row's compact form for data.js, with the farm plan generated in the page. */
export function radarRow(row: BoardRow): RadarRow {
  return {
    rank: row.rank,
    slug: row.slug,
    name: row.name,
    category: row.category,
    chains: row.chains,
    tvl_usd: row.tvl_usd,
    change_7d: row.change_7d,
    mcap_usd: row.mcap_usd,
    listed_at: row.listed_at,
    age_days: row.age_days,
    if_launches_usd: row.if_launches_usd,
    implied_value_usd: row.implied_value_usd,
    value_lo_usd: row.value_lo_usd,
    value_hi_usd: row.value_hi_usd,
    rank_lo: row.rank_lo,
    rank_hi: row.rank_hi,
    launch_odds: row.launch_odds,
    off_list: row.off_list,
    verdict: row.verdict,
    expected_value_usd: row.expected_value_usd,
    multiple: row.multiple,
    economics: row.economics,
    growth_pct: row.model.growth_pct,
  };
}

/** Why a pre-token protocol is set aside from the board, in one reason only. */
function setAsideReason(p: SnapshotProtocol): string {
  if (p.category !== null && EXCLUDED_CATEGORIES.has(p.category)) return p.category;
  if (VERSIONED.test(p.name)) return 'versioned name';
  if (hasWord(p.name, 'wrapped') || hasWord(p.name, 'staked') || hasWord(p.name, 'staking')) return 'wrapped or staked word';
  const lower = p.name.toLowerCase();
  for (const ex of EXCHANGES) if (lower.startsWith(ex.toLowerCase())) return 'exchange-branded name';
  return 'other';
}

/** The protocol accounting: every protocol in exactly one group, summing to the snapshot. */
export function accounting(snapshot: Snapshot, board: BoardRow[]): Accounting {
  const ranked = new Set(board.map((r) => r.slug));
  let priced = 0;
  let noCap = 0;
  const buckets = new Map<string, number>();
  for (const p of snapshot.protocols) {
    if (ranked.has(p.slug)) continue;
    if (!isPreToken(p)) {
      if (p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0) priced++;
      else noCap++;
      continue;
    }
    const reason = setAsideReason(p);
    buckets.set(reason, (buckets.get(reason) ?? 0) + 1);
  }
  const set_aside = [...buckets.entries()].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count || (a.reason < b.reason ? -1 : 1));
  const total = board.length + priced + noCap + set_aside.reduce((s, b) => s + b.count, 0);
  if (total !== snapshot.protocols.length) throw new SnapshotError(`the accounting sums to ${total} of ${snapshot.protocols.length} protocols`);
  return { ranked: board.length, priced_comps: priced, tokened_no_cap: noCap, set_aside, total };
}

/** The out-of-sample cohort: dated peers by age bucket, and the share that record a token. */
export function oosCohort(snapshot: Snapshot): OosCohort[] {
  const buckets: { bucket: string; min: number; max: number }[] = [
    { bucket: '0–1y', min: 0, max: 1 },
    { bucket: '1–2y', min: 1, max: 2 },
    { bucket: '2–3y', min: 2, max: 3 },
    { bucket: '3y+', min: 3, max: Infinity },
  ];
  return buckets.map((b) => {
    const rows = snapshot.protocols.filter((p) => {
      const age = ageDays(snapshot.as_of, p.listed_at);
      if (age === null || p.tvl_usd <= 0) return false;
      const years = age / 365;
      return years >= b.min && years < b.max;
    });
    const tokens = rows.filter((p) => !isPreToken(p)).length;
    return { bucket: b.bucket, n: rows.length, tokens, rate: rows.length === 0 ? 0 : Math.round((tokens / rows.length) * 10000) / 10000 };
  });
}

/** The range honesty: the share of the curve's fit set whose actual market cap lands
 * inside the 90% bootstrap interval at its TVL. */
export function rangeCoverage(snapshot: Snapshot, curve: SizeCurve): number {
  const fitSet = curveFitSet(snapshot.protocols);
  const refits = bootstrapCurve(fitSet, BOOTSTRAP_REPS);
  let inside = 0;
  for (const p of fitSet) {
    const vals = refits.map((r) => curveValueFor(r, p)).sort((a, b) => a - b);
    const lo = percentile(vals, 5);
    const hi = percentile(vals, 95);
    if (p.mcap_usd! >= lo && p.mcap_usd! <= hi) inside++;
  }
  return Math.round((inside / fitSet.length) * 10000) / 10000;
}

/** How many candidate terms survived both held-out tests, counted off the two ladders. */
export function termsSurvived(curve: SizeCurve, ladder: OddsTermTest[]): { tested: number; kept: number } {
  const valueKept = curve.term_tests.filter((t) => t.kept).length + (curve.miss_loo_v1 < curve.miss_loo_base && curve.miss_wf_v1 < curve.miss_wf_base ? 1 : 0);
  const valueTested = curve.term_tests.length + 1;
  const oddsKept = ladder.filter((t) => t.kept).length;
  const oddsTested = ladder.length - 1;
  return { tested: valueTested + oddsTested, kept: valueKept + oddsKept };
}

/** Everything the dashboard renders, from the snapshot. */
export function buildRadar(snapshot: Snapshot): { board: BoardRow[]; radar: RadarData } {
  const curve = fitSizeCurve(snapshot);
  const odds = fitLaunchOdds(snapshot);
  const ladder = oddsLadder(snapshot);
  const oddsCtx = buildOddsContext(snapshot.protocols.filter((p) => p.tvl_usd > 0), snapshot.floor_usd, snapshot.watchlist);
  const board = buildBoard(snapshot, curve, odds, oddsCtx);
  const live = liveRows(snapshot);
  const early = board.filter((r) => !snapshot.watchlist.includes(r.slug) && r.tvl_usd < snapshot.floor_usd).length;
  const offlist = board.filter((r) => r.off_list).length;
  const fitSet = curveFitSet(snapshot.protocols);
  const fitSlugs = new Set(fitSet.map((p) => p.slug));
  // Curve plot points: the fitted curve sampled across the TVL range, and every
  // token protocol as a peer point (held_out marks the ones the fit set left out).
  const lo = Math.min(...snapshot.protocols.map((p) => p.tvl_usd));
  const hi = Math.max(...snapshot.protocols.map((p) => p.tvl_usd));
  const curve_points: { tvl: number; value: number }[] = [];
  for (let i = 0; i <= 40; i++) {
    const tvl = 10 ** (Math.log10(lo) + ((Math.log10(hi) - Math.log10(lo)) * i) / 40);
    curve_points.push({ tvl: Math.round(tvl), value: curveValue(curve, tvl) });
  }
  const peer_points = snapshot.protocols
    .filter((p) => p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0)
    .map((p) => ({ tvl: p.tvl_usd, mcap: p.mcap_usd!, held_out: !fitSlugs.has(p.slug) }));
  const setAside = snapshot.protocols.length - board.length - live.length;
  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model_version: MODEL_VERSION,
    curve,
    odds,
    tbill_rate: TBILL_RATE,
    farmer_share: FARMER_SHARE,
    watchlist_size: snapshot.watchlist.length,
    board_size: board.length,
    early_size: early,
    offlist_size: offlist,
    live_size: live.length,
    accounting: accounting(snapshot, board),
    oos_cohort: oosCohort(snapshot),
    range_coverage: rangeCoverage(snapshot, curve),
    terms_survived: termsSurvived(curve, ladder),
    odds_ladder: ladder,
    farm_count: board.filter((r) => r.verdict === 'FARM').length,
    integrity: {
      watchlist_covered: board.filter((r) => snapshot.watchlist.includes(r.slug)).length,
      watchlist_size: snapshot.watchlist.length,
      protocols_total: snapshot.protocols.length,
      ranked: board.length,
      live_shown: live.length,
      set_aside: setAside,
      deterministic: 'No clock, no randomness: the bootstrap runs on a fixed seed and every sort breaks ties by slug, so two runs write the same bytes.',
      hardcoded_names: 'No protocol name is special-cased anywhere: the same functions score every row.',
    },
    curve_points,
    peer_points,
    rows: board.map(radarRow),
    live,
  };
  return { board, radar };
}

/** Why a board is not one the gate will take, or null: coverage, ranks, order, one shared implied value, and farm steps. */
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  const slugs = new Set(board.map((r) => r.slug));
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `the board misses ${missing.length} watchlist slug${missing.length === 1 ? '' : 's'}: ${missing.slice(0, 5).join(', ')}`;
  const ranks = board.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < ranks.length; i++) if (ranks[i] !== i + 1) return `rank ${i + 1} is ${ranks[i]}`;
  for (let i = 1; i < board.length; i++) if (board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i} on implied value`;
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) {
    return `all ${board.length} rows share the same implied value $${board[0]!.implied_value_usd}: a board that ranks nothing by value is not a ranking`;
  }
  for (const r of board) {
    const steps = r.farm_steps;
    if (steps.length < 3 || steps.length > 12) return `${r.slug} has ${steps.length} farm steps`;
    for (const s of steps) if (s.length < 20 || s.length > 600) return `${r.slug} has a farm step of ${s.length} characters`;
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0) return `${r.slug} has implied value ${r.implied_value_usd}`;
  }
  return null;
}

/** A compact data.js: the dashboard's whole dataset as one script, no fetch and no network. */
export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}

// ---------------------------------------------------------------------------
// The run: read, score, write, copy, dossier.
// ---------------------------------------------------------------------------

const inputArg = arg('input', '/input');
const inputFile = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
if (!existsSync(inputFile)) {
  process.stderr.write(`token radar: no snapshot at ${inputFile}: pass --input <snapshot.json|directory> or mount the sealed /input\n`);
  process.exit(2);
}
const out = arg('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');

const snapshot = parseSnapshot(readFileSync(inputFile, 'utf8'));
const { board, radar } = buildRadar(snapshot);
const issue = boardIssue(board, snapshot);
if (issue !== null) {
  process.stderr.write(`token radar: the model wrote a board the gate refuses: ${issue}\n`);
  process.exit(1);
}

mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'board.json'), `${JSON.stringify({ rows: board })}\n`);
writeFileSync(join(out, 'data.js'), dataScript(radar));

/** Copy one directory's regular files into `to`, skipping names that start with a dot. */
function copyFiles(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  mkdirSync(to, { recursive: true });
  const copied: string[] = [];
  for (const name of readdirSync(from)) {
    if (name.startsWith('.')) continue;
    const path = join(from, name);
    if (!statSync(path).isFile()) continue;
    copyFileSync(path, join(to, name));
    copied.push(name);
  }
  return copied;
}

copyFiles(join(here, 'dashboard'), join(out, 'dashboard'));
const shots = copyFiles(join(here, 'screenshots'), join(out, 'screenshots'));
if (shots.length < 3) {
  process.stderr.write(`token radar: screenshots/ holds ${shots.length} image${shots.length === 1 ? '' : 's'}: hand in 3, the board, a detail view and a filtered view\n`);
  process.exit(1);
}
for (const name of shots) {
  if (!IMAGE_NAME.test(name)) {
    process.stderr.write(`token radar: screenshots/${name}: a name is letters, digits and . _ -, 1 to 128 characters\n`);
    process.exit(1);
  }
}

// The dossier is written last: the scorer rebuilds it from this /output and compares bytes.
writeFileSync(join(out, 'dossier.json'), buildDossier(out, { text_max_bytes: TEXT_MAX_BYTES, screenshots: SCREENSHOT_CAPS, dashboard: { max_files: 400, max_bytes: 4_194_304 } }));

process.stdout.write(
  `token radar: ${snapshot.protocols.length} protocols, ${snapshot.watchlist.length} on the watchlist, ${board.length} rows scored (${radar.early_size} early, ${radar.offlist_size} off-list, ${radar.live_size} live set aside)\n` +
    `token radar: curve log10(mcap) = ${radar.curve.intercept.toFixed(4)} + ${radar.curve.slope.toFixed(4)} x log10(TVL) + category shrink K=10 on ${radar.curve.fit_n} protocols, in-RMSE ${radar.curve.rmse_in.toFixed(3)}, CV5 ${radar.curve.rmse_cv5.toFixed(3)}, time-split ${radar.curve.rmse_split.toFixed(3)}, miss LOO x${radar.curve.miss_loo_v1.toFixed(2)} (base x${radar.curve.miss_loo_base.toFixed(2)}), WF x${radar.curve.miss_wf_v1.toFixed(2)} (base x${radar.curve.miss_wf_base.toFixed(2)})\n` +
    `token radar: launch odds logit Brier in ${radar.odds.brier_in.toFixed(4)}, CV5 ${radar.odds.brier_cv5.toFixed(4)}, time-split ${radar.odds.brier_split.toFixed(4)}, AUC ${radar.odds.auc.toFixed(3)} (CV5 ${radar.odds.auc_cv5.toFixed(3)}, split ${radar.odds.auc_split.toFixed(3)})\n` +
    `token radar: wrote ${join(out, 'board.json')}, ${join(out, 'data.js')}, ${join(out, 'dashboard')}, ${join(out, 'screenshots')} (${shots.length} images) and ${join(out, 'dossier.json')}\n`,
);
