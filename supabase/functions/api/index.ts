// SVCC ROTC Portal server (Supabase Edge Function "api").
// The web page and the camera scanner page send {fn, args} here, the same way they called Apps Script before.
import postgres from 'npm:postgres@3.4.5';
import nodemailer from 'npm:nodemailer@6.9.16';
import { encodeBase64, decodeBase64 } from 'jsr:@std/encoding@1/base64';
import { Runner } from './runtime.js';
import { enc, dec } from './gas.js';
import { create, FNS } from './app.js';

const E = (k: string, d = '') => Deno.env.get(k) || d;
const SUPABASE_URL = E('SUPABASE_URL');
const SERVICE_KEY = E('SUPABASE_SERVICE_ROLE_KEY') || E('SB_SERVICE_KEY');
const env: Record<string, any> = {
  PAGES_URL: E('PAGES_URL'),
  API_URL: E('API_URL') || (SUPABASE_URL ? SUPABASE_URL + '/functions/v1/api?forceFunctionRegion=' + E('FN_REGION', 'ap-southeast-1') : ''), // the server runs next to the database (Singapore)
  OWNER_EMAIL: E('OWNER_EMAIL') || E('GMAIL_USER'),
  TZ: 'Asia/Manila',
  MAIL_QUOTA: Number(E('MAIL_QUOTA', '450')),
  MAIL_OK: !!(E('GMAIL_USER') && E('GMAIL_APP_PASSWORD')),
  BOOK_NAME: E('BOOK_NAME', 'SVCCROTCU Portal')
};
const SETUP_KEY = E('SETUP_KEY');
const CRON_KEY = E('CRON_KEY');

const sql = postgres(E('SUPABASE_DB_URL'), { prepare: false, max: 4, idle_timeout: 20, connect_timeout: 15 });

// ---------- Storage (uploaded files and backups) ----------
const BUCKET = 'portal-files';
const sHead = () => ({ Authorization: 'Bearer ' + SERVICE_KEY, apikey: SERVICE_KEY });
const MEM = new Map<string, Uint8Array>(); // only when running on a test machine without Supabase Storage
const storage = SUPABASE_URL ? {
  async put(path: string, bytes: Uint8Array, mime: string) {
    const r = await fetch(`${SUPABASE_URL}/storage/v1/object/${BUCKET}/${path}`, { method: 'POST', headers: { ...sHead(), 'Content-Type': mime || 'application/octet-stream', 'x-upsert': 'true' }, body: bytes });
    if (!r.ok) throw new Error('The file could not be saved (' + r.status + ').');
  },
  async get(path: string) {
    const r = await fetch(`${SUPABASE_URL}/storage/v1/object/${BUCKET}/${path}`, { headers: sHead() });
    if (!r.ok) throw new Error('not found');
    return new Uint8Array(await r.arrayBuffer());
  },
  async del(path: string) { await fetch(`${SUPABASE_URL}/storage/v1/object/${BUCKET}`, { method: 'DELETE', headers: { ...sHead(), 'Content-Type': 'application/json' }, body: JSON.stringify({ prefixes: [path] }) }); }
} : {
  async put(p: string, b: Uint8Array) { MEM.set(p, b); }, async get(p: string) { const b = MEM.get(p); if (!b) throw new Error('not found'); return b; }, async del(p: string) { MEM.delete(p); }
};

// ---------- Email (Gmail with an App Password) ----------
let tx: any = null;
// every send is counted; the last error is kept (no addresses) so the Admin can see why emails do not go out
async function mailNote(ok: boolean, err?: string) {
  try {
    const day = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10), k = (ok ? 'OK|' : 'ERR|') + day;
    await sql`insert into gs_kv (scope, k, v) values ('M', ${k}, '1') on conflict (scope, k) do update set v = (coalesce(gs_kv.v, '0')::int + 1)::text`;
    if (!ok) await sql`insert into gs_kv (scope, k, v) values ('M', 'LASTERR', ${new Date().toISOString() + ' ' + String(err || '').replace(/[\w.+-]+@[\w.-]+/g, '<email>').slice(0, 300)}) on conflict (scope, k) do update set v = excluded.v`;
  } catch (_) { /* never stop an email because of the counter */ }
}
// An email that Gmail refuses (wrong password, Gmail down, limit) is kept and sent again by the 15-minute job, so nothing is lost.
function mailPack(m: any) {
  const bl = (x: any) => x && x.bytes ? { n: x.getName ? x.getName() : (x.name || 'file'), t: x.type || x.getContentType?.() || 'application/octet-stream', b: encodeBase64(x.bytes) } : null;
  const att = [].concat(m.attachments || []).map(bl).filter(Boolean), inl: any = {};
  for (const [k, v] of Object.entries(m.inlineImages || {})) { const x = bl(v); if (x) inl[k] = x; }
  const o: any = { to: m.to, cc: m.cc, bcc: m.bcc, replyTo: m.replyTo, name: m.name, subject: m.subject, body: m.body, htmlBody: m.htmlBody, att, inl };
  let js = JSON.stringify(o); if (js.length > 4000000) { o.att = []; js = JSON.stringify(o); }
  return js;
}
function mailUnpack(js: string) {
  const o = JSON.parse(js), mk = (x: any) => ({ bytes: decodeBase64(x.b), type: x.t, getName: () => x.n });
  const inl: any = {}; for (const [k, v] of Object.entries(o.inl || {})) inl[k] = mk(v);
  return { ...o, attachments: (o.att || []).map(mk), inlineImages: inl };
}
async function mailKeep(m: any, err: string) {
  try { await sql`insert into gs_kv (scope, k, v) values ('MQ', ${Date.now() + '-' + crypto.randomUUID().slice(0, 8)}, ${mailPack(m)})`; } catch (e: any) { console.error('mail keep failed', e && e.message, err); }
}
// Gmail blocks bursts as "suspicious": emails go out one at a time, a few seconds apart. When more than a few are waiting,
// the rest are kept and sent by the 15-minute job (up to 30 each run), so a big batch (squads, notices) is spread out.
let mChain: Promise<unknown> = Promise.resolve(), mPending = 0, mLast = 0;
const MAIL_GAP = 4000, MAIL_NOW = 4;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function mailer(m: any, retry = false) {
  if (!retry && mPending >= MAIL_NOW) { await mailKeep(m, 'spread out'); return; }
  mPending++;
  const job = mChain.then(async () => {
    const w = MAIL_GAP - (Date.now() - mLast); if (w > 0) await sleep(w);
    try { await mailer0(m); mLast = Date.now(); await mailNote(true); }
    catch (e: any) { mLast = Date.now(); await mailNote(false, e && e.message); if (!retry) await mailKeep(m, String(e && e.message)); throw e; }
  });
  mChain = job.catch(() => {});
  try { await job; } finally { mPending--; }
}
async function mailRetry() { // oldest first; stops at the first failure (Gmail still refusing)
  // Brevo free plan = 300 a day: waiting emails use at most RETRY_DAY of them, so new emails of the day still go out
  const day = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10), RETRY_DAY = Number(E('RETRY_DAY', '180'));
  const [o] = await sql`select v from gs_kv where scope = 'M' and k = ${'RQ|' + day}`; const used = Number(o && o.v || 0);
  const lim = Math.max(0, Math.min(12, RETRY_DAY - used));
  const rows = lim ? await sql`select k, v from gs_kv where scope = 'MQ' order by k limit ${lim}` : []; let sent = 0;
  for (const r of rows) {
    try { await mailer(mailUnpack(r.v), true); } catch (_) { break; }
    await sql`delete from gs_kv where scope = 'MQ' and k = ${r.k}`; sent++;
  }
  if (sent) await sql`insert into gs_kv (scope, k, v) values ('M', ${'RQ|' + day}, ${String(sent)}) on conflict (scope, k) do update set v = (coalesce(gs_kv.v, '0')::int + ${sent})::text`;
  const [{ n }] = await sql`select count(*)::int as n from gs_kv where scope = 'MQ'`;
  return { sent, waiting: n };
}
async function mailer0(m: any) {
  if (!env.MAIL_OK) throw new Error('Gmail is not set (GMAIL_USER / GMAIL_APP_PASSWORD secrets missing).');
  // SMTP_HOST / SMTP_USER / SMTP_PASS (e.g. Brevo, port 587) take over from Gmail when set; the sender address stays GMAIL_USER
  if (!tx) tx = E('SMTP_HOST') ? nodemailer.createTransport({ host: E('SMTP_HOST'), port: Number(E('SMTP_PORT', '587')), secure: E('SMTP_PORT', '587') === '465', auth: { user: E('SMTP_USER'), pass: E('SMTP_PASS') } })
    : nodemailer.createTransport({ host: 'smtp.gmail.com', port: 465, secure: true, auth: { user: E('GMAIL_USER'), pass: E('GMAIL_APP_PASSWORD') } });
  const att: any[] = [];
  for (const b of [].concat(m.attachments || [])) if (b) att.push({ filename: b.getName ? b.getName() || 'file' : 'file', content: b.bytes, contentType: b.type });
  for (const [cid, b] of Object.entries(m.inlineImages || {})) if (b) att.push({ filename: cid, content: (b as any).bytes, contentType: (b as any).type, cid });
  await tx.sendMail({
    from: { name: m.name || env.BOOK_NAME, address: E('GMAIL_USER') }, to: m.to, cc: m.cc, bcc: m.bcc, replyTo: m.replyTo,
    subject: m.subject || '', text: m.body || undefined, html: m.htmlBody || undefined, attachments: att
  });
}

const runner = new Runner(sql, env, create, storage, mailer);

// functions the page may NOT call (editor, trigger and menu functions)
const API_NO = new Set(['doGet', 'doPost', 'onEdit', 'onOpen', 'onSheetChange', 'onSheetEdit', 'setup', 'dailyBackup', 'backupNowMenu', 'approveFromMenu', 'autoAssignNow', 'cleanAER', 'movePersonnelNow', 'priorityResume', 'rebalanceUnits', 'recheckRegistrar', 'releaseNotEnrolledNow', 'resetCodes', 'runNoticesTrigger', 'sendNoticesNow', 'slotsNow', 'speedTest', 'syncAdminsNow', 'updateGrades', 'printAccess', 'setTermEnds', 'getTermEnds', 'tdBatchDate', 'tdBatchGet', 'adminDropCadet', 'makeupAbsent', 'makeupCreate', 'makeupDecide', 'myChain', 'voiceCats', 'listInquiries', 'closeInquiry', 'deleteInquiry', 'forwardInquiry', 'replyInquiry']);
const PUBLIC = new Set(FNS.filter((n: string) => !/_$/.test(n) && !API_NO.has(n)));

const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, Authorization, apikey, x-client-info' };
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });
const msg = (e: any) => String((e && e.message) || e).replace(/^.*Error:\s*/, '');

async function call(fn: string, args: unknown[]) {
  const out = await runner.run((inst: any) => { inst.fns.setReq_(fn); return inst.fns[fn].apply(null, args); });
  if (out.error) return { e: msg(out.error) };
  return { v: out.result === undefined ? null : out.result };
}

// ---------- limits (guessing passwords, fake registrations) ----------
// Each counter is one gs_kv row (scope R) raised in a single statement, so many requests at the same moment are all counted.
async function bump(k: string, sec: number) {
  const [r] = await sql`insert into gs_kv (scope, k, v, exp) values ('R', ${k}, '1', now() + ${sec} * interval '1 second') on conflict (scope, k) do update set
    v = case when gs_kv.exp < now() then '1' else (gs_kv.v::int + 1)::text end, exp = case when gs_kv.exp < now() then excluded.exp else gs_kv.exp end returning v`;
  return Number(r.v);
}
const unbump = (k: string) => sql`update gs_kv set v = greatest(gs_kv.v::int - 1, 0)::text where scope = 'R' and k = ${k}`;
const clientIp = (req: Request) => (req.headers.get('cf-connecting-ip') || req.headers.get('x-real-ip') || (req.headers.get('x-forwarded-for') || '').split(',')[0] || '').trim().slice(0, 60);
const no = (m: string) => ({ v: { ok: false, msg: m } });
async function limited(fn: string, args: any[], ip: string): Promise<any> {
  const user = (x: unknown) => String(x ?? '').normalize('NFC').toUpperCase().replace(/[.'’`\s]/g, '').slice(0, 60);
  if (fn === 'login') { // 5 wrong passwords per person from one connection; 30 per person and 100 per connection in all
    const u = user(args[0]), one = 'L|' + u + '|' + ip, all = 'A|' + u, conn = 'I|' + ip, wait = no('Too many wrong attempts. Please wait 10 minutes and try again.');
    if (await bump(one, 600) > 5) return wait;
    if (await bump(all, 600) > 30) return wait;
    if (ip && await bump(conn, 600) > 100) return wait;
    const r: any = await call(fn, args);
    if (r.v && r.v.ok) { await sql`delete from gs_kv where scope = 'R' and k in (${one}, ${all})`; if (ip) await unbump(conn); }
    else if (!(r.v && /^Wrong /.test(String(r.v.msg)))) { await unbump(one); await unbump(all); if (ip) await unbump(conn); } // on hold or a server problem: not a wrong password
    return r;
  }
  if (fn === 'submitRegistration') { // saved registrations: 20 an hour from one connection, 100 a day in all
    if (ip && await bump('T|' + ip, 3600) > 120) return no('Too many tries from this connection. Please try again in an hour.');
    const conn = 'G|' + ip, all = 'GA', full = no('Too many registrations right now. Please try again later or see the DMST office.');
    if (ip && await bump(conn, 3600) > 20) { await unbump(conn); return full; }
    if (await bump(all, 86400) > 100) { await unbump(all); if (ip) await unbump(conn); return full; }
    const r: any = await call(fn, args);
    if (!(r.v && r.v.ok)) { await unbump(all); if (ip) await unbump(conn); }
    return r;
  }
  if ((fn === 'forgotPassword' || fn === 'cadetLookup' || fn === 'resetWithCode') && ip && await bump(fn + '|' + ip, 3600) > 40) return no('Too many tries from this connection. Please try again in an hour.');
  const r: any = await call(fn, args);
  if ((fn === 'resetWithToken' || fn === 'resetWithCode') && r.v && r.v.ok && r.v.sn) { const u = user(r.v.sn); await sql`delete from gs_kv where scope = 'R' and (k = ${'A|' + u} or starts_with(k, ${'L|' + u + '|'}))`; }
  return r;
}

// Admin Officer (or the setup key) only: import / export whole tabs
async function adminOk(b: any) {
  if (SETUP_KEY && b.key && b.key === SETUP_KEY) return true;
  if (!b.token) return false;
  const out = await runner.run((inst: any) => { const w = inst.fns.who_(b.token); return inst.fns.adminOff_ ? inst.fns.adminOff_(w.u) : !!w.u.admin; });
  return !out.error && out.result === true;
}
async function admin(b: any) {
  if (!(await adminOk(b))) return { e: 'Only the Admin Officer can do this.' };
  if (b.admin === 'list') { const r = await sql`select name, nrows from gs_sheet order by pos, sid`; return { v: r.map((x: any) => ({ name: x.name, rows: x.nrows })) }; }
  if (b.admin === 'export') {
    const [s] = await sql`select sid from gs_sheet where name = ${b.sheet}`; if (!s) return { e: 'No tab named ' + b.sheet };
    const rows = await sql`select r, v from gs_rows where sid = ${s.sid} order by r`; const a: any[] = []; for (const x of rows) a[x.r] = x.v; for (let i = 0; i < a.length; i++) if (!a[i]) a[i] = [];
    return { v: a };
  }
  if (b.admin === 'import') { // replaces one whole tab with the uploaded rows
    const name = String(b.sheet || '').trim(); const rows: any[][] = Array.isArray(b.rows) ? b.rows : [];
    if (!name) return { e: 'No tab name.' };
    await sql.begin(async (t: any) => {
      await t`select pg_advisory_xact_lock(7701)`;
      const [{ seq }] = await t`select nextval('gs_seq') as seq`;
      let [s] = await t`select sid, epoch from gs_sheet where name = ${name}`;
      if (!s) [s] = await t`insert into gs_sheet (name, pos, epoch, seq, nrows) values (${name}, coalesce((select max(pos) + 1 from gs_sheet), 0), 0, ${seq}, 0) returning sid, epoch`;
      if (!b.append) {
        // safety copy of the tab before it is replaced (Admin: restoreNew can put rows back from it)
        const prev = await t`select r, v from gs_rows where sid = ${s.sid} order by r`;
        if (prev.length > 1) {
          const a: any[] = []; for (const x of prev) a[x.r] = x.v; for (let i = 0; i < a.length; i++) if (!a[i]) a[i] = [];
          const gz = new Uint8Array(await new Response(new Blob([JSON.stringify({ [name]: a })]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
          const bid = 'backup-' + crypto.randomUUID().replace(/-/g, '');
          await storage.put(bid, gz, 'application/gzip');
          await t`insert into gs_files (id, folder, name, mime, size) values (${bid}, ${'Backups'}, ${'Before import ' + name + ' ' + new Date().toISOString() + '.json.gz'}, ${'application/gzip'}, ${gz.length})`;
        }
        await t`delete from gs_rows where sid = ${s.sid}`;
      }
      const start = b.append ? Number(b.start || 0) : 0;
      const all = rows.map((v, i) => ({ sid: s.sid, r: start + i, v: t.json((v || []).map((x: any) => enc(dec(x)))), seq })).filter((x) => x.v);
      for (let i = 0; i < all.length; i += 5000) await t`insert into gs_rows ${t(all.slice(i, i + 5000), 'sid', 'r', 'v', 'seq')}`;
      const [{ n }] = await t`select coalesce(max(r) + 1, 0) as n from gs_rows where sid = ${s.sid}`;
      // keep the column formats (text columns) the tab already had when the upload does not bring its own
      let meta = b.meta ? Object.assign({}, b.meta) : null;
      if (meta && !meta.fmt) { const [o] = await t`select meta from gs_sheet where sid = ${s.sid}`; if (o && o.meta && o.meta.fmt) meta.fmt = o.meta.fmt; }
      await t`update gs_sheet set epoch = epoch + 1, seq = ${seq}, nrows = ${n}${meta ? t`, meta = ${t.json(meta)}` : t``} where sid = ${s.sid}`;
    });
    return { v: { ok: true } };
  }
  if (b.admin === 'props') { // settings copied from the old Apps Script project
    const skip = /^(SS|__TRIGGERS|AUX_.*|TH_.*)$/;
    for (const [k, v] of Object.entries(b.props || {})) if (!skip.test(k)) await sql`insert into gs_kv (scope, k, v) values ('P', ${k}, ${String(v)}) on conflict (scope, k) do update set v = excluded.v`;
    return { v: { ok: true } };
  }
  if (b.admin === 'file') { // a file copied from Google Drive; it keeps its Drive ID so the records still point to it
    const id = String(b.id || '').replace(/[^\w-]/g, ''); if (!id) return { e: 'No file id.' };
    const bin = atob(String(b.data || '')); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    await storage.put(id, u, b.mime || 'application/octet-stream');
    await sql`insert into gs_files (id, folder, name, mime, size) values (${id}, ${String(b.folder || '')}, ${String(b.name || 'file')}, ${String(b.mime || 'application/octet-stream')}, ${u.length}) on conflict (id) do update set folder = excluded.folder, name = excluded.name, mime = excluded.mime, size = excluded.size`;
    return { v: { ok: true } };
  }
  if (b.admin === 'delete') { await sql`delete from gs_sheet where name = ${b.sheet}`; return { v: { ok: true } }; }
  if (b.admin === 'setup') return call('setup', []);
  if (b.admin === 'grades') { const out = await runner.run((inst: any) => inst.fns.updateGrades_(inst.fns.ss_())); return out.error ? { e: String((out.error && out.error.stack) || out.error).slice(0, 1500) } : { v: out.result }; }
  if (b.admin === 'mailtest') { // sends one test email to the portal Gmail itself and tells what happened (no addresses shown)
    let err = ''; try { await mailer({ to: E('GMAIL_USER'), subject: 'SVCC portal email test', body: 'This is a test from the SVCC ROTC portal server. If you see this, emails work.' }, true); } catch (e: any) { err = String(e && e.message || e).replace(/[\w.+-]+@[\w.-]+/g, '<email>').slice(0, 300); }
    const st = await sql`select k, v from gs_kv where scope = 'M' order by k`; const [{ n: waiting }] = await sql`select count(*)::int as n from gs_kv where scope = 'MQ'`;
    return { v: { mailOk: env.MAIL_OK, sent: !err, waiting, error: err, stats: st.map((x: any) => x.k + '=' + (x.k === 'LASTERR' ? String(x.v).replace(/[\w.+-]+@[\w.-]+/g, '<email>') : x.v)) } };
  }
  if (b.admin === 'photosToFiles') { const out = await runner.run((inst: any) => inst.fns.photosToFiles_(Number(b.max) || 120)); return out.error ? { e: msg(out.error) } : { v: out.result }; }
  // Old log rows go to Google Drive as Excel (tools/ArchiveLogsToDrive.gs in the old Apps Script asks for them, saves the file, then says done)
  if (b.admin === 'logArchive' || b.admin === 'logArchiveDone') {
    const LOGS = ['Activity Log', 'Scan Log', 'Email Log', 'Error Log'], name = String(b.sheet || ''), before = String(b.before || '');
    if (LOGS.indexOf(name) < 0) return { e: 'Only these logs: ' + LOGS.join(', ') };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(before)) return { e: 'before must be yyyy-mm-dd' };
    const day = (x: any) => { if (x && typeof x === 'object' && '$d' in x) return new Date(Number(x.$d) + 8 * 3600000).toISOString().slice(0, 10); const s = String(x || ''); return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : ''; };
    const old = (v: any[]) => { const d = day(v && v[0]); return !!d && d < before; };
    if (b.admin === 'logArchive') {
      const [s] = await sql`select sid from gs_sheet where name = ${name}`; if (!s) return { v: { head: [], rows: [] } };
      const rows = await sql`select r, v from gs_rows where sid = ${s.sid} order by r`; const head = rows.length && rows[0].r === 0 ? rows[0].v : [];
      return { v: { head, rows: rows.filter((x: any) => x.r > 0 && old(x.v)).map((x: any) => x.v) } };
    }
    let n = 0;
    await sql.begin(async (t: any) => {
      await t`select pg_advisory_xact_lock(7701)`;
      const [s] = await t`select sid from gs_sheet where name = ${name}`; if (!s) return;
      const rows = await t`select r, v from gs_rows where sid = ${s.sid} order by r`; const a: any[] = []; for (const x of rows) a[x.r] = x.v; for (let i = 0; i < a.length; i++) if (!a[i]) a[i] = [];
      const keep = a.filter((v, i) => i === 0 || !old(v)); n = a.length - keep.length; if (!n) return;
      if (Number(b.count) !== n) throw new Error('The log changed (' + n + ' old rows now, ' + b.count + ' saved). Run it again.');
      const [{ seq }] = await t`select nextval('gs_seq') as seq`;
      await t`delete from gs_rows where sid = ${s.sid}`;
      const all = keep.map((v, i) => ({ sid: s.sid, r: i, v: t.json(v), seq }));
      for (let i = 0; i < all.length; i += 5000) await t`insert into gs_rows ${t(all.slice(i, i + 5000), 'sid', 'r', 'v', 'seq')}`;
      await t`update gs_sheet set epoch = epoch + 1, seq = ${seq}, nrows = ${keep.length} where sid = ${s.sid}`;
    });
    return { v: { ok: true, removed: n } };
  }
  if (b.admin === 'backups') { const r = await sql`select id, name, size, created from gs_files where id like 'backup-%' order by created`; return { v: r.map((x: any) => ({ id: x.id, name: x.name, size: x.size, created: x.created })) }; }
  if (b.admin === 'restoreNew') { // from a backup: puts back rows missing now and fills cells that are empty now (rows matched by key columns); nothing that has a value is changed or removed
    const gz = await storage.get(String(b.id || ''));
    const all = JSON.parse(await new Response(new Blob([gz as any]).stream().pipeThrough(new DecompressionStream('gzip'))).text());
    const res: any = {}; const blank = (x: any) => x === '' || x === null || x === undefined;
    for (const [name, keys] of Object.entries(b.sheets || {}) as [string, string[]][]) {
      const old: any[][] = all[name] || []; if (old.length < 2) { res[name] = { backup: Math.max(old.length - 1, 0), added: 0, filled: 0 }; continue; }
      await sql.begin(async (t: any) => {
        await t`select pg_advisory_xact_lock(7701)`;
        const [s] = await t`select sid from gs_sheet where name = ${name}`; if (!s) { res[name] = { e: 'no tab' }; return; }
        const cur = await t`select r, v from gs_rows where sid = ${s.sid} order by r`;
        const head: any[] = cur.length && cur[0].r === 0 ? cur[0].v : old[0];
        const hs = head.map((h: any) => String(h).trim()), oh = old[0].map((h: any) => String(h).trim());
        const pos = hs.map((h: string) => oh.indexOf(h)), kc = keys.map((k) => hs.indexOf(k));
        if (kc.some((j) => j < 0)) { res[name] = { e: 'key column missing' }; return; }
        const conv = (v: any[]) => pos.map((j: number) => (j < 0 ? '' : v[j] ?? ''));
        const kOf = (v: any[]) => kc.map((j) => JSON.stringify(v[j] ?? '')).join('|');
        const now = new Map<string, any>(); for (const x of cur) if (x.r > 0 && !kc.every((j) => blank((x.v || [])[j]))) now.set(kOf(x.v || []), x);
        const add: any[][] = [], upd: any[] = []; let filled = 0;
        for (const v0 of old.slice(1)) {
          if (!v0) continue; const v = conv(v0); if (kc.every((j) => blank(v[j]))) continue;
          const c = now.get(kOf(v));
          if (!c) { add.push(v); now.set(kOf(v), { r: -1, v }); continue; }
          if (c.r < 0) continue;
          const nv = (c.v || []).slice(); let ch = false;
          for (let j = 0; j < v.length; j++) if (blank(nv[j]) && !blank(v[j])) { nv[j] = v[j]; ch = true; filled++; }
          if (ch) { c.v = nv; upd.push(c); }
        }
        if (!b.dry && (add.length || upd.length)) {
          const [{ seq }] = await t`select nextval('gs_seq') as seq`;
          for (const c of upd) await t`update gs_rows set v = ${t.json(c.v)}, seq = ${seq} where sid = ${s.sid} and r = ${c.r}`;
          const [{ n }] = await t`select coalesce(max(r) + 1, 0) as n from gs_rows where sid = ${s.sid}`;
          if (add.length) await t`insert into gs_rows ${t(add.map((v, i) => ({ sid: s.sid, r: Number(n) + i, v: t.json(v), seq })), 'sid', 'r', 'v', 'seq')}`;
          await t`update gs_sheet set epoch = epoch + 1, seq = ${seq}, nrows = ${Number(n) + add.length} where sid = ${s.sid}`;
        }
        res[name] = { backup: old.length - 1, now: cur.length - 1, added: add.length, rowsFilled: upd.length, cellsFilled: filled, dry: !!b.dry };
      });
    }
    return { v: res };
  }
  if (b.admin === 'shiftDates') { // moves the date-time cells ({$d}) of the given columns by N hours (fixes rows copied from a Sheet in another time zone); text dates are not touched
    const res: any = {}; const H = Number(b.hours || 0) * 3600000;
    for (const [name, cols] of Object.entries(b.sheets || {}) as [string, string[]][]) {
      await sql.begin(async (t: any) => {
        await t`select pg_advisory_xact_lock(7701)`;
        const [s] = await t`select sid from gs_sheet where name = ${name}`; if (!s) { res[name] = { e: 'no tab' }; return; }
        const cur = await t`select r, v from gs_rows where sid = ${s.sid} order by r`; if (!cur.length) { res[name] = { rows: 0 }; return; }
        const head = (cur[0].v || []).map((h: any) => String(h).trim()); const js = cols.map((c) => head.indexOf(c));
        const info: any = {}; const upd: any[] = [];
        cols.forEach((c, i) => { info[c] = js[i] < 0 ? 'missing' : { date: 0, text: 0, empty: 0 }; });
        for (const x of cur) { if (x.r === 0) continue; const v = (x.v || []).slice(); let ch = false;
          js.forEach((j, i) => { if (j < 0) return; const c = v[j], o = info[cols[i]];
            if (c && typeof c === 'object' && c.$d !== undefined) { o.date++; if (H) { v[j] = { $d: Number(c.$d) + H }; ch = true; } } else if (c === '' || c == null) o.empty++; else o.text++; });
          if (ch) upd.push({ r: x.r, v }); }
        if (!b.dry && upd.length) { const [{ seq }] = await t`select nextval('gs_seq') as seq`; for (const c of upd) await t`update gs_rows set v = ${t.json(c.v)}, seq = ${seq} where sid = ${s.sid} and r = ${c.r}`; await t`update gs_sheet set epoch = epoch + 1, seq = ${seq} where sid = ${s.sid}`; }
        res[name] = { cols: info, rowsChanged: b.dry ? 0 : upd.length, dry: !!b.dry };
      });
    }
    return { v: res };
  }
  if (b.admin === 'registrar') { // the Admin Officer uploads the registrar's list (Excel): it replaces the REGISTRAR tab, then the cadets are checked against it
    const rows: any[][] = (Array.isArray(b.rows) ? b.rows : []).filter((r: any) => Array.isArray(r)).map((r: any[]) => r.map((x) => (x == null ? '' : String(x).trim())));
    const h = rows[0] || [], cs = h.findIndex((x) => /STUDENT\s*(NO|NUM|#)/i.test(x)), cn = h.findIndex((x) => /^\s*NAME/i.test(x));
    if (cs < 0 || cn < 0) return { e: 'The first row must have the column names, including NAME and STUDENT NO.' };
    const data = rows.slice(1).filter((r) => String(r[cs] || '').trim());
    if (data.length < 10) return { e: 'Only ' + data.length + ' student(s) found. Check the file: it was not uploaded.' };
    const w = Math.max(...rows.map((r) => r.length)), fmt: any = {}; for (let j = 1; j <= w; j++) fmt[j] = '@';
    await sql.begin(async (t: any) => {
      await t`select pg_advisory_xact_lock(7701)`;
      const [{ seq }] = await t`select nextval('gs_seq') as seq`;
      let [s] = await t`select sid, meta from gs_sheet where name = 'REGISTRAR'`;
      if (!s) [s] = await t`insert into gs_sheet (name, pos, epoch, seq, nrows) values ('REGISTRAR', coalesce((select max(pos) + 1 from gs_sheet), 0), 0, ${seq}, 0) returning sid, meta`;
      await t`delete from gs_rows where sid = ${s.sid}`;
      const all = [h].concat(data).map((v, i) => ({ sid: s.sid, r: i, v: t.json(v), seq }));
      for (let i = 0; i < all.length; i += 5000) await t`insert into gs_rows ${t(all.slice(i, i + 5000), 'sid', 'r', 'v', 'seq')}`;
      const meta = Object.assign({}, s.meta || {}, { fmt, frozen: 1 });
      await t`update gs_sheet set epoch = epoch + 1, seq = ${seq}, nrows = ${all.length}, meta = ${t.json(meta)} where sid = ${s.sid}`;
    });
    const out = await runner.run((inst: any) => { const f = inst.fns, ss = f.ss_(); let by = 'Admin Officer'; try { if (b.token) by = f.who_(b.token).u.name || by; } catch (_) { /* setup key */ } const n = f.recheckRegistrar_(ss); f.log_(ss, 'REGISTRAR', by, 'Registrar list uploaded: ' + data.length + ' students. Newly enrolled: ' + n + '.'); return n; });
    if (out.error) return { v: { ok: true, rows: data.length, enrolled: null, warn: msg(out.error) } };
    return { v: { ok: true, rows: data.length, enrolled: out.result } };
  }
  return { e: 'Unknown admin action.' };
}

// scheduled jobs (called every 15 minutes by GitHub Actions)
async function cron() {
  const due: string[] = [];
  await sql.begin(async (t: any) => {
    await t`select pg_advisory_xact_lock(7701)`;
    const [p] = await t`select v from gs_kv where scope = 'P' and k = '__TRIGGERS'`;
    let list: any[] = []; try { list = JSON.parse((p && p.v) || '[]'); } catch (_) { list = []; }
    const now = Date.now(); let changed = false;
    const keep = [];
    for (const x of list) {
      if (x.hour !== undefined && !x.at) { x.at = nextHour(x.hour); changed = true; }
      if ((x.at || 0) <= now) {
        due.push(x.h); changed = true;
        if (x.every) { if (x.hour !== undefined) x.at = nextHour(x.hour); else { while (x.at <= now) x.at += x.every; } keep.push(x); }
      } else keep.push(x);
    }
    if (changed) await t`insert into gs_kv (scope, k, v) values ('P', '__TRIGGERS', ${JSON.stringify(keep)}) on conflict (scope, k) do update set v = excluded.v`;
    await t`delete from gs_kv where scope in ('C', 'R') and exp < now()`;
  });
  const res: Record<string, string> = {};
  for (const h of [...new Set(due)]) { if (!FNS.includes(h)) continue; const r = await call(h, [{}]); res[h] = r.e ? 'error: ' + r.e : 'ok'; }
  try { const mr = await mailRetry(); if (mr.sent || mr.waiting) res.mailRetry = mr.sent + ' sent, ' + mr.waiting + ' waiting'; } catch (e: any) { res.mailRetry = 'error: ' + (e && e.message); }
  return { v: res };
}
function nextHour(h: number) { // next time it is h:00 in Manila
  const now = Date.now(), m = new Date(now + 8 * 3600000); let t = Date.UTC(m.getUTCFullYear(), m.getUTCMonth(), m.getUTCDate(), h) - 8 * 3600000; if (t <= now) t += 86400000; return t;
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  try {
    const url = new URL(req.url);
    if (req.method === 'GET') {
      const q = Object.fromEntries(url.searchParams);
      if (q.cal || q.px) {
        const out = await runner.run((inst: any) => inst.fns.doGet({ parameter: q, parameters: {}, queryString: url.search.slice(1) }));
        if (out.error) return new Response(msg(out.error), { status: 500, headers: CORS });
        const o = out.result || {};
        return new Response(o.content ?? '', { headers: { ...CORS, 'Content-Type': o.mime || 'text/plain' } });
      }
      if (q.ping) { await sql`select 1`; return json({ ok: true }); }
      if (env.PAGES_URL) return Response.redirect(env.PAGES_URL + (q.reset ? '?reset=' + encodeURIComponent(q.reset) : ''), 302);
      return json({ ok: true, portal: 'SVCC ROTC Portal API' });
    }
    const b = JSON.parse(await req.text() || '{}');
    if (b.cron !== undefined) return json(CRON_KEY && b.cron === CRON_KEY ? await cron() : { e: 'Not allowed.' });
    if (b.admin) return json(await admin(b));
    const fn = String(b.fn || ''), args = Array.isArray(b.args) ? b.args : [];
    if (!PUBLIC.has(fn)) return json({ e: 'Not allowed.' });
    return json(await limited(fn, args, clientIp(req)));
  } catch (e) {
    console.error(e);
    return json({ e: msg(e) });
  }
});
