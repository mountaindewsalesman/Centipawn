/**
 * Centipawn relay: a tiny Google Apps Script web app that fetches chess.com / lichess game data for Centipawn
 * when your browser can't reach those APIs directly (e.g. a school or work web filter breaks the request).
 *
 * It runs under your own Google account, only fetches the public game APIs listed in ALLOWED below, and
 * keeps nothing. Setup (about 3 minutes), also in the README under "chess.com import on filtered networks":
 *   1. Go to https://script.google.com → New project. Replace everything in Code.gs with this file.
 *   2. Deploy → New deployment → type "Web app". Execute as: Me. Who has access: Anyone. → Deploy.
 *      (Google asks you to authorize it the first time: Advanced → Go to project → Allow.)
 *   3. Copy the Web app URL (ends in /exec) into Centipawn → ⚙ Settings → "chess.com relay" → Save.
 */

// Only these public, read-only game APIs can be fetched through this relay.
var ALLOWED = /^https:\/\/(api\.chess\.com\/pub\/|lichess\.org\/(api\/games\/user\/|game\/export\/))/;

function doGet(e) {
  var url = (e && e.parameter && e.parameter.url) || '';
  if (!ALLOWED.test(url)) return reply({ status: 400, contentType: 'text/plain', body: 'This relay only fetches chess.com and lichess game data.' });
  var headers = {};
  if (e.parameter.accept) headers.Accept = e.parameter.accept;
  try {
    var r = UrlFetchApp.fetch(url, { headers: headers, muteHttpExceptions: true, followRedirects: true });
    var h = r.getHeaders();
    return reply({ status: r.getResponseCode(), contentType: h['Content-Type'] || h['content-type'] || '', body: r.getContentText() });
  } catch (err) {
    return reply({ status: 502, contentType: 'text/plain', body: String(err) });
  }
}

function reply(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
