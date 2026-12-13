// Runs one SVCC function against the data in Postgres.
// 1) the sheets in memory are brought up to date (only rows that changed since the last request are fetched)
// 2) the function runs synchronously on an in-memory copy; anything missing (a sheet, a cache key, a file) is loaded and it runs again
// 3) if it wrote anything: under one database lock, re-check that nothing it read changed (if it did: run again on fresh data), then save
// 4) after saving: send emails, delete files, make backups
import { Need, enc, dec, makeServices } from './gas.js';

const LOCK_ID = 7701;
const MAX_ATTEMPTS = 30;
// big tabs that are loaded only when a function really reads them
const HEAVY = new Set(['Photos']);

// ---------- data kept in memory between requests (one copy per server instance) ----------
export class Store {
  constructor() { this.bySid = new Map(); this.props = {}; this.synced = 0; }
  names() { return [...this.bySid.values()].sort((a, b) => a.pos - b.pos || a.sid - b.sid).map((b) => b.name); }
  byName(n) { for (const b of this.bySid.values()) if (b.name === n) return b; return null; }
  // brings meta, properties and the rows of every loaded sheet up to date; returns the names that changed
  async sync(sql) {
    const [meta, props] = await Promise.all([
      sql`select sid, name, pos, epoch, seq, nrows, meta from gs_sheet`,
      sql`select k, v from gs_kv where scope = 'P'`
    ]);
    const changed = new Set(), seen = new Set(), delta = [], full = [];
    let listChanged = false;
    for (const m of meta) {
      const sid = Number(m.sid); seen.add(sid);
      let b = this.bySid.get(sid);
      if (!b) { b = { sid, name: m.name, pos: m.pos, epoch: -1, seq: -1, nrows: 0, rows: [], meta: {}, loaded: false }; this.bySid.set(sid, b); listChanged = true; }
      if (b.name !== m.name) { b.name = m.name; listChanged = true; }
      b.pos = m.pos; b.meta = m.meta || {};
      const ep = Number(m.epoch), sq = Number(m.seq);
      if (b.epoch !== ep) { if (b.loaded) full.push(sid); b.loaded = false; b.epoch = ep; b.seq = sq; b.nrows = m.nrows; b.rows = []; changed.add(b.name); continue; }
      if (b.seq !== sq) { if (b.loaded) delta.push([sid, b.seq]); b.seq = sq; b.nrows = m.nrows; changed.add(b.name); }
    }
    for (const sid of [...this.bySid.keys()]) if (!seen.has(sid)) { changed.add(this.bySid.get(sid).name); this.bySid.delete(sid); listChanged = true; }
    if (delta.length) {
      const rows = await sql`select r.sid, r.r, r.v from gs_rows r join (select unnest(${delta.map((d) => d[0])}::bigint[]) as sid, unnest(${delta.map((d) => d[1])}::bigint[]) as s) t on r.sid = t.sid and r.seq > t.s`;
      for (const x of rows) { const b = this.bySid.get(Number(x.sid)); b.rows[x.r] = x.v.map(dec); }
      for (const [sid] of delta) { const b = this.bySid.get(sid); b.rows.length = Math.min(b.rows.length, b.nrows); for (let i = 0; i < b.rows.length; i++) if (!b.rows[i]) b.rows[i] = []; }
    }
    if (full.length) await this.load(sql, full);
    this.props = {}; for (const p of props) this.props[p.k] = p.v;
    this.synced = Date.now();
    return { changed, listChanged };
  }
  async load(sql, sids) {
    sids = sids.filter((s) => this.bySid.has(s)); if (!sids.length) return;
    const rows = await sql`select sid, r, v from gs_rows where sid = any(${sids}::bigint[])`;
    const tmp = new Map(sids.map((s) => [s, []]));
    for (const x of rows) tmp.get(Number(x.sid))[x.r] = x.v.map(dec);
    for (const [sid, arr] of tmp) { const b = this.bySid.get(sid); for (let i = 0; i < arr.length; i++) if (!arr[i]) arr[i] = []; arr.length = Math.min(arr.length, b.nrows); b.rows = arr; b.loaded = true; }
  }
}

// ---------- one run of the function ----------
class Ctx {
  constructor(store, env, req) {
    this.store = store; this.env = env; this.req = req;
    this.view = new Map(); this.ver = {}; for (const b of store.bySid.values()) { this.view.set(b.name, b); this.ver[b.name] = b.epoch + ':' + b.seq; }
    this.listSig = store.names().join('\n');
    this.order = store.names();
    this.needs = []; this.read = new Set(); this.readList = false;
    this.work = {}; this.dirty = {}; this.structural = {}; this.metaPatch = {}; this.created = {}; this.dropped = []; this.renamed = [];
    this.cacheLocal = {}; this.cacheWrites = {};
    this.props = Object.assign({}, store.props); this.propsDirty = {};
    this.mails = []; this.uploads = []; this.fileDeletes = []; this.fileRenames = {}; this.backups = [];
    try { this.triggers = JSON.parse(this.props.__TRIGGERS || '[]'); } catch (e) { this.triggers = []; }
    this.triggersDirty = false;
    this.mailKey = 'MAILCOUNT|' + new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
  }
  need(kind, key) { this.needs.push({ kind, key }); throw new Need(kind, key); }
  sheetList() { return this.order.filter((n) => this.view.has(n)); }
  base(n) { const b = this.view.get(n); if (!b) return null; if (!b.loaded) { this.needs.push({ kind: 'sheet', key: n }); throw new Need('sheet', n); } return b; }
  markRead(n) { this.read.add(n); }
  markWrite(n, structural) { this.read.add(n); if (structural) this.structural[n] = true; if (!this.dirty[n]) this.dirty[n] = new Set(); }
  dirtyRow(n, i) { if (!this.dirty[n]) this.dirty[n] = new Set(); this.dirty[n].add(i); }
  meta(n) { const b = this.view.get(n); return Object.assign({}, b ? b.meta : {}, this.metaPatch[n] || {}); }
  setMeta(n, p) { this.metaPatch[n] = Object.assign(this.metaPatch[n] || {}, p); }
  createSheet(n, idx) {
    const b = { sid: null, name: n, pos: 0, epoch: 0, seq: 0, nrows: 0, rows: [], meta: {}, loaded: true, isNew: true };
    this.view.set(n, b); this.created[n] = b; this.readList = true;
    if (typeof idx === 'number' && idx >= 0 && idx <= this.order.length) this.order.splice(idx, 0, n); else this.order.push(n);
  }
  dropSheet(n) { const b = this.view.get(n); if (!b) return; this.view.delete(n); if (b.isNew) delete this.created[n]; else this.dropped.push(b.sid); delete this.work[n]; delete this.dirty[n]; this.readList = true; }
  renameSheet(o, n) {
    const b = this.view.get(o); const nb = Object.assign({}, b, { name: n }); this.view.delete(o); this.view.set(n, nb);
    this.order = this.order.map((x) => (x === o ? n : x));
    if (b.isNew) { delete this.created[o]; this.created[n] = nb; } else this.renamed.push([b.sid, n]);
    for (const k of ['dirty', 'structural', 'metaPatch']) if (this[k][o]) { this[k][n] = this[k][o]; delete this[k][o]; }
    this.readList = true;
  }
  // cache
  cacheGet(k) {
    if (k in this.cacheWrites) { const w = this.cacheWrites[k]; return w ? w.v : null; }
    if (k in this.req.cache) return this.req.cache[k];
    this.needs.push({ kind: 'cache', key: k }); return null; // collected; the run is repeated once the values are loaded
  }
  cachePut(k, v, ttl) { this.cacheWrites[k] = v === null ? null : { v, ttl: Math.min(Math.max(1, ttl || 600), 21600) }; }
  // files
  fileMeta(id) {
    const up = this.uploads.find((u) => u.id === id); if (up) return up;
    if (id in this.req.fmeta) { const m = this.req.fmeta[id]; if (!m) throw new Error('No item with the given ID could be found. Or you do not have permission to access it.'); return m; }
    this.needs.push({ kind: 'fmeta', key: id }); throw new Need('fmeta', id);
  }
  fileGet(id) {
    const up = this.uploads.find((u) => u.id === id); if (up) return up;
    const m = this.fileMeta(id);
    if (id in this.req.fdata) { if (!this.req.fdata[id]) throw new Error('The file could not be read.'); return Object.assign({}, m, { bytes: this.req.fdata[id] }); }
    this.needs.push({ kind: 'fdata', key: id }); throw new Need('fdata', id);
  }
  filePut(folder, name, mime, bytes) { const id = crypto.randomUUID().replace(/-/g, ''); this.uploads.push({ id, folder, name, mime, bytes, size: bytes.length, created: Date.now() }); return id; }
  fileDelete(id) { this.fileDeletes.push(id); }
  fileRename(id, n) { this.fileRenames[id] = n; }
  filesIn(path) { if (path in this.req.dirs) return this.req.dirs[path].concat(this.uploads.filter((u) => u.folder === path).map((u) => u.id)); this.needs.push({ kind: 'dir', key: path }); throw new Need('dir', path); }
  // mail
  mailLeft() { const q = Number(this.env.MAIL_QUOTA || 450); return this.env.MAIL_OK ? q - Number(this.props[this.mailKey] || 0) - this.mails.length : 0; }
  mail(m) { this.mails.push(m); }
  backup(name, folder) { const id = 'backup-' + crypto.randomUUID().replace(/-/g, ''); this.uploads.push({ id, folder: folder || '', name: name + '.json.gz', mime: 'application/gzip', bytes: null, size: 0, created: Date.now(), backup: true }); this.backups.push(id); return id; }
  hasWrites() {
    return Object.keys(this.dirty).length || Object.keys(this.metaPatch).length || Object.keys(this.created).length || this.dropped.length || this.renamed.length ||
      Object.keys(this.cacheWrites).length || Object.keys(this.propsDirty).length || this.triggersDirty || this.mails.length || this.uploads.length || this.fileDeletes.length || Object.keys(this.fileRenames).length || this.backups.length;
  }
}

export class Runner {
  constructor(sql, env, create, storage, mailer) { this.sql = sql; this.env = env; this.create = create; this.store = new Store(); this.storage = storage; this.mailer = mailer; this.syncing = null; this.mx = Promise.resolve(); this.cx = Promise.resolve(); }
  // every change to the in-memory copy goes through this queue, one at a time
  locked(f) { const p = this.mx.then(f, f); this.mx = p.catch(() => { }); return p; }
  // only one saving transaction at a time per server instance (so a saving transaction never waits for a free connection)
  saving(f) { const p = this.cx.then(f, f); this.cx = p.catch(() => { }); return p; }

  async satisfy(sql, req, needs) {
    const sheets = new Set(), cache = new Set(), fmeta = new Set(), fdata = new Set(), dirs = new Set();
    for (const n of needs) ({ sheet: sheets, cache, fmeta, fdata, dir: dirs })[n.kind].add(n.key);
    const jobs = [];
    if (sheets.size) { // load every tab that is not in memory yet (except big ones nobody asked for): one trip instead of one per tab
      for (const b of this.store.bySid.values()) if (!b.loaded && !HEAVY.has(b.name)) sheets.add(b.name);
      jobs.push(this.locked(() => this.store.load(sql, [...sheets].map((n) => this.store.byName(n)).filter((b) => b && !b.loaded).map((b) => b.sid))));
    }
    if (cache.size) jobs.push(sql`select k, v from gs_kv where scope = 'C' and k = any(${[...cache]}) and (exp is null or exp > now())`.then((r) => { for (const k of cache) req.cache[k] = null; for (const x of r) req.cache[x.k] = x.v; }));
    const metaIds = new Set([...fmeta, ...fdata].filter((id) => !(id in req.fmeta)));
    if (metaIds.size) jobs.push(sql`select id, folder, name, mime, size, created from gs_files where id = any(${[...metaIds]})`.then((r) => { for (const id of metaIds) req.fmeta[id] = null; for (const x of r) req.fmeta[x.id] = { id: x.id, folder: x.folder, name: x.name, mime: x.mime, size: x.size, created: +new Date(x.created) }; }));
    if (dirs.size) jobs.push(sql`select id, folder from gs_files where folder = any(${[...dirs]})`.then((r) => { for (const d of dirs) req.dirs[d] = []; for (const x of r) req.dirs[x.folder].push(x.id); }));
    await Promise.all(jobs);
    if (fdata.size) await Promise.all([...fdata].map(async (id) => { req.fdata[id] = req.fmeta[id] ? await this.storage.get(id).catch(() => null) : null; }));
  }

  // runs fn(instance) until nothing is missing
  async attempt(sql, req, fn) {
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      const ctx = new Ctx(this.store, this.env, req);
      const S = makeServices(ctx); S.env = this.env;
      let result, error = null;
      try { const inst = this.create(S); result = fn(inst, ctx); } catch (e) { error = e; }
      if (error && error instanceof Need && !ctx.needs.length) ctx.needs.push(error.need);
      if (ctx.needs.length) { await this.satisfy(sql, req, ctx.needs); continue; }
      return { ctx, result, error };
    }
    throw new Error('The server could not finish this request. Please try again.');
  }

  async sync(sql) {
    if (sql !== this.sql) return this.locked(() => this.store.sync(sql));
    if (!this.syncing) this.syncing = this.locked(() => this.store.sync(sql)).finally(() => { this.syncing = null; });
    return this.syncing;
  }

  async run(fn) {
    const req = { cache: {}, fmeta: {}, fdata: {}, dirs: {} };
    await this.sync(this.sql);
    let out = await this.attempt(this.sql, req, fn);
    if (!out.ctx.hasWrites()) return out;
    out = await this.saving(() => this.sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(${LOCK_ID})`;
      await this.sync(tx);
      const c = out.ctx, now = (n) => { const b = this.store.byName(n); return b ? b.epoch + ':' + b.seq : 'gone'; };
      const stale = [...c.read].some((n) => !c.created[n] && now(n) !== c.ver[n]) || (this.store.names().join('\n') !== c.listSig && (c.readList || Object.keys(c.created).length || c.dropped.length || c.renamed.length));
      if (stale) { out = await this.attempt(tx, req, fn); if (!out.ctx.hasWrites()) return out; }
      out.apply = await this.flush(tx, out.ctx);
      return out;
    }));
    if (out.apply) await this.locked(() => out.apply.forEach((f) => f()));
    await this.after(out.ctx);
    return out;
  }

  async flush(tx, ctx) {
    const [{ seq }] = await tx`select nextval('gs_seq') as seq`; const S = Number(seq), apply = [], store = this.store;
    // files first (the rows may point to them)
    for (const u of ctx.uploads) { if (!u.backup) await this.storage.put(u.id, u.bytes, u.mime); await tx`insert into gs_files (id, folder, name, mime, size) values (${u.id}, ${u.folder}, ${u.name}, ${u.mime}, ${u.size})`; }
    for (const [id, n] of Object.entries(ctx.fileRenames)) await tx`update gs_files set name = ${n} where id = ${id}`;
    if (ctx.fileDeletes.length) await tx`delete from gs_files where id = any(${ctx.fileDeletes})`;
    if (ctx.dropped.length) await tx`delete from gs_sheet where sid = any(${ctx.dropped}::bigint[])`;
    for (const [sid, n] of ctx.renamed) await tx`update gs_sheet set name = ${n}, seq = ${S} where sid = ${sid}`;
    const order = ctx.sheetList();
    for (const n of Object.keys(ctx.created)) {
      const b = ctx.created[n];
      const [r] = await tx`insert into gs_sheet (name, pos, epoch, seq, nrows, meta) values (${n}, ${order.indexOf(n)}, 0, ${S}, 0, ${tx.json(ctx.meta(n))}) returning sid`;
      b.sid = Number(r.sid); ctx.structural[n] = true; if (!ctx.dirty[n]) ctx.dirty[n] = new Set();
    }
    if (Object.keys(ctx.created).length || ctx.dropped.length) {
      const names = order; for (let i = 0; i < names.length; i++) { const b = ctx.view.get(names[i]); if (b && b.sid) await tx`update gs_sheet set pos = ${i} where sid = ${b.sid} and pos <> ${i}`; }
    }
    for (const n of new Set([...Object.keys(ctx.dirty), ...Object.keys(ctx.metaPatch)])) {
      const b = ctx.view.get(n); if (!b) continue;
      const ws = ctx.work[n], rows = ws ? ws.rows : b.rows, meta = ctx.meta(n);
      let epoch = b.epoch;
      if (ws && ctx.structural[n]) {
        epoch = b.epoch + 1;
        await tx`delete from gs_rows where sid = ${b.sid}`;
        const all = []; for (let i = 0; i < rows.length; i++) if (rows[i] && rows[i].length) all.push({ sid: b.sid, r: i, v: tx.json(rows[i].map(enc)), seq: S });
        for (let i = 0; i < all.length; i += 5000) await tx`insert into gs_rows ${tx(all.slice(i, i + 5000), 'sid', 'r', 'v', 'seq')}`;
      } else if (ws) {
        const up = []; for (const i of ctx.dirty[n]) if (i < rows.length) up.push({ sid: b.sid, r: i, v: tx.json((rows[i] || []).map(enc)), seq: S });
        for (let i = 0; i < up.length; i += 5000) await tx`insert into gs_rows ${tx(up.slice(i, i + 5000), 'sid', 'r', 'v', 'seq')} on conflict (sid, r) do update set v = excluded.v, seq = excluded.seq`;
        await tx`delete from gs_rows where sid = ${b.sid} and r >= ${rows.length}`;
      }
      await tx`update gs_sheet set epoch = ${epoch}, seq = ${S}, nrows = ${rows.length}, meta = ${tx.json(meta)} where sid = ${b.sid}`;
      // keep the in-memory copy in step after saving (no need to fetch our own rows back)
      const sid = b.sid, pos = order.indexOf(n);
      apply.push(() => { let sb = store.bySid.get(sid); if (sb && sb.seq > S) return; if (!sb) { sb = { sid, pos: pos < 0 ? 0 : pos }; store.bySid.set(sid, sb); } Object.assign(sb, { name: n, epoch, seq: S, nrows: rows.length, rows, meta, loaded: true }); });
    }
    for (const sid of ctx.dropped) apply.push(() => store.bySid.delete(sid));
    for (const [sid, n] of ctx.renamed) apply.push(() => { const sb = store.bySid.get(sid); if (sb) sb.name = n; });
    // properties, triggers, mail counter
    if (ctx.triggersDirty) { ctx.props.__TRIGGERS = JSON.stringify(ctx.triggers); ctx.propsDirty.__TRIGGERS = 1; }
    if (ctx.mails.length) { ctx.props[ctx.mailKey] = String(Number(ctx.props[ctx.mailKey] || 0) + ctx.mails.length); ctx.propsDirty[ctx.mailKey] = 1; }
    for (const k of Object.keys(ctx.propsDirty)) {
      if (k in ctx.props) await tx`insert into gs_kv (scope, k, v) values ('P', ${k}, ${ctx.props[k]}) on conflict (scope, k) do update set v = excluded.v`;
      else await tx`delete from gs_kv where scope = 'P' and k = ${k}`;
    }
    apply.push(() => { for (const k of Object.keys(ctx.propsDirty)) { if (k in ctx.props) store.props[k] = ctx.props[k]; else delete store.props[k]; } });
    const cw = Object.entries(ctx.cacheWrites);
    const puts = cw.filter(([, w]) => w).map(([k, w]) => ({ scope: 'C', k, v: w.v, exp: new Date(Date.now() + w.ttl * 1000) }));
    const dels = cw.filter(([, w]) => !w).map(([k]) => k);
    for (let i = 0; i < puts.length; i += 5000) await tx`insert into gs_kv ${tx(puts.slice(i, i + 5000), 'scope', 'k', 'v', 'exp')} on conflict (scope, k) do update set v = excluded.v, exp = excluded.exp`;
    if (dels.length) await tx`delete from gs_kv where scope = 'C' and k = any(${dels})`;
    return apply;
  }

  async after(ctx) {
    const jobs = [];
    for (const id of ctx.fileDeletes) jobs.push(this.storage.del(id).catch(() => { }));
    for (const m of ctx.mails) jobs.push(this.mailer(m).catch((e) => console.error('mail failed', e && e.message)));
    for (const id of ctx.backups) jobs.push(this.backup(id).catch((e) => console.error('backup failed', e && e.message)));
    const all = Promise.all(jobs);
    // emails are sent after the answer goes back, when the platform allows it
    if (typeof EdgeRuntime !== 'undefined' && EdgeRuntime.waitUntil) EdgeRuntime.waitUntil(all); else await all;
  }

  // nightly backup: every tab as gzipped JSON in Storage (listed in the Backups folder like the old Drive copies)
  async backup(id) {
    const sheets = await this.sql`select sid, name from gs_sheet order by pos`;
    const out = {};
    for (const s of sheets) { const rows = await this.sql`select r, v from gs_rows where sid = ${s.sid} order by r`; const a = []; for (const x of rows) a[x.r] = x.v; for (let i = 0; i < a.length; i++) if (!a[i]) a[i] = []; out[s.name] = a; }
    const gz = new Uint8Array(await new Response(new Blob([JSON.stringify(out)]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
    await this.storage.put(id, gz, 'application/gzip');
    await this.sql`update gs_files set size = ${gz.length} where id = ${id}`;
  }
}
