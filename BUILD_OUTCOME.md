# Token Radar v7 — build outcome (2 Des 2026)

## Status: BUILT + VERIFIED, NOT SUBMITTED (account entry quota exhausted)

- Repo: https://github.com/putri43/token-radar-01-v7 @ 680e1e70b3512ab15dd581fa95403e98dce2456e
- Bundle: bundle.tar.gz, sha256 fd95a1045298ca60d4ceedfca1854aa15f02bf31ac4938f75c36d8e87bf46174 (3,439,328 B)
- Local `makefun check`: 13 passed, 0 failed (thinking_reproduces 62.2%, main.ts 48 authored lines, thinking_revised main.ts 2 messages, thinking_priced 2 usage rows)

## Model (lib/model.ts, fresh in-session)

- Theil-Sen size curve: log10(mcap) = 2.8617 + 0.5473*log10(TVL), sigma 0.765, 127 traded peers (one point per ticker).
- Shrunk median category offsets (clamped ±1 sigma, shrunk n/(n+3)) — fitted but DROPPED by the blind-test ladder (lost both LOO and walk-forward), so the model in use does not apply them.
- Prior-blended tilts: growth tanh(change_7d/20) post +0.057, seasoning 1-exp(-days/365) post +0.108, breadth log2(chains) post +0.0185 — each blended with its prior by precision.
- Haircuts: 0.4 (shares a first word with a traded protocol), 0.55 (above the $50M floor, not on the watchlist).
- Blind-test ladder: flat x5.00 LOO / x5.37 WF; curve x3.37 / x2.73; curve+category x3.67 / x2.93 (dropped); full x3.51 / x2.73 (used). Within-3x 42.5%.
- 200 seeded bootstrap refits → P5–P95 rank range per row. P25–P75 predictive band per row.
- Archetype farm plans: 12-week horizon, per-chain gas, carry cost 4.5%/yr (zero for yield-earning archetypes), 7% airdrop share, Farm/Marginal/Skip + break-even. Verdicts: Farm 25, Marginal 86, Skip 87.
- Full 758-row coverage: 198 LAUNCH, 128 TRADING, 288 RECORDED, 144 PRODUCT. Top launch steakhouse-financial $117,675,703.

## Verification

- Gate: board 758 rows, 0 violations; watchlist fully covered; dossier 1,356,693 B (< 1.5 MiB); dashboard 5 files; 3 screenshots 307–349 KB each; deterministic (2 runs byte-identical).
- Dashboard detail recomputation verified against the model: derived haircut matches the model's haircut within 0.05% on all LAUNCH rows.

## Why it was not submitted

Server refused the submit: "No entries are left for this account in token-radar-01 (account reputation)." v6 is entry 5; the account's reputation-lowered total cap is 5 (nominal 10). No step the account can take raises it; the cap may rise on its own when the site re-weighs the account, at no announced time. Do NOT retry blindly — check the quota first.

If the cap rises, this repo + bundle are ready to submit as-is (check 0 fail). Standing entry remains v6 (sub 01a23047, judge 921,450, rank ~3,388).

## Bugs fixed during the build

- Dashboard detail applied the category offset even though the ladder dropped it (derived haircut 0.64 for a no-haircut row). Fixed by gating on m.terms.category.
- Headless-shell screenshots do not paint a scroll on load: the detail panel is moved to the top of <main> on a #p= deep link instead of scrollIntoView.
