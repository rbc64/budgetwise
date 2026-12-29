// Budget Wise server (Cloudflare Worker)
// - POST /sync     saves the reminder list for the signed-in Telegram user (KV)
// - POST /test     sends a test reminder to the user now
// - POST /receipt  stores a receipt photo by sending it to the user's Budget Wise chat; returns its file id
// - GET  /photo    returns a stored receipt photo
// - POST /org      shared Organization books: create, sync, invite, join, kick, leave, stop, mine
// - cron (daily)   sends reminders for bills, money owed to the user and unpaid invoices
// Needs: secret BOT_TOKEN, KV binding BW, Durable Object binding ORG (class Org). Optional var APP_URL.
// Every request must carry Telegram's signed initData, checked against BOT_TOKEN.

const APP = 'https://rbc64.github.io/budgetwise/';
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' };
const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'Content-Type': 'application/json', ...CORS } });
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');

async function verify(initData, token) {
  if (!initData || !token) return null;
  const p = new URLSearchParams(initData), hash = p.get('hash');
  if (!hash) return null;
  p.delete('hash');
  const dcs = [...p.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${k}=${v}`).join('\n');
  const enc = new TextEncoder();
  const k1 = await crypto.subtle.importKey('raw', enc.encode('WebAppData'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const secret = await crypto.subtle.sign('HMAC', k1, enc.encode(token));
  const k2 = await crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  if (hex(await crypto.subtle.sign('HMAC', k2, enc.encode(dcs))) !== hash) return null;
  const age = Date.now() / 1000 - Number(p.get('auth_date') || 0);
  if (!(age < 30 * 86400)) return null; // a Mini App can stay open for a long time; accept up to 30 days
  try { const u = JSON.parse(p.get('user') || 'null'); return u && u.id ? u : null; } catch { return null; }
}

const tg = (env, method, body) => fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`,
  body instanceof FormData ? { method: 'POST', body } : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  .then(r => r.json());

const money = (n, c) => (Number(n) < 0 ? '−' : '') + (c === 'USD' ? '$' : c === 'NGN' ? '₦' : c === 'CAD' ? 'C$' : c === 'GBP' ? '£' : 'GH¢ ') + Math.abs(Number(n || 0)).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const ymd = d => d.toISOString().slice(0, 10);
const addDays = (s, n) => { const d = new Date(s + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return ymd(d); };
const nice = s => new Date(s + 'T00:00:00Z').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });

// Build the reminder text for one user on one day. Returns '' when nothing is due.
export function recap(rec) {
  const s = rec && rec.sum;
  if (!s || rec.recap === false) return '';
  const m = new Date((s.month || '2026-01') + '-01T00:00:00Z').toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const g = n => money(n, 'GHS'), d = (s.bud || 0) - (s.act || 0);
  const L = [`Budget Wise: your ${m} recap`, '',
    `Spent ${g(s.act)} of ${g(s.bud)} budgeted (${d >= 0 ? g(d) + ' under' : g(-d) + ' over'})`,
    `Money in: ${g(s.in)}`,
    `Owed to you: ${g(s.owed)} · You owe: ${g(s.iowe)}`,
    `Cash position: ${g(s.cp)}`];
  if (s.inv) L.push(`Investments: ${g(s.inv)} · Overall total: ${g((s.cp || 0) + s.inv)}`);
  L.push('', 'Open Budget Wise and tap Start new month when you are ready.');
  return L.join('\n');
}

export function digest(rec, todayStr) {
  if (!rec || rec.on === false) return '';
  const lead = Math.max(0, Math.min(14, Number(rec.days ?? 2)));
  const soon = addDays(todayStr, lead), month = todayStr.slice(0, 7);
  const [y, m] = todayStr.split('-').map(Number), last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const lines = [];
  for (const b of rec.bills || []) {
    if (!b.d) continue;
    const day = Math.min(Number(b.d), last), due = `${month}-${String(day).padStart(2, '0')}`;
    const paid = b.u && rec.month === month;
    if (paid) continue;
    if (due === todayStr) lines.push(`• ${b.n}: ${money(b.a, b.c)} is due today`);
    else if (lead && due === soon) lines.push(`• ${b.n}: ${money(b.a, b.c)} is due ${nice(due)}`);
  }
  for (const o of rec.owed || []) {
    if (!o.due) continue;
    if (o.due === todayStr) lines.push(`• ${o.n} promised to pay you ${money(o.a, o.c)} today`);
    else if (lead && o.due === soon) lines.push(`• ${o.n} owes you ${money(o.a, o.c)}, due ${nice(o.due)}`);
    else if (o.due === addDays(todayStr, -1)) lines.push(`• ${o.n} was due to pay you ${money(o.a, o.c)} yesterday`);
  }
  for (const o of rec.iowe || []) {
    if (!o.due) continue;
    if (o.due === todayStr) lines.push(`• You owe ${o.n} ${money(o.a, o.c)}, due today`);
    else if (lead && o.due === soon) lines.push(`• You owe ${o.n} ${money(o.a, o.c)}, due ${nice(o.due)}`);
  }
  for (const m of rec.mat || []) {
    if (!m.due) continue;
    if (m.due === todayStr) lines.push(`• Your investment ${m.n} (${money(m.a, m.c)}) matures today`);
    else if (lead && m.due === soon) lines.push(`• Your investment ${m.n} (${money(m.a, m.c)}) matures ${nice(m.due)}`);
  }
  for (const i of rec.inv || []) {
    if (!i.due) continue;
    if (i.due === todayStr) lines.push(`• Invoice ${i.no} to ${i.cl || 'your client'} (${money(i.a, i.c)}) is due today`);
    else if (i.due === addDays(todayStr, -1)) lines.push(`• Invoice ${i.no} to ${i.cl || 'your client'} (${money(i.a, i.c)}) is now overdue`);
  }
  return lines.length ? `Budget Wise reminders\n\n${lines.join('\n')}` : '';
}

const openBtn = env => ({ inline_keyboard: [[{ text: 'Open Budget Wise', web_app: { url: env.APP_URL || APP } }]] });

async function quotes(syms) {
  const quotes = {};
  const tv = syms.filter(s => s.startsWith('tv:')).map(s => s.slice(3).toUpperCase());
  if (tv.length) {
    try {
      const r = await fetch('https://scanner.tradingview.com/global/scan', { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0' },
        body: JSON.stringify({ symbols: { tickers: tv }, columns: ['close', 'currency', 'description', 'change'] }) });
      const j = await r.json();
      for (const row of j.data || []) { const [p, c, d, ch] = row.d; if (p != null) quotes['tv:' + row.s] = { price: p, cur: c, name: d, change: ch, src: 'TradingView' }; }
    } catch (e) {}
  }
  for (const s of syms.filter(s => s.startsWith('y:') || (s.startsWith('tv:') && !quotes[s.toUpperCase().replace(/^TV:/, 'tv:')]))) {
    let ysym = s.startsWith('y:') ? s.slice(2) : null;
    if (!ysym) continue;
    try {
      const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ysym)}?range=1d&interval=1d`, { headers: { 'User-Agent': 'Mozilla/5.0' } });
      const m = (await r.json()).chart.result[0].meta, pc = m.chartPreviousClose || m.previousClose;
      quotes[s] = { price: m.regularMarketPrice, cur: m.currency, name: m.longName || m.shortName || ysym, change: pc ? (m.regularMarketPrice / pc - 1) * 100 : null, src: 'Yahoo Finance' };
    } catch (e) {}
  }
  // London shares are quoted in pence; show them in pounds.
  for (const q of Object.values(quotes)) if (q.cur === 'GBp' || q.cur === 'GBX') { q.price = +(q.price / 100).toFixed(6); q.cur = 'GBP'; }
  const out = {};
  for (const s of syms) { const k = s.startsWith('tv:') ? 'tv:' + s.slice(3).toUpperCase() : s; if (quotes[k]) out[s] = quotes[k]; }
  return out;
}

// Price alerts: fire once when a price crosses the level, re-arm when it moves back.
async function checkAlerts(env) {
  const recs = [];
  let cursor;
  do { const page = await env.BW.list({ prefix: 'u:', cursor });
    for (const k of page.keys) { const r = JSON.parse((await env.BW.get(k.name)) || 'null'); if (r && (r.alerts || []).length) recs.push(r); }
    cursor = page.list_complete ? undefined : page.cursor; } while (cursor);
  if (!recs.length) return;
  const syms = [...new Set(recs.flatMap(r => r.alerts.map(a => a.sym)))];
  const q = await quotes(syms);
  for (const r of recs) {
    const fk = 'af:' + r.chat, fired = JSON.parse((await env.BW.get(fk)) || '{}');
    let changed = false;
    for (const a of r.alerts) {
      const p = q[a.sym] && q[a.sym].price; if (p == null) continue;
      for (const [side, lvl] of [['above', a.above], ['below', a.below]]) {
        if (lvl == null || lvl === '') continue;
        const key = `${a.sym}|${side}|${lvl}`, hit = side === 'above' ? p >= lvl : p <= lvl;
        if (hit && !fired[key]) {
          fired[key] = 1; changed = true;
          const cur = q[a.sym].cur, fmt = n => (cur === 'NGN' ? '₦' : cur === 'USD' ? '$' : cur === 'CAD' ? 'C$' : cur === 'GBP' ? '£' : cur === 'GHS' ? 'GH¢ ' : cur + ' ') + Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 });
          await tg(env, 'sendMessage', { chat_id: r.chat, text: `Price alert: ${a.name || a.sym} is ${fmt(p)}, ${side} your ${fmt(lvl)} level.`, reply_markup: openBtn(env) });
        } else if (!hit && fired[key]) { delete fired[key]; changed = true; }
      }
    }
    if (changed) await env.BW.put(fk, JSON.stringify(fired));
  }
}

// ---------- Shared Organization books ----------
// One Durable Object per organization. Every section, line, entry and person is its own row with a revision,
// so two people adding entries at the same moment never overwrite each other.
const ABC = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const rnd = n => { let o = ''; while (o.length < n) for (const b of crypto.getRandomValues(new Uint8Array(n * 2))) if (b < 248 && o.length < n) o += ABC[b % 31]; return o; };
const KINDS = ['m', 's', 'l', 'x', 'p']; // meta, section, line, entry (transaction), person
export class Org {
  constructor(state, env) { this.state = state; this.sql = state.storage.sql; this.env = env; }
  q(s, ...a) { return this.sql.exec(s, ...a).toArray(); }
  live() { return this.q("SELECT name FROM sqlite_master WHERE type='table' AND name='mem'").length > 0; }
  rev() { return this.q('SELECT COALESCE(MAX(rev),0) r FROM ent')[0].r; }
  members() { return this.q('SELECT uid,name,role FROM mem ORDER BY at').map(m => ({ id: m.uid, n: m.name, r: m.role })); }
  apply(ops, by) {
    let rev = this.rev();
    for (const [t, id, v] of ops) {
      rev++;
      // A deleted row stays as an empty marker so other devices learn about the deletion.
      this.sql.exec('INSERT INTO ent(t,id,v,rev,by) VALUES(?,?,?,?,?) ON CONFLICT(t,id) DO UPDATE SET v=excluded.v,rev=excluded.rev,by=excluded.by', t, id, v == null ? null : JSON.stringify(v), rev, by);
    }
  }
  changes(since, role) {
    let rows = this.q('SELECT t,id,v,by FROM ent WHERE rev>? ORDER BY seq', since);
    if (role === 'view') {
      // View-only people never receive who gave: no people, and no names, notes or photos on money coming in.
      const inn = new Set(this.q("SELECT v FROM ent WHERE t='s' AND v IS NOT NULL").map(r => JSON.parse(r.v)).filter(x => x.f === 'in').map(x => x.k));
      const out = new Set(this.q("SELECT v FROM ent WHERE t='l' AND v IS NOT NULL").map(r => JSON.parse(r.v)).filter(x => !inn.has(x.s)).map(x => x.id));
      rows = rows.filter(r => r.t !== 'p').map(r => { if (r.t !== 'x' || !r.v) return r; const v = JSON.parse(r.v); delete v.m; if (!out.has(v.l)) { delete v.rc; v.n = ''; } return { ...r, v: JSON.stringify(v) }; });
    }
    return rows.map(r => [r.t, r.id, r.v == null ? null : JSON.parse(r.v), r.by]);
  }
  async fetch(req) {
    const b = await req.json(), u = b.u, bad = (e, s = 400) => json({ error: e }, s);
    if (b.a === 'create') {
      if (this.live()) return bad('taken', 409);
      this.sql.exec('CREATE TABLE ent(seq INTEGER PRIMARY KEY AUTOINCREMENT,t TEXT,id TEXT,v TEXT,rev INTEGER,by TEXT,UNIQUE(t,id))');
      this.sql.exec('CREATE INDEX er ON ent(rev)');
      this.sql.exec('CREATE TABLE inv(code TEXT PRIMARY KEY,role TEXT,exp INTEGER)');
      this.sql.exec('CREATE TABLE mem(uid TEXT PRIMARY KEY,name TEXT,role TEXT,at INTEGER)');
      this.sql.exec('INSERT INTO mem VALUES(?,?,?,?)', u.id, u.name, 'owner', Date.now());
      return json({ ok: true });
    }
    if (!this.live()) return json({ error: 'These shared books are no longer available.', gone: true }, 404);
    if (b.a === 'join') {
      this.sql.exec('DELETE FROM inv WHERE exp<?', Date.now());
      const i = this.q('SELECT role FROM inv WHERE code=?', b.code)[0];
      if (!i) return bad('That code is not right, or it has already been used.');
      const me = this.q('SELECT role FROM mem WHERE uid=?', u.id)[0];
      if (me && me.role === 'owner') return bad('You already own these books.');
      if (!me && this.members().length >= 30) return bad('These books already have 30 people.');
      this.sql.exec('DELETE FROM inv WHERE code=?', b.code);
      this.sql.exec('INSERT INTO mem VALUES(?,?,?,?) ON CONFLICT(uid) DO UPDATE SET role=excluded.role,name=excluded.name', u.id, u.name, i.role, Date.now());
      const nm = this.q("SELECT v FROM ent WHERE t='m'")[0], own = this.q("SELECT uid FROM mem WHERE role='owner'")[0];
      return json({ ok: true, role: i.role, name: nm && nm.v ? JSON.parse(nm.v).name : 'Organization', owner: own.uid });
    }
    const me = this.q('SELECT role FROM mem WHERE uid=?', u.id)[0];
    if (!me) return json({ error: 'You no longer have access to these books.', gone: true }, 403);
    const role = me.role;
    if (b.a === 'sync') {
      if (b.role && b.role !== role) return json({ reset: true, role });
      const ops = Array.isArray(b.ops) ? b.ops : [];
      if (ops.length) {
        if (role === 'view') return bad('You can only view these books.', 403);
        if (ops.length > 400) return bad('Too many changes at once');
        for (const o of ops) if (!Array.isArray(o) || !KINDS.includes(o[0]) || typeof o[1] !== 'string' || !o[1] || o[1].length > 40 || (o[2] != null && (typeof o[2] !== 'object' || JSON.stringify(o[2]).length > 6000))) return bad('A change could not be read');
        if (this.q('SELECT COUNT(*) n FROM ent')[0].n + ops.length > 40000) return bad('These books are full');
        this.state.storage.transactionSync(() => this.apply(ops, u.name));
      }
      const rev = this.rev(), since = Math.max(0, Number(b.since) || 0);
      return json({ rev, role, ch: this.changes(since, role), mem: this.members() });
    }
    if (b.a === 'leave') {
      if (role === 'owner') return bad('The owner can stop sharing instead.');
      this.sql.exec('DELETE FROM mem WHERE uid=?', u.id);
      return json({ ok: true });
    }
    if (role !== 'owner') return bad('Only the owner can do that.', 403);
    if (b.a === 'invite') {
      this.sql.exec('DELETE FROM inv WHERE exp<?', Date.now());
      if (this.q('SELECT COUNT(*) n FROM inv')[0].n >= 20) return bad('There are already 20 unused codes. They expire after 7 days.');
      const code = rnd(8);
      this.sql.exec('INSERT INTO inv VALUES(?,?,?)', code, b.role === 'edit' ? 'edit' : 'view', Date.now() + 7 * 864e5);
      return json({ code });
    }
    if (b.a === 'kick') {
      if (String(b.uid) === u.id) return bad('You own these books.');
      this.sql.exec('DELETE FROM mem WHERE uid=?', String(b.uid));
      return json({ ok: true, mem: this.members() });
    }
    if (b.a === 'stop') {
      const ids = this.members().map(m => m.id);
      await this.state.storage.deleteAll();
      return json({ ok: true, ids });
    }
    return bad('not found', 404);
  }
}

// Which shared books each person belongs to, so a lost link can be restored.
async function mine(env, uid, fn) {
  const k = 'om:' + uid, L = JSON.parse((await env.BW.get(k)) || '[]');
  if (!fn) return L;
  const N = fn(L);
  if (N.length) await env.BW.put(k, JSON.stringify(N)); else await env.BW.delete(k);
}
async function orgRoute(req, env) {
  const b = await req.json(), t = await verify(b.init, env.BOT_TOKEN);
  if (!t) return json({ error: 'not signed in' }, 401);
  if (!env.ORG) return json({ error: 'Sharing is not set up yet' }, 503);
  const u = { id: String(t.id), name: [t.first_name, t.last_name].filter(Boolean).join(' ').slice(0, 60) || 'Someone' };
  const call = async (id, o) => { const r = await env.ORG.get(env.ORG.idFromName(id)).fetch('https://org/', { method: 'POST', body: JSON.stringify({ ...o, u }) }); return { s: r.status, j: await r.json() }; };
  if (b.a === 'mine') return json({ list: await mine(env, u.id) });
  if (b.a === 'create') {
    for (let i = 0; i < 4; i++) {
      const id = rnd(8), r = await call(id, { a: 'create' });
      if (r.s === 409) continue;
      if (r.s === 200) await mine(env, u.id, L => [...L, { id, n: String(b.name || 'Organization').slice(0, 80) }].slice(-20));
      return json(r.s === 200 ? { id, role: 'owner' } : r.j, r.s);
    }
    return json({ error: 'Try again' }, 500);
  }
  let id = String(b.id || ''), code;
  if (b.a === 'join') { const c = String(b.code || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); if (c.length !== 16) return json({ error: 'The code has 16 letters and numbers.' }, 400); id = c.slice(0, 8); code = c.slice(8); }
  if (!/^[A-Z0-9]{8}$/.test(id)) return json({ error: 'not found' }, 404);
  if (!['sync', 'join', 'invite', 'kick', 'leave', 'stop'].includes(b.a)) return json({ error: 'not found' }, 404);
  const r = await call(id, { a: b.a, code, role: b.role, uid: b.uid, ops: b.ops, since: b.since });
  if (r.s === 404 && b.a === 'join') return json({ error: 'That code is not right, or sharing was stopped.' }, 400);
  if (r.s === 200) {
    const drop = L => L.filter(x => x.id !== id);
    if (b.a === 'join') {
      await mine(env, u.id, L => [...drop(L), { id, n: r.j.name }].slice(-20));
      await tg(env, 'sendMessage', { chat_id: r.j.owner, text: `${u.name} joined ${r.j.name} in Budget Wise. They can ${r.j.role === 'edit' ? 'add and edit entries' : 'view only'}.` }).catch(() => {});
      return json({ id, role: r.j.role, name: r.j.name });
    }
    if (b.a === 'invite') return json({ code: (id + r.j.code).match(/.{4}/g).join('-') });
    if (b.a === 'leave') await mine(env, u.id, drop);
    if (b.a === 'kick') await mine(env, String(b.uid), drop);
    if (b.a === 'stop') { for (const m of r.j.ids) await mine(env, m, drop); return json({ ok: true }); }
  }
  return json(r.j, r.s);
}

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
    const url = new URL(req.url);
    try {
      if (req.method === 'GET' && url.pathname === '/') return new Response('Budget Wise server is running.', { headers: CORS });

      if (req.method === 'GET' && url.pathname === '/search') {
        // Company search across Nigeria (NGX), Ghana (GSE) and global markets. Returns [{key, code, name, exch}]; key is what /quote accepts.
        const q = (url.searchParams.get('q') || '').trim().slice(0, 40);
        if (q.length < 2) return json({ results: [] });
        const H = { 'User-Agent': 'Mozilla/5.0', Origin: 'https://www.tradingview.com', Referer: 'https://www.tradingview.com/' };
        const clean = s => String(s || '').replace(/<\/?em>/g, '');
        const tvSearch = async (ex, label) => {
          try {
            const r = await fetch(`https://symbol-search.tradingview.com/symbol_search/v3/?text=${encodeURIComponent(q)}&exchange=${ex}&lang=en&search_type=stocks&domain=production`, { headers: H });
            const j = await r.json();
            return (j.symbols || []).slice(0, 8).map(s => ({ key: `tv:${ex}:${clean(s.symbol)}`, code: clean(s.symbol), name: clean(s.description), exch: label }));
          } catch (e) { return []; }
        };
        const ySearch = async () => {
          try {
            const r = await fetch(`https://query2.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(q)}&quotesCount=10&newsCount=0`, { headers: { 'User-Agent': 'Mozilla/5.0' } });
            const j = await r.json();
            return (j.quotes || []).filter(x => x.symbol && ['EQUITY', 'ETF', 'MUTUALFUND', 'CRYPTOCURRENCY'].includes(x.quoteType)).slice(0, 10)
              .map(s => ({ key: 'y:' + s.symbol, code: s.symbol, name: s.longname || s.shortname || s.symbol, exch: s.quoteType === 'CRYPTOCURRENCY' ? 'Crypto' : (s.exchDisp || s.exchange || 'Global') }));
          } catch (e) { return []; }
        };
        const [ng, gh, gl] = await Promise.all([tvSearch('NSENG', 'Nigerian Exchange (NGX)'), tvSearch('GSE', 'Ghana Stock Exchange'), ySearch()]);
        // Yahoo also lists some NGX/GSE names; keep the TradingView ones for those markets.
        const results = [...ng, ...gh, ...gl.filter(x => !/\.(LG|GH)$/i.test(x.code))];
        return json({ results });
      }

      if (req.method === 'GET' && url.pathname === '/quote') {
        // Public market prices. s = comma list of "tv:EXCHANGE:CODE" (NGX = NSENG, Ghana = GSE) or "y:SYMBOL" (Yahoo, e.g. AAPL, VOD.L).
        const syms = [...new Set((url.searchParams.get('s') || '').split(',').map(x => x.trim()).filter(Boolean))].slice(0, 40);
        if (!syms.length) return json({ quotes: {} });
        const cache = caches.default, key = new Request('https://quote.cache/' + encodeURIComponent(syms.slice().sort().join(',')));
        const hit = await cache.match(key);
        if (hit) return new Response(hit.body, { headers: { 'Content-Type': 'application/json', ...CORS } });
        const out = await quotes(syms);
        const res = new Response(JSON.stringify({ quotes: out, at: Date.now() }), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=300', ...CORS } });
        await cache.put(key, res.clone());
        return res;
      }

      if (req.method === 'GET' && url.pathname === '/photo') {
        const u = await verify(url.searchParams.get('init'), env.BOT_TOKEN);
        if (!u) return json({ error: 'not signed in' }, 401);
        const f = await tg(env, 'getFile', { file_id: url.searchParams.get('f') });
        if (!f.ok) return json({ error: 'photo not found' }, 404);
        const img = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${f.result.file_path}`);
        return new Response(img.body, { headers: { 'Content-Type': img.headers.get('Content-Type') || 'image/jpeg', 'Cache-Control': 'private, max-age=86400', ...CORS } });
      }

      if (req.method === 'POST' && url.pathname === '/org') return await orgRoute(req, env);

      if (req.method === 'POST' && url.pathname === '/receipt') {
        const form = await req.formData();
        const u = await verify(form.get('init'), env.BOT_TOKEN);
        if (!u) return json({ error: 'not signed in' }, 401);
        const photo = form.get('photo');
        if (!photo || typeof photo === 'string' || photo.size > 8e6) return json({ error: 'no photo, or larger than 8 MB' }, 400);
        const out = new FormData();
        out.append('chat_id', String(u.id));
        out.append('caption', String(form.get('caption') || 'Receipt').slice(0, 900));
        out.append('disable_notification', 'true');
        out.append('photo', photo, 'receipt.jpg');
        const r = await tg(env, 'sendPhoto', out);
        if (!r.ok) return json({ error: r.description || 'Telegram refused the photo' }, 502);
        const sizes = r.result.photo || [];
        return json({ file_id: sizes[sizes.length - 1].file_id, msg: r.result.message_id });
      }

      if (req.method === 'POST' && (url.pathname === '/pin/code' || url.pathname === '/pin/check')) {
        // Forgot PIN: send a one-time 6-digit code to the user's own Budget Wise chat, valid 10 minutes.
        const body = await req.json();
        const u = await verify(body.init, env.BOT_TOKEN);
        if (!u) return json({ error: 'not signed in' }, 401);
        const k = 'pc:' + u.id, sha = async s => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
        if (url.pathname === '/pin/code') {
          const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, '0');
          await env.BW.put(k, JSON.stringify({ h: await sha(code + u.id), tries: 0 }), { expirationTtl: 600 });
          const r = await tg(env, 'sendMessage', { chat_id: u.id, text: `Your Budget Wise PIN reset code is ${code}\n\nIt works for 10 minutes. If you did not ask for it, someone may have your phone open: ignore this message.` });
          return json(r.ok ? { ok: true } : { error: r.description }, r.ok ? 200 : 502);
        }
        const rec = JSON.parse((await env.BW.get(k)) || 'null');
        if (!rec) return json({ error: 'The code has expired. Ask for a new one.' }, 400);
        if (rec.tries >= 5) { await env.BW.delete(k); return json({ error: 'Too many tries. Ask for a new code.' }, 429); }
        if (rec.h !== await sha(String(body.code || '').trim() + u.id)) { rec.tries++; await env.BW.put(k, JSON.stringify(rec), { expirationTtl: 600 }); return json({ error: 'That code is not right.' }, 400); }
        await env.BW.delete(k);
        return json({ ok: true });
      }

      if (req.method === 'POST' && (url.pathname === '/sync' || url.pathname === '/test')) {
        const body = await req.json();
        const u = await verify(body.init, env.BOT_TOKEN);
        if (!u) return json({ error: 'not signed in' }, 401);
        if (url.pathname === '/sync') {
          const d = body.data || {};
          const rec = { chat: u.id, on: d.on !== false, days: d.days, month: d.month, bills: (d.bills || []).slice(0, 300), owed: (d.owed || []).slice(0, 300), iowe: (d.iowe || []).slice(0, 300), mat: (d.mat || []).slice(0, 300), alerts: (d.alerts || []).slice(0, 50), sum: d.sum || null, recap: d.recap !== false, inv: (d.inv || []).slice(0, 300), at: Date.now() };
          await env.BW.put('u:' + u.id, JSON.stringify(rec));
          return json({ ok: true });
        }
        const rec = JSON.parse((await env.BW.get('u:' + u.id)) || 'null');
        const text = digest(rec, ymd(new Date())) || 'Budget Wise reminders are on. Nothing is due today; you will get a message like this when a bill, a promised payment or an invoice is coming up.';
        const r = await tg(env, 'sendMessage', { chat_id: u.id, text, reply_markup: openBtn(env) });
        return json(r.ok ? { ok: true } : { error: r.description }, r.ok ? 200 : 502);
      }
      return json({ error: 'not found' }, 404);
    } catch (e) {
      return json({ error: String(e && e.message || e) }, 500);
    }
  },

  async scheduled(evt, env, ctx) {
    if (evt && evt.cron && evt.cron !== '0 7 * * *') { await checkAlerts(env); return; }
    const today = ymd(new Date()), first = today.endsWith('-01');
    let cursor;
    do {
      const page = await env.BW.list({ prefix: 'u:', cursor });
      for (const k of page.keys) {
        const rec = JSON.parse((await env.BW.get(k.name)) || 'null');
        let text = digest(rec, today);
        if (first) { const rc = recap(rec); if (rc) text = text ? rc + '\n\n' + text.replace('Budget Wise reminders', 'Also coming up') : rc; }
        if (text) ctx.waitUntil(tg(env, 'sendMessage', { chat_id: rec.chat, text, reply_markup: openBtn(env) }));
      }
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
  }
};
