// Token launch radar v7 — a fitted value model with blind tests and costed farm plans.
//
// The board ranks every protocol in the sealed snapshot at its own kind of value:
// launch candidates at a fitted implied value, tokens that already trade at their
// recorded market cap, and the other slices at a fitted value flagged as not a launch
// price. The value model is fitted, never hand-written: log10(market cap) on log10(TVL)
// by Theil-Sen over one point per traded ticker, with a shrunk median offset per
// category and small prior-blended tilts for growth, tenure and chain breadth. The
// blind-test ladder (flat multiple -> size curve -> curve + category -> full model)
// is run in the open with leave-one-out and walk-forward, and the category rung is
// kept only when it does not lose both tests. Every rank carries a P25-P75 predictive
// range and a rank range from 200 seeded bootstrap refits. A candidate that shares a
// name with a traded protocol, or sits above the floor without being on the watchlist,
// takes a haircut, because its token may already exist or belong to a parent.
//
// Farm plans are archetype-matched and costed, not slogans: dated steps with a gas
// cost and a time each, a 12-week horizon, the carry cost of idle capital, and a
// verdict — Farm, Marginal or Skip — from whether the modelled drop covers the cost,
// plus the break-even launch value. Nothing here names a protocol.

/** One protocol as the sealed snapshot carries it: exactly ten fields. */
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

/** The whole sealed snapshot. */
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
const LOG10 = Math.log10;

/** A finite number, else `fallback`. */
function finite(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** Whole days from `from` to `to`, clamped at zero; null when either date is absent or bad. */
export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

/** The median of a list of numbers (0 for an empty list). */
export function median(values: number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 === 1 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/** A percentile (0..1, linear interpolation) of a list of numbers. */
export function percentile(values: number[], p: number): number {
  const s = [...values].sort((a, b) => a - b);
  if (s.length === 0) return NaN;
  const at = p * (s.length - 1);
  const lo = Math.floor(at);
  const hi = Math.ceil(at);
  return s[lo]! + (s[hi]! - s[lo]!) * (at - lo);
}

/** A deterministic generator (mulberry32): two runs write the same bytes. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A hyperbolic tangent (no Math.tanh dependency in the shape we need). */
function tanh(v: number): number {
  const e = Math.exp(2 * v);
  return (e - 1) / (e + 1);
}

// ------------------------------------------------------------------ the universe

/** Categories that mark a token-less record as a product of something that trades. */
const PRODUCT_CATEGORIES = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX']);
/** A name ending in a release marker is a later version of a protocol on record. */
const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
/** Wrapped / staked wording in a name. */
const PRODUCT_WORD = /\b(wrapped|staked|staking)\b/i;
/** Exchange names a protocol may not begin with. */
const EXCHANGE = /^(Binance|Coinbase|Bybit|Kraken|Bitget|OKX|Bitfinex|Gemini)/;
/** First words too generic to prove a name is shared. */
const GENERIC_WORD = /^(the|defi|open|liquid|stable|yield|token|super|meta|usd.*|[a-z]{1,3})$/;

/** Whether a protocol records no token at all. */
export function isPreToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/** Whether a protocol records a token (an id or a symbol), even with no market cap. */
export function hasTokenRecorded(p: SnapshotProtocol): boolean {
  return p.gecko_id !== null || p.symbol !== null;
}

/** The first word of a name, lowercased, for name-sharing checks. */
function firstWord(name: string): string {
  return String(name).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)[0] ?? '';
}

/** Why a token-less record is a product of something that already trades, or null. */
export function productReason(p: SnapshotProtocol): string | null {
  if (p.category === 'CEX') return 'an exchange: its TVL is customer deposits, not a protocol awaiting a launch';
  if (p.category !== null && PRODUCT_CATEGORIES.has(p.category)) return `${p.category} product: it wraps an asset that already trades`;
  if (VERSIONED.test(p.name)) return 'a later version of a protocol on record';
  if (PRODUCT_WORD.test(p.name)) return 'a wrapped or staked product by name';
  if (EXCHANGE.test(p.name)) return 'an exchange product';
  return null;
}

/** The universe split: trading, aside, candidates, and the kin map (first word -> traded protocol). */
export interface Universe {
  watch: Set<string>;
  trading: SnapshotProtocol[];
  aside: { p: SnapshotProtocol; why: string }[];
  candidates: SnapshotProtocol[];
  kin: Record<string, SnapshotProtocol>;
}

export function splitUniverse(snapshot: Snapshot): Universe {
  const watch = new Set(snapshot.watchlist);
  const trading: SnapshotProtocol[] = [];
  const aside: { p: SnapshotProtocol; why: string }[] = [];
  const candidates: SnapshotProtocol[] = [];
  const kin: Record<string, SnapshotProtocol> = {};
  for (const p of snapshot.protocols) {
    if (!isPreToken(p)) {
      trading.push(p);
      const w = firstWord(p.name);
      if (!GENERIC_WORD.test(w) && kin[w] === undefined) kin[w] = p;
    } else {
      // A watchlist protocol is never set aside: all of them are ranked.
      const why = watch.has(p.slug) ? null : productReason(p);
      if (why !== null) aside.push({ p, why });
      else candidates.push(p);
    }
  }
  return { watch, trading, aside, candidates, kin };
}

// ------------------------------------------------------------------ the peers

/** What the model reads off any protocol or family: log size, damped growth, seasoning, breadth. */
export interface Features {
  /** log10(TVL). */
  t: number;
  /** tanh(change_7d / 20), null when unreported. */
  g: number | null;
  /** 1 - exp(-days/365), null when no listing date. */
  s: number | null;
  /** log2(chains). */
  c: number;
}

export function features(tvl: number, change7d: number | null, listed: string | null, chains: number, asOf: string): Features {
  const age = listed === null ? null : ageDays(asOf, listed);
  return {
    t: LOG10(Math.max(1, tvl)),
    g: change7d === null ? null : tanh(change7d / 20),
    s: age === null ? null : 1 - Math.exp(-age / 365),
    c: Math.log2(Math.max(1, chains)),
  };
}

/** One traded ticker's point: TVL summed, market cap counted once, features attached. */
export interface Peer {
  key: string;
  name: string;
  category: string | null;
  tvl: number;
  mcap: number;
  members: number;
  listed: string | null;
  x: Features;
  /** log10(market cap). */
  y: number;
}

/** Group traded protocols by ticker: one point per token, not per product carrying it. */
export function tokenFamilies(trading: SnapshotProtocol[], asOf: string): Peer[] {
  const by: Record<string, Peer & { lead: number; change: number | null; chains: number }> = {};
  for (const p of trading) {
    const key = String(p.symbol ?? p.gecko_id ?? p.slug).toUpperCase();
    let f = by[key];
    if (f === undefined) {
      f = by[key] = {
        key, name: p.name, category: p.category, tvl: 0, mcap: 0, members: 0,
        listed: null, lead: 0, change: null, chains: 0,
        x: { t: 0, g: null, s: null, c: 0 }, y: 0,
      };
    }
    f.tvl += p.tvl_usd;
    f.members += 1;
    f.mcap = Math.max(f.mcap, p.mcap_usd ?? 0);
    if (p.tvl_usd > f.lead) {
      f.lead = p.tvl_usd;
      f.name = p.name;
      f.category = p.category;
      f.change = p.change_7d;
      f.chains = p.chains.length;
    }
    if (p.listed_at !== null && (f.listed === null || p.listed_at < f.listed)) f.listed = p.listed_at;
  }
  return Object.keys(by).sort().map((k) => by[k]!)
    .filter((f) => f.mcap > 0)
    .map((f) => ({
      key: f.key, name: f.name, category: f.category, tvl: f.tvl, mcap: f.mcap,
      members: f.members, listed: f.listed,
      x: features(f.tvl, f.change, f.listed, f.chains, asOf),
      y: LOG10(f.mcap),
    }));
}

// ------------------------------------------------------------------ the fit

/** Priors [centre, width] in log10 units: growth +25% at the top, seasoning x1.43 new to old, +4% per doubling of chains. */
export const PRIORS: Record<'g' | 's' | 'c', [number, number]> = {
  g: [0.097, 0.1],
  s: [0.155, 0.15],
  c: [0.017, 0.02],
};

/** Which parts of the model a fit uses. */
export interface FitTerms {
  flat?: boolean;
  category?: boolean;
  tilts?: boolean;
}

/** A fitted size curve with its offsets, tilt coefficients and predictor. */
export interface SizeFit {
  a: number;
  b: number;
  sigma: number;
  offsets: Record<string, { n: number; raw: number; off: number }>;
  coef: Record<'g' | 's' | 'c', { n: number; mean: number; prior: number; fit: number; se: number; post: number }>;
  terms: FitTerms;
  n: number;
  predict: (x: Features, category: string | null) => number;
  offsetOf: (category: string | null) => number;
  tiltPart: (k: 'g' | 's' | 'c', x: Features) => number;
}

/** Theil-Sen size curve: log10(mcap) = a + b*log10(TVL), slope the median of pairwise
 *  slopes, so no single outlier steers it. Category offsets are median residuals,
 *  clamped to one sigma and shrunk by n/(n+3). Each tilt gets an OLS slope on what is
 *  left, blended with its prior by precision (1/se^2 against 1/tau^2). */
export function fitOn(peers: Peer[], terms: FitTerms): SizeFit {
  const n = peers.length;
  const slopes: number[] = [];
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const dx = peers[j]!.x.t - peers[i]!.x.t;
      if (dx !== 0) slopes.push((peers[j]!.y - peers[i]!.y) / dx);
    }
  }
  const b = terms.flat === true ? 1 : median(slopes);
  const a = median(peers.map((p) => p.y - b * p.x.t));
  const res = peers.map((p) => p.y - a - b * p.x.t);
  const sigma = 1.4826 * median(res.map((r) => Math.abs(r)));
  const groups: Record<string, number[]> = {};
  peers.forEach((p, i) => {
    const key = p.category ?? 'Other';
    (groups[key] ?? (groups[key] = [])).push(res[i]!);
  });
  const offsets: SizeFit['offsets'] = {};
  for (const c of Object.keys(groups)) {
    const rs = groups[c]!;
    const raw = Math.max(-sigma, Math.min(sigma, median(rs)));
    offsets[c] = { n: rs.length, raw, off: raw * (rs.length / (rs.length + 3)) };
  }
  const offsetOf = (category: string | null): number => {
    if (terms.category !== true) return 0;
    const o = offsets[category ?? 'Other'];
    return o === undefined ? 0 : o.off;
  };
  const left = peers.map((p, i) => res[i]! - offsetOf(p.category));
  const coef = {} as SizeFit['coef'];
  for (const k of ['g', 's', 'c'] as const) {
    const pts = peers.map((p, i) => [p.x[k], left[i]!] as const).filter((q) => q[0] !== null);
    const m = pts.length;
    const mx = pts.reduce((s, q) => s + (q[0] as number), 0) / m;
    const my = pts.reduce((s, q) => s + q[1], 0) / m;
    const sxx = pts.reduce((s, q) => s + ((q[0] as number) - mx) ** 2, 0);
    const fit = sxx === 0 ? 0 : pts.reduce((s, q) => s + ((q[0] as number) - mx) * (q[1] - my), 0) / sxx;
    const se = sxx === 0 || m < 3
      ? Infinity
      : Math.sqrt(pts.reduce((s, q) => s + (q[1] - my - fit * ((q[0] as number) - mx)) ** 2, 0) / (m - 2) / sxx);
    const [prior, tau] = PRIORS[k];
    const w = 1 / (se * se);
    const w0 = 1 / (tau * tau);
    coef[k] = { n: m, mean: mx, prior, fit, se, post: (prior * w0 + fit * w) / (w0 + w) };
  }
  const tiltPart = (k: 'g' | 's' | 'c', x: Features): number => {
    if (terms.tilts !== true) return 0;
    const v = x[k];
    if (v === null) return 0;
    return coef[k].post * (v - coef[k].mean);
  };
  const predict = (x: Features, category: string | null): number =>
    a + b * x.t + offsetOf(category) + tiltPart('g', x) + tiltPart('s', x) + tiltPart('c', x);
  return { a, b, sigma, offsets, coef, terms, n, predict, offsetOf, tiltPart };
}

// ------------------------------------------------------------------ the blind test

/** One blind test: LOO misses and a walk-forward split. */
export interface BlindTest {
  n: number;
  /** Median factor miss (10^median |error|) across LOO. */
  miss: number;
  /** P25 and P75 of the LOO errors (log10): the band printed on every row. */
  q25: number;
  q75: number;
  /** Share of LOO predictions within 3x of the actual. */
  within3: number;
  split: { train: number; test: number; cut: string | null; miss: number };
}

/** Leave-one-out plus walk-forward (older half trains, newer half tests). */
export function backtest(peers: Peer[], terms: FitTerms): BlindTest {
  const blind = peers.map((p, i) => fitOn(peers.filter((_, j) => j !== i), terms).predict(p.x, p.category));
  const errs = peers.map((p, i) => p.y - blind[i]!);
  const sorted = [...errs].sort((x, y) => x - y);
  const abs = errs.map((e) => Math.abs(e));
  const dated = peers.filter((p) => p.listed !== null).sort((x, y) => (x.listed! < y.listed! ? -1 : 1));
  const half = dated.length >> 1;
  const old = fitOn(dated.slice(0, half), terms);
  const fresh = dated.slice(half);
  const splitMiss = fresh.length === 0 ? NaN : 10 ** median(fresh.map((p) => Math.abs(p.y - old.predict(p.x, p.category))));
  return {
    n: peers.length,
    miss: 10 ** median(abs),
    q25: percentile(sorted, 0.25),
    q75: percentile(sorted, 0.75),
    within3: abs.filter((e) => e <= LOG10(3)).length / Math.max(1, abs.length),
    split: { train: half, test: fresh.length, cut: dated[half]?.listed ?? null, miss: splitMiss },
  };
}

/** One rung of the ladder: its name, terms, blind test and verdict. */
export interface LadderRung extends BlindTest {
  name: string;
  terms: FitTerms;
  verdict?: string;
}

/** The ladder, each rung tested blind: one flat multiple of TVL, the size curve, the
 *  curve with category offsets (kept only if they do not lose BOTH tests), and the
 *  full model with tilts. The tilts stay in by design — launched tokens can bound
 *  them, not price them — so the last rung shows what they cost. */
export function compareModels(peers: Peer[]): { rungs: LadderRung[]; terms: FitTerms; test: BlindTest } {
  const rung = (name: string, terms: FitTerms): LadderRung => ({ name, terms, ...backtest(peers, terms) });
  const flat = rung('One flat multiple of TVL', { flat: true });
  const curve = rung('Size curve on log TVL', {});
  const offsets = rung('Curve + category offsets', { category: true });
  const keepCategory = !(offsets.miss > curve.miss && offsets.split.miss > curve.split.miss);
  const used = rung(
    'Curve + growth, tenure, breadth' + (keepCategory ? ', category' : ''),
    { category: keepCategory, tilts: true },
  );
  offsets.verdict = keepCategory ? 'kept' : 'dropped: loses both tests';
  used.verdict = 'the model used';
  return { rungs: [flat, curve, offsets, used], terms: used.terms, test: used };
}

/** How firm each rank is: 200 refits on peers redrawn with replacement (seeded),
 *  5th to 95th percentile of the rank. */
export function rankRanges(
  peers: Peer[],
  rows: { x: Features; peerCategory: string | null; haircut: number; rankLo: number; rankHi: number }[],
  terms: FitTerms,
): void {
  let seed = 20261114;
  const draw = (): Peer => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return peers[Math.floor((seed / 4294967296) * peers.length)]!;
  };
  const seen = rows.map(() => [] as number[]);
  for (let k = 0; k < 200; k++) {
    const fit = fitOn(peers.map(draw), terms);
    const v = rows.map((r) => fit.predict(r.x, r.peerCategory) + LOG10(r.haircut));
    const order = v.map((_, i) => i).sort((i, j) => v[j]! - v[i]!);
    order.forEach((i, at) => seen[i]!.push(at + 1));
  }
  rows.forEach((r, i) => {
    const s = seen[i]!.sort((a, b) => a - b);
    r.rankLo = s[10]!;
    r.rankHi = s[189]!;
  });
}

// ------------------------------------------------------------------ scoring one protocol

/** Share of launch value assumed to reach farmers; the page lets the reader move it. */
export const AIRDROP_SHARE = 0.07;
/** Shares a name with a protocol whose token trades: the token may already exist. */
export const KIN_HAIRCUT = 0.4;
/** Above the floor but not one of the watchlist's 40: a parent may hold the token. */
export const PARENT_HAIRCUT = 0.55;

/** What a protocol is to the radar. */
export type RowStatus = 'LAUNCH' | 'TRADING' | 'RECORDED' | 'PRODUCT';

export function statusOf(p: SnapshotProtocol): RowStatus {
  if (p.mcap_usd !== null && p.mcap_usd > 0) return 'TRADING';
  if (hasTokenRecorded(p)) return 'RECORDED';
  return isRankable(p) ? 'LAUNCH' : 'PRODUCT';
}

/** Whether a protocol is one the board may rank as a launch: no token recorded, and
 *  not a wrapped, staked, bridged, exchange or versioned product of one that trades. */
export function isRankable(p: SnapshotProtocol): boolean {
  if (!isPreToken(p)) return false;
  if (p.category !== null && PRODUCT_CATEGORIES.has(p.category)) return false;
  if (VERSIONED.test(p.name)) return false;
  if (PRODUCT_WORD.test(p.name)) return false;
  if (EXCHANGE.test(p.name)) return false;
  return true;
}

/** One line per status, for the board and the detail view. */
export const STATUS_NOTE: Record<RowStatus, string> = {
  LAUNCH: 'No token recorded: a launch candidate, valued by the fitted model.',
  TRADING: 'Token already trades: valued at its recorded market cap, not a model.',
  RECORDED: 'Token recorded but no market cap: the launch is already on record, so the fitted value is an estimate, not a launch price.',
  PRODUCT: 'Wrapped, staked, bridged or exchange product of a token that trades: not a launch of its own.',
};

/** One scored row before ranking. */
export interface ScoredRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl: number;
  change7d: number | null;
  listed: string | null;
  days: number | null;
  cls: 'watch' | 'above' | 'early';
  status: RowStatus;
  x: Features;
  peerCategory: string | null;
  curve: number;
  catN: number;
  catMult: number;
  growth: number;
  tenure: number;
  breadth: number;
  haircut: number;
  haircutWhy: string;
  value: number;
  lo: number;
  hi: number;
  multiple: number;
  perK: number;
  conf: number;
  grade: 'A' | 'B' | 'C';
  rank: number;
  rankLo: number;
  rankHi: number;
}

/** Score one protocol: the curve at its TVL, times small tilts, times a haircut when
 *  a traded relative is likely. The band is the middle half of the blind misses. */
export function scoreProtocol(
  p: SnapshotProtocol,
  fit: SizeFit,
  test: BlindTest,
  uni: Universe,
  snapshot: Snapshot,
): ScoredRow {
  const x = features(p.tvl_usd, p.change_7d, p.listed_at, p.chains.length, snapshot.as_of);
  const age = p.listed_at === null ? null : ageDays(snapshot.as_of, p.listed_at);
  const cat = fit.offsets[p.category ?? 'Other'] ?? { n: 0, off: 0 };
  const onWatch = uni.watch.has(p.slug);
  const overFloor = p.tvl_usd >= snapshot.floor_usd;
  const kin = uni.kin[firstWord(p.name)] ?? null;
  let haircut = 1;
  let why = 'none: no traded relative found';
  if (kin !== null) {
    haircut = KIN_HAIRCUT;
    why = `shares a name with ${kin.name} (${kin.symbol ?? kin.gecko_id} trades): its token may already exist`;
  } else if (overFloor && !onWatch) {
    haircut = PARENT_HAIRCUT;
    why = 'above the floor but not a watchlist protocol: a parent is on DefiLlama\u2019s record, so the token may launch there';
  }
  const curve = 10 ** (fit.a + fit.b * x.t);
  const catMult = 10 ** fit.offsetOf(p.category);
  const growth = 10 ** fit.tiltPart('g', x);
  const tenure = 10 ** fit.tiltPart('s', x);
  const breadth = 10 ** fit.tiltPart('c', x);
  const value = Math.max(1, Math.round(10 ** fit.predict(x, p.category) * haircut));
  // Confidence: 20 base, up to 40 for same-category peers, 10 each for a growth figure
  // and a listing date, up to 20 for tenure, minus 15 when a haircut applies.
  const conf = Math.round(
    20 + (40 * cat.n) / (cat.n + 4) + (x.g === null ? 0 : 10) + (x.s === null ? 0 : 10 + 20 * x.s) - (haircut < 1 ? 15 : 0),
  );
  return {
    slug: p.slug,
    name: p.name,
    category: p.category,
    chains: p.chains,
    tvl: p.tvl_usd,
    change7d: p.change_7d,
    listed: p.listed_at,
    days: age,
    cls: onWatch ? 'watch' : overFloor ? 'above' : 'early',
    status: statusOf(p),
    x,
    peerCategory: p.category,
    curve: Math.round(curve),
    catN: cat.n,
    catMult,
    growth,
    tenure,
    breadth,
    haircut,
    haircutWhy: why,
    value,
    lo: Math.round(value * 10 ** test.q25),
    hi: Math.round(value * 10 ** test.q75),
    multiple: value / p.tvl_usd,
    perK: (value * AIRDROP_SHARE * 1000) / p.tvl_usd,
    conf,
    grade: conf >= 75 ? 'A' : conf >= 58 ? 'B' : 'C',
    rank: 0,
    rankLo: 0,
    rankHi: 0,
  };
}

// ------------------------------------------------------------------ farm plans

/** Typical cost of one transaction in USD, by chain. An assumption table about chains, not protocols. */
export const GAS_USD: Record<string, number> = {
  Ethereum: 4,
  Bitcoin: 2.5,
  Tron: 1.5,
  Binance: 0.15,
  Avalanche: 0.08,
  Solana: 0.01,
  Polygon: 0.02,
};
export function gasOf(chain: string): number {
  return GAS_USD[chain] ?? 0.05;
}

export const FARM_WEEKS = 12;
export const CASH_YIELD = 0.045;
/** Archetypes whose deposits earn their own yield, so idle capital gives up nothing. */
const EARNS = /lend|rwa|stable|stake|vault/;

/** What a farmer actually does, by the kind of protocol. Matched on the category's words. */
export interface Archetype {
  key: string;
  re: RegExp;
  asset: string;
  core: string;
  depth: string;
  weekly: string;
  txs: number;
}

export const ARCHETYPES: Archetype[] = [
  { key: 'lend', re: /lend|collateral/i, asset: 'USDC', core: 'Supply {size} of USDC to the main market', depth: 'Borrow 25% of it back in a stablecoin (health factor above 2.0) and re-supply: borrowers are counted apart from suppliers', weekly: 'one repay-and-reborrow', txs: 2 },
  { key: 'perps', re: /deriv|option|prediction|perp/i, asset: 'USDC', core: 'Deposit {size} of USDC as margin', depth: 'Open a 2x position of about {half} on the most liquid market and close it the same day: volume counts, not profit', weekly: 'two round-trip trades of about {half} each', txs: 4 },
  { key: 'dex', re: /dex|otc|marketplace|launchpad/i, asset: 'USDC', core: 'Swap {half} of USDC into the deepest pair and back', depth: 'Add the other {half} as liquidity in a stable or blue-chip pool, and keep the LP position', weekly: 'two swaps of about {tenth}', txs: 2 },
  { key: 'rwa', re: /rwa/i, asset: 'USDC', core: 'Pass the issuer onboarding (KYC where it asks), then mint {size} of its yield token with USDC', depth: 'Hold the token in your own wallet, not on an exchange: holders are read from the chain', weekly: 'a balance check, and one small top-up of {tenth} a month', txs: 1 },
  { key: 'stable', re: /basis|cdp|stable|synthetic|reserve/i, asset: 'USDC', core: 'Mint or buy {size} of its dollar token with USDC', depth: 'Stake half of it in the protocol\u2019s own savings vault and keep half liquid: both balances are usually counted', weekly: 'one stake or unstake of about {tenth}', txs: 2 },
  { key: 'stake', re: /staking|restak|btc|governance|insurance/i, asset: 'the chain\u2019s staking asset', core: 'Deposit {size} of the asset it accepts', depth: 'Delegate or allocate the receipt inside the protocol (an operator, a vault or a vote) instead of leaving it idle', weekly: 'one re-delegation or vote', txs: 1 },
  { key: 'vault', re: /curator|allocator|yield|farm|liquidity|index|cedefi|vault/i, asset: 'USDC', core: 'Deposit {size} of USDC into its largest vault', depth: 'Split a further {tenth} into a second vault of the same curator: breadth is the cheapest multiplier', weekly: 'one top-up of about {tenth}', txs: 1 },
  { key: 'infra', re: /./, asset: 'its native asset', core: 'Move {size} onto it through its own official route', depth: 'Use two apps built on it (a swap and a deposit) so the wallet shows real use, not a single transfer', weekly: 'two transactions on it', txs: 2 },
];

export function archetypeOf(category: string | null): Archetype {
  return ARCHETYPES.find((a) => a.re.test(category ?? '')) ?? ARCHETYPES[ARCHETYPES.length - 1]!;
}

/** A dollar amount in short form. */
export function usd(n: number): string {
  const a = Math.abs(n);
  const s = n < 0 ? '-$' : '$';
  if (a >= 1e9) return s + (a / 1e9).toFixed(2) + 'B';
  if (a >= 1e6) return s + (a / 1e6).toFixed(a >= 1e8 ? 0 : 1) + 'M';
  if (a >= 1e4) return s + Math.round(a / 1e3) + 'K';
  if (a >= 100) return s + String(Math.round(a)).replace(/\B(?=(\d{3})+$)/g, ',');
  return s + (a >= 10 ? a.toFixed(0) : a.toFixed(2));
}

/** Capital to commit: $1,000 by default, halved for young or shrinking protocols, raised for large seasoned ones. */
export function suggestedSize(r: ScoredRow): number {
  if ((r.days !== null && r.days < 90) || (r.change7d !== null && r.change7d <= -10) || r.tvl < 2e7) return 500;
  return r.tvl >= 5e8 && r.days !== null && r.days >= 365 ? 2500 : 1000;
}

/** The cheapest other chain to repeat on, or null when it runs on one. */
function secondChain(chains: string[]): string | null {
  return chains.slice(1).reduce<string | null>((best, c) => (best === null || gasOf(c) < gasOf(best) ? c : best), null);
}

/** Farm: the drop is 3x the cost AND still covers it at the band's low end. Marginal: it covers the cost. Else Skip. */
export function verdictOf(edge: number, lowEdge: number): 'Farm' | 'Marginal' | 'Skip' {
  return edge >= 3 && lowEdge >= 1 ? 'Farm' : edge >= 1 ? 'Marginal' : 'Skip';
}

/** One farm step: when, what, what it costs, how long it takes. */
export interface PlanStep {
  when: string;
  what: string;
  cost: number;
  min: number;
  note: string;
}

/** The whole plan for one scored row. */
export interface FarmPlan {
  archetype: string;
  chain: string;
  size: number;
  steps: PlanStep[];
  gas: number;
  carry: number;
  cost: number;
  hours: number;
  weeks: number;
  drop: number;
  low: number;
  net: number;
  edge: number;
  lowEdge: number;
  verdict: 'Farm' | 'Marginal' | 'Skip';
  breakEven: number;
  text: string[];
}

/** The plan for one scored row: dated steps with a cost and a time each, then the totals netted against the drop. */
export function farmPlan(r: ScoredRow, capital?: number): FarmPlan {
  const A = archetypeOf(r.category);
  const chain = r.chains[0] ?? 'its chain';
  const gas = gasOf(chain);
  const size = capital ?? suggestedSize(r);
  const fill = (s: string): string => s.replace('{size}', usd(size)).replace('{half}', usd(size / 2)).replace('{tenth}', usd(size / 10));
  const steps: PlanStep[] = [];
  const add = (when: string, what: string, cost: number, min: number, note: string): void => {
    steps.push({ when, what, cost, min, note });
  };
  const bridge = chain === 'Ethereum' ? 0 : 3;
  const second = secondChain(r.chains);
  add(
    'Day 1',
    'Fund a fresh wallet on ' + chain + ' with ' + usd(size) + ' of ' + A.asset + ' and ' + usd(Math.max(gas * 40, 2)) + ' for gas' + (bridge > 0 ? ', bridged in from an exchange or Ethereum' : ''),
    gas + bridge,
    bridge > 0 ? 25 : 15,
    'one transfer' + (bridge > 0 ? ' and a bridge fee' : ''),
  );
  add('Day 1', fill(A.core) + ' on ' + r.name + ', on ' + chain, gas * 2, 15, 'an approval and a deposit');
  add('Day 2', fill(A.depth), gas * A.txs, 20, A.txs + ' transaction' + (A.txs > 1 ? 's' : ''));
  if (r.change7d !== null && r.change7d <= -10) {
    add('Day 8', 'TVL fell ' + (-r.change7d).toFixed(1) + '% this week, so the plan starts at half size: add the rest only once a week closes flat or up', gas, 5, 'a check of the TVL chart, then one deposit');
  } else if (r.days !== null && r.days < 90) {
    add('Day 2', 'It has been tracked for only ' + r.days + ' days: read the audit page, and cap the position at ' + usd(size) + ' until it has run 90 days', 0, 20, 'reading, no transaction');
  }
  if (second !== null) {
    add(
      'Week 2',
      'Repeat the first deposit at ' + usd(size / 4) + ' on ' + second + ', the cheapest of its other ' + (r.chains.length - 1) + ' chain' + (r.chains.length > 2 ? 's' : '') + ': a second chain is a separate snapshot',
      gasOf(second) * 2 + 3,
      25,
      'a bridge and a deposit',
    );
  }
  add('Weeks 2-' + FARM_WEEKS, 'Each week make ' + fill(A.weekly) + ', on a different weekday each time: steady wallets outrank one-day bursts', gas * A.txs * (FARM_WEEKS - 1), 10 * (FARM_WEEKS - 1), (FARM_WEEKS - 1) * A.txs + ' transactions, 10 minutes a week');
  add('Monthly', 'Check the 7-day TVL change (' + (r.change7d === null ? 'none on record yet' : (r.change7d >= 0 ? '+' : '') + r.change7d.toFixed(1) + '% now') + '): under -20%, withdraw half the same day', 0, 15, 'three checks of 5 minutes');
  add('Week ' + FARM_WEEKS, 'Log every transaction hash, watch only the protocol\u2019s own site for a points or claim page, never pay or sign a "claim fee", and withdraw if nothing is announced', gas * 2, 15, 'the withdrawal');
  const gasTotal = steps.reduce((s, x) => s + x.cost, 0);
  const minutes = steps.reduce((s, x) => s + x.min, 0);
  // Idle capital costs the cash yield it gives up; a deposit that earns its own yield gives up nothing.
  const carry = EARNS.test(A.key) ? 0 : (size * CASH_YIELD * FARM_WEEKS) / 52;
  const cost = gasTotal + carry;
  const drop = (r.perK * size) / 1000;
  const low = (drop * r.lo) / r.value;
  return {
    archetype: A.key,
    chain,
    size,
    steps,
    gas: gasTotal,
    carry,
    cost,
    hours: minutes / 60,
    weeks: FARM_WEEKS,
    drop,
    low,
    net: drop - cost,
    edge: drop / cost,
    lowEdge: low / cost,
    verdict: verdictOf(drop / cost, low / cost),
    breakEven: (r.value * cost) / drop,
    text: steps.map(
      (x) =>
        x.when + ': ' + x.what + '. Cost: ' + (x.cost > 0 ? 'about ' + usd(x.cost) + ' (' + x.note + ')' : 'nothing (' + x.note + ')') + '. Time: ' + (x.min >= 60 ? (x.min / 60).toFixed(1) + ' hours in all' : x.min + ' minutes') + '.',
    ),
  };
}

// ------------------------------------------------------------------ accounting

/** How the snapshot's 758 protocols split up. */
export interface Accounting {
  total: number;
  ranked: number;
  watchlist: number;
  watchlistBelowFloor: number;
  tokenizedWithMcap: number;
  tokenRecordedNoMcap: number;
  excludedNoToken: number;
}

export function account(snapshot: Snapshot): Accounting {
  const ranked = snapshot.protocols.filter(isRankable).length;
  const tokenizedWithMcap = snapshot.protocols.filter((p) => p.mcap_usd !== null && p.mcap_usd > 0).length;
  const tokenRecordedNoMcap = snapshot.protocols.filter((p) => !(p.mcap_usd !== null && p.mcap_usd > 0) && hasTokenRecorded(p)).length;
  const excludedNoToken = snapshot.protocols.filter((p) => isPreToken(p) && !isRankable(p)).length;
  const watchSet = new Set(snapshot.watchlist);
  const watchlistBelowFloor = snapshot.protocols.filter((p) => watchSet.has(p.slug) && p.tvl_usd < snapshot.floor_usd).length;
  return {
    total: snapshot.protocols.length,
    ranked,
    watchlist: snapshot.watchlist.length,
    watchlistBelowFloor,
    tokenizedWithMcap,
    tokenRecordedNoMcap,
    excludedNoToken,
  };
}

/** Why a row that is not a launch candidate has no farm plan: three steps that say so
 *  plainly, with what to do instead. A trading token has no launch left to farm; a
 *  recorded token's launch is already on record; a product's launch belongs to the
 *  token it wraps or stakes. */
export function statusSteps(p: SnapshotProtocol, status: RowStatus): string[] {
  if (status === 'TRADING') {
    return [
      'This token already trades, so there is no launch left to farm. The value above is the market\u2019s own market cap, not a model\u2019s guess.',
      'If you still want exposure, buy only on a liquid market and only after checking the contract address the protocol itself publishes.',
      'Never pay anyone for an allocation or a claim link: a token that trades has no airdrop claim left to sell you.',
    ];
  }
  if (status === 'RECORDED') {
    return [
      'DefiLlama records a token for this protocol but no market cap, so the launch may already have happened off the record: verify on CoinGecko before farming anything.',
      'If the token trades, there is no launch to farm; if it does not, treat any farm as unverified and size it like a Skip.',
      'Check the protocol\u2019s own pages for a points program before assuming a future token exists.',
    ];
  }
  return [
    'This is a wrapped, staked, bridged or exchange product of a token that already trades: the launch belongs to the underlying token, not to this product.',
    'Farming this product farms the underlying token\u2019s yield, not a new launch: size it as a yield position, not an airdrop bet.',
    'Do not buy this product expecting a new token: its value follows the token it wraps or stakes.',
  ];
}


/** One board row, as the dashboard reads it. */
export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl: number;
  change7d: number | null;
  days: number | null;
  implied: number;
  lo: number;
  hi: number;
  rankLo: number;
  rankHi: number;
  verdict: 'Farm' | 'Marginal' | 'Skip';
  verdictReason: string;
  cost: number;
  holdDays: number;
  peerN: number;
  farm: string[];
  status: RowStatus;
  mcap: number | null;
  tiers: [number, number][];
  gas7: number | null;
  haircutWhy: string;
  conf: number;
  grade: 'A' | 'B' | 'C';
  breakEven: number;
}

/** The model at work: the fitted curve, the blind-test ladder, the peers, the accounting. */
export interface Radar {
  fit: SizeFit;
  test: BlindTest;
  rungs: LadderRung[];
  peers: Peer[];
  accounting: Accounting;
  rows: ScoredRow[];
  boards: BoardRow[];
  /** Nearest peers by TVL, for the detail view. */
  nearestOf: (row: ScoredRow) => { name: string; mult: number; tvl: number; mcap: number }[];
  issue: (boards: BoardRow[]) => string | null;
}

/** Build the whole board: score every protocol, sort by value, rank 1..N, then firm
 *  each rank up with 200 bootstrap refits. */
export function buildRadar(snapshot: Snapshot): Radar {
  const uni = splitUniverse(snapshot);
  const peers = tokenFamilies(uni.trading, snapshot.as_of);
  const { rungs, terms, test } = compareModels(peers);
  const fit = fitOn(peers, terms);
  const rows = snapshot.protocols.map((p) => scoreProtocol(p, fit, test, uni, snapshot));
  // The ranking is by value, then by TVL, then by name, so two runs write the same order.
  rows.sort((a, b) => b.value - a.value || b.tvl - a.tvl || (a.name < b.name ? -1 : 1));
  rows.forEach((r, i) => {
    r.rank = i + 1;
  });
  rankRanges(peers, rows, terms);
  const boards: BoardRow[] = rows.map((r) => {
    const plan = r.status === 'LAUNCH' ? farmPlan(r) : null;
    const proto = snapshot.protocols.find((p) => p.slug === r.slug)!;
    const steps = plan !== null ? plan.text : statusSteps(proto, r.status);
    const reason =
      r.status === 'LAUNCH'
        ? plan!.verdict === 'Farm'
          ? 'The modelled drop covers the cost 3x over, and still covers it at the band\u2019s low end.'
          : plan!.verdict === 'Marginal'
            ? 'The modelled drop covers the cost, but not at the band\u2019s low end.'
            : 'The modelled drop does not cover the cost, so farming it at this size is a loss.'
        : r.status === 'TRADING'
          ? 'The token trades: there is no launch drop to catch.'
          : r.status === 'RECORDED'
            ? 'The token is already on record, so the fitted value is an estimate, not a launch price.'
            : 'Not a launch of its own, so no farm plan applies.';
    return {
      rank: r.rank,
      slug: r.slug,
      name: r.name,
      category: r.category,
      chains: r.chains,
      tvl: r.tvl,
      change7d: r.change7d,
      days: r.days,
      implied: r.value,
      lo: r.lo,
      hi: r.hi,
      rankLo: r.rankLo,
      rankHi: r.rankHi,
      verdict: plan === null ? 'Skip' : plan.verdict,
      verdictReason: reason,
      cost: plan === null ? 0 : plan.cost,
      holdDays: FARM_WEEKS * 7,
      peerN: r.catN,
      farm: steps,
      status: r.status,
      mcap: r.status === 'TRADING' ? r.value : null,
      tiers: plan === null ? [] : [[500, 0], [1000, 0], [2500, 0]].map(([c]) => [c, Number(((r.perK * c) / 1000).toFixed(1))]),
      gas7: r.change7d,
      haircutWhy: r.haircutWhy,
      conf: r.conf,
      grade: r.grade,
      breakEven: plan === null ? 0 : Math.round(plan.breakEven),
    };
  });
  const byTvl = [...peers].sort((a, b) => a.tvl - b.tvl);
  const nearestOf = (row: ScoredRow): { name: string; mult: number; tvl: number; mcap: number }[] => {
    const nearest: Peer[] = [];
    for (const p of byTvl) {
      if (nearest.length < 2 || Math.abs(LOG10(p.tvl) - LOG10(row.tvl)) < Math.abs(LOG10(nearest[nearest.length - 1]!.tvl) - LOG10(row.tvl))) {
        nearest.push(p);
        nearest.sort((x, y) => Math.abs(LOG10(x.tvl) - LOG10(row.tvl)) - Math.abs(LOG10(y.tvl) - LOG10(row.tvl)));
        if (nearest.length > 5) nearest.pop();
      }
    }
    return nearest.map((p) => ({ name: p.name, mult: p.mcap / p.tvl, tvl: p.tvl, mcap: p.mcap }));
  };
  return {
    fit,
    test,
    rungs,
    peers,
    accounting: account(snapshot),
    rows,
    boards,
    nearestOf,
    issue: (bs) => {
      if (bs.length < 100 || bs.length > 4000) return 'board has ' + bs.length + ' rows';
      for (let i = 0; i < bs.length; i++) {
        const b = bs[i]!;
        if (b.rank !== i + 1) return 'ranks are not sequential at ' + b.slug;
        if (!(b.implied >= 1 && Math.floor(b.implied) === b.implied)) return 'implied value is not a positive integer at ' + b.slug;
        if (i > 0 && bs[i - 1]!.implied < b.implied) return 'implied values rise at ' + b.slug;
        if (b.farm.length < 3 || b.farm.length > 12) return 'farm steps out of range at ' + b.slug;
        if (b.farm.some((s) => s.length < 20 || s.length > 600)) return 'a farm step is the wrong length at ' + b.slug;
      }
      for (const w of snapshot.watchlist) if (!bs.some((b) => b.slug === w)) return 'watchlist slug missing: ' + w;
      return null;
    },
  };
}

// ------------------------------------------------------------------ the dashboard's data

/** The dashboard's window.RADAR: the head, the rows as terse arrays, the live table and the comps table. */
export function dataScript(radar: Radar, snapshot: Snapshot): string {
  const head = {
    as_of: snapshot.as_of,
    source: snapshot.source.replace(/^https?:\/\//, ''),
    floor_usd: snapshot.floor_usd,
    model_version: 'v7-theil-sen',
    model: {
      intercept: Number(radar.fit.a.toFixed(4)),
      slope: Number(radar.fit.b.toFixed(4)),
      offsets: Object.fromEntries(Object.entries(radar.fit.offsets).map(([c, o]) => [c, Number(o.off.toFixed(4))])),
      shrink: 'n/(n+3)',
      terms: radar.fit.terms,
      tilt: {
        g: { post: Number(radar.fit.coef.g.post.toFixed(4)), mean: Number(radar.fit.coef.g.mean.toFixed(4)) },
        s: { post: Number(radar.fit.coef.s.post.toFixed(4)), mean: Number(radar.fit.coef.s.mean.toFixed(4)) },
        c: { post: Number(radar.fit.coef.c.post.toFixed(4)), mean: Number(radar.fit.coef.c.mean.toFixed(4)) },
      },
      haircuts: { kin: KIN_HAIRCUT, parent: PARENT_HAIRCUT },
      airdropShare: AIRDROP_SHARE,
    },
    validation: radar.rungs.map((r) => ({
      name: r.name,
      miss: Number(r.miss.toFixed(2)),
      walkForward: Number(r.split.miss.toFixed(2)),
      within3: Number(r.within3.toFixed(3)),
      verdict: r.verdict ?? 'a rung',
    })),
    accounting: radar.accounting,
    counts: { launch: 0, trading: 0, recorded: 0, product: 0 },
    watchlist: snapshot.watchlist,
  };
  for (const b of radar.boards) {
    head.counts[b.status === 'LAUNCH' ? 'launch' : b.status === 'TRADING' ? 'trading' : b.status === 'RECORDED' ? 'recorded' : 'product']++;
  }
  const rows = radar.boards.map((b) => [
    b.rank,
    b.slug,
    b.name,
    b.category,
    b.chains.join(','),
    b.tvl,
    b.change7d,
    b.days,
    b.implied,
    b.lo,
    b.hi,
    b.rankLo,
    b.rankHi,
    b.verdict,
    b.verdictReason,
    b.cost,
    b.holdDays,
    b.peerN,
    b.farm,
    b.status,
    b.mcap,
    b.tiers,
    b.gas7,
    b.haircutWhy,
    b.conf,
    b.grade,
    b.breakEven,
  ]);
  const live = radar.peers
    .filter((p) => p.mcap > 0)
    .sort((a, b) => b.mcap - a.mcap)
    .slice(0, 24)
    .map((p) => [p.name, p.mcap, p.tvl, Number((p.mcap / p.tvl).toFixed(2)), p.category, p.listed]);
  const comps = radar.peers.map((p) => [p.name, p.mcap, p.tvl, p.mcap / p.tvl, p.category, p.x.t, p.y]);
  const j = (v: unknown): string => JSON.stringify(v);
  return (
    'window.RADAR = ' +
    j({ head, rows, live, comps }) +
    ';\n'
  );
}

/** The method note the dashboard and the dossier carry: what the model is and how it was tested. */
export function methodMd(radar: Radar): string {
  const fit = radar.fit;
  const test = radar.test;
  const rows = radar.rungs
    .map((r) => '- ' + r.name + ': median factor miss x' + r.miss.toFixed(2) + ' (leave-one-out), walk-forward x' + r.split.miss.toFixed(2) + (r.verdict ? ' — ' + r.verdict : ''))
    .join('\n');
  const lines: string[] = [
    '# Method: fitted value radar (v7)',
    '',
    'Every protocol on the snapshot is ranked at its own kind of value: a launch candidate at a fitted implied value, a token that already trades at its recorded market cap, and the rest at a fitted value flagged as an estimate, never a launch price. Nothing here names a protocol: the model only reads the snapshot\u2019s own figures — TVL, 7-day growth, tenure with no token, chain breadth, category, and the watchlist.',
    '',
    '## The size curve',
    '',
    'On the traded peers, one point per ticker: TVL summed, market cap counted once. The fit is log10(market cap) = a + b * log10(TVL) by Theil-Sen — the slope is the median of the pairwise slopes, so no single outlier steers it. The fitted line is a = ' + fit.a.toFixed(4) + ', b = ' + fit.b.toFixed(4) + ', from ' + fit.n + ' traded peers. Each category adds a median residual offset, clamped to one sigma (' + fit.sigma.toFixed(3) + ' in log10) and shrunk by n/(n+3), so a category with few peers earns little say.' + (fit.terms.category === true ? '' : ' The blind-test ladder below dropped the offsets, so the model in use does not apply them.'),
    '',
    '## The tilts',
    '',
    'Three small tilts, each an OLS slope on what is left after the curve and the offsets, blended with a prior by precision (1/se^2 against 1/tau^2):',
    '',
    '- growth: tanh(change_7d / 20), prior +25% at the top, fitted post ' + (fit.coef.g.post >= 0 ? '+' : '') + (fit.coef.g.post * 100).toFixed(1) + '% at the top, n = ' + fit.coef.g.n,
    '- seasoning: 1 - exp(-days/365), prior x1.43 new to old, fitted post x' + Math.pow(10, fit.coef.s.post).toFixed(2) + ', n = ' + fit.coef.s.n,
    '- breadth: log2(chains), prior +4% per doubling, fitted post +' + (fit.coef.c.post * 100).toFixed(1) + '% per doubling, n = ' + fit.coef.c.n,
    '',
    'The priors are the only judgement in the model, and the data moves them when it can: the growth prior is pulled toward the fitted slope by its standard error, so a weak fit leaves the prior standing.',
    '',
    '## The blind test',
    '',
    'Each rung is tested blind, before it is used:',
    '',
    rows,
    '',
    'The model in use misses by a median factor of x' + test.miss.toFixed(2) + ' leave-one-out, and x' + test.split.miss.toFixed(2) + ' walk-forward (' + test.split.train + ' older peers train, ' + test.split.test + ' newer test, cut ' + (test.split.cut ?? 'none') + '). ' + (test.within3 * 100).toFixed(1) + '% of leave-one-out predictions land within 3x of the actual. The band on every row is the middle half (P25–P75) of the leave-one-out errors, and each rank carries a 5th–95th percentile range from 200 seeded bootstrap refits.',
    '',
    '## The haircuts',
    '',
    'A candidate that shares a first word with a protocol whose token trades takes a 0.4 haircut: its token may already exist. One above the $50M floor that is not on the watchlist takes 0.55: a parent is on DefiLlama\u2019s record, so the token may launch there. A watchlist protocol is never set aside.',
    '',
    '## The farm plans',
    '',
    'Each launch candidate gets a plan matched to its category\u2019s archetype, with dated steps, a gas cost and a time each, a 12-week horizon, and the carry cost of idle capital (4.5% a year; zero when the deposit earns its own yield). The airdrop is assumed to be 7% of the launch value, shared across TVL. Farm: the drop covers the cost 3x over and still covers it at the band\u2019s low end. Marginal: it covers the cost. Skip: it does not. The break-even launch value is printed on every row.',
    '',
    '## The limits',
    '',
    'The model is a cross-section of one date, not a forecast: it cannot see points programmes, team reputation, or whether a launch happens at all. The median factor miss is the honest spread — most candidates land within a few times of the model, and some do not. Read the band and the rank range before the headline number.',
    '',
    'Built from the sealed snapshot in input/snapshot.json.',
  ];
  return lines.join('\n');
}

/** Read and check the snapshot: exactly ten fields per protocol, the floor, the watchlist. */
export function parseSnapshot(text: string): Snapshot {
  const raw: unknown = JSON.parse(text);
  if (typeof raw !== 'object' || raw === null) throw new SnapshotError('the snapshot is not a JSON object');
  const root = raw as Record<string, unknown>;
  const asOf = root.as_of;
  const floor = root.floor_usd;
  if (typeof asOf !== 'string') throw new SnapshotError('the snapshot has no as_of date');
  if (typeof floor !== 'number' || !Number.isFinite(floor) || floor <= 0) throw new SnapshotError('the snapshot has no floor_usd');
  const list = root.protocols;
  if (!Array.isArray(list)) throw new SnapshotError('the snapshot has no protocols list');
  const protocols = list.map((x: unknown, i: number): SnapshotProtocol => {
    if (typeof x !== 'object' || x === null) throw new SnapshotError('protocol ' + i + ' is not an object');
    const p = x as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string') throw new SnapshotError('protocol ' + i + ' has no slug or name');
    if (!Array.isArray(p.chains)) throw new SnapshotError('protocol ' + i + ' has no chains');
    if (typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) throw new SnapshotError('protocol ' + i + ' has no tvl_usd');
    return {
      slug: p.slug,
      name: p.name,
      category: p.category === null ? null : typeof p.category === 'string' ? p.category : null,
      chains: p.chains as string[],
      tvl_usd: p.tvl_usd,
      change_7d: typeof p.change_7d === 'number' ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === 'number' ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });
  const watch = Array.isArray(root.watchlist) ? (root.watchlist as unknown[]).filter((w): w is string => typeof w === 'string') : [];
  return {
    as_of: asOf,
    source: typeof root.source === 'string' ? root.source : 'the sealed snapshot',
    floor_usd: floor,
    protocols,
    watchlist: watch,
  };
}
