// ===== Save the old portal logs to Google Drive as Excel (SVCC website on Supabase) =====
// In the OLD Apps Script project (the same one that has ExportToSupabase): + (Add a file) > Script > name it ArchiveLogsToDrive. Paste this whole file.
// It uses SUPA_URL and SUPA_KEY from ExportToSupabase (already filled in).
// Run "archiveLogsToDrive" once (allow access), then run "setupMonthlyLogArchive" once: after that it runs by itself on the 1st of every month.
// What it does: log rows older than 3 months (Activity Log, Scan Log, Email Log, Error Log) are saved as an Excel file in
// Google Drive > SVCCROTCU Portal > Log Archives, and only after the file is saved they are removed from the website (the website gets faster).

var ARCHIVE_MONTHS = 3, ARCHIVE_LOGS = ['Activity Log', 'Scan Log', 'Email Log', 'Error Log'];

function archiveLogsToDrive() {
  var d = new Date(); d.setMonth(d.getMonth() - ARCHIVE_MONTHS); var before = Utilities.formatDate(d, 'Asia/Manila', 'yyyy-MM-dd');
  var mi = DriveApp.getFoldersByName('SVCCROTCU Portal'), main = mi.hasNext() ? mi.next() : DriveApp.createFolder('SVCCROTCU Portal');
  var fi = main.getFoldersByName('Log Archives'), folder = fi.hasNext() ? fi.next() : main.createFolder('Log Archives');
  ARCHIVE_LOGS.forEach(function (name) {
    var r = supa_({ admin: 'logArchive', key: SUPA_KEY, sheet: name, before: before }), rows = r.rows || [];
    if (!rows.length) { Logger.log(name + ': nothing older than ' + before); return; }
    var head = r.head && r.head.length ? r.head : rows[0].map(function (x, i) { return 'COL ' + (i + 1); }), w = Math.max(head.length, rows.reduce(function (m, x) { return Math.max(m, x.length); }, 0));
    var data = [head].concat(rows).map(function (x) { var o = []; for (var i = 0; i < w; i++) { var v = x[i]; o.push(v && typeof v === 'object' && v.$d != null ? new Date(v.$d) : (v == null ? '' : v)); } return o; });
    var title = 'SVCC ' + name + ' until ' + before + ' (saved ' + Utilities.formatDate(new Date(), 'Asia/Manila', 'yyyy-MM-dd') + ')';
    var tmp = SpreadsheetApp.create(title), sh = tmp.getSheets()[0]; sh.setName(name.slice(0, 30));
    for (var s = 0; s < data.length; s += 5000) sh.getRange(s + 1, 1, Math.min(5000, data.length - s), w).setValues(data.slice(s, s + 5000));
    sh.setFrozenRows(1); sh.getRange(1, 1, 1, w).setFontWeight('bold'); SpreadsheetApp.flush();
    var x = UrlFetchApp.fetch('https://docs.google.com/spreadsheets/d/' + tmp.getId() + '/export?format=xlsx', { headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() } });
    var file = folder.createFile(x.getBlob().setName(title + '.xlsx')); DriveApp.getFileById(tmp.getId()).setTrashed(true);
    if (!file.getSize()) throw new Error('The Excel file of ' + name + ' is empty. Nothing was removed.');
    var done = supa_({ admin: 'logArchiveDone', key: SUPA_KEY, sheet: name, before: before, count: rows.length });
    Logger.log(name + ': ' + rows.length + ' rows saved to Drive (' + file.getName() + ') and removed from the website: ' + done.removed);
  });
  Logger.log('DONE');
}
function setupMonthlyLogArchive() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'archiveLogsToDrive') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('archiveLogsToDrive').timeBased().onMonthDay(1).atHour(2).create(); Logger.log('Monthly log archive is on (1st of every month, 2 AM).');
}
