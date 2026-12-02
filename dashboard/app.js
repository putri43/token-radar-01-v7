// Token Launch Radar — the dashboard. Reads window.RADAR (z-data.js) and renders the
// board, the live comps, the accounted-for slices and one protocol's detail. No network:
// the page re-runs the same fitted model the board was built with, from the same data.
(function () {
  'use strict';
  var R = window.RADAR;
  if (!R) return;
  var head = R.head;
  var rows = R.rows;
  var live = R.live;
  var comps = R.comps;
  var watch = new Set(head.watchlist);

  // Row fields, in the order dataScript writes them.
  var F = {
    rank: 0, slug: 1, name: 2, category: 3, chains: 4, tvl: 5, change7d: 6, days: 7,
    implied: 8, lo: 9, hi: 10, rankLo: 11, rankHi: 12, verdict: 13, verdictReason: 14,
    cost: 15, holdDays: 16, peerN: 17, farm: 18, status: 19, mcap: 20, tiers: 21,
    gas7: 22, haircutWhy: 23, conf: 24, grade: 25, breakEven: 26,
  };

  function $(id) { return document.getElementById(id); }
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = text;
    return n;
  }
  function usd(n) {
    if (n === null || n === undefined || !isFinite(n)) return '—';
    var a = Math.abs(n);
    if (a >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (a >= 1e6) return '$' + (n / 1e6).toFixed(a >= 1e8 ? 0 : 1) + 'M';
    if (a >= 1e3) return '$' + (n / 1e3).toFixed(a >= 1e5 ? 0 : 1) + 'K';
    return '$' + n.toFixed(0);
  }
  function num(n) {
    if (n === null || n === undefined) return '—';
    return String(Math.round(n)).replace(/\B(?=(\d{3})+$)/g, ',');
  }
  function pct(n) {
    if (n === null || n === undefined) return '—';
    return (n >= 0 ? '+' : '') + n.toFixed(1) + '%';
  }
  function tanh(v) {
    var e = Math.exp(2 * v);
    return (e - 1) / (e + 1);
  }
  function esc(s) { return String(s); }

  // ---------------------------------------------------------------- header + KPIs
  var meta = $('meta');
  meta.appendChild(el('div', null, 'Snapshot ' + head.as_of + ' · source ' + head.source));
  meta.appendChild(el('div', null, 'Floor ' + usd(head.floor_usd) + ' · ' + head.accounting.total + ' protocols · ' + head.watchlist.length + ' on the watchlist'));
  meta.appendChild(el('div', null, 'Model ' + head.model_version));

  var kpis = $('kpis');
  var farmCount = rows.filter(function (r) { return r[F.verdict] === 'Farm'; }).length;
  var marginalCount = rows.filter(function (r) { return r[F.verdict] === 'Marginal'; }).length;
  var used = head.validation[head.validation.length - 1];
  var kpiData = [
    [num(head.accounting.total), 'protocols ranked'],
    [num(head.counts.launch), 'launch candidates'],
    [num(head.counts.trading), 'already trading'],
    [num(farmCount), 'Farm verdicts'],
    [num(marginalCount), 'Marginal verdicts'],
    ['x' + used.miss.toFixed(2), 'median factor miss (blind)'],
    ['x' + used.walkForward.toFixed(2), 'walk-forward miss'],
    [num(head.accounting.watchlist), 'watchlist protocols'],
  ];
  kpiData.forEach(function (k) {
    var d = el('div', 'kpi');
    d.appendChild(el('div', 'v', k[0]));
    d.appendChild(el('div', 'l', k[1]));
    kpis.appendChild(d);
  });

  // ---------------------------------------------------------------- method + ladder
  var m = head.model;
  var catNote = (m.terms && m.terms.category)
    ? 'Each category adds a median-residual offset, clamped to one sigma and shrunk by n/(n+3). '
    : 'The category offsets were fitted but the blind-test ladder dropped them — they lost both the leave-one-out and the walk-forward tests — so no category factor applies. ';
  $('formula').textContent =
    'log10(market cap) = ' + m.intercept.toFixed(4) + ' + ' + m.slope.toFixed(4) + ' × log10(TVL), ' +
    'fitted by Theil-Sen over one point per traded ticker (TVL summed, market cap counted once). ' +
    catNote +
    'Three small tilts — growth, tenure, breadth — are blended with priors by precision. ' +
    'A candidate sharing a name with a traded protocol takes a 0.4 haircut; one above the floor ' +
    'but off the watchlist takes 0.55.';
  var ladder = $('ladder');
  var lh = el('tr');
  ['Rung', 'Blind miss (LOO)', 'Walk-forward', 'Within 3x', 'Verdict'].forEach(function (h) {
    lh.appendChild(el('th', null, h));
  });
  ladder.appendChild(lh);
  head.validation.forEach(function (v) {
    var tr = el('tr');
    tr.appendChild(el('td', null, v.name));
    tr.appendChild(el('td', 'num', 'x' + v.miss.toFixed(2)));
    tr.appendChild(el('td', 'num', 'x' + v.walkForward.toFixed(2)));
    tr.appendChild(el('td', 'num', (v.within3 * 100).toFixed(1) + '%'));
    tr.appendChild(el('td', null, v.verdict));
    ladder.appendChild(tr);
  });
  $('limits').textContent =
    'The model is a cross-section of one date, not a forecast: it cannot see points programmes, team reputation, or whether a launch happens at all. ' +
    'The median factor miss is the honest spread — most candidates land within a few times of the model, and some do not. Read the band and the rank range before the headline number.';

  // ---------------------------------------------------------------- scatter chart
  (function scatter() {
    var svg = $('scatter');
    var W = 720, H = 420, pad = 48;
    var xs = comps.map(function (c) { return c[5]; });
    var ys = comps.map(function (c) { return c[6]; });
    var x0 = Math.min.apply(null, xs) - 0.2, x1 = Math.max.apply(null, xs) + 0.2;
    var y0 = Math.min.apply(null, ys) - 0.2, y1 = Math.max.apply(null, ys) + 0.2;
    function X(v) { return pad + ((v - x0) / (x1 - x0)) * (W - 2 * pad); }
    function Y(v) { return H - pad - ((v - y0) / (y1 - y0)) * (H - 2 * pad); }
    function svgEl(tag, attrs) {
      var n = document.createElementNS('http://www.w3.org/2000/svg', tag);
      Object.keys(attrs).forEach(function (k) { n.setAttribute(k, attrs[k]); });
      return n;
    }
    // Grid + axes.
    for (var g = Math.ceil(x0); g <= x1; g++) {
      svg.appendChild(svgEl('line', { x1: X(g), y1: pad, x2: X(g), y2: H - pad, class: 'grid' }));
      var tx = svgEl('text', { x: X(g), y: H - pad + 18, 'text-anchor': 'middle' });
      tx.textContent = '10^' + g;
      svg.appendChild(tx);
    }
    for (var h = Math.ceil(y0); h <= y1; h++) {
      svg.appendChild(svgEl('line', { x1: pad, y1: Y(h), x2: W - pad, y2: Y(h), class: 'grid' }));
      var ty = svgEl('text', { x: pad - 8, y: Y(h) + 4, 'text-anchor': 'end' });
      ty.textContent = '10^' + h;
      svg.appendChild(ty);
    }
    var xl = svgEl('text', { x: W / 2, y: H - 8, 'text-anchor': 'middle' });
    xl.textContent = 'log10(TVL)';
    svg.appendChild(xl);
    var yl = svgEl('text', { x: 14, y: H / 2, 'text-anchor': 'middle', transform: 'rotate(-90 14 ' + H / 2 + ')' });
    yl.textContent = 'log10(market cap)';
    svg.appendChild(yl);
    // Fitted curve (no category offsets).
    var pts = [];
    for (var xv = x0; xv <= x1; xv += 0.1) {
      pts.push(X(xv).toFixed(1) + ',' + Y(m.intercept + m.slope * xv).toFixed(1));
    }
    svg.appendChild(svgEl('polyline', { points: pts.join(' '), class: 'line' }));
    // Dots.
    comps.forEach(function (c) {
      svg.appendChild(svgEl('circle', { cx: X(c[5]).toFixed(1), cy: Y(c[6]).toFixed(1), r: 3.5, class: 'dot' }));
    });
  })();

  // ---------------------------------------------------------------- board
  var sortKey = 'rank';
  var sortDir = 1;
  var tbody = $('tbody');
  var detail = $('detail');

  function filtered() {
    var q = $('q').value.trim().toLowerCase();
    var st = $('fStatus').value;
    var cat = $('fCat').value;
    var ver = $('fVerdict').value;
    var wOnly = $('fWatch').checked;
    return rows.filter(function (r) {
      if (q && r[F.name].toLowerCase().indexOf(q) < 0 && r[F.slug].toLowerCase().indexOf(q) < 0) return false;
      if (st && r[F.status] !== st) return false;
      if (cat && (r[F.category] || 'Other') !== cat) return false;
      if (ver && r[F.verdict] !== ver) return false;
      if (wOnly && !watch.has(r[F.slug])) return false;
      return true;
    });
  }
  function sortVal(r, k) {
    switch (k) {
      case 'rank': return r[F.rank];
      case 'name': return r[F.name].toLowerCase();
      case 'category': return (r[F.category] || 'Other').toLowerCase();
      case 'tvl': return r[F.tvl];
      case 'change7d': return r[F.change7d] === null ? -Infinity : r[F.change7d];
      case 'days': return r[F.days] === null ? -1 : r[F.days];
      case 'implied': return r[F.implied];
      case 'range': return r[F.hi] - r[F.lo];
      case 'verdict': return r[F.verdict];
      case 'status': return r[F.status];
      default: return r[F.rank];
    }
  }
  function renderBoard() {
    var list = filtered();
    list.sort(function (a, b) {
      var va = sortVal(a, sortKey), vb = sortVal(b, sortKey);
      if (va < vb) return -1 * sortDir;
      if (va > vb) return 1 * sortDir;
      return a[F.rank] - b[F.rank];
    });
    $('count').textContent = num(list.length) + ' of ' + num(rows.length) + ' protocols shown. Click a row for its detail, farm plan and value breakdown.';
    tbody.innerHTML = '';
    list.forEach(function (r) {
      var tr = document.createElement('tr');
      tr.appendChild(el('td', 'num', String(r[F.rank])));
      var nameTd = el('td');
      nameTd.appendChild(el('b', null, r[F.name]));
      if (watch.has(r[F.slug])) nameTd.appendChild(el('span', 'watch', ' ★'));
      nameTd.appendChild(el('div', 'hint', r[F.slug]));
      tr.appendChild(nameTd);
      tr.appendChild(el('td', null, r[F.category] || 'Other'));
      tr.appendChild(el('td', 'num', usd(r[F.tvl])));
      tr.appendChild(el('td', 'num', pct(r[F.change7d])));
      tr.appendChild(el('td', 'num', r[F.days] === null ? '—' : r[F.days] + 'd'));
      tr.appendChild(el('td', 'num', usd(r[F.implied])));
      tr.appendChild(el('td', 'num', usd(r[F.lo]) + '–' + usd(r[F.hi])));
      var vTd = el('td');
      vTd.appendChild(el('span', 'badge ' + r[F.verdict], r[F.verdict]));
      tr.appendChild(vTd);
      var sTd = el('td');
      sTd.appendChild(el('span', 'badge ' + r[F.status], r[F.status]));
      tr.appendChild(sTd);
      tr.addEventListener('click', function () { showDetail(r); });
      tbody.appendChild(tr);
    });
  }
  document.querySelectorAll('#board th').forEach(function (th) {
    th.addEventListener('click', function () {
      var k = th.getAttribute('data-k');
      if (sortKey === k) sortDir = -sortDir;
      else { sortKey = k; sortDir = 1; }
      renderBoard();
    });
  });
  ['q', 'fStatus', 'fCat', 'fVerdict', 'fWatch'].forEach(function (id) {
    $(id).addEventListener('input', renderBoard);
    $(id).addEventListener('change', renderBoard);
  });
  // Category options.
  var cats = {};
  rows.forEach(function (r) { cats[r[F.category] || 'Other'] = true; });
  Object.keys(cats).sort().forEach(function (c) {
    var o = document.createElement('option');
    o.value = c;
    o.textContent = c;
    $('fCat').appendChild(o);
  });

  // ---------------------------------------------------------------- tabs
  function tab(which) {
    $('tabBoard').classList.toggle('on', which === 'board');
    $('tabLive').classList.toggle('on', which === 'live');
    $('tabAccounted').classList.toggle('on', which === 'accounted');
    $('tabBoard').setAttribute('aria-selected', String(which === 'board'));
    $('tabLive').setAttribute('aria-selected', String(which === 'live'));
    $('tabAccounted').setAttribute('aria-selected', String(which === 'accounted'));
    $('boardPane').hidden = which !== 'board';
    $('livePane').hidden = which !== 'live';
    $('accountedPane').hidden = which !== 'accounted';
  }
  $('tabBoard').addEventListener('click', function () { tab('board'); });
  $('tabLive').addEventListener('click', function () { tab('live'); });
  $('tabAccounted').addEventListener('click', function () { tab('accounted'); });

  // ---------------------------------------------------------------- live comps
  var liveBody = $('liveBody');
  live.forEach(function (c) {
    var tr = el('tr');
    tr.appendChild(el('td', null, c[0]));
    tr.appendChild(el('td', 'num', usd(c[1])));
    tr.appendChild(el('td', 'num', usd(c[2])));
    tr.appendChild(el('td', 'num', c[3].toFixed(2) + 'x'));
    tr.appendChild(el('td', null, c[4] || 'Other'));
    tr.appendChild(el('td', 'num', c[5] || '—'));
    liveBody.appendChild(tr);
  });

  // ---------------------------------------------------------------- accounted for
  var a = head.accounting;
  $('accountedText').textContent =
    'Every protocol on the snapshot is accounted for: ' + num(a.total) + ' in all. ' +
    num(a.ranked) + ' are launch candidates, ' + num(a.tokenizedWithMcap) + ' already trade, ' +
    num(a.tokenRecordedNoMcap) + ' have a token recorded but no market cap, and ' +
    num(a.excludedNoToken) + ' are products of a token that trades.';
  var accRows = [
    ['Launch candidates', a.ranked, 'Valued by the fitted model, with a farm plan each.'],
    ['Already trading', a.tokenizedWithMcap, 'Ranked at their recorded market cap. Their values are the market\u2019s own, not a model\u2019s — and they are the comps that fit the curve.'],
    ['Token recorded, no market cap', a.tokenRecordedNoMcap, 'Valued by the fitted model, flagged as an estimate, never a launch price.'],
    ['Products of a traded token', a.excludedNoToken, 'Wrapped, staked, bridged or exchange products: not a launch of their own.'],
    ['Watchlist', a.watchlist, 'All ' + a.watchlist + ' watchlist protocols are on the board. ' + a.watchlistBelowFloor + ' of them sit below the ' + usd(head.floor_usd) + ' floor.'],
  ];
  var accBody = $('accountedBody');
  accRows.forEach(function (r) {
    var tr = el('tr');
    tr.appendChild(el('td', null, r[0]));
    tr.appendChild(el('td', 'num', num(r[1])));
    tr.appendChild(el('td', null, r[2]));
    accBody.appendChild(tr);
  });

  // ---------------------------------------------------------------- detail
  function showDetail(r, scroll) {
    detail.hidden = false;
    detail.innerHTML = '';
    var t = head.model.tilt;
    var logTvl = Math.log10(Math.max(1, r[F.tvl]));
    var curve = Math.pow(10, m.intercept + m.slope * logTvl);
    // The category offset is fitted, but the blind-test ladder dropped it: it only
    // applies when the model's terms say so.
    var catActive = !!(m.terms && m.terms.category);
    var catOff = catActive ? (m.offsets[r[F.category] || 'Other'] || 0) : 0;
    var catMult = Math.pow(10, catOff);
    var gVal = r[F.change7d] === null ? null : tanh(r[F.change7d] / 20);
    var growth = gVal === null ? 1 : Math.pow(10, t.g.post * (gVal - t.g.mean));
    var sVal = r[F.days] === null ? null : 1 - Math.exp(-r[F.days] / 365);
    var tenure = sVal === null ? 1 : Math.pow(10, t.s.post * (sVal - t.s.mean));
    var nChains = r[F.chains] ? r[F.chains].split(',').length : 1;
    var breadth = Math.pow(10, t.c.post * (Math.log2(Math.max(1, nChains)) - t.c.mean));
    var fitted = curve * catMult * growth * tenure * breadth;
    var haircut = fitted > 0 ? r[F.implied] / fitted : 1;

    var h = el('h2', null, r[F.name]);
    detail.appendChild(h);
    detail.appendChild(el('p', 'hint', r[F.slug] + ' · ' + (r[F.category] || 'Other') + ' · ' + r[F.chains] + ' · TVL ' + usd(r[F.tvl]) + (r[F.days] !== null ? ' · tracked ' + r[F.days] + ' days' : '') + (watch.has(r[F.slug]) ? ' · on the watchlist' : '')));
    var badges = el('p');
    badges.appendChild(el('span', 'badge ' + r[F.status], r[F.status]));
    badges.appendChild(document.createTextNode(' '));
    badges.appendChild(el('span', 'badge ' + r[F.verdict], r[F.verdict]));
    badges.appendChild(document.createTextNode(' '));
    badges.appendChild(el('span', 'badge', 'Confidence ' + r[F.grade] + ' (' + r[F.conf] + '/100)'));
    detail.appendChild(badges);

    var kv = el('div', 'kv');
    var kvData = [
      ['Implied value', usd(r[F.implied])],
      ['Range (P25–P75)', usd(r[F.lo]) + ' – ' + usd(r[F.hi])],
      ['Rank', '#' + r[F.rank] + ' (range #' + r[F.rankLo] + '–#' + r[F.rankHi] + ')'],
      ['Multiple of TVL', (r[F.implied] / r[F.tvl]).toFixed(2) + 'x'],
      ['Farm cost', r[F.cost] > 0 ? usd(r[F.cost]) : '—'],
      ['Break-even launch value', r[F.breakEven] > 0 ? usd(r[F.breakEven]) : '—'],
    ];
    kvData.forEach(function (k) {
      var d = el('div');
      d.appendChild(el('div', 'k', k[0]));
      d.appendChild(el('div', 'v', k[1]));
      kv.appendChild(d);
    });
    detail.appendChild(kv);

    detail.appendChild(el('h3', null, 'How the value is built'));
    var bd = el('ul');
    var bdRows = [
      'Curve value (TVL only): ' + usd(curve) + ' — 10^(' + m.intercept.toFixed(4) + ' + ' + m.slope.toFixed(4) + ' × log10(TVL)).',
      'Category factor: x' + catMult.toFixed(2) + ' (' + (r[F.category] || 'Other') + ', ' + r[F.peerN] + ' peers' + (catActive ? '' : '; the blind-test ladder dropped the category offsets, so the factor is 1.00') + ').',
      'Growth factor: x' + growth.toFixed(2) + (gVal === null ? ' (no 7-day change on record).' : ' (7-day change ' + pct(r[F.change7d]) + ').'),
      'Tenure factor: x' + tenure.toFixed(2) + (sVal === null ? ' (no listing date on record).' : ' (' + r[F.days] + ' days tracked).'),
      'Breadth factor: x' + breadth.toFixed(2) + ' (' + nChains + ' chain' + (nChains > 1 ? 's' : '') + ').',
      'Haircut: x' + haircut.toFixed(2) + ' — ' + r[F.haircutWhy] + '.',
      'Implied value: ' + usd(r[F.implied]) + ' — the fitted value times the haircut, rounded.',
    ];
    bdRows.forEach(function (s) { bd.appendChild(el('li', null, s)); });
    detail.appendChild(bd);
    detail.appendChild(el('p', 'hint', 'The band is the middle half (P25–P75) of the leave-one-out errors; the rank range is the 5th–95th percentile over 200 seeded bootstrap refits.'));

    // Nearest peers by TVL.
    var near = comps.map(function (c) {
      return { name: c[0], mult: c[3], tvl: c[2], mcap: c[1], d: Math.abs(c[5] - logTvl) };
    }).sort(function (x, y) { return x.d - y.d; }).slice(0, 5);
    detail.appendChild(el('h3', null, 'Nearest traded peers by TVL'));
    var nt = el('table');
    var nh = el('tr');
    ['Peer', 'Market cap', 'TVL', 'Multiple'].forEach(function (h) { nh.appendChild(el('th', null, h)); });
    nt.appendChild(nh);
    near.forEach(function (p) {
      var tr = el('tr');
      tr.appendChild(el('td', null, p.name));
      tr.appendChild(el('td', 'num', usd(p.mcap)));
      tr.appendChild(el('td', 'num', usd(p.tvl)));
      tr.appendChild(el('td', 'num', p.mult.toFixed(2) + 'x'));
      nt.appendChild(tr);
    });
    detail.appendChild(nt);

    detail.appendChild(el('h3', null, 'Farm plan — ' + r[F.verdict]));
    detail.appendChild(el('p', null, r[F.verdictReason]));
    var ol = el('ol');
    r[F.farm].forEach(function (s) { ol.appendChild(el('li', null, s)); });
    detail.appendChild(ol);
    if (r[F.tiers] && r[F.tiers].length) {
      detail.appendChild(el('h3', null, 'Modelled drop by deposit size (7% of launch value, shared across TVL)'));
      var tt = el('table');
      var th = el('tr');
      ['Deposit', 'Modelled drop'].forEach(function (h) { th.appendChild(el('th', null, h)); });
      tt.appendChild(th);
      r[F.tiers].forEach(function (tier) {
        var tr = el('tr');
        tr.appendChild(el('td', 'num', usd(tier[0])));
        tr.appendChild(el('td', 'num', usd(tier[1])));
        tt.appendChild(tr);
      });
      detail.appendChild(tt);
    }
    if (scroll !== false) detail.scrollIntoView({ behavior: 'auto', block: 'start' });
  }

  // Deep links: #p=<slug> opens one protocol's detail, #verdict=<Farm|Marginal|Skip>
  // filters the board. The screenshots use both. A deep link to a protocol leads with its
  // detail: the headless screenshot reads the page at scroll 0, and a scroll on load does
  // not paint there, so the detail goes first instead of being scrolled to.
  function deepLink() {
    var hash = window.location.hash || '';
    var m = hash.match(/verdict=(Farm|Marginal|Skip)/);
    if (m) {
      $('fVerdict').value = m[1];
      renderBoard();
    }
    var p = hash.match(/p=([a-z0-9-]+)/);
    if (p) {
      var row = null;
      rows.forEach(function (r) { if (r[F.slug] === p[1]) row = r; });
      if (row) {
        var main = document.querySelector('main');
        var boardPane = $('boardPane');
        main.insertBefore(detail, boardPane);
        showDetail(row, false);
      }
    }
  }

  renderBoard();
  deepLink();
})();
