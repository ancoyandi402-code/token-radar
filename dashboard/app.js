// Token Radar's plain dashboard. It reads window.RADAR (written beside dashboard/ by main.ts) and
// renders the ranked board, a filterable table, a per-protocol detail view with the fitted size
// curve, the launch odds and the protocol's farm plan. No network: every byte it shows is in data.js.
(function () {
  'use strict';

  var DATA = window.RADAR;
  if (!DATA) return;
  var app = document.getElementById('board');
  var state = { q: '', category: 'all', tab: 'pre-token', sort: 'implied', dir: -1, selected: null };

  var usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
  function fmtUsd(n) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    if (Math.abs(n) >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (Math.abs(n) >= 1e6) return '$' + (n / 1e6).toFixed(1) + 'M';
    if (Math.abs(n) >= 1e3) return '$' + Math.round(n / 1e3) + 'K';
    return usd.format(n);
  }
  function fmtPct(n) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    return (n > 0 ? '+' : '') + n.toFixed(2) + '%';
  }
  function fmtAge(days) {
    if (days === null || days === undefined) return 'unknown';
    if (days >= 365) return (days / 365).toFixed(1) + 'y';
    return Math.max(0, Math.round(days)) + 'd';
  }
  function fmtOdds(o) {
    if (o === null || o === undefined || !isFinite(o)) return 'n/a';
    return Math.round(o * 100) + '%';
  }
  // The model in one function: the page recomputes a row's implied value from the fitted curve
  // the dashboard carries, so the page's code and the board's data are visibly the same arithmetic.
  function impliedOf(row) {
    var c = DATA.curve;
    return Math.max(1, Math.round(Math.pow(10, c.intercept + c.slope * Math.log10(Math.max(1, row.tvl_usd)))));
  }

  function el(tag, attrs) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        if (k === 'class') node.className = attrs[k];
        else if (k === 'text') node.textContent = attrs[k];
        else if (k === 'html') node.innerHTML = attrs[k];
        else if (k.slice(0, 2) === 'on') node.addEventListener(k.slice(2), attrs[k]);
        else if (attrs[k] !== null && attrs[k] !== undefined) node.setAttribute(k, attrs[k]);
      });
    }
    for (var i = 2; i < arguments.length; i++) {
      var child = arguments[i];
      if (child === null || child === undefined) continue;
      if (Array.isArray(child)) child.forEach(function (c) { if (c) node.appendChild(c); });
      else if (typeof child === 'string') node.appendChild(document.createTextNode(child));
      else node.appendChild(child);
    }
    return node;
  }

  // The farm plan is the same derivation main.ts writes to board.json: category, chains, TVL and age
  // decide the action, the capital, the hold and every cost and time. No name is special-cased.
  function chainOf(p) { return p.chains && p.chains.length > 0 ? p.chains[0] : 'its main chain'; }
  function capitalFor(p) {
    if (p.tvl_usd >= 5e9) return 250;
    if (p.tvl_usd >= 1e9) return 150;
    if (p.tvl_usd >= 1e8) return 100;
    return 50;
  }
  function holdDaysFor(age) {
    if (age === null || age === undefined) return 30;
    if (age < 180) return 60;
    if (age < 365) return 45;
    return 30;
  }
  function actionFor(p, capital, chain) {
    var c = (p.category || '').toLowerCase();
    var name = p.name;
    if (c.indexOf('lend') >= 0 || c.indexOf('cdp') >= 0 || c.indexOf('collateral') >= 0) return 'Supply $' + capital + ' of USDC to ' + name + ' on ' + chain + ' and keep the position open.';
    if (c.indexOf('dex') >= 0 || c.indexOf('yield') >= 0 || c.indexOf('leveraged farm') >= 0) return 'Provide $' + capital + ' of liquidity to ' + name + "'s main pool on " + chain + ' and keep the position open.';
    if (c.indexOf('bridge') >= 0) return 'Bridge $' + capital + ' of USDC to ' + chain + ' through ' + name + ' and use the bridged funds in its app.';
    if (c.indexOf('staking') >= 0 || c.indexOf('restak') >= 0) return "Stake $" + capital + " of the chain's staking asset through " + name + ' and keep the receipt.';
    if (c.indexOf('perpetual') >= 0 || c.indexOf('derivative') >= 0) return 'Deposit $' + capital + ' of USDC as margin on ' + name + ' and open one small hedge.';
    if (c.indexOf('prediction') >= 0) return 'Fund $' + capital + ' and place one market position on ' + name + '.';
    if (c.indexOf('curator') >= 0 || c.indexOf('allocator') >= 0) return 'Deposit $' + capital + ' into a ' + name + ' vault on ' + chain + ' and keep the shares.';
    if (c.indexOf('stable') >= 0) return 'Mint or deposit $' + capital + ' of the stable asset through ' + name + ' on ' + chain + '.';
    if (c.indexOf('rwa') >= 0) return "Mint $" + capital + " of the protocol's yield asset on " + chain + ' and hold it.';
    if (c.indexOf('insurance') >= 0) return 'Buy $' + capital + ' of cover from ' + name + ' on ' + chain + ' and keep the policy.';
    return 'Deposit $' + capital + ' of USDC into ' + name + ' on ' + chain + ' and keep the position open.';
  }
  function stepText(step) {
    var s = step.text + ' Cost: ' + step.cost + '. Time: ' + step.time + '.';
    if (s.length > 600) s = s.slice(0, 596) + '...';
    if (s.length < 20) s = s + " Hold the position and check the protocol's own page.";
    return s;
  }
  function farmSteps(p) {
    var chain = chainOf(p);
    var capital = capitalFor(p);
    var hold = holdDaysFor(p.age_days);
    return [
      { text: 'Use a fresh wallet that holds only the funds you plan to farm, and keep its seed phrase offline.', cost: 'under $3 of gas for the first transaction', time: '5 minutes' },
      { text: actionFor(p, capital, chain), cost: '$' + capital + ' of capital and about $' + (capital >= 150 ? 8 : 4) + ' of gas', time: '15 minutes to set up' },
      { text: 'Make one qualifying action each week, such as a deposit, a borrow, a swap or a vote.', cost: 'about $2 of gas a week', time: '10 minutes a week' },
      { text: 'Hold the position for at least ' + hold + ' days so the activity is counted in more than one snapshot.', cost: 'the $' + capital + ' stays in the position', time: hold + ' days' },
      { text: "Before you withdraw, open the protocol's own points or rewards page and claim only from the link it publishes.", cost: 'no fee to check, and never pay to claim', time: '10 minutes' },
      { text: 'Write the wallet, the dates and every transaction in a farm log so you can repeat the position or unwind it.', cost: 'nothing but the log', time: '5 minutes' }
    ].map(stepText);
  }

  function readHash() {
    var hash = window.location.hash.replace(/^#/, '');
    if (!hash) return;
    var params = new URLSearchParams(hash);
    if (params.get('q')) state.q = params.get('q');
    if (params.get('p')) state.selected = params.get('p');
    if (params.get('category')) state.category = params.get('category');
    if (params.get('sort')) state.sort = params.get('sort');
  }
  function writeHash() {
    var params = new URLSearchParams();
    if (state.q) params.set('q', state.q);
    if (state.category !== 'all') params.set('category', state.category);
    if (state.selected) params.set('p', state.selected);
    if (state.sort !== 'implied') params.set('sort', state.sort);
    var next = params.toString();
    if (next) window.history.replaceState(null, '', '#' + next);
    else window.history.replaceState(null, '', window.location.pathname + window.location.search);
  }

  function rows() {
    var q = state.q.trim().toLowerCase();
    return DATA.rows.filter(function (r) {
      if (state.category !== 'all' && r.category !== state.category) return false;
      if (!q) return true;
      var hay = [r.name, r.slug, r.category, (r.chains || []).join(' ')].join(' ').toLowerCase();
      return hay.indexOf(q) >= 0;
    });
  }
  function sortedRows(list) {
    var key = state.sort;
    return list.slice().sort(function (a, b) {
      var av, bv;
      if (key === 'name') { av = a.name.toLowerCase(); bv = b.name.toLowerCase(); }
      else if (key === 'tvl') { av = a.tvl_usd; bv = b.tvl_usd; }
      else if (key === 'growth') { av = a.change_7d === null ? -Infinity : a.change_7d; bv = b.change_7d === null ? -Infinity : b.change_7d; }
      else if (key === 'age') { av = a.age_days === null ? Infinity : a.age_days; bv = b.age_days === null ? Infinity : b.age_days; }
      else if (key === 'odds') { av = a.launch_odds; bv = b.launch_odds; }
      else if (key === 'expected') { av = a.expected_value_usd; bv = b.expected_value_usd; }
      else { av = a.implied_value_usd; bv = b.implied_value_usd; }
      if (av < bv) return -state.dir;
      if (av > bv) return state.dir;
      return a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0;
    });
  }

  function header() {
    return el('header', { class: 'top' },
      el('div', { class: 'brand' }, el('span', { class: 'mark' }), el('span', { class: 'brand-name', text: 'Token Radar' })),
      el('div', { class: 'top-meta' },
        el('span', { text: 'Snapshot ' + DATA.as_of }),
        el('span', { text: 'DefiLlama protocol index' }),
        el('span', { text: DATA.model_version + ' model' })
      )
    );
  }

  function lede() {
    var top = DATA.rows[0];
    return el('section', { class: 'lede' },
      el('div', null,
        el('h1', { text: DATA.watchlist_size + ' watchlist protocols, ranked by fitted implied value' }),
        el('p', { text: 'The watchlist is the floor: every protocol with at least $' + Math.round(DATA.floor_usd / 1e6) + 'M of TVL and no token on record. The early radar adds ' + DATA.early_size + ' rankable pre-token protocols below that floor — every one the snapshot holds, not a top slice. Implied value is a fitted estimate, not a price; the top row is ' + (top ? top.name : '—') + ' at ' + (top ? fmtUsd(top.implied_value_usd) : '—') + '.' })
      ),
      el('div', { class: 'facts' },
        el('div', { class: 'fact' }, el('span', { text: 'Watchlist covered' }), el('b', { text: DATA.integrity.watchlist_covered + ' / ' + DATA.integrity.watchlist_size })),
        el('div', { class: 'fact' }, el('span', { text: 'Pre-token rows scored' }), el('b', { text: String(DATA.board_size) })),
        el('div', { class: 'fact' }, el('span', { text: 'Early rows below the floor' }), el('b', { text: String(DATA.early_size) })),
        el('div', { class: 'fact' }, el('span', { text: 'Live-token protocols set aside' }), el('b', { text: String(DATA.live_size) }))
      )
    );
  }

  function integrityStrip() {
    var c = DATA.curve;
    var o = DATA.odds;
    var g = DATA.integrity;
    return el('section', { class: 'integrity', 'aria-label': 'Self-checks' },
      el('h2', { text: 'Integrity — what this radar checked about itself' }),
      el('ul', null,
        el('li', { html: 'Watchlist covered <b>' + g.watchlist_covered + ' / ' + g.watchlist_size + '</b>; all <b>' + g.protocols_total + '</b> protocols accounted for (' + g.ranked + ' ranked, ' + g.live_shown + ' live shown, ' + g.set_aside + ' set aside as token-bearing, wrapped, staked, bridged or exchange products).' }),
        el('li', { html: 'Size curve fitted on <b>' + c.fit_n + '</b> token protocols (Huber log-log, in-RMSE <b>' + c.rmse_in.toFixed(3) + '</b>, 5-fold <b>' + c.rmse_cv5.toFixed(3) + '</b>, time-split <b>' + c.rmse_split.toFixed(3) + '</b> in log10 dollars).' }),
        el('li', { html: 'Growth and age terms <b>dropped</b> from the curve: neither beat the TVL-only model on both held-out tests (see the model panel). They drive the launch odds instead.' }),
        el('li', { html: 'Launch odds logit: Brier <b>' + o.brier_in.toFixed(3) + '</b> in-sample, <b>' + o.brier_cv5.toFixed(3) + '</b> 5-fold, <b>' + o.brier_split.toFixed(3) + '</b> time-split, AUC <b>' + o.auc.toFixed(2) + '</b> in-sample, <b>' + o.auc_cv5.toFixed(2) + '</b> 5-fold, <b>' + o.auc_split.toFixed(2) + '</b> time-split.' }),
        el('li', { html: 'Value intervals and rank ranges come from <b>200</b> bootstrap refits of the curve on a fixed seed.' }),
        el('li', { html: g.deterministic }),
        el('li', { html: g.hardcoded_names }),
        el('li', { html: 'Snapshot ' + DATA.as_of + ', ' + DATA.source + '.' })
      )
    );
  }

  function controls() {
    var categories = Array.from(new Set(DATA.rows.map(function (r) { return r.category || 'Other'; }))).sort();
    var search = el('input', { type: 'search', id: 'q', placeholder: 'Search name, category or chain', value: state.q, 'aria-label': 'Search the board' });
    search.addEventListener('input', function () { state.q = search.value; writeHash(); render(); });
    var select = el('select', { id: 'category', 'aria-label': 'Filter by category' },
      el('option', { value: 'all', text: 'All categories' }),
      categories.map(function (c) { return el('option', { value: c, text: c, selected: c === state.category ? 'selected' : null }); })
    );
    select.addEventListener('change', function () { state.category = select.value; writeHash(); render(); });
    var sort = el('select', { id: 'sort', 'aria-label': 'Sort the board' },
      ['implied', 'tvl', 'growth', 'age', 'odds', 'expected', 'name'].map(function (k) {
        return el('option', { value: k, text: { implied: 'Implied value', tvl: 'TVL', growth: '7-day growth', age: 'Age', odds: 'Launch odds', expected: 'Expected value', name: 'Name' }[k], selected: state.sort === k ? 'selected' : null });
      })
    );
    sort.addEventListener('change', function () { state.sort = sort.value; state.dir = -1; writeHash(); render(); });
    var pre = el('button', { type: 'button', 'aria-pressed': state.tab === 'pre-token' ? 'true' : 'false', text: 'Pre-token', onclick: function () { state.tab = 'pre-token'; render(); } });
    var live = el('button', { type: 'button', 'aria-pressed': state.tab === 'live' ? 'true' : 'false', text: 'Live token', onclick: function () { state.tab = 'live'; render(); } });
    return el('div', { class: 'controls' },
      el('div', { class: 'field' }, el('label', { for: 'q', text: 'Search' }), search),
      el('div', { class: 'field' }, el('label', { for: 'category', text: 'Category' }), select),
      el('div', { class: 'field' }, el('label', { for: 'sort', text: 'Sort by' }), sort),
      el('div', { class: 'field' }, el('span', { class: 'sub', text: 'Token status' }), el('div', { class: 'tabs' }, pre, live)),
      el('span', { class: 'count', text: state.tab === 'pre-token' ? rows().length + ' rows shown' : DATA.live.length + ' live-token protocols' })
    );
  }

  function sortHeader(key, label) {
    return el('th', { scope: 'col' },
      el('button', { type: 'button', onclick: function () { if (state.sort === key) state.dir = -state.dir; else { state.sort = key; state.dir = -1; } writeHash(); render(); } },
        label,
        state.sort === key ? el('span', { 'aria-hidden': 'true', text: state.dir < 0 ? ' v' : ' ^' }) : null
      )
    );
  }

  function boardTable() {
    var list = sortedRows(rows());
    if (list.length === 0) {
      return el('div', { class: 'panel' }, el('div', { class: 'empty' },
        el('h2', { text: 'No protocol matches that filter' }),
        el('p', { text: 'Clear the search or pick another category to see the board again.' }),
        el('button', { class: 'button', type: 'button', text: 'Clear filters', onclick: function () { state.q = ''; state.category = 'all'; writeHash(); render(); } })
      ));
    }
    var max = DATA.rows[0].implied_value_usd || 1;
    var tbody = el('tbody');
    list.forEach(function (r) {
      var growth = r.change_7d === null ? 'n/a' : fmtPct(r.change_7d);
      var growthClass = r.change_7d === null ? '' : r.change_7d >= 0 ? 'pos' : 'neg';
      var tr = el('tr', {
        'data-selected': state.selected === r.slug ? 'true' : 'false',
        tabindex: '0',
        onclick: function () { openDetail(r.slug); },
        onkeydown: function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openDetail(r.slug); } }
      },
        el('td', { class: 'num', text: String(r.rank) }),
        el('td', null, el('div', { class: 'name' },
          el('b', { text: r.name }),
          el('span', { class: 'sub', text: (r.category || 'Other') + ' on ' + (r.chains && r.chains.length ? r.chains.slice(0, 2).join(', ') : 'an unnamed chain') })
        )),
        el('td', { class: 'num', text: fmtUsd(r.tvl_usd) }),
        el('td', { class: 'num ' + growthClass, text: growth }),
        el('td', { class: 'num', text: fmtAge(r.age_days) }),
        el('td', { class: 'num', text: fmtOdds(r.launch_odds) }),
        el('td', null, el('div', { class: 'implied' },
          el('div', { class: 'bar', 'aria-hidden': 'true' }, el('i', { style: 'width:' + Math.max(3, Math.round((r.implied_value_usd / max) * 100)) + '%' })),
          el('span', { class: 'num', text: fmtUsd(r.implied_value_usd) }),
          el('span', { class: 'range', text: ' rank ' + r.rank_lo + '–' + r.rank_hi })
        )),
        el('td', null, el('span', { class: 'status', text: 'no token' }))
      );
      tbody.appendChild(tr);
    });
    return el('div', { class: 'panel' },
      el('div', { class: 'table-wrap' },
        el('table', null,
          el('caption', { class: 'sub', text: 'Pre-token protocols, strongest implied value first. Select a row for its curve, odds and farm plan. Rank ranges are the 5th–95th percentile across 200 bootstrap refits.' }),
          el('thead', null, el('tr', null,
            sortHeader('implied', 'Rank'),
            sortHeader('name', 'Protocol'),
            sortHeader('tvl', 'TVL'),
            sortHeader('growth', '7d'),
            sortHeader('age', 'Age'),
            sortHeader('odds', 'Odds'),
            sortHeader('implied', 'Implied value'),
            el('th', { scope: 'col', text: 'Token' })
          )),
          tbody
        )
      )
    );
  }

  function liveTable() {
    var tbody = el('tbody');
    DATA.live.forEach(function (r) {
      tbody.appendChild(el('tr', null,
        el('td', { class: 'num', text: 'live' }),
        el('td', null, el('div', { class: 'name' }, el('b', { text: r.name }), el('span', { class: 'sub', text: (r.category || 'Other') + ' on ' + (r.chains && r.chains.length ? r.chains.slice(0, 2).join(', ') : 'an unnamed chain') }))),
        el('td', { class: 'num', text: fmtUsd(r.tvl_usd) }),
        el('td', { class: 'num ' + (r.change_7d !== null && r.change_7d >= 0 ? 'pos' : 'neg'), text: fmtPct(r.change_7d) }),
        el('td', { class: 'num', text: fmtUsd(r.mcap_usd) }),
        el('td', null, el('span', { class: 'status live', text: 'already trades' }))
      ));
    });
    return el('div', { class: 'panel' },
      el('div', { class: 'table-wrap' },
        el('table', null,
          el('caption', { class: 'sub', text: 'Token live: these protocols already trade, so their market cap is a fact, not a model. They are set aside from the pre-token ranking.' }),
          el('thead', null, el('tr', null, el('th', { scope: 'col', text: 'Status' }), el('th', { scope: 'col', text: 'Protocol' }), el('th', { scope: 'col', text: 'TVL' }), el('th', { scope: 'col', text: '7d' }), el('th', { scope: 'col', text: 'Market cap' }), el('th', { scope: 'col', text: 'Token' }))),
          tbody
        )
      )
    );
  }

  function modelPanel() {
    var m = DATA.curve;
    var o = DATA.odds;
    var rows = m.term_tests.map(function (t) {
      return el('tr', null,
        el('td', { text: t.term }),
        el('td', { class: 'num', text: t.cv5_base.toFixed(3) }),
        el('td', { class: 'num', text: t.cv5_term.toFixed(3) }),
        el('td', { class: 'num', text: t.split_base.toFixed(3) }),
        el('td', { class: 'num', text: t.split_term.toFixed(3) }),
        el('td', { text: t.kept ? 'kept' : 'dropped', class: t.kept ? 'kept' : 'dropped' })
      );
    });
    return el('section', { class: 'panel model' },
      el('h2', { text: 'How implied value is computed' }),
      el('p', { class: 'sub', text: 'Every row is scored by one fitted function of the snapshot figures. No protocol name is special-cased, and no row is hand-picked.' }),
      el('div', { class: 'formula' },
        'implied = 10 ^ (' + m.intercept.toFixed(4) + ' + ' + m.slope.toFixed(4) + ' x log10(tvl_usd))'
      ),
      el('p', { class: 'sub', text: 'The curve is a Huber log-log regression fitted at run time on ' + m.fit_n + ' token protocols whose market-cap-to-TVL multiple sits inside 0.02–5 (' + m.excluded_n + ' protocols sit outside that band — stablecoin issuers and micro-caps whose token cap is not a protocol valuation — and are left out of the fit, not the board). TVL and seven-day growth come from the snapshot; age is the time since the protocol was first listed. Growth and age were fitted as curve terms and dropped: neither beat the TVL-only model on both held-out tests, so they move the launch odds instead of the multiple.' }),
      el('table', { class: 'tests' },
        el('caption', { class: 'sub', text: 'Held-out term tests (RMSE in log10 dollars; lower is better). A term is kept only when it beats the base model on both tests.' }),
        el('thead', null, el('tr', null,
          el('th', { scope: 'col', text: 'Term' }),
          el('th', { scope: 'col', text: '5-fold base' }),
          el('th', { scope: 'col', text: '5-fold term' }),
          el('th', { scope: 'col', text: 'Time-split base' }),
          el('th', { scope: 'col', text: 'Time-split term' }),
          el('th', { scope: 'col', text: 'Decision' })
        )),
        el('tbody', null, rows)
      ),
      el('p', { class: 'sub', text: 'Launch odds are a separate logit on all ' + DATA.integrity.protocols_total + ' protocols: P(records a token) from log TVL, growth, log age, and the category\'s fitted token rate — the share of protocols in the category that record a token, shrunk toward the overall rate with a pseudo-count of 10. Brier ' + o.brier_in.toFixed(3) + ' in-sample, ' + o.brier_cv5.toFixed(3) + ' on 5-fold cross-validation, ' + o.brier_split.toFixed(3) + ' on the time split, AUC ' + o.auc.toFixed(2) + ' in-sample, ' + o.auc_cv5.toFixed(2) + ' 5-fold, ' + o.auc_split.toFixed(2) + ' time-split. The odds are the share of peer protocols with these features that record a token — the closest the snapshot comes to saying how likely a launch is. The model is weakest on the time split: it degrades on newer-listed protocols.' })
    );
  }

  // The size curve as an SVG: log-log axes, the fitted curve, every token protocol as a peer
  // point (the ones the fit left out are hollow), and this protocol on the curve.
  function curvePlot(row) {
    var W = 780, H = 320, PL = 62, PR = 16, PT = 14, PB = 38;
    var peers = DATA.peer_points;
    var xs = peers.map(function (p) { return Math.log10(p.tvl); });
    var ys = peers.map(function (p) { return Math.log10(p.mcap); });
    var x0 = Math.floor(Math.min.apply(null, xs.concat([Math.log10(row.tvl_usd)])));
    var x1 = Math.ceil(Math.max.apply(null, xs.concat([Math.log10(row.tvl_usd)])));
    var y0 = Math.floor(Math.min.apply(null, ys.concat([Math.log10(row.implied_value_usd)])));
    var y1 = Math.ceil(Math.max.apply(null, ys.concat([Math.log10(row.implied_value_usd)])));
    function X(v) { return PL + ((v - x0) / (x1 - x0)) * (W - PL - PR); }
    function Y(v) { return PT + (1 - (v - y0) / (y1 - y0)) * (H - PT - PB); }
    var parts = [];
    parts.push('<svg class="plot" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="Size curve: market cap against TVL, log scales">');
    for (var gx = x0; gx <= x1; gx++) {
      parts.push('<line x1="' + X(gx).toFixed(1) + '" y1="' + PT + '" x2="' + X(gx).toFixed(1) + '" y2="' + (H - PB) + '" stroke="#e2ddd2"/>');
      parts.push('<text x="' + X(gx).toFixed(1) + '" y="' + (H - 14) + '" font-size="11" fill="#6b7a8a" text-anchor="middle">' + fmtUsd(Math.pow(10, gx)) + '</text>');
    }
    for (var gy = y0; gy <= y1; gy++) {
      parts.push('<line x1="' + PL + '" y1="' + Y(gy).toFixed(1) + '" x2="' + (W - PR) + '" y2="' + Y(gy).toFixed(1) + '" stroke="#e2ddd2"/>');
      parts.push('<text x="' + (PL - 8) + '" y="' + (Y(gy) + 4).toFixed(1) + '" font-size="11" fill="#6b7a8a" text-anchor="end">' + fmtUsd(Math.pow(10, gy)) + '</text>');
    }
    var d = DATA.curve_points.map(function (p, i) {
      return (i === 0 ? 'M' : 'L') + X(Math.log10(p.tvl)).toFixed(1) + ' ' + Y(Math.log10(p.value)).toFixed(1);
    }).join(' ');
    parts.push('<path d="' + d + '" fill="none" stroke="#b7791f" stroke-width="2.5"/>');
    peers.forEach(function (p) {
      var cx = X(Math.log10(p.tvl)).toFixed(1), cy = Y(Math.log10(p.mcap)).toFixed(1);
      if (p.held_out) parts.push('<circle cx="' + cx + '" cy="' + cy + '" r="3" fill="#fff" stroke="#6b7a8a" stroke-width="1.2"/>');
      else parts.push('<circle cx="' + cx + '" cy="' + cy + '" r="3" fill="#0f766e" opacity="0.55"/>');
    });
    var rx = X(Math.log10(row.tvl_usd)).toFixed(1), ry = Y(Math.log10(row.implied_value_usd)).toFixed(1);
    parts.push('<circle cx="' + rx + '" cy="' + ry + '" r="6.5" fill="#b7791f" stroke="#fff" stroke-width="2"/>');
    parts.push('<text x="' + PL + '" y="12" font-size="11" fill="#6b7a8a">Market cap (fitted) vs TVL, log scales</text>');
    parts.push('</svg>');
    return el('div', null,
      el('div', { html: parts.join('') }),
      el('div', { class: 'legend' },
        el('span', { html: '<i style="background:#b7791f"></i>this protocol on the fitted curve' }),
        el('span', { html: '<i style="background:#0f766e"></i>token protocol in the fit' }),
        el('span', { html: '<i style="background:#fff;border:1px solid #6b7a8a"></i>token protocol left out of the fit' })
      )
    );
  }

  var dialog = el('dialog', { class: 'detail', id: 'detail', 'aria-labelledby': 'detail-title' });
  dialog.addEventListener('close', function () { state.selected = null; writeHash(); });

  function openDetail(slug) {
    var row = DATA.rows.filter(function (r) { return r.slug === slug; })[0];
    if (!row) return;
    state.selected = slug;
    writeHash();
    dialog.textContent = '';
    var steps = farmSteps(row);
    var econ = row.economics;
    var recomputed = impliedOf(row);
    dialog.appendChild(el('div', { class: 'detail-head' },
      el('div', null,
        el('span', { class: 'brand-name', text: 'Rank ' + row.rank + ' of ' + DATA.board_size + '  ·  rank range ' + row.rank_lo + '–' + row.rank_hi }),
        el('h2', { id: 'detail-title', text: row.name }),
        el('p', { class: 'sub', text: (row.category || 'Other') + ' on ' + (row.chains && row.chains.length ? row.chains.slice(0, 4).join(', ') + (row.chains.length > 4 ? ' +' + (row.chains.length - 4) + ' more' : '') : 'an unnamed chain') })
      ),
      el('button', { class: 'close', type: 'button', 'aria-label': 'Close details', text: 'Close', onclick: function () { dialog.close(); } })
    ));
    dialog.appendChild(el('section', { class: 'detail-section' },
      el('h3', { text: 'Where it sits on the size curve' }),
      curvePlot(row),
      el('p', { class: 'sub', text: 'The curve is the fitted multiple for a protocol of this size; the dots are the token protocols it was fitted on. This protocol records no token, so its point is the model, not a market price.' })
    ));
    dialog.appendChild(el('section', { class: 'detail-section' },
      el('h3', { text: 'Implied value' }),
      el('div', { class: 'equation' },
        el('div', null, el('span', { text: 'TVL' }), el('b', { class: 'num', text: fmtUsd(row.tvl_usd) })),
        el('div', null, el('span', { text: 'Seven-day growth' }), el('b', { class: 'num', text: fmtPct(row.change_7d) })),
        el('div', null, el('span', { text: 'Age with no token' }), el('b', { class: 'num', text: fmtAge(row.age_days) })),
        el('div', null, el('span', { text: 'Fitted multiple' }), el('b', { class: 'num', text: row.multiple.toFixed(3) + 'x' })),
        el('div', null, el('span', { text: 'Launch odds' }), el('b', { class: 'num', text: fmtOdds(row.launch_odds) })),
        el('div', null, el('span', { text: 'Implied value' }), el('b', { class: 'num', text: fmtUsd(row.implied_value_usd) }))
      ),
      el('p', { class: 'sub', text: 'Model ' + DATA.model_version + ': the page recomputes this row as ' + fmtUsd(recomputed) + (recomputed === row.implied_value_usd ? ', the same number board.json carries.' : ', which differs from the board: the data would be stale.') + ' The 90% interval from 200 bootstrap refits is ' + fmtUsd(row.value_lo_usd) + ' to ' + fmtUsd(row.value_hi_usd) + '. Growth and age do not move the multiple — both failed the held-out tests — they move the launch odds: ' + fmtOdds(row.launch_odds) + ' of peer protocols with these features record a token. This is an estimate, not a price.' })
    ));
    dialog.appendChild(el('section', { class: 'detail-section' },
      el('h3', { text: 'Farm economics' }),
      el('div', { class: 'econ' },
        el('div', null, el('span', { text: 'Plan cost (gas + time at T-bill)' }), el('b', { text: '$' + econ.total_cost_usd.toFixed(2) })),
        el('div', null, el('span', { text: 'Hours over ' + econ.hold_days + ' days' }), el('b', { text: econ.hours.toFixed(1) + ' h' })),
        el('div', null, el('span', { text: 'Expected value (odds x 5% of implied)' }), el('b', { text: '$' + econ.expected_usd.toFixed(2) })),
        el('div', null, el('span', { text: 'Net per hour' }), el('b', { text: '$' + econ.net_per_hour_usd.toFixed(2) + ' / h' }))
      ),
      el('p', { class: 'sub', text: 'Capital $' + econ.capital_usd + ' stays in the position for ' + econ.hold_days + ' days; its opportunity cost at the ' + (DATA.tbill_rate * 100).toFixed(1) + '% T-bill rate is $' + econ.opportunity_usd.toFixed(2) + '. The position breaks even on an airdrop of $' + econ.breakeven_usd.toFixed(2) + '. The 5% farmer share is an assumption, stated here, not a fact from the snapshot.' })
    ));
    dialog.appendChild(el('section', { class: 'detail-section' },
      el('h3', { text: 'Farm plan' }),
      el('ol', { class: 'steps' }, steps.map(function (s) {
        var at = s.indexOf(' Cost: ');
        var action = at >= 0 ? s.slice(0, at) : s;
        var tail = at >= 0 ? s.slice(at + 1) : '';
        return el('li', null, el('b', { text: action }), el('span', { class: 'cost', text: tail }));
      }))
    ));
    if (typeof dialog.showModal === 'function') {
      if (!dialog.open) dialog.showModal();
    } else {
      dialog.setAttribute('open', '');
    }
  }

  function render() {
    app.textContent = '';
    var shell = el('div', { class: 'shell' });
    shell.appendChild(header());
    shell.appendChild(lede());
    shell.appendChild(integrityStrip());
    shell.appendChild(controls());
    shell.appendChild(state.tab === 'pre-token' ? boardTable() : liveTable());
    if (state.tab === 'pre-token') shell.appendChild(modelPanel());
    app.appendChild(shell);
    app.setAttribute('aria-busy', 'false');
    if (!dialog.isConnected) app.appendChild(dialog);
    if (state.selected) openDetail(state.selected);
  }

  readHash();
  render();
  window.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && dialog.open) dialog.close();
  });
})();
