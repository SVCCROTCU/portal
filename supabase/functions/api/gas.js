// Apps Script compatibility layer.
// The SVCC Code.gs runs unchanged on top of these objects. Sheet tabs live in Postgres (gs_sheet / gs_rows);
// everything is read into memory before the code runs, so the code can stay synchronous like in Apps Script.
// Data that is not in memory yet is recorded as a "need"; the request then loads it and runs again.
import { createHash, createHmac, randomUUID } from 'node:crypto';

export class Need extends Error { constructor(kind, key) { super('NEED ' + kind + ' ' + key); this.need = { kind, key }; } }

// ---------- values ----------
export function enc(v) { // JS value -> JSON for storage
  if (v instanceof Date) return { $d: v.getTime() };
  return v;
}
export function dec(v) { // JSON -> JS value
  if (v && typeof v === 'object' && !Array.isArray(v) && '$d' in v) return new Date(v.$d);
  return v;
}
function cloneVal(v) { return v instanceof Date ? new Date(v.getTime()) : v; }
function isEmpty(v) { return v === '' || v === null || v === undefined; }
function normIn(v, textCol) {
  if (v === undefined || v === null) return '';
  if (v instanceof Date) return new Date(v.getTime());
  if (typeof v === 'number' || typeof v === 'boolean') return v;
  if (typeof v === 'object') return String(v);
  var s = String(v);
  if (s.charAt(0) === "'") return s.slice(1);
  if (!textCol) {
    if (/^-?\d+(\.\d+)?$/.test(s) && s.length < 16 && !/^-?0\d/.test(s)) return Number(s);
    if (/^(TRUE|FALSE)$/i.test(s)) return s.toUpperCase() === 'TRUE';
  }
  return s;
}

// ---------- A1 notation ----------
function colNum(L) { var n = 0; for (var i = 0; i < L.length; i++) n = n * 26 + (L.charCodeAt(i) - 64); return n; }
function colLet(n) { var s = ''; while (n > 0) { var m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); } return s; }
function parseA1(a1, sh) {
  a1 = String(a1).replace(/\$/g, '').toUpperCase(); if (a1.indexOf('!') >= 0) a1 = a1.split('!').pop();
  var p = a1.split(':'), A = /^([A-Z]*)(\d*)$/.exec(p[0]), B = p[1] != null ? /^([A-Z]*)(\d*)$/.exec(p[1]) : A;
  if (!A || !B) throw new Error('Range not found');
  var c1 = A[1] ? colNum(A[1]) : 1, r1 = A[2] ? +A[2] : 1;
  var c2 = B[1] ? colNum(B[1]) : sh.getMaxColumns(), r2 = B[2] ? +B[2] : sh.getMaxRows();
  return [Math.min(r1, r2), Math.min(c1, c2), Math.abs(r2 - r1) + 1, Math.abs(c2 - c1) + 1, !A[2] && !B[2]];
}

// ---------- a do-nothing object for formatting / UI calls that have no meaning outside Google Sheets ----------
export function noop(name) {
  var f = function () { return P; };
  var P = new Proxy(f, {
    get: function (t, k) { if (k === 'then') return undefined; if (k === Symbol.toPrimitive) return function () { return ''; }; if (k === 'toString') return function () { return ''; }; return P; },
    apply: function () { return P; }
  });
  return P;
}

// ---------- Spreadsheet ----------
// base: { name, sid, pos, epoch, seq, rows: [[...]], meta: {frozen, hidden, fmt:{col:'@'}, maxCols, maxRows} }
export class Book {
  constructor(ctx) { this.ctx = ctx; this.ws = {}; }
  _list() { return this.ctx.sheetList(); }
  getSheetByName(n) { n = String(n); var b = this.ctx.base(n); if (!b) { this.ctx.readList = true; return null; } return this._ws(n); }
  _ws(n) { if (!this.ws[n]) this.ws[n] = new Sheet(this, n); return this.ws[n]; }
  getSheets() { this.ctx.readList = true; var self = this; return this._list().map(function (n) { return self.getSheetByName(n); }).filter(Boolean); }
  insertSheet(name, idx) {
    if (typeof name !== 'string') { name = 'Sheet' + (this._list().length + 1); }
    if (this.ctx.base(name)) throw new Error('A sheet with the name "' + name + '" already exists. Please enter another name.');
    this.ctx.createSheet(name, idx); return this._ws(name);
  }
  deleteSheet(sh) { this.ctx.dropSheet(sh.getName()); delete this.ws[sh.getName()]; }
  getId() { return 'MAIN'; }
  getName() { return this.ctx.env.BOOK_NAME || 'SVCC Portal'; }
  getUrl() { return this.ctx.env.PAGES_URL || ''; }
  getSpreadsheetTimeZone() { return this.ctx.env.TZ || 'Asia/Manila'; }
  getSheetId() { return 0; }
  getActiveSheet() { var l = this.getSheets(); return l[0] || null; }
  setActiveSheet(s) { return s; }
  getEditors() { return []; }
  getOwner() { return { getEmail: () => this.ctx.env.OWNER_EMAIL || '' }; }
  toast() { }
  getProtections() { return []; }
  getRange(a1) { var s = String(a1); var i = s.indexOf('!'); var sh = i >= 0 ? this.getSheetByName(s.slice(0, i).replace(/^'|'$/g, '')) : this.getActiveSheet(); return sh.getRange(i >= 0 ? s.slice(i + 1) : s); }
}
// unknown Spreadsheet methods (formatting, sharing, menus) do nothing
['addEditor', 'addEditors', 'removeEditor', 'removeEditors', 'addMenu', 'setSpreadsheetTimeZone', 'moveActiveSheet', 'rename', 'setActiveRange', 'flush'].forEach(function (m) { Book.prototype[m] = function () { return this; }; });

export class Sheet {
  constructor(book, name) { this.book = book; this.ctx = book.ctx; this.name = name; this.rows = null; this.own = null; }
  _b() { var b = this.ctx.base(this.name); if (!b) throw new Error('Sheet ' + this.name + ' was deleted.'); return b; }
  _r() { this.ctx.markRead(this.name); if (this.rows) return this.rows; return this._b().rows; }
  _w(structural) {
    this.ctx.markWrite(this.name, structural);
    if (!this.rows) { this.rows = this._b().rows.slice(); this.own = new Set(); this.ctx.work[this.name] = this; }
    return this.rows;
  }
  _row(i) { var rows = this._w(false); if (!this.own.has(i) || !rows[i]) { rows[i] = rows[i] ? rows[i].slice() : []; this.own.add(i); } this.ctx.dirtyRow(this.name, i); return rows[i]; }
  _trim() { var rows = this.rows; while (rows.length && (!rows[rows.length - 1] || rows[rows.length - 1].every(isEmpty))) rows.pop(); }
  _meta() { return this.ctx.meta(this.name); }
  getName() { return this.name; }
  setName(n) { n = String(n); if (n === this.name) return this; if (this.ctx.base(n)) throw new Error('A sheet with the name "' + n + '" already exists.'); this._r(); var old = this.name; this.ctx.renameSheet(old, n); delete this.book.ws[old]; this.name = n; this.book.ws[n] = this; if (this.rows) { delete this.ctx.work[old]; this.ctx.work[n] = this; } return this; }
  getSheetId() { return this._b().sid; }
  getParent() { return this.book; }
  getLastRow() { var rows = this._r(); var n = rows.length; while (n > 0 && (!rows[n - 1] || rows[n - 1].every(isEmpty))) n--; return n; }
  getLastColumn() { var rows = this._r(), m = 0; for (var i = 0; i < rows.length; i++) { var r = rows[i]; if (!r) continue; for (var j = r.length; j > m; j--) if (!isEmpty(r[j - 1])) { m = j; break; } } return m; }
  getMaxRows() { return Math.max(this.getLastRow(), this._meta().maxRows || 1000); }
  getMaxColumns() { return Math.max(this.getLastColumn(), this._meta().maxCols || 26); }
  getFrozenRows() { return this._meta().frozen || 0; }
  getFrozenColumns() { return 0; }
  setFrozenRows(n) { if ((this._meta().frozen || 0) !== n) this.ctx.setMeta(this.name, { frozen: n }); return this; }
  hideSheet() { this.ctx.setMeta(this.name, { hidden: true }); return this; }
  showSheet() { this.ctx.setMeta(this.name, { hidden: false }); return this; }
  isSheetHidden() { return !!this._meta().hidden; }
  getRange(a, b, c, d) {
    if (typeof a === 'string') { var p = parseA1(a, this); return new Range(this, p[0], p[1], p[2], p[3], p[4]); }
    if (a < 1 || b < 1) throw new Error('The coordinates of the range are outside the dimensions of the sheet.');
    if (c !== undefined && c < 1) throw new Error('The number of rows in the range must be at least 1.');
    if (d !== undefined && d < 1) throw new Error('The number of columns in the range must be at least 1.');
    return new Range(this, a, b, c === undefined ? 1 : c, d === undefined ? 1 : d);
  }
  getDataRange() { return new Range(this, 1, 1, Math.max(1, this.getLastRow()), Math.max(1, this.getLastColumn())); }
  appendRow(vals) { var n = this.getLastRow(); var rows = this._w(false); while (rows.length > n) rows.pop(); var txt = this._meta().fmt || {}; rows.push([]); this.own.add(n); this.ctx.dirtyRow(this.name, n); rows[n] = vals.map(function (v, j) { return normIn(v, txt[j + 1] === '@'); }); return this; }
  deleteRow(r) { return this.deleteRows(r, 1); }
  deleteRows(r, n) { var rows = this._w(true); rows.splice(r - 1, n || 1); this.own = new Set(rows.map(function (_, i) { return i; })); return this; }
  insertRowBefore(r) { return this.insertRowsBefore(r, 1); }
  insertRowAfter(r) { return this.insertRowsAfter(r, 1); }
  insertRowsBefore(r, n) { var rows = this._w(true); if (r - 1 <= rows.length) { var a = []; for (var i = 0; i < n; i++) a.push([]); rows.splice.apply(rows, [r - 1, 0].concat(a)); } this.own = new Set(rows.map(function (_, i) { return i; })); return this; }
  insertRowsAfter(r, n) { if (r < this.getLastRow()) return this.insertRowsBefore(r + 1, n); var m = this._meta(); this.ctx.setMeta(this.name, { maxRows: Math.max(m.maxRows || 1000, r + n) }); return this; }
  insertColumnsAfter(c, n) { var rows = this._r(); var need = rows.some(function (x) { return x && x.length > c; }); if (need) { var w = this._w(true); for (var i = 0; i < w.length; i++) { var x = w[i] ? w[i].slice() : []; if (x.length > c) { var z = []; for (var k = 0; k < n; k++) z.push(''); x.splice.apply(x, [c, 0].concat(z)); } w[i] = x; } this.own = new Set(w.map(function (_, i) { return i; })); } var m = this._meta(); this.ctx.setMeta(this.name, { maxCols: Math.max(m.maxCols || 26, this.getLastColumn(), c) + n }); return this; }
  insertColumnAfter(c) { return this.insertColumnsAfter(c, 1); }
  insertColumnBefore(c) { return this.insertColumnsAfter(c - 1, 1); }
  insertColumnsBefore(c, n) { return this.insertColumnsAfter(c - 1, n); }
  deleteColumn(c) { return this.deleteColumns(c, 1); }
  deleteColumns(c, n) { var w = this._w(true); for (var i = 0; i < w.length; i++) { var x = w[i] ? w[i].slice() : []; x.splice(c - 1, n); w[i] = x; } this.own = new Set(w.map(function (_, i) { return i; })); var m = this._meta(); this.ctx.setMeta(this.name, { maxCols: Math.max(1, (m.maxCols || 26) - n) }); return this; }
  clear() { return this.clearContents(); }
  clearContents() { var w = this._w(true); w.length = 0; this.own = new Set(); return this; }
  clearFormats() { return this; }
  sort(col, asc) { var n = this.getLastRow(), f = this.getFrozenRows(); if (n > f) this.getRange(f + 1, 1, n - f, Math.max(1, this.getLastColumn())).sort({ column: col, ascending: asc !== false }); return this; }
  getProtections() { return []; }
  protect() { return noop('Protection'); }
  getDataValidation() { return null; }
  getType() { return 'GRID'; }
  activate() { return this; }
  getIndex() { return this.ctx.sheetList().indexOf(this.name) + 1; }
  toString() { return 'Sheet'; }
}
['setColumnWidth', 'setColumnWidths', 'setRowHeight', 'setRowHeights', 'autoResizeColumn', 'autoResizeColumns', 'setTabColor', 'hideColumns', 'showColumns', 'hideRows', 'showRows', 'setFrozenColumns', 'setConditionalFormatRules', 'clearConditionalFormatRules', 'setHiddenGridlines', 'hideColumn', 'unhideColumn', 'setRightToLeft', 'collapseAllColumnGroups', 'expandAllRowGroups'].forEach(function (m) { Sheet.prototype[m] = function () { return this; }; });

export class Range {
  constructor(sh, r, c, nr, nc, wholeCols) { this.sh = sh; this.r = r; this.c = c; this.nr = nr; this.nc = nc; this.wholeCols = !!wholeCols; }
  getSheet() { return this.sh; }
  getRow() { return this.r; }
  getColumn() { return this.c; }
  getLastRow() { return this.r + this.nr - 1; }
  getLastColumn() { return this.c + this.nc - 1; }
  getNumRows() { return this.nr; }
  getNumColumns() { return this.nc; }
  getHeight() { return this.nr; }
  getWidth() { return this.nc; }
  getA1Notation() { return colLet(this.c) + this.r + (this.nr > 1 || this.nc > 1 ? ':' + colLet(this.c + this.nc - 1) + (this.r + this.nr - 1) : ''); }
  getValues() {
    var rows = this.sh._r(), out = new Array(this.nr);
    for (var i = 0; i < this.nr; i++) { var src = rows[this.r - 1 + i], o = new Array(this.nc); for (var j = 0; j < this.nc; j++) { var v = src ? src[this.c - 1 + j] : undefined; o[j] = v === undefined || v === null ? '' : cloneVal(v); } out[i] = o; }
    return out;
  }
  getValue() { return this.getValues()[0][0]; }
  getDisplayValues() { return this.getValues().map(function (r) { return r.map(function (v) { return v instanceof Date ? v.toISOString() : String(v); }); }); }
  getDisplayValue() { return this.getDisplayValues()[0][0]; }
  getFormulas() { return this.getValues().map(function (r) { return r.map(function () { return ''; }); }); }
  getFormula() { return ''; }
  setValues(v) {
    if (!Array.isArray(v) || v.length !== this.nr) throw new Error('The number of rows in the data does not match the number of rows in the range. The data has ' + (v ? v.length : 0) + ' but the range has ' + this.nr + '.');
    var txt = this.sh._meta().fmt || {};
    for (var i = 0; i < this.nr; i++) {
      if (!Array.isArray(v[i]) || v[i].length !== this.nc) throw new Error('The number of columns in the data does not match the number of columns in the range. The data has ' + (v[i] ? v[i].length : 0) + ' but the range has ' + this.nc + '.');
      var row = this.sh._row(this.r - 1 + i);
      for (var j = 0; j < this.nc; j++) { while (row.length < this.c - 1 + j) row.push(''); row[this.c - 1 + j] = normIn(v[i][j], txt[this.c + j] === '@'); }
    }
    this.sh._trim(); return this;
  }
  setValue(v) { var a = []; for (var i = 0; i < this.nr; i++) { var r = []; for (var j = 0; j < this.nc; j++) r.push(v); a.push(r); } return this.setValues(a); }
  setFormula(f) { return this.setValue(String(f)); }
  setFormulas(f) { return this.setValues(f); }
  clearContent() {
    var rows = this.sh._r(), last = Math.min(rows.length, this.r + this.nr - 1);
    for (var i = this.r - 1; i < last; i++) { var src = rows[i]; if (!src) continue; var any = false; for (var j = this.c - 1; j < this.c - 1 + this.nc && j < src.length; j++) if (!isEmpty(src[j])) { any = true; break; } if (!any) continue; var row = this.sh._row(i); for (var k = this.c - 1; k < this.c - 1 + this.nc && k < row.length; k++) row[k] = ''; }
    this.sh._trim(); return this;
  }
  clear() { return this.clearContent(); }
  clearFormat() { return this; }
  setNumberFormat(f) { if (this.wholeCols || this.nr >= 200) { var m = this.sh._meta(), fmt = Object.assign({}, m.fmt || {}), ch = false; for (var j = 0; j < this.nc; j++) { var k = this.c + j, v = f === '@' ? '@' : undefined; if (fmt[k] !== v) { ch = true; if (v) fmt[k] = v; else delete fmt[k]; } } if (ch) this.sh.ctx.setMeta(this.sh.name, { fmt: fmt }); } return this; }
  setNumberFormats(a) { if (a && a[0]) this.setNumberFormat(a[0][0]); return this; }
  getNumberFormat() { var fmt = this.sh._meta().fmt || {}; return fmt[this.c] === '@' ? '@' : 'General'; }
  getDataValidation() { return null; }
  getDataValidations() { return this.getValues().map(function (r) { return r.map(function () { return null; }); }); }
  sort(spec) {
    var specs = (Array.isArray(spec) ? spec : [spec]).map(function (s) { return typeof s === 'number' ? { column: s, ascending: true } : { column: s.column, ascending: s.ascending !== false }; });
    var v = this.getValues(), c0 = this.c;
    var key = function (x) { return x === '' ? null : x; };
    v.sort(function (a, b) {
      for (var i = 0; i < specs.length; i++) {
        var j = specs[i].column - c0, x = key(a[j]), y = key(b[j]);
        if (x === y) continue; if (x === null) return 1; if (y === null) return -1;
        var xn = typeof x === 'number' || x instanceof Date, yn = typeof y === 'number' || y instanceof Date, cmp;
        if (xn && yn) cmp = (+x) - (+y); else if (xn) cmp = -1; else if (yn) cmp = 1; else cmp = String(x).toLowerCase() < String(y).toLowerCase() ? -1 : String(x).toLowerCase() > String(y).toLowerCase() ? 1 : 0;
        if (cmp) return specs[i].ascending ? cmp : -cmp;
      }
      return 0;
    });
    return this.setValues(v);
  }
  offset(r, c, nr, nc) { return new Range(this.sh, this.r + r, this.c + c, nr || this.nr, nc || this.nc); }
  activate() { return this; }
  isBlank() { return this.getValues().every(function (r) { return r.every(isEmpty); }); }
  protect() { return noop('Protection'); }
  getMergedRanges() { return []; }
  createTextFinder() { return noop('TextFinder'); }
}
['setDataValidation', 'setDataValidations', 'setFontWeight', 'setFontWeights', 'setFontColor', 'setFontColors', 'setBackground', 'setBackgrounds', 'setFontSize', 'setFontFamily', 'setHorizontalAlignment', 'setVerticalAlignment', 'setWrap', 'setWrapStrategy', 'setBorder', 'merge', 'breakApart', 'setNote', 'setFontStyle', 'setFontLine', 'setTextRotation', 'removeCheckboxes', 'insertCheckboxes', 'setShowHyperlink', 'setRichTextValue', 'setRichTextValues', 'mergeAcross', 'setHorizontalAlignments', 'setBackgroundRGB', 'autoFill', 'copyTo', 'copyFormatToRange', 'setTextStyle', 'clearDataValidations', 'clearNote', 'trimWhitespace'].forEach(function (m) { Range.prototype[m] = function () { return this; }; });

// ---------- Utilities ----------
var DOW = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'], MON = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
function tzParts(d, tz) {
  var f = new Intl.DateTimeFormat('en-US', { timeZone: tz || 'Asia/Manila', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23', weekday: 'short' });
  var o = {}; f.formatToParts(d).forEach(function (p) { o[p.type] = p.value; });
  var wd = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[o.weekday];
  var utc = Date.UTC(+o.year, +o.month - 1, +o.day, +o.hour % 24, +o.minute, +o.second), off = Math.round((utc - Math.floor(d.getTime() / 1000) * 1000) / 60000);
  return { y: +o.year, M: +o.month, d: +o.day, H: +o.hour % 24, m: +o.minute, s: +o.second, S: d.getTime() % 1000, wd: wd, off: off };
}
function pad(n, w) { n = String(n); while (n.length < w) n = '0' + n; return n; }
export function formatDate(d, tz, fmt) {
  if (!(d instanceof Date)) d = new Date(d);
  if (isNaN(d.getTime())) throw new Error('Invalid argument: date');
  var p = tzParts(d, tz), out = '', i = 0; fmt = String(fmt);
  while (i < fmt.length) {
    var ch = fmt[i];
    if (ch === "'") { var j = fmt.indexOf("'", i + 1); if (j < 0) j = fmt.length; out += j === i + 1 ? "'" : fmt.slice(i + 1, j); i = j + 1; continue; }
    if (!/[a-zA-Z]/.test(ch)) { out += ch; i++; continue; }
    var k = i; while (k < fmt.length && fmt[k] === ch) k++; var n = k - i; i = k;
    switch (ch) {
      case 'y': out += n === 2 ? pad(p.y % 100, 2) : pad(p.y, n); break;
      case 'Y': out += n === 2 ? pad(p.y % 100, 2) : pad(p.y, n); break;
      case 'M': case 'L': out += n >= 4 ? MON[p.M - 1] : n === 3 ? MON[p.M - 1].slice(0, 3) : pad(p.M, n); break;
      case 'd': out += pad(p.d, n); break;
      case 'D': out += pad(Math.round((Date.UTC(p.y, p.M - 1, p.d) - Date.UTC(p.y, 0, 1)) / 86400000) + 1, n); break;
      case 'E': out += n >= 4 ? DOW[p.wd] : DOW[p.wd].slice(0, 3); break;
      case 'u': out += String(p.wd === 0 ? 7 : p.wd); break;
      case 'H': out += pad(p.H, n); break;
      case 'k': out += pad(p.H === 0 ? 24 : p.H, n); break;
      case 'h': out += pad(p.H % 12 === 0 ? 12 : p.H % 12, n); break;
      case 'K': out += pad(p.H % 12, n); break;
      case 'm': out += pad(p.m, n); break;
      case 's': out += pad(p.s, n); break;
      case 'S': out += pad(p.S, 3).slice(0, n); break;
      case 'a': out += p.H < 12 ? 'AM' : 'PM'; break;
      case 'Z': out += (p.off >= 0 ? '+' : '-') + pad(Math.floor(Math.abs(p.off) / 60), 2) + pad(Math.abs(p.off) % 60, 2); break;
      case 'X': out += p.off === 0 ? 'Z' : (p.off >= 0 ? '+' : '-') + pad(Math.floor(Math.abs(p.off) / 60), 2) + (n > 1 ? (n > 2 ? ':' : '') + pad(Math.abs(p.off) % 60, 2) : ''); break;
      case 'z': out += tz === 'UTC' || tz === 'GMT' ? tz : (tz === 'Asia/Manila' ? 'PST' : 'GMT' + (p.off >= 0 ? '+' : '-') + pad(Math.floor(Math.abs(p.off) / 60), 2) + ':' + pad(Math.abs(p.off) % 60, 2)); break;
      case 'F': out += String(Math.ceil(p.d / 7)); break;
      case 'w': case 'W': out += '1'; break;
      default: out += ch.repeat(n);
    }
  }
  return out;
}
function toBytes(x, cs) { if (x instanceof Blob) return Uint8Array.from(x.bytes); if (Array.isArray(x) || x instanceof Uint8Array) return Uint8Array.from(Array.from(x, function (b) { return b & 255; })); return new TextEncoder().encode(String(x == null ? '' : x)); }
function signed(u8) { var a = new Array(u8.length); for (var i = 0; i < u8.length; i++) a[i] = u8[i] > 127 ? u8[i] - 256 : u8[i]; return a; }
function b64(u8) { var s = ''; for (var i = 0; i < u8.length; i += 32768) s += String.fromCharCode.apply(null, u8.subarray(i, i + 32768)); return btoa(s); }
function unb64(s) { s = String(s).replace(/-/g, '+').replace(/_/g, '/').replace(/\s+/g, ''); while (s.length % 4) s += '='; var bin = atob(s), u = new Uint8Array(bin.length); for (var i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; }

export class Blob {
  constructor(bytes, type, name) { this.bytes = bytes instanceof Uint8Array ? bytes : toBytes(bytes); this.type = type || 'application/octet-stream'; this.name = name || null; }
  getBytes() { return signed(this.bytes); }
  getDataAsString() { return new TextDecoder().decode(this.bytes); }
  getContentType() { return this.type; }
  setContentType(t) { this.type = t; return this; }
  getName() { return this.name; }
  setName(n) { this.name = n; return this; }
  setDataFromString(s) { this.bytes = new TextEncoder().encode(String(s)); return this; }
  copyBlob() { return new Blob(Uint8Array.from(this.bytes), this.type, this.name); }
  getAs(t) { return new Blob(this.bytes, t, this.name); }
  getBlob() { return this; }
  isGoogleType() { return false; }
}

export function makeUtilities() {
  return {
    Charset: { UTF_8: 'UTF-8', US_ASCII: 'US-ASCII' },
    DigestAlgorithm: { SHA_256: 'sha256', SHA_1: 'sha1', MD5: 'md5', SHA_512: 'sha512', SHA_384: 'sha384', MD2: 'md5' },
    MacAlgorithm: { HMAC_SHA_256: 'sha256', HMAC_SHA_1: 'sha1', HMAC_MD5: 'md5', HMAC_SHA_512: 'sha512' },
    computeDigest: function (alg, v) { return signed(new Uint8Array(createHash(alg).update(toBytes(v)).digest())); },
    computeHmacSha256Signature: function (v, k) { return signed(new Uint8Array(createHmac('sha256', toBytes(k)).update(toBytes(v)).digest())); },
    computeHmacSignature: function (alg, v, k) { return signed(new Uint8Array(createHmac(alg, toBytes(k)).update(toBytes(v)).digest())); },
    base64Encode: function (x) { return b64(toBytes(x)); },
    base64EncodeWebSafe: function (x) { return b64(toBytes(x)).replace(/\+/g, '-').replace(/\//g, '_'); },
    base64Decode: function (s) { return signed(unb64(s)); },
    base64DecodeWebSafe: function (s) { return signed(unb64(s)); },
    newBlob: function (data, type, name) { return new Blob(toBytes(data), type, name); },
    getUuid: function () { return randomUUID(); },
    formatDate: formatDate,
    formatString: function (f) { var a = [].slice.call(arguments, 1), i = 0; return String(f).replace(/%[sd]/g, function () { return String(a[i++]); }); },
    sleep: function () { },
    parseCsv: function (s) { return String(s).split(/\r?\n/).filter(function (l) { return l !== ''; }).map(function (l) { return l.split(','); }); },
    jsonStringify: function (o) { return JSON.stringify(o); },
    jsonParse: function (s) { return JSON.parse(s); },
    zip: function (blobs, name) { return new Blob(new Uint8Array(0), 'application/zip', name); }
  };
}

// ---------- the services, bound to one run (ctx) ----------
export function makeServices(ctx) {
  var env = ctx.env;
  var book = new Book(ctx);
  var lock = function () { return { waitLock: function () { }, tryLock: function () { return true; }, releaseLock: function () { }, hasLock: function () { return true; } }; };
  var cache = {
    get: function (k) { return ctx.cacheGet(String(k)); },
    getAll: function (ks) { var o = {}; ks.forEach(function (k) { var v = ctx.cacheGet(String(k)); if (v != null) o[k] = v; }); return o; },
    put: function (k, v, ttl) { v = String(v); if (v.length > 100000) throw new Error('Argument too large: value'); ctx.cachePut(String(k), v, ttl || 600); },
    putAll: function (o, ttl) { Object.keys(o).forEach(function (k) { ctx.cachePut(k, String(o[k]), ttl || 600); }); },
    remove: function (k) { ctx.cachePut(String(k), null); },
    removeAll: function (ks) { ks.forEach(function (k) { ctx.cachePut(String(k), null); }); }
  };
  var props = {
    getProperty: function (k) { var v = ctx.props[String(k)]; return v === undefined ? null : v; },
    setProperty: function (k, v) { ctx.props[String(k)] = String(v); ctx.propsDirty[String(k)] = 1; return props; },
    deleteProperty: function (k) { delete ctx.props[String(k)]; ctx.propsDirty[String(k)] = 1; return props; },
    getProperties: function () { return Object.assign({}, ctx.props); },
    setProperties: function (o, del) { if (del) Object.keys(ctx.props).forEach(function (k) { props.deleteProperty(k); }); Object.keys(o).forEach(function (k) { props.setProperty(k, o[k]); }); return props; },
    deleteAllProperties: function () { Object.keys(ctx.props).forEach(function (k) { props.deleteProperty(k); }); return props; },
    getKeys: function () { return Object.keys(ctx.props); }
  };
  var SpreadsheetApp = {
    getActive: function () { return book; }, getActiveSpreadsheet: function () { return book; },
    openById: function () { return book; },
    openByUrl: function () { return book; },
    flush: function () { },
    getUi: function () { return noop('Ui'); },
    newDataValidation: function () { return noop('DataValidationBuilder'); },
    newConditionalFormatRule: function () { return noop('Rule'); },
    newTextStyle: function () { return noop('TextStyle'); },
    newRichTextValue: function () { return noop('RichText'); },
    ProtectionType: { RANGE: 'RANGE', SHEET: 'SHEET' },
    DataValidationCriteria: {}, BorderStyle: {}, WrapStrategy: {}, Dimension: {}, ValueType: {}
  };
  var mkFile = function (id) {
    return {
      getId: function () { return id; },
      getName: function () { return ctx.fileMeta(id).name; },
      getBlob: function () { var f = ctx.fileGet(id); return new Blob(f.bytes, f.mime, f.name); },
      getAs: function (t) { return this.getBlob().getAs(t); },
      getMimeType: function () { return ctx.fileMeta(id).mime; },
      getSize: function () { return ctx.fileMeta(id).size || 0; },
      getUrl: function () { return ''; },
      getDownloadUrl: function () { return ''; },
      getDateCreated: function () { return new Date(ctx.fileMeta(id).created || Date.now()); },
      getLastUpdated: function () { return new Date(ctx.fileMeta(id).created || Date.now()); },
      getParents: function () { return iter([mkFolder(ctx.fileMeta(id).folder || '')]); },
      setTrashed: function (t) { if (t) ctx.fileDelete(id); return this; },
      setName: function (n) { ctx.fileRename(id, n); return this; },
      setSharing: function () { return this; }, setDescription: function () { return this; }, getDescription: function () { return ''; },
      moveTo: function (f) { return this; }, addEditor: function () { return this; }, removeEditor: function () { return this; }, getEditors: function () { return []; }, setDomainEdit: function () { return this; },
      makeCopy: function (name, folder) { if (id === 'MAIN') return mkFile(ctx.backup(name, folder ? folder._path : '')); var f = ctx.fileGet(id); return (folder || mkFolder('')).createFile(new Blob(f.bytes, f.mime, name || f.name)); }
    };
  };
  var iter = function (a) { var i = 0; return { hasNext: function () { return i < a.length; }, next: function () { return a[i++]; } }; };
  var mkFolder = function (path) {
    return {
      _path: path, getId: function () { return 'folder:' + path; }, getName: function () { return path.split('/').pop() || 'root'; }, setName: function () { return this; },
      getFoldersByName: function (n) { return iter([mkFolder(path ? path + '/' + n : n)]); },
      createFolder: function (n) { return mkFolder(path ? path + '/' + n : n); },
      getParents: function () { return iter([mkFolder(path.split('/').slice(0, -1).join('/'))]); },
      moveTo: function () { return this; }, addEditor: function () { return this; }, setSharing: function () { return this; }, setDescription: function () { return this; }, setTrashed: function () { return this; },
      getFiles: function () { return iter(ctx.filesIn(path).map(mkFile)); },
      getFilesByName: function (n) { return iter(ctx.filesIn(path).filter(function (id) { return ctx.fileMeta(id).name === n; }).map(mkFile)); },
      createFile: function (b, content, mime) { if (!(b instanceof Blob)) b = new Blob(toBytes(content), mime, b); var id = ctx.filePut(path, b.name || 'file', b.type, b.bytes); return mkFile(id); },
      getUrl: function () { return ''; }
    };
  };
  var DriveApp = {
    getFileById: function (id) { id = String(id); if (id !== 'MAIN') ctx.fileMeta(id); return mkFile(id); },
    getFolderById: function (id) { return mkFolder(String(id).replace(/^folder:/, '')); },
    getFoldersByName: function (n) { return iter([mkFolder(n)]); },
    createFolder: function (n) { return mkFolder(n); },
    getRootFolder: function () { return mkFolder(''); },
    createFile: function (b, c, m) { return mkFolder('').createFile(b, c, m); },
    Access: { ANYONE_WITH_LINK: 1, PRIVATE: 0, ANYONE: 2 }, Permission: { VIEW: 1, EDIT: 2, NONE: 0 }
  };
  var MailApp = {
    sendEmail: function (a, b, c, d) { var m = typeof a === 'object' ? Object.assign({}, a) : Object.assign({ to: a, subject: b, body: c }, d || {}); if (ctx.mailLeft() <= 0) throw new Error('Service invoked too many times for one day: email.'); ctx.mail(m); },
    getRemainingDailyQuota: function () { return ctx.mailLeft(); }
  };
  var trig = function (h) {
    var t = { h: h };
    var b = {
      timeBased: function () { return b; }, after: function (ms) { t.at = Date.now() + ms; return b; }, at: function (d) { t.at = +d; return b; },
      everyHours: function (n) { t.every = n * 3600000; return b; }, everyMinutes: function (n) { t.every = n * 60000; return b; }, everyDays: function (n) { t.every = n * 86400000; return b; }, everyWeeks: function (n) { t.every = n * 7 * 86400000; return b; },
      atHour: function (n) { t.hour = n; return b; }, nearMinute: function () { return b; }, onWeekDay: function () { return b; }, inTimezone: function () { return b; }, onMonthDay: function () { return b; },
      forSpreadsheet: function () { t.sheetEvent = true; return b; }, onEdit: function () { return b; }, onChange: function () { return b; }, onOpen: function () { return b; }, onFormSubmit: function () { return b; },
      create: function () { if (t.sheetEvent) return trigObj(t); t.id = randomUUID(); if (t.every && !t.at && t.hour === undefined) t.at = Date.now() + t.every; ctx.triggers.push(t); ctx.triggersDirty = true; return trigObj(t); }
    };
    return b;
  };
  var trigObj = function (t) { return { getHandlerFunction: function () { return t.h; }, getUniqueId: function () { return t.id || ''; }, getEventType: function () { return t.sheetEvent ? 'ON_EDIT' : 'CLOCK'; }, getTriggerSource: function () { return t.sheetEvent ? 'SPREADSHEETS' : 'CLOCK'; }, _t: t }; };
  var ScriptApp = {
    getService: function () { return { getUrl: function () { return env.API_URL || ''; } }; },
    newTrigger: trig,
    getProjectTriggers: function () { return ctx.triggers.map(trigObj).concat(['onSheetEdit', 'onSheetChange'].map(function (h) { return trigObj({ h: h, sheetEvent: true }); })); },
    getUserTriggers: function () { return ScriptApp.getProjectTriggers(); },
    deleteTrigger: function (o) { var t = o && o._t; if (!t || t.sheetEvent) return; ctx.triggers = ctx.triggers.filter(function (x) { return x !== t && x.id !== t.id; }); ctx.triggersDirty = true; },
    getOAuthToken: function () { return ''; }, getScriptId: function () { return 'supabase'; },
    EventType: { CLOCK: 'CLOCK', ON_EDIT: 'ON_EDIT', ON_CHANGE: 'ON_CHANGE' }, TriggerSource: { CLOCK: 'CLOCK', SPREADSHEETS: 'SPREADSHEETS' }, AuthMode: { FULL: 'FULL' }
  };
  var Session = { getActiveUser: function () { return { getEmail: function () { return ''; } }; }, getEffectiveUser: function () { return { getEmail: function () { return env.OWNER_EMAIL || ''; } }; }, getScriptTimeZone: function () { return env.TZ || 'Asia/Manila'; }, getTemporaryActiveUserKey: function () { return ''; } };
  var ContentService = { MimeType: { JSON: 'application/json', TEXT: 'text/plain', JAVASCRIPT: 'application/javascript', CSV: 'text/csv', ICAL: 'text/calendar', XML: 'text/xml' }, createTextOutput: function (s) { var o = { content: String(s == null ? '' : s), mime: 'text/plain', setMimeType: function (m) { o.mime = m; return o; }, getContent: function () { return o.content; }, setContent: function (c) { o.content = c; return o; }, downloadAsFile: function (n) { o.file = n; return o; }, append: function (s2) { o.content += s2; return o; } }; return o; } };
  var HtmlService = { XFrameOptionsMode: { ALLOWALL: 1, DEFAULT: 0 }, SandboxMode: {}, createHtmlOutput: function (s) { var o = ContentService.createTextOutput(s).setMimeType('text/html'); o.setTitle = o.addMetaTag = o.setXFrameOptionsMode = o.setSandboxMode = o.setFaviconUrl = o.setWidth = o.setHeight = function () { return o; }; return o; }, createHtmlOutputFromFile: function () { return HtmlService.createHtmlOutput('<p>Open the portal at <a href="' + (env.PAGES_URL || '#') + '">' + (env.PAGES_URL || 'the portal page') + '</a>.</p>'); }, createTemplateFromFile: function () { return noop('Template'); } };
  return {
    SpreadsheetApp: SpreadsheetApp, CacheService: { getScriptCache: function () { return cache; }, getDocumentCache: function () { return cache; }, getUserCache: function () { return cache; } },
    PropertiesService: { getScriptProperties: function () { return props; }, getDocumentProperties: function () { return props; }, getUserProperties: function () { return props; } },
    LockService: { getScriptLock: lock, getDocumentLock: lock, getUserLock: lock },
    Utilities: makeUtilities(), MailApp: MailApp, GmailApp: MailApp, DriveApp: DriveApp, ScriptApp: ScriptApp, Session: Session,
    Logger: { log: function () { console.log.apply(console, arguments); } }, ContentService: ContentService, HtmlService: HtmlService
  };
}
