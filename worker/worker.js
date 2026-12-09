// Budget Wise server (Cloudflare Worker)
// - POST /sync     saves the reminder list for the signed-in Telegram user (KV)
// - POST /test     sends a test reminder to the user now
// - POST /receipt  stores a receipt photo by sending it to the user's Budget Wise chat; returns its file id
// - GET  /photo    returns a stored receipt photo
// - cron (daily)   sends reminders for bills, money owed to the user and unpaid invoices
// Needs: secret BOT_TOKEN, KV binding BW. Optional var APP_URL.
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

const money = (n, c) => (c === 'USD' ? '$' : 'GH¢ ') + Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const ymd = d => d.toISOString().slice(0, 10);
const addDays = (s, n) => { const d = new Date(s + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return ymd(d); };
const nice = s => new Date(s + 'T00:00:00Z').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });

// Build the reminder text for one user on one day. Returns '' when nothing is due.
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

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
    const url = new URL(req.url);
    try {
      if (req.method === 'GET' && url.pathname === '/') return new Response('Budget Wise server is running.', { headers: CORS });

      if (req.method === 'GET' && url.pathname === '/photo') {
        const u = await verify(url.searchParams.get('init'), env.BOT_TOKEN);
        if (!u) return json({ error: 'not signed in' }, 401);
        const f = await tg(env, 'getFile', { file_id: url.searchParams.get('f') });
        if (!f.ok) return json({ error: 'photo not found' }, 404);
        const img = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${f.result.file_path}`);
        return new Response(img.body, { headers: { 'Content-Type': img.headers.get('Content-Type') || 'image/jpeg', 'Cache-Control': 'private, max-age=86400', ...CORS } });
      }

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

      if (req.method === 'POST' && (url.pathname === '/sync' || url.pathname === '/test')) {
        const body = await req.json();
        const u = await verify(body.init, env.BOT_TOKEN);
        if (!u) return json({ error: 'not signed in' }, 401);
        if (url.pathname === '/sync') {
          const d = body.data || {};
          const rec = { chat: u.id, on: d.on !== false, days: d.days, month: d.month, bills: (d.bills || []).slice(0, 300), owed: (d.owed || []).slice(0, 300), iowe: (d.iowe || []).slice(0, 300), mat: (d.mat || []).slice(0, 300), inv: (d.inv || []).slice(0, 300), at: Date.now() };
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

  async scheduled(_evt, env, ctx) {
    const today = ymd(new Date());
    let cursor;
    do {
      const page = await env.BW.list({ prefix: 'u:', cursor });
      for (const k of page.keys) {
        const rec = JSON.parse((await env.BW.get(k.name)) || 'null');
        const text = digest(rec, today);
        if (text) ctx.waitUntil(tg(env, 'sendMessage', { chat_id: rec.chat, text, reply_markup: openBtn(env) }));
      }
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
  }
};
