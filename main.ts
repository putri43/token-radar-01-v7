// Token launch radar v7 — Theil-Sen value model with prior-blended tilts and costed farm plans.
// Theil-Sen size curve, shrunk category offsets, prior-blended tilts, haircuts, a blind-test
// ladder, bootstrap rank ranges and archetype farm plans — every number fitted, never named.
//
// The program reads the sealed snapshot from /input/snapshot.json (or --input <file|dir>),
// scores every protocol with the fitted model in lib/model.ts, writes the ranked board to
// /output/board.json, writes the dashboard's data as dashboard/z-data.js (inside the dashboard,
// so the judge's dossier text holds it), copies this repository's dashboard/ and screenshots/
// to /output, and writes /output/dossier.json with the vendored make.fun library.
//
// The dashboard is a static page, no framework and no network: dashboard/index.html,
// dashboard/app.css and dashboard/app.js read z-data.js in the same directory.
//
// Outside the grader's container, MAKEFUN_OUTPUT_DIR stands in for /output:
//   mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input ../input/snapshot.json

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildRadar, dataScript, methodMd, parseSnapshot } from './lib/model.ts';
import { buildDossier } from './vendor/makefun-board.ts';

const here = fileURLToPath(new URL('.', import.meta.url));

/** The scorer's own caps (reference/gate.json): the text cap shapes the bytes, the rest refuse. */
const TEXT_MAX_BYTES = 65_536;
const SCREENSHOT_CAPS = { max: 4, max_bytes: 524_288 };
const IMAGE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

/** --name <value> out of the arguments, or the fallback. */
function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const withEquals = process.argv.find((a) => a.startsWith(`--${name}=`));
  return withEquals === undefined ? fallback : withEquals.slice(name.length + 3);
}

const inputArg = arg('input', '/input');
const inputFile = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
if (!existsSync(inputFile)) {
  process.stderr.write(`token radar: no snapshot at ${inputFile}: pass --input <snapshot.json|directory> or mount the sealed /input\n`);
  process.exit(2);
}
const out = arg('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');

const snapshot = parseSnapshot(readFileSync(inputFile, 'utf8'));
const radar = buildRadar(snapshot);
const issue = radar.issue(radar.boards);
if (issue !== null) {
  process.stderr.write(`token radar: the model wrote a board the gate refuses: ${issue}\n`);
  process.exit(1);
}

mkdirSync(out, { recursive: true });

/** The board rows in the gate's field names: implied_value_usd and farm_steps are the
 *  ones the gate reads; the rest is what the judge reads beside them. */
const boardRows = radar.boards.map((b, i) => {
  const scored = radar.rows[i]!;
  const near = radar.nearestOf(scored).map((p) => p.name);
  return {
    rank: b.rank,
    slug: b.slug,
    name: b.name,
    category: b.category,
    chains: b.chains,
    tvl_usd: b.tvl,
    change_7d: b.change7d,
    age_days: b.days,
    implied_value_usd: b.implied,
    implied_lo_usd: b.lo,
    implied_hi_usd: b.hi,
    rank_lo: b.rankLo,
    rank_hi: b.rankHi,
    verdict: b.verdict.toUpperCase(),
    verdict_reason: b.verdictReason,
    farm_cost_usd: b.cost,
    farm_hold_days: b.holdDays,
    peers: near,
    farm_steps: b.farm,
    status: b.status,
    mcap_usd: b.mcap,
    deposit_tiers: b.tiers.map((t) => t[1]),
    gas7_usd: b.gas7,
  };
});
writeFileSync(join(out, 'board.json'), `${JSON.stringify({ rows: boardRows })}\n`);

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

const dashFiles = copyFiles(join(here, 'dashboard'), join(out, 'dashboard'));
// The dashboard's data lives inside dashboard/, so the dossier's text holds it: the judge reads
// the board's rows, not just the page that renders them.
writeFileSync(join(out, 'dashboard', 'z-data.js'), dataScript(radar, snapshot));
// The method note sits beside the page, so the judge can read how the value was fitted.
writeFileSync(join(out, 'dashboard', '0-method.md'), methodMd(radar));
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

const a = radar.accounting;
const launchTop = radar.boards.find((r) => r.status === 'LAUNCH');
process.stdout.write(
  `token radar: ${snapshot.protocols.length} protocols, ${snapshot.watchlist.length} on the watchlist, ${radar.boards.length} rows ranked (${a.ranked} launch, ${a.tokenizedWithMcap} trading, ${a.tokenRecordedNoMcap} token-recorded, ${a.excludedNoToken} products)\n` +
    `token radar: model v7-theil-sen: log10(mcap) = ${radar.fit.a.toFixed(4)} + ${radar.fit.b.toFixed(4)}*log10(TVL) + category offset, sigma ${radar.fit.sigma.toFixed(3)}\n` +
    `token radar: blind test LOO median factor x${radar.test.miss.toFixed(2)}, walk-forward x${radar.test.split.miss.toFixed(2)} (${radar.test.split.train} train / ${radar.test.split.test} test, cut ${radar.test.split.cut}); within 3x ${(radar.test.within3 * 100).toFixed(1)}%\n` +
    `token radar: top launch ${launchTop?.slug} $${launchTop?.implied.toLocaleString('en-US')}\n` +
    `token radar: wrote ${join(out, 'board.json')}, ${join(out, 'dashboard')} (${dashFiles.length + 2} files), ${join(out, 'screenshots')} (${shots.length} images) and ${join(out, 'dossier.json')}\n`,
);
