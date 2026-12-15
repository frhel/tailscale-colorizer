#!/usr/bin/env node
// Smoke test for Tailscale Tag Colorizer.
// Zero dependencies: spawns headless Chrome, drives it over CDP with Node's
// built-in fetch/WebSocket, and runs content.js against a replica Tailscale
// machine table (not a live login).
// Usage: node test/smoke.mjs   (CHROME=/path/to/chrome overrides the binary)

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const norm = (s) => String(s || '').replace(/\s+/g, '').toLowerCase();

// ── Syntax gate ────────────────────────────────────────────────────────────
for (const f of ['content.js', 'popup.js', 'background.js']) {
  const r = spawnSync(process.execPath, ['--check', path.join(ROOT, f)], { encoding: 'utf8' });
  if (r.status !== 0) {
    console.error(`✗ node --check ${f}\n${r.stderr}`);
    process.exit(1);
  }
}
console.log('✓ node --check (content.js, popup.js, background.js)');

// ── Chrome launcher ────────────────────────────────────────────────────────
function findChrome() {
  if (process.env.CHROME) return process.env.CHROME;
  const base = path.join(os.homedir(), '.cache', 'puppeteer', 'chrome');
  let entries = [];
  try { entries = fs.readdirSync(base).sort().reverse(); } catch {}
  for (const dir of entries) {
    const p = path.join(base, dir, 'chrome-linux64', 'chrome');
    if (fs.existsSync(p)) return p;
  }
  throw new Error('No Chrome found. Set CHROME=/path/to/chrome and re-run.');
}

function launchChrome() {
  const bin = findChrome();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-smoke-'));
  const proc = spawn(bin, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  const wsUrl = new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error('Chrome did not report a DevTools endpoint')), 10000);
    proc.stderr.on('data', (chunk) => {
      buf += chunk.toString();
      const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
    proc.on('exit', (code) => { clearTimeout(timer); reject(new Error(`Chrome exited early (${code})`)); });
  });
  return { proc, profile, wsUrl };
}

// ── Minimal CDP client ─────────────────────────────────────────────────────
class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.waiters = [];
    this.errors = [];
    ws.addEventListener('message', (e) => {
      const msg = JSON.parse(e.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
      } else if (msg.method) {
        if (msg.method === 'Runtime.exceptionThrown') {
          this.errors.push(msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text || 'exception');
        }
        const i = this.waiters.findIndex((w) => w.method === msg.method);
        if (i !== -1) { const [w] = this.waiters.splice(i, 1); w.resolve(msg.params); }
      }
    });
  }
  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((res, rej) => {
      ws.addEventListener('open', res, { once: true });
      ws.addEventListener('error', rej, { once: true });
    });
    return new CDP(ws);
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  waitEvent(method, timeout = 5000) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), timeout);
      this.waiters.push({ method, resolve: (p) => { clearTimeout(t); resolve(p); } });
    });
  }
}

let cdp = null;

async function ev(expression) {
  const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) {
    throw new Error('Page exception: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
  }
  return r.result.value;
}

// ── Page-side stub + replica table ─────────────────────────────────────────
function setupExpr(settings, rows) {
  return `(() => {
    const state = { stored: { tsColorizerSettings: ${JSON.stringify(settings)} }, listeners: [], msgListeners: [], setCalls: 0 };
    window.chrome = {
      runtime: { id: 'smoke', onMessage: { addListener(fn) { state.msgListeners.push(fn); } } },
      storage: {
        local: {
          get: async (k) => ({ [k]: structuredClone(state.stored[k]) }),
          set: async (obj) => {
            const old = state.stored.tsColorizerSettings;
            state.stored = Object.assign({}, state.stored, structuredClone(obj));
            state.setCalls++;
            for (const l of state.listeners) {
              l({ tsColorizerSettings: { oldValue: old, newValue: structuredClone(state.stored.tsColorizerSettings) } }, 'local');
            }
          },
        },
        onChanged: { addListener(fn) { state.listeners.push(fn); } },
      },
    };
    window.__t = {
      getSettings: () => state.stored.tsColorizerSettings,
      getSetCalls: () => state.setCalls,
      fireChange(next) {
        const old = state.stored.tsColorizerSettings;
        state.stored.tsColorizerSettings = structuredClone(next);
        for (const l of state.listeners) {
          l({ tsColorizerSettings: { oldValue: old, newValue: structuredClone(next) } }, 'local');
        }
      },
      sendMessage(msg) {
        return new Promise((resolve) => {
          let settled = false;
          const done = (v) => { if (!settled) { settled = true; resolve(v); } };
          for (const l of state.msgListeners) l(msg, {}, done);
          setTimeout(() => done(null), 2000);
        });
      },
    };
    const mkRow = (spec) => {
      const tr = document.createElement('tr');
      tr.dataset.name = spec.name;
      const td = document.createElement('td');
      for (const tag of spec.tags || []) {
        const pill = document.createElement('div');
        pill.className = 'rounded-full px-2 py-1';
        const lbl = document.createElement('span');
        lbl.className = 'text-text-muted';
        lbl.textContent = 'tag:';
        const val = document.createElement('span');
        val.className = 'font-medium';
        val.textContent = tag;
        pill.append(lbl, val);
        td.append(pill);
      }
      tr.append(td);
      return tr;
    };
    const table = document.createElement('table');
    table.className = 'tb';
    const tbody = document.createElement('tbody');
    for (const r of ${JSON.stringify(rows)}) tbody.append(mkRow(r));
    table.append(tbody);
    document.body.append(table);
  })()`;
}

const SNAP = `JSON.stringify(Array.from(document.querySelectorAll('table.tb tbody tr')).map((tr) => ({
  name: tr.dataset.name,
  colored: tr.getAttribute('data-ts-colorized'),
  boxShadow: tr.style.boxShadow,
  paddingLeft: tr.style.paddingLeft,
  bg: tr.style.backgroundColor,
  pills: Array.from(tr.querySelectorAll('.rounded-full')).map((p) => ({
    attr: p.getAttribute('data-ts-pill'),
    border: p.style.borderColor,
    bg: p.style.backgroundColor,
  })),
})))`;

async function snap() {
  return JSON.parse(await ev(SNAP));
}

function addRowExpr(name, tag) {
  return `(() => {
    const tr = document.createElement('tr'); tr.dataset.name = ${JSON.stringify(name)};
    const td = document.createElement('td');
    const pill = document.createElement('div'); pill.className = 'rounded-full';
    const l = document.createElement('span'); l.className = 'text-text-muted'; l.textContent = 'tag:';
    const v = document.createElement('span'); v.className = 'font-medium'; v.textContent = ${JSON.stringify(tag)};
    pill.append(l, v); td.append(pill); tr.append(td);
    document.querySelector('table.tb tbody').append(tr);
  })()`;
}

const contentSrc = fs.readFileSync(path.join(ROOT, 'content.js'), 'utf8');
const DEFAULTS = {
  enabled: true, sortEnabled: false, sortMode: 'frequency', rules: [],
  hiddenTags: [], highlightMode: 'border-left', bgOpacity: 0.10,
};
const S = (o) => ({ ...DEFAULTS, ...o });

const FRESH_PAGE = 'data:text/html,%3C!doctype%20html%3E%3Chtml%3E%3Chead%3E%3C%2Fhead%3E%3Cbody%3E%3C%2Fbody%3E%3C%2Fhtml%3E';

let failed = 0;

async function runScenario(name, settings, rows, body) {
  const loaded = cdp.waitEvent('Page.loadEventFired');
  await cdp.send('Page.navigate', { url: FRESH_PAGE });
  await loaded;
  await ev(setupExpr(settings, rows));
  await ev(contentSrc);
  await wait(30);
  cdp.errors.length = 0;

  const checks = [];
  const t = {
    ev,
    wait,
    check(cond, label, detail) {
      checks.push({ ok: !!cond, label, extra: cond ? '' : String(detail ?? '') });
    },
  };
  try {
    await body(t);
  } catch (err) {
    checks.push({ ok: false, label: 'scenario threw', extra: err.message });
  }
  if (cdp.errors.length) {
    checks.push({ ok: false, label: 'uncaught page exception', extra: cdp.errors.join(' | ') });
  }
  for (const c of checks) {
    console.log(`${c.ok ? '✓' : '✗'} ${name}: ${c.label}${c.ok ? '' : ' — ' + c.extra}`);
  }
  if (!checks.every((c) => c.ok)) failed++;
}

// ── Launch Chrome ──────────────────────────────────────────────────────────
const chromeInfo = launchChrome();
let cleaned = false;
function cleanup() {
  if (cleaned) return;
  cleaned = true;
  try { cdp && cdp.ws.close(); } catch {}
  try { chromeInfo.proc.kill('SIGKILL'); } catch {}
  try { fs.rmSync(chromeInfo.profile, { recursive: true, force: true }); } catch {}
}
process.on('exit', cleanup);
process.on('SIGINT', () => { cleanup(); process.exit(130); });
process.on('SIGTERM', () => { cleanup(); process.exit(143); });
try {
  const port = new URL(await chromeInfo.wsUrl).port;
  let targets = [];
  for (let i = 0; i < 50 && targets.length === 0; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      targets = list.filter((t) => t.type === 'page');
    } catch {}
    if (!targets.length) await wait(100);
  }
  if (!targets.length) throw new Error('No page target on Chrome DevTools endpoint');
  cdp = await CDP.connect(targets[0].webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
} catch (err) {
  console.error('✗ ' + err.message);
  process.exit(1);
}

// ── Scenarios ──────────────────────────────────────────────────────────────

await runScenario('scan + auto-discovery', S({
  rules: [
    { tag: 'tag:prod', color: '#ef4444', sortable: true },
    { tag: 'tag:web', color: '#3b82f6', sortable: true },
  ],
}), [
  { name: 'a', tags: ['prod', 'web'] },
  { name: 'b', tags: ['dev'] },
], async (t) => {
  await t.wait(450); // let the 300ms save flush
  const s = await snap();
  const a = s.find((r) => r.name === 'a');
  const b = s.find((r) => r.name === 'b');
  t.check(a.colored === 'tag:prod,tag:web', 'row attr lists tags', a.colored);
  t.check(norm(a.pills[0].border).includes('rgb(239,68,68)'), 'prod pill border red', a.pills[0].border);
  t.check(norm(a.pills[0].bg).includes('rgba(239,68,68,0.12)'), 'prod pill bg tint', a.pills[0].bg);
  t.check(norm(a.pills[1].border).includes('rgb(59,130,246)'), 'web pill border blue', a.pills[1].border);
  t.check(
    norm(a.boxShadow).includes('rgb(239,68,68)') && norm(a.boxShadow).includes('rgb(59,130,246)'),
    'row stripes for both tags', a.boxShadow,
  );
  t.check(a.paddingLeft === '13px', 'row padding fits two stripes', a.paddingLeft);
  t.check(b.colored === 'tag:dev', 'dev row colorized via auto rule', b.colored);
  t.check(b.pills[0].attr === 'tag:dev' && !!b.pills[0].border, 'dev pill colored', JSON.stringify(b.pills));
  const cfg = JSON.parse(await ev('JSON.stringify(__t.getSettings())'));
  t.check(cfg.rules.some((r) => r.tag === 'tag:dev' && r.sortable === true), 'dev rule auto-created', JSON.stringify(cfg.rules));
  const sets = await ev('__t.getSetCalls()');
  t.check(sets >= 1, 'auto rule saved to storage', sets);
});

await runScenario('pill-only mode still sorts', S({
  highlightMode: 'pill-only', sortEnabled: true, sortMode: 'alphabetical',
  rules: [
    { tag: 'tag:zzz', color: '#ef4444', sortable: true },
    { tag: 'tag:aaa', color: '#3b82f6', sortable: true },
  ],
}), [
  { name: 'z', tags: ['zzz'] },
  { name: 'a', tags: ['aaa'] },
], async (t) => {
  const s = await snap();
  t.check(s.map((r) => r.name).join(',') === 'a,z', 'rows sorted alphabetically by tag', s.map((r) => r.name).join(','));
  t.check(
    s.every((r) => r.colored && r.boxShadow === '' && r.paddingLeft === '' && r.bg === ''),
    'no row styles in pill-only', JSON.stringify(s),
  );
  t.check(s.every((r) => r.pills[0].attr), 'pills still colored', JSON.stringify(s));
});

await runScenario('mode switch + colour repaint', S({
  rules: [{ tag: 'tag:prod', color: '#ef4444', sortable: true }],
}), [{ name: 'a', tags: ['prod'] }], async (t) => {
  const cfg = JSON.parse(await ev('JSON.stringify(__t.getSettings())'));
  let s = await snap();
  t.check(norm(s[0].boxShadow).includes('rgb(239,68,68)'), 'starts with border stripe', s[0].boxShadow);

  await ev(`__t.fireChange(${JSON.stringify({ ...cfg, highlightMode: 'bg-tint' })})`);
  s = await snap();
  t.check(s[0].boxShadow === '', 'border stripe removed on mode switch', s[0].boxShadow);
  t.check(norm(s[0].bg).includes('rgba(239,68,68,0.1)'), 'bg tint applied', s[0].bg);
  t.check(s[0].paddingLeft === '8px', 'bg-tint padding', s[0].paddingLeft);
  t.check((await ev('document.documentElement.classList.contains("ts-bg-highlight")')) === true, 'ts-bg-highlight class on', '');

  await ev(`__t.fireChange(${JSON.stringify({ ...cfg, highlightMode: 'pill-only' })})`);
  s = await snap();
  t.check(s[0].boxShadow === '' && s[0].bg === '' && s[0].paddingLeft === '', 'pill-only clears row styles', JSON.stringify(s[0]));
  t.check(s[0].colored === 'tag:prod', 'tag attr kept in pill-only', s[0].colored);
  t.check((await ev('document.documentElement.classList.contains("ts-bg-highlight")')) === false, 'ts-bg-highlight class off', '');

  const changed = { ...cfg, highlightMode: 'border-left', rules: [{ tag: 'tag:prod', color: '#0000ff', sortable: true }] };
  await ev(`__t.fireChange(${JSON.stringify(changed)})`);
  s = await snap();
  t.check(norm(s[0].pills[0].border).includes('rgb(0,0,255)'), 'pill repainted with new colour', s[0].pills[0].border);
  t.check(norm(s[0].boxShadow).includes('rgb(0,0,255)'), 'row stripe repainted with new colour', s[0].boxShadow);
});

await runScenario('invalid colour guard', S({
  rules: [
    { tag: 'tag:bad', color: 'not-a-colour', sortable: true },
    { tag: 'tag:nohash', color: 'fff', sortable: true },
    { tag: 'tag:good', color: '#22c55e', sortable: true },
  ],
}), [
  { name: 'bad', tags: ['bad'] },
  { name: 'nohash', tags: ['nohash'] },
  { name: 'mixed', tags: ['bad', 'good'] },
], async (t) => {
  const s = await snap();
  const bad = s.find((r) => r.name === 'bad');
  const nohash = s.find((r) => r.name === 'nohash');
  const mixed = s.find((r) => r.name === 'mixed');
  t.check(bad.pills[0].attr === null, 'invalid rule pill left untouched', JSON.stringify(bad.pills[0]));
  t.check(bad.boxShadow === '' && bad.bg === '' && bad.paddingLeft === '', 'invalid rule row has no styles', JSON.stringify(bad));
  t.check(nohash.pills[0].attr === null && nohash.boxShadow === '', 'hex without # rejected', JSON.stringify(nohash));
  const allStyle = await ev('JSON.stringify(Array.from(document.querySelectorAll("[style]")).map((e) => e.getAttribute("style")).join(";"))');
  t.check(!/NaN/.test(allStyle), 'no NaN in style attributes', allStyle);
  t.check(norm(mixed.boxShadow).includes('rgb(34,197,94)'), 'valid tag still stripes on mixed row', mixed.boxShadow);
  t.check(!!mixed.pills.find((p) => p.attr === 'tag:good'), 'valid pill colored on mixed row', JSON.stringify(mixed.pills));
});

await runScenario('zero pills sweeps leftovers', S({
  rules: [{ tag: 'tag:prod', color: '#ef4444', sortable: true }],
}), [{ name: 'a', tags: ['prod'] }], async (t) => {
  let s = await snap();
  t.check(s[0].colored === 'tag:prod' && !!s[0].boxShadow, 'starts colorized', JSON.stringify(s[0]));
  await ev("document.querySelectorAll('.rounded-full').forEach((e) => e.remove())");
  await ev('__t.sendMessage({ action: "rescan" })');
  s = await snap();
  t.check(s[0].colored === null, 'stale row attribute swept', JSON.stringify(s[0]));
  t.check(s[0].boxShadow === '' && s[0].bg === '' && s[0].paddingLeft === '', 'stale row styles cleared', JSON.stringify(s[0]));
});

await runScenario('hiddenTags tombstone', S({
  hiddenTags: ['tag:prod'],
  rules: [{ tag: 'tag:web', color: '#3b82f6', sortable: true }],
}), [{ name: 'a', tags: ['prod', 'web'] }], async (t) => {
  const s = await snap();
  t.check(!String(s[0].colored).includes('tag:prod'), 'hidden tag not colorized', s[0].colored);
  t.check(s[0].pills[0].attr === null, 'hidden pill untouched', JSON.stringify(s[0].pills[0]));
  const cfg = JSON.parse(await ev('JSON.stringify(__t.getSettings())'));
  t.check(!cfg.rules.some((r) => r.tag === 'tag:prod'), 'rule not resurrected', JSON.stringify(cfg.rules));
  await ev('__t.sendMessage({ action: "rescan" })');
  const cfg2 = JSON.parse(await ev('JSON.stringify(__t.getSettings())'));
  t.check(!cfg2.rules.some((r) => r.tag === 'tag:prod'), 'rescan does not resurrect', JSON.stringify(cfg2.rules));
});

await runScenario('force rescan after all rules deleted re-discovers tags', S({
  rules: [], hiddenTags: ['tag:prod'],
}), [{ name: 'a', tags: ['prod'] }], async (t) => {
  let s = await snap();
  t.check(s[0].colored === null, 'starts hidden', JSON.stringify(s[0]));
  await ev('__t.sendMessage({ action: "rescan" })');
  s = await snap();
  t.check(s[0].colored === 'tag:prod', 'rescan colors cleared tag', JSON.stringify(s[0]));
  await t.wait(450);
  const cfg = JSON.parse(await ev('JSON.stringify(__t.getSettings())'));
  t.check(cfg.rules.some((r) => r.tag === 'tag:prod'), 'rule re-created', JSON.stringify(cfg.rules));
  t.check(cfg.hiddenTags.length === 0, 'tombstones lifted', JSON.stringify(cfg.hiddenTags));
});

await runScenario('force rescan bypasses cooldown, keeps absent rules', S({
  rules: [
    { tag: 'tag:prod', color: '#ef4444', sortable: true },
    { tag: 'tag:ghost', color: '#123456', sortable: true },
  ],
}), [{ name: 'a', tags: ['prod'] }], async (t) => {
  await ev(addRowExpr('b', 'beta'));
  const resp = await ev('__t.sendMessage({ action: "rescan" })');
  t.check(resp && resp.ok === true, 'rescan responds ok', JSON.stringify(resp));
  const s = await snap();
  const b = s.find((r) => r.name === 'b');
  t.check(b.pills[0].attr === 'tag:beta', 'new row colored within cooldown', JSON.stringify(b));
  const cfg = JSON.parse(await ev('JSON.stringify(__t.getSettings())'));
  t.check(cfg.rules.some((r) => r.tag === 'tag:ghost'), 'absent-tag rule kept', JSON.stringify(cfg.rules));
});

await runScenario('observer scan + cooldown reschedule', S({
  rules: [{ tag: 'tag:prod', color: '#ef4444', sortable: true }],
}), [{ name: 'a', tags: ['prod'] }], async (t) => {
  await ev(addRowExpr('late', 'late'));
  await t.wait(150);
  let s = await snap();
  t.check(!s.find((r) => r.name === 'late').pills[0].attr, 'not colored before debounce', '');
  await t.wait(1400);
  s = await snap();
  t.check(
    s.find((r) => r.name === 'late').pills[0].attr === 'tag:late',
    'observer scan eventually colors new row', JSON.stringify(s.find((r) => r.name === 'late')),
  );
});

await runScenario('multi-tag stripes + averaged tint', S({
  highlightMode: 'both', bgOpacity: 0.15,
  rules: [
    { tag: 'tag:prod', color: '#ef4444', sortable: true },
    { tag: 'tag:web', color: '#3b82f6', sortable: true },
  ],
}), [
  { name: 'multi', tags: ['prod', 'web'] },
  { name: 'single', tags: ['prod'] },
], async (t) => {
  const s = await snap();
  const m = s.find((r) => r.name === 'multi');
  const one = s.find((r) => r.name === 'single');
  const bs = norm(m.boxShadow);
  const seps = (bs.match(/rgb\(0,0,0\)/g) || []).length;
  t.check(seps === 1 && bs.includes('rgb(239,68,68)') && bs.includes('rgb(59,130,246)'), 'two stripes with one black separator', m.boxShadow);
  t.check(bs.includes('-4px') && bs.includes('-9px'), 'stripe offsets 4px and 9px', m.boxShadow);
  t.check(m.paddingLeft === '13px', 'padding fits stripes', m.paddingLeft);
  t.check(norm(m.bg).includes('rgba(149,99,157,0.15)'), 'averaged tint', m.bg);
  t.check(norm(one.bg).includes('rgba(239,68,68,0.15)'), 'single-tag tint', one.bg);
});

await runScenario('frequency sort + sortable:false + untagged', S({
  sortEnabled: true, sortMode: 'frequency',
  rules: [
    { tag: 'tag:prod', color: '#ef4444', sortable: true },
    { tag: 'tag:web', color: '#3b82f6', sortable: true },
    { tag: 'tag:qa', color: '#22c55e', sortable: true },
    { tag: 'tag:skip', color: '#f59e0b', sortable: false },
  ],
}), [
  { name: 'A', tags: ['web'] },
  { name: 'B', tags: ['prod'] },
  { name: 'C', tags: ['prod', 'web'] },
  { name: 'D', tags: ['web', 'qa'] },
  { name: 'E', tags: [] },
  { name: 'F', tags: ['skip'] },
], async (t) => {
  const s = await snap();
  // web: A,C,D (3), prod: B,C (2), qa: D (1) → web group C, A, D by tags-join
  // tiebreak ('tag:prod,tag:web' < 'tag:web' < 'tag:web,tag:qa'); F has only a
  // non-sortable tag, so F joins untagged E, F at the bottom.
  t.check(s.map((r) => r.name).join(',') === 'C,A,D,B,E,F', 'frequency order', s.map((r) => r.name).join(','));
});

await runScenario('disable restores order + clears styles', S({
  sortEnabled: true, sortMode: 'alphabetical', highlightMode: 'bg-tint',
  rules: [
    { tag: 'tag:zzz', color: '#ef4444', sortable: true },
    { tag: 'tag:aaa', color: '#3b82f6', sortable: true },
  ],
}), [
  { name: 'z', tags: ['zzz'] },
  { name: 'a', tags: ['aaa'] },
], async (t) => {
  const cfg = JSON.parse(await ev('JSON.stringify(__t.getSettings())'));
  let s = await snap();
  t.check(s.map((r) => r.name).join(',') === 'a,z', 'sorted on init', s.map((r) => r.name).join(','));

  await ev(`__t.fireChange(${JSON.stringify({ ...cfg, enabled: false })})`);
  s = await snap();
  t.check(s.map((r) => r.name).join(',') === 'z,a', 'original order restored', s.map((r) => r.name).join(','));
  t.check(s.every((r) => r.colored === null && r.pills.every((p) => p.attr === null)), 'all colorization removed', JSON.stringify(s));
  t.check(s.every((r) => r.boxShadow === '' && r.bg === '' && r.paddingLeft === ''), 'row styles cleared', JSON.stringify(s));
  t.check((await ev('document.documentElement.classList.contains("ts-bg-highlight")')) === false, 'bg class removed', '');

  await ev(`__t.fireChange(${JSON.stringify({ ...cfg, enabled: true })})`);
  s = await snap();
  t.check(
    s.map((r) => r.name).join(',') === 'a,z' && s.every((r) => !!r.colored),
    're-enable repaints + sorts', s.map((r) => r.name + ':' + r.colored).join(' '),
  );
});

await runScenario('own mutations discarded after observer scan', S({
  sortEnabled: false, sortMode: 'alphabetical',
  rules: [
    { tag: 'tag:aaa', color: '#3b82f6', sortable: true },
    { tag: 'tag:zzz', color: '#ef4444', sortable: true },
  ],
}), [
  { name: 'z', tags: ['zzz'] },
  { name: 'a', tags: ['aaa'] },
], async (t) => {
  const cfg = JSON.parse(await ev('JSON.stringify(__t.getSettings())'));
  await ev(`__t.fireChange(${JSON.stringify({ ...cfg, sortEnabled: true })})`);
  let s = await snap();
  t.check(s.map((r) => r.name).join(',') === 'a,z', 'sort on enabling sort', s.map((r) => r.name).join(','));
  // An unwanted follow-up scan would repaint this marker.
  await ev('document.querySelector(\'[data-ts-pill="tag:aaa"]\').style.borderColor = "rgb(1, 2, 3)"');
  await t.wait(1600);
  const color = await ev('document.querySelector(\'[data-ts-pill="tag:aaa"]\').style.borderColor');
  t.check(norm(color) === 'rgb(1,2,3)', 'no follow-up scan for own row moves', color);
  const sets = await ev('__t.getSetCalls()');
  t.check(sets === 0, 'nothing saved during idle', sets);
});

async function runPopupRescan() {
  const loaded = cdp.waitEvent('Page.loadEventFired');
  await cdp.send('Page.navigate', { url: FRESH_PAGE });
  await loaded;
  const html = fs.readFileSync(path.join(ROOT, 'popup.html'), 'utf8');
  const body = html.slice(html.indexOf('<body>') + 6, html.indexOf('<script src="popup.js">'));
  const popupSrc = fs.readFileSync(path.join(ROOT, 'popup.js'), 'utf8');
  const checks = [];
  try {
    await ev(`(() => {
      document.body.innerHTML = ${JSON.stringify(body)};
      const state = { stored: { tsColorizerSettings: {
        enabled: true,
        rules: [{ tag: 'tag:prod', color: '#ef4444' }],
        hiddenTags: ['tag:old'],
      } }, sent: [] };
      window.chrome = {
        storage: {
          local: {
            get: async (k) => ({ [k]: structuredClone(state.stored[k]) }),
            set: (obj) => { state.stored = Object.assign({}, state.stored, structuredClone(obj)); },
          },
          onChanged: { addListener() {} },
        },
        tabs: {
          query: async () => [{ id: 7 }],
          sendMessage: (id, msg) => new Promise((resolve) => {
            state.sent.push({ id, msg });
            setTimeout(() => resolve({}), 30);
          }),
        },
        runtime: { id: 'popup-smoke' },
      };
      state.closed = 0;
      window.close = () => { state.closed++; };
      window.__p = state;
    })()`);
    await ev(popupSrc);
    await wait(50);
    checks.push({ ok: (await ev("document.getElementById('resetBtn')")) === null, label: 'no Clear all rules button', extra: '' });
    await ev("document.getElementById('scanBtn').click()");
    checks.push({ ok: (await ev("document.getElementById('scanBtn').textContent")) === 'Scanning...', label: 'button shows progress', extra: '' });
    await wait(80);
    const sent = JSON.parse(await ev('JSON.stringify(__p.sent)'));
    checks.push({
      ok: sent.length === 1 && sent[0].id === 7 && sent[0].msg.action === 'rescan',
      label: 'Force rescan messages the tab', extra: JSON.stringify(sent),
    });
    checks.push({ ok: (await ev("document.getElementById('scanBtn').textContent")) === 'Force rescan', label: 'button label restored', extra: '' });
    await ev("document.hasFocus = () => false; window.dispatchEvent(new Event('blur'));");
    await wait(140);
    checks.push({ ok: (await ev('__p.closed')) === 1, label: 'closes when focus leaves', extra: await ev('__p.closed') });
    await ev("window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));");
    checks.push({ ok: (await ev('__p.closed')) === 2, label: 'closes on Escape', extra: await ev('__p.closed') });
  } catch (err) {
    checks.push({ ok: false, label: 'popup scenario threw', extra: err.message });
  }
  for (const c of checks) {
    console.log(`${c.ok ? '✓' : '✗'} popup force rescan: ${c.label}${c.ok ? '' : ' — ' + c.extra}`);
  }
  if (!checks.every((c) => c.ok)) failed++;
}
await runPopupRescan();

if (failed) {
  console.error(`\n${failed} scenario(s) failed`);
  cleanup();
  process.exit(1);
}
console.log('\nAll smoke checks passed.');
cleanup();
process.exit(0);
