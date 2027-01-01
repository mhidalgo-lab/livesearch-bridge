// SPDX-License-Identifier: Apache-2.0
// The one MCP Apps view (ADR-0025): a constant, self-contained document for facet distributions, rank comparisons and
// query check reports. It loads nothing and requests nothing. Data reaches it only in the tool result the host posts,
// and every value is written with `textContent` or a numeric property, never parsed as markup.
// The CSP below names the hashes of the two inline blocks; `apps.test.ts` recomputes them after a change.

export const VIEW_STYLE: string = `
:root{color-scheme:light dark;--bar:light-dark(#1d5fbf,#7db2ff);--line:light-dark(#c4c8cf,#4a4f58)}
:root[data-theme=light]{color-scheme:light}
:root[data-theme=dark]{color-scheme:dark}
body{margin:0;padding:8px;font:14px/1.4 system-ui,sans-serif;background:Canvas;color:CanvasText}
h2{font-size:14px;margin:12px 0 4px}
.scroll{overflow-x:auto}
table{border-collapse:collapse;width:100%}
th,td{border-bottom:1px solid var(--line);padding:3px 8px;text-align:left;vertical-align:top;overflow-wrap:anywhere}
td.n{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.track{display:block;min-width:80px;height:10px;margin-top:4px}
.fill{display:block;height:10px;background:var(--bar);forced-color-adjust:none}
:focus-visible{outline:2px solid var(--bar);outline-offset:2px}
`;

export const VIEW_SCRIPT: string = `
'use strict';
(function () {
  var MAX_ROWS = 500, MAX_TEXT = 300;
  var origin = null, root = document.getElementById('view');
  function isObject(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
  function list(v) { return Array.isArray(v) ? v.slice(0, MAX_ROWS) : []; }
  function text(v) {
    var s = typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '';
    return s.length > MAX_TEXT ? s.slice(0, MAX_TEXT) + '\\u2026' : s;
  }
  function el(tag, content, cls) {
    var e = document.createElement(tag);
    if (content !== undefined) e.textContent = text(content);
    if (cls) e.className = cls;
    return e;
  }
  function bar(value, max) {
    var cell = el('td'), track = el('span', undefined, 'track'), fill = el('span', undefined, 'fill');
    track.setAttribute('aria-hidden', 'true');
    var share = max > 0 && value > 0 ? Math.min(100, (value / max) * 100) : 0;
    fill.style.width = share + '%';
    track.appendChild(fill);
    cell.appendChild(track);
    return cell;
  }
  function table(title, heads, rows) {
    var h = el('h2', title), wrap = el('div', undefined, 'scroll'), t = el('table'), tr = el('tr');
    wrap.tabIndex = 0;
    wrap.setAttribute('role', 'region');
    wrap.setAttribute('aria-label', text(title));
    heads.forEach(function (head) { var th = el('th', head); th.scope = 'col'; tr.appendChild(th); });
    t.appendChild(el('thead')).appendChild(tr);
    var body = t.appendChild(el('tbody'));
    rows.forEach(function (cells) {
      var row = el('tr');
      cells.forEach(function (c) { row.appendChild(c); });
      body.appendChild(row);
    });
    wrap.appendChild(t);
    root.appendChild(h);
    root.appendChild(wrap);
  }
  function number(v) { return typeof v === 'number' && isFinite(v) ? v : 0; }
  function highest(rows, key) { return rows.reduce(function (m, r) { return Math.max(m, number(r[key])); }, 0); }

  function facets(items) {
    var groups = new Map();
    items.forEach(function (r) {
      var key = text(r.attribute);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(r);
    });
    groups.forEach(function (rows, attribute) {
      var max = highest(rows, 'count');
      table(text(rows[0].facet) || attribute, ['Value', 'Products', 'Share of the largest'], rows.map(function (r) {
        return [el('td', r.value), el('td', r.count, 'n'), bar(number(r.count), max)];
      }));
    });
  }

  function comparison(data) {
    var targets = list(data.targets).slice(0, 3).map(text);
    var totals = list(data.totals).filter(isObject);
    var max = highest(totals, 'total');
    table('Results per target', ['Target', 'Total', 'Only here', 'Unconfirmed', 'Total, compared'], totals.map(function (t) {
      return [el('td', t.target), el('td', t.total, 'n'), el('td', t.onlyHere, 'n'), el('td', t.unconfirmed, 'n'), bar(number(t.total), max)];
    }));
    var rows = list(data.items).filter(isObject).map(function (r) {
      var first = r[targets[0]];
      var cells = [el('td', r.sku)];
      targets.forEach(function (name, i) {
        var rank = Object.prototype.hasOwnProperty.call(r, name) ? r[name] : '-';
        var shown = typeof rank === 'number' ? String(rank) : rank === '-' ? 'not shown' : rank === '?' ? 'unknown' : text(rank);
        if (i > 0 && typeof rank === 'number') {
          if (first === '-') shown += ' (not in the first target)';
          else if (typeof first !== 'number') shown += ' (first target: ' + text(first) + ')';
          else if (first !== rank) shown += first > rank ? ' (' + (first - rank) + ' higher)' : ' (' + (rank - first) + ' lower)';
          else shown += ' (same)';
        }
        cells.push(el('td', shown));
      });
      return cells;
    });
    table('Position of each SKU', ['SKU'].concat(targets), rows);
  }

  var STATUS = { pass: '\\u2713 pass', fail: '\\u2717 fail', unknown: '? unknown', error: '! error', not_run: '\\u2013 not run' };

  function checks(data) {
    var items = list(data.items).filter(isObject);
    var counts = [['Pass', number(data.passed)], ['Fail', number(data.failed)], ['Unknown', number(data.unknown)], ['Error', number(data.errored)],
      ['Not run', list(data.notRun).length]];
    var max = counts.reduce(function (m, c) { return Math.max(m, c[1]); }, 0);
    table('Summary', ['Outcome', 'Queries', 'Share of the largest'], counts.map(function (c) {
      return [el('td', c[0]), el('td', c[1], 'n'), bar(c[1], max)];
    }));
    table('Queries', ['Phrase', 'Status', 'Results', 'Failed checks', 'Expected SKUs'], items.map(function (q) {
      var expected = list(q.expected).filter(isObject).map(function (e) {
        return text(e.sku) + ': ' + (typeof e.rank === 'number' ? 'position ' + e.rank : e.unknown === true ? 'unknown' : 'absent') + (e.ok === true ? ' (ok)' : e.unknown === true ? '' : ' (not ok)');
      }).join('; ');
      return [el('td', q.phrase === '' ? '(empty phrase)' : q.phrase),
        el('td', Object.prototype.hasOwnProperty.call(STATUS, q.status) ? STATUS[q.status] : q.status),
        el('td', q.totalCount, 'n'), el('td', list(q.failed).map(text).join(', ') || text(q.error)), el('td', expected)];
    }));
  }

  function render(result) {
    var data = isObject(result) && result.isError !== true ? result.structuredContent : undefined;
    var items = isObject(data) ? list(data.items).filter(isObject) : [];
    root.textContent = '';
    if (isObject(data) && Array.isArray(data.targets)) comparison(data);
    else if (isObject(data) && typeof data.passed === 'number') checks(data);
    else if (items.length > 0 && typeof items[0].attribute === 'string') facets(items);
    else root.appendChild(el('p', 'There is nothing to draw. The text of the result has the answer.'));
  }

  function send(message) {
    window.parent.postMessage(message, origin === null || origin === 'null' ? '*' : origin);
  }
  function theme(context) {
    if (isObject(context) && (context.theme === 'light' || context.theme === 'dark'))
      document.documentElement.dataset.theme = context.theme;
  }
  function size() {
    var box = document.documentElement.getBoundingClientRect();
    send({ jsonrpc: '2.0', method: 'ui/notifications/size-changed', params: { width: Math.ceil(box.width), height: Math.ceil(box.height) } });
  }

  window.addEventListener('message', function (event) {
    if (event.source !== window.parent || (origin !== null && event.origin !== origin)) return;
    var m = event.data;
    if (!isObject(m) || m.jsonrpc !== '2.0') return;
    if (origin === null) {
      if (m.id !== 1 || !isObject(m.result)) return;
      origin = event.origin;
      theme(m.result.hostContext);
      send({ jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} });
      new ResizeObserver(size).observe(document.documentElement);
      return;
    }
    if (m.method === 'ui/notifications/tool-result') render(m.params);
    else if (m.method === 'ui/notifications/host-context-changed') theme(m.params);
    else if ((m.method === 'ping' || m.method === 'ui/resource-teardown') && m.id !== undefined)
      send({ jsonrpc: '2.0', id: m.id, result: {} });
  });

  send({ jsonrpc: '2.0', id: 1, method: 'ui/initialize', params: {
    protocolVersion: '2026-01-26', appInfo: { name: 'livesearch-bridge', version: '1' }, appCapabilities: { availableDisplayModes: ['inline'] } } });
})();
`;

export const VIEW_SCRIPT_HASH: string = 'sha256-nRXGETzUz3Fd6lfu+ftjwhIptpT1T5aP87KxyoyUgMo=';
export const VIEW_STYLE_HASH: string = 'sha256-0e3ZgTKVqQMO598+Y3HUOBUrFcje8dWDAZJMogjxi2k=';

export const VIEW_CSP: string = `default-src 'none'; script-src '${VIEW_SCRIPT_HASH}'; style-src '${VIEW_STYLE_HASH}'; base-uri 'none'; form-action 'none'`;

export const VIEW_HTML: string = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${VIEW_CSP}">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>livesearch-bridge results</title>
<style>${VIEW_STYLE}</style>
</head>
<body>
<main id="view"><p>Waiting for the result.</p></main>
<script>${VIEW_SCRIPT}</script>
</body>
</html>
`;
