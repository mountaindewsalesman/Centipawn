// Step-by-step setup for the chess.com relay (tools/chess-relay.gs), shown when the browser can't read chess.com's
// API on this network (a school/work web filter rerouting the request), and from Settings.
import { S, $, esc, toast, saveSettings } from './state.js';
import { setRelay } from './games.js';

const VALID = /^https:\/\/script\.google(usercontent)?\.com\/.+/;

/** open the guide; onSaved() runs after a relay URL is saved (e.g. to retry the fetch) */
export function openRelayGuide({ onSaved, reason = '' } = {}) {
  const dlg = document.createElement('dialog');
  dlg.className = 'relay-guide';
  dlg.innerHTML = `<form method="dialog" class="settings">
    <h2>Set up the chess.com relay</h2>
    ${reason ? `<div class="rg-why">${reason}</div>` : ''}
    <p class="muted small">The relay is a tiny script that runs under <b>your own Google account</b>, for free. It fetches
      only public chess.com and lichess game data, stores nothing, and is used only when the direct request fails.
      It takes about 3 minutes, once.</p>
    <ol class="rg-steps">
      <li><b>Copy the script.</b>
        <div class="row"><button type="button" class="btn" id="rgCopy">Copy script</button>
        <a class="btn ghost" href="tools/chess-relay.gs" target="_blank" rel="noopener">View it</a></div></li>
      <li><b>Create the project.</b> Open <a href="https://script.google.com/home/projects/create" target="_blank" rel="noopener">script.google.com ↗</a>
        (sign in if asked). A new project opens with a file called <code>Code.gs</code>. Select everything in it, delete it,
        and paste the script. Click the 💾 <b>Save</b> icon.</li>
      <li><b>Deploy it as a web app.</b> Click the blue <b>Deploy</b> button (top right), then <b>New deployment</b>. Click the ⚙ gear
        next to "Select type" and choose <b>Web app</b>. Set:
        <ul><li><i>Execute as</i>: <b>Me</b></li><li><i>Who has access</i>: <b>Anyone</b></li></ul>
        Then click <b>Deploy</b>.</li>
      <li><b>Authorize it.</b> Google asks for permission the first time: <b>Authorize access</b>, choose your account,
        then <b>Advanced → Go to (your project name) (unsafe) → Allow</b>. "Unsafe" only means Google hasn't reviewed
        your own script.</li>
      <li><b>Paste the Web app URL here.</b> Copy the URL Google shows (it ends in <code>/exec</code>, not the "Library" one):
        <input id="rgUrl" type="url" placeholder="https://script.google.com/macros/s/…/exec" spellcheck="false" autocomplete="off" value="${esc(S.settings.relayUrl || '')}">
        <div class="muted small" id="rgMsg"></div></li>
    </ol>
    <p class="muted small">Friends on the same network can paste the same URL into their own Settings. If
      <code>script.google.com</code> is blocked too, use chess.com's archive page instead: tick games → <b>Download</b> (PGN) → <b>Open file…</b> in Games.</p>
    <div class="row end">
      <button class="btn" value="cancel">Close</button>
      <button class="btn primary" id="rgSave" value="save">Save &amp; try again</button>
    </div></form>`;
  document.body.appendChild(dlg);
  $('#rgCopy', dlg).addEventListener('click', async () => {
    try {
      const code = await (await fetch('tools/chess-relay.gs', { cache: 'no-store' })).text();
      await navigator.clipboard.writeText(code);
      toast('Script copied: paste it into Code.gs', 'ok');
    } catch { toast('Could not copy automatically; use "View it" and copy the text from there.', 'err'); }
  });
  $('#rgSave', dlg).addEventListener('click', (e) => {
    const url = $('#rgUrl', dlg).value.trim();
    if (!VALID.test(url)) {
      e.preventDefault();
      $('#rgMsg', dlg).textContent = 'That doesn\'t look like a Google Apps Script web app URL. It should start with https://script.google.com/macros/s/ and end in /exec.';
      return;
    }
    S.settings.relayUrl = url;
    setRelay(url);
    saveSettings();
  });
  dlg.addEventListener('close', () => {
    const saved = dlg.returnValue === 'save';
    dlg.remove();
    if (saved) { toast('Relay saved', 'ok'); onSaved && onSaved(); }
  });
  dlg.showModal();
}
