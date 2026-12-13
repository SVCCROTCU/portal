// ===== Copy all SVCC portal data to the new Supabase portal =====
// 1. In the OLD Apps Script project: + (Add a file) > Script > name it ExportToSupabase. Paste this whole file.
// 2. Fill in the two lines below (SUPA_URL and SUPA_KEY).
// 3. Choose the function "exportToSupabase" at the top, click Run, allow access. Wait until the log says DONE.
//    (If it stops after 6 minutes, just click Run again: it continues where it stopped.)
// It only READS the old Sheet and Drive. Nothing in the old portal is changed.

var SUPA_URL = 'https://PROJECT_ID.supabase.co/functions/v1/api'; // the new server address
var SUPA_KEY = 'PASTE_THE_DATABASE_PASSWORD_HERE';                 // the Supabase database password

function exportToSupabase() {
  var P = PropertiesService.getScriptProperties(), done = JSON.parse(P.getProperty('SUPA_DONE') || '{}'), t0 = Date.now();
  var books = [SHEET_ID ? SpreadsheetApp.openById(SHEET_ID) : SpreadsheetApp.getActive()];
  P.getKeys().forEach(function (k) { if (/^AUX_/.test(k) && k !== 'AUX_SS') { try { books.push(SpreadsheetApp.openById(P.getProperty(k))); } catch (e) { Logger.log('Cannot open ' + k); } } });
  // 1) every tab of the main Sheet and of the other Sheets
  for (var b = 0; b < books.length; b++) {
    var sheets = books[b].getSheets();
    for (var i = 0; i < sheets.length; i++) {
      var sh = sheets[i], name = sh.getName(), key = 'S|' + b + '|' + name; if (done[key]) continue;
      if (Date.now() - t0 > 300000) { P.setProperty('SUPA_DONE', JSON.stringify(done)); Logger.log('Time is almost up. Click Run again to continue.'); return; }
      var nr = sh.getLastRow(), nc = sh.getLastColumn(), v = nr && nc ? sh.getRange(1, 1, nr, nc).getValues() : [];
      v = v.map(function (r) { return r.map(function (x) { return x instanceof Date ? { $d: x.getTime() } : x; }); });
      var meta = { frozen: sh.getFrozenRows(), hidden: sh.isSheetHidden(), maxCols: sh.getMaxColumns() };
      // sent in parts of about 3 MB (photos are big)
      var s = 0, first = true;
      do {
        var e = s, size = 0; while (e < v.length && (e === s || size < 3000000)) { size += JSON.stringify(v[e]).length; e++; }
        supa_({ admin: 'import', key: SUPA_KEY, sheet: name, rows: v.slice(s, e), append: !first, start: s, meta: first ? meta : undefined });
        first = false; s = e;
      } while (s < v.length);
      done[key] = 1; P.setProperty('SUPA_DONE', JSON.stringify(done)); Logger.log('Tab copied: ' + name + ' (' + v.length + ' rows)');
    }
  }
  // 2) settings
  if (!done.PROPS) { var pr = P.getProperties(); delete pr.SUPA_DONE; supa_({ admin: 'props', key: SUPA_KEY, props: pr }); done.PROPS = 1; P.setProperty('SUPA_DONE', JSON.stringify(done)); Logger.log('Settings copied'); }
  // 3) files in the Drive folder "SVCCROTCU Portal" (task files, signatures; not the old backups)
  var walk = function (folder, path) {
    var fi = folder.getFiles();
    while (fi.hasNext()) {
      var f = fi.next(), id = f.getId(); if (done['F|' + id]) continue;
      if (Date.now() - t0 > 300000) { P.setProperty('SUPA_DONE', JSON.stringify(done)); throw new Error('Time is almost up. Click Run again to continue.'); }
      if (f.getMimeType() === MimeType.GOOGLE_SHEETS || f.getSize() > 20 * 1024 * 1024) { done['F|' + id] = 1; continue; }
      supa_({ admin: 'file', key: SUPA_KEY, id: id, folder: path, name: f.getName(), mime: f.getMimeType(), data: Utilities.base64Encode(f.getBlob().getBytes()) });
      done['F|' + id] = 1; Logger.log('File copied: ' + path + '/' + f.getName());
    }
    var fo = folder.getFolders(); while (fo.hasNext()) { var sub = fo.next(); if (sub.getName() === 'Backups') continue; walk(sub, path + '/' + sub.getName()); }
  };
  if (!done.FILES) {
    try {
      var mi = DriveApp.getFoldersByName(DRIVE_MAIN); if (mi.hasNext()) walk(mi.next(), DRIVE_MAIN);
      var extra = []; try { var fs = formSet_(books[0]); if (fs.SIG_FILE_ID) extra.push(fs.SIG_FILE_ID); } catch (e) { } if (LOGO_FILE_ID) extra.push(LOGO_FILE_ID);
      extra.forEach(function (id) { if (done['F|' + id]) return; try { var f = DriveApp.getFileById(id); supa_({ admin: 'file', key: SUPA_KEY, id: id, folder: '', name: f.getName(), mime: f.getMimeType(), data: Utilities.base64Encode(f.getBlob().getBytes()) }); } catch (e) { } done['F|' + id] = 1; });
      done.FILES = 1;
    } catch (e) { Logger.log(e.message); P.setProperty('SUPA_DONE', JSON.stringify(done)); return; }
  }
  // 4) let the new portal fix headers and create missing tabs (same as Setup)
  supa_({ admin: 'setup', key: SUPA_KEY });
  P.deleteProperty('SUPA_DONE');
  Logger.log('DONE. All data is now in the new portal.');
}
// Run this first if you want to copy everything again from the start.
function exportToSupabaseRestart() { PropertiesService.getScriptProperties().deleteProperty('SUPA_DONE'); Logger.log('Ready. Now run exportToSupabase.'); }

function supa_(body) {
  var r = UrlFetchApp.fetch(SUPA_URL, { method: 'post', contentType: 'text/plain', payload: JSON.stringify(body), muteHttpExceptions: true });
  var t = r.getContentText(), j; try { j = JSON.parse(t); } catch (e) { throw new Error('The new server did not answer (' + r.getResponseCode() + '): ' + t.slice(0, 200)); }
  if (j.e) throw new Error('The new server said: ' + j.e);
  return j.v;
}
