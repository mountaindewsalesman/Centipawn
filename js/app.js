// App bootstrap: settings, engine, routing, top bar.
import { S, $, $$, esc, toast, on, loadSettings, saveSettings, rememberName, preloadSounds, accounts, currentAccount, setAccount, invalidateAccount, myNames } from './state.js';
import { Store } from './storage.js';
import { EnginePool, LiveEngine } from './engine.js';
import { loadOpenings } from './openings.js';
import { initLibrary, renderLibrary } from './library.js';
import { initReview, openGame, openBoard, currentGame, render as renderReview } from './review.js';
import { initInsights, renderInsights } from './insights.js';
import { initPractice, showPractice, warmPractice } from './practice.js';
import { initScout, showScout } from './scout.js';
import { initPlay, showPlay } from './play.js';
import { initPuzzles, showPuzzles } from './puzzles.js';
import { jobState, cancelJobs } from './jobs.js';
import { detectOllama } from './llm.js';
import { rescoreStale } from './rescore.js';
import { initBackup, exportSave, pickSaveFile, pickSaveFolder } from './backup.js';
import { userColorIn, setRelay } from './games.js';
import { openRelayGuide } from './relayguide.js';

async function boot() {
  if (location.protocol === 'file:') {
    document.body.innerHTML = `<div style="max-width:560px;margin:80px auto;font:16px/1.5 system-ui;color:#eee;background:#262421;padding:28px;border-radius:12px">
      <h2>Open the hosted site instead</h2>
      <p>Browsers block the chess engine and game downloads when a page is opened straight from a file.
      Use <a style="color:#8cf" href="https://mountaindewsalesman.github.io/centipawn/">mountaindewsalesman.github.io/centipawn</a>,
      or run <code>python3 -m http.server</code> in this folder and open <code>http://localhost:8000</code>.</p></div>`;
    document.body.style.background = '#2b2926';
    return;
  }
  await loadSettings();
  setRelay(S.settings.relayUrl);
  preloadSounds();
  applyLook();

  S.pool = new EnginePool(S.settings.workers || EnginePool.defaultSize());
  S.live = new LiveEngine();
  S.pool.warm().then(() => {
    const chip = $('#engineChip');
    chip.textContent = `Stockfish 19 · ${S.pool.size} thread${S.pool.size > 1 ? 's' : ''}`;
    chip.classList.add('ok');
  }).catch((e) => {
    $('#engineChip').textContent = 'Engine failed to load';
    toast('Could not start Stockfish: ' + e.message, 'err');
  });

  const [games] = await Promise.all([Store.allGames(), loadOpenings()]);
  for (const g of games) S.games.set(g.id, g);

  initAccountSwitch(); // (first: switching accounts updates your names before the tabs redraw)
  initLibrary();
  initReview();
  initInsights();
  initPractice();
  initScout();
  initPlay();
  initPuzzles();
  initSettings();
  on('job', renderJobStatus);
  on('job-progress', renderJobStatus);
  window.addEventListener('hashchange', route);
  route();

  initBackup();
  rescoreStale(S.games); // reviews from older versions are refreshed in the background
  setTimeout(warmPractice, 2500); // and the Practice tab's puzzle lists are prepared while idle
  on('games-changed', () => setTimeout(warmPractice, 1500));
  on('game-updated', () => setTimeout(warmPractice, 1500));


  detectOllama().then((models) => {
    S.ollamaModels = models;
    if (models && models.length && !S.settings.model) { S.settings.model = models[0]; saveSettings(); }
    if (currentGame()) renderReview({ animate: false });
  });
}

function applyLook() {
  document.body.dataset.theme = S.settings.theme;
  document.body.classList.toggle('no-coords', S.settings.coords === false);
}

// ---------------------------------------------------------------- routing

function show(view) {
  for (const v of ['library', 'analysis', 'play', 'practice', 'puzzles', 'scout', 'insights']) $('#view-' + v).classList.toggle('hidden', v !== view);
  $$('#nav a').forEach((a) => a.classList.toggle('on', a.dataset.view === view));
}

async function route() {
  const h = decodeURIComponent(location.hash.slice(1) || '/library');
  const m = /^\/game\/([^/]+)(?:\/(\d+))?$/.exec(h);
  if (m) {
    const ply = m[2] != null ? +m[2] : null;
    let g = S.games.get(m[1]);
    if (!g) g = await Store.getGame(m[1]);
    if (!g) { toast('Game not found'); location.hash = '#/library'; return; }
    show('analysis');
    const cur = currentGame();
    if (!cur || cur.id !== g.id) openGame(g, { ply });
    else if (ply != null) openGame(g, { ply });
    else renderReview({ animate: false });
    return;
  }
  if (h === '/analysis') {
    show('analysis');
    if (!currentGame()) openBoard();
    else renderReview({ animate: false });
    return;
  }
  if (h === '/insights') { show('insights'); renderInsights(); return; }
  if (h === '/play') { show('play'); showPlay(); return; }
  if (h === '/practice') { show('practice'); showPractice(); return; }
  if (h === '/puzzles') { show('puzzles'); showPuzzles(); return; }
  if (h === '/scout') { show('scout'); showScout(); return; }
  show('library');
  renderLibrary();
}

// ---------------------------------------------------------------- top bar account switch

/** whose games the Games, Insights and Practice tabs show */
function renderAccountSwitch() {
  const el = $('#acctSel');
  const list = accounts();
  const cur = currentAccount();
  const mine = myNames();
  el.innerHTML = `<option value="">All accounts (${S.games.size})</option>` + list.map((p) =>
    `<option value="${esc(p.name)}" ${p.name === cur ? 'selected' : ''}>${esc(p.name)}${mine.has(p.name.toLowerCase()) ? ' (you)' : ''} · ${p.n}</option>`).join('');
  if (!cur) el.value = '';
  el.closest('.acct-switch').classList.toggle('hidden', !list.length);
}

/**
 * Your usernames (Settings) changed from `before` to the current ones: the reviews of games where that changes which
 * side is "you" are re-worded in the background.
 */
function namesChanged(before) {
  invalidateAccount();
  const after = myNames();
  const ids = new Set([...S.games.values()].filter((g) => g.analysis && userColorIn(g, before) !== userColorIn(g, after)).map((g) => g.id));
  if (ids.size) rescoreStale(S.games, { ids });
}

/**
 * Looking at another account makes it "you": its name goes into Settings (Your usernames) and into the fetch box
 * of the site its games come from, so "Fetch games" gets more of that account's games.
 */
function adoptAccount(name) {
  if (!name) return; // "All accounts" changes nothing
  const s = S.settings;
  const before = myNames();
  if (!before.has(name.toLowerCase())) {
    s.names = name;
    namesChanged(before);
  }
  const g = [...S.games.values()].find((x) => (x.userColor === 'w' ? x.white : x.userColor === 'b' ? x.black : '').toLowerCase() === name.toLowerCase());
  const site = g ? g.source : null;
  if (site === 'chess.com') { s.ccUser = name; $('#ccUser').value = name; } else if (site === 'lichess') { s.liUser = name; $('#liUser').value = name; }
  if ($('#setNames')) $('#setNames').value = s.names;
  saveSettings();
}

function initAccountSwitch() {
  renderAccountSwitch();
  $('#acctSel').addEventListener('change', (e) => setAccount(e.target.value));
  on('games-changed', renderAccountSwitch);
  on('account-changed', (name) => {
    adoptAccount(name);
    renderAccountSwitch();
    if (!$('#view-insights').classList.contains('hidden')) renderInsights();
  });
}

// ---------------------------------------------------------------- top bar job status

function renderJobStatus() {
  const el = $('#jobStatus');
  const { running, queued } = jobState();
  if (!running && !queued) { el.classList.add('hidden'); el.innerHTML = ''; return; }
  const p = running ? running.progress : 0;
  if (!el.querySelector('.bar')) {
    el.innerHTML = '<span class="txt"></span><span class="bar"><i></i></span><button title="Stop all analysis">Stop</button>';
    el.querySelector('button').onclick = () => { cancelJobs(); toast('Analysis stopped'); };
  }
  el.classList.remove('hidden');
  el.querySelector('.txt').textContent = running ? `Analyzing ${running.label}${queued ? ` · ${queued} queued` : ''}` : `${queued} queued`;
  el.querySelector('.bar i').style.width = (p * 100).toFixed(0) + '%';
}

// ---------------------------------------------------------------- settings dialog

function initSettings() {
  const dlg = $('#settingsDlg');
  $('#settingsBtn').addEventListener('click', async () => {
    const s = S.settings;
    $('#setNames').value = s.names;
    $('#setReviewStyle').value = s.reviewStyle || 'human';
    $('#setDepth').value = String(s.depth);
    $('#setBatchDepth').value = String(s.batchDepth);
    $('#setWorkers').value = s.workers || S.pool.size;
    $('#setTheme').value = s.theme;
    $('#setAuto').checked = s.autoAnalyze;
    $('#setSound').checked = s.sound;
    $('#setCoords').checked = s.coords !== false;
    $('#setRelay').value = s.relayUrl || '';
    const models = S.ollamaModels = await detectOllama();
    const sel = $('#setModel');
    if (models && models.length) {
      $('#llmStatus').innerHTML = `Found Ollama with ${models.length} model${models.length > 1 ? 's' : ''}. An <b>Ask AI</b> button will appear on analyzed moves. The AI is only given engine-verified facts, so it explains rather than calculates.`;
      sel.innerHTML = models.map((m) => `<option ${m === s.model ? 'selected' : ''}>${esc(m)}</option>`).join('');
      sel.disabled = false;
    } else {
      $('#llmStatus').innerHTML = `Not required — the built-in coach already explains every move from the engine's analysis.
        If you'd like extra AI commentary, install the free <a href="https://ollama.com" target="_blank" rel="noopener">Ollama</a> app,
        run <code>ollama pull llama3.2</code> (≈2&nbsp;GB), and reopen this dialog. Everything stays on your computer; no account needed.`;
      sel.innerHTML = '<option>—</option>';
      sel.disabled = true;
    }
    dlg.showModal();
  });
  $('#setExport').addEventListener('click', exportSave);
  $('#setRelayGuide').addEventListener('click', () => { openRelayGuide({ onSaved: () => { $('#setRelay').value = S.settings.relayUrl; } }); });
  $('#setImport').addEventListener('click', pickSaveFile);
  $('#setImportDir').addEventListener('click', pickSaveFolder);
  $('#saveSettings').addEventListener('click', () => {
    const s = S.settings;
    const namesBefore = s.names;
    s.names = $('#setNames').value;
    const styleBefore = s.reviewStyle;
    s.reviewStyle = $('#setReviewStyle').value;
    s.depth = +$('#setDepth').value;
    s.batchDepth = +$('#setBatchDepth').value;
    const w = Math.max(1, Math.min(32, +$('#setWorkers').value || 1));
    if (w !== S.pool.size) { s.workers = w; S.pool.resize(w); $('#engineChip').textContent = `Stockfish 19 · ${w} thread${w > 1 ? 's' : ''}`; }
    s.theme = $('#setTheme').value;
    s.autoAnalyze = $('#setAuto').checked;
    s.sound = $('#setSound').checked;
    s.coords = $('#setCoords').checked;
    const relay = $('#setRelay').value.trim();
    if (relay && !/^https:\/\/script\.google(usercontent)?\.com\/.+/.test(relay)) toast('That relay URL doesn\'t look like a Google Apps Script web app URL (https://script.google.com/…/exec).', 'err');
    s.relayUrl = relay;
    setRelay(relay);
    if (!$('#setModel').disabled) s.model = $('#setModel').value;
    for (const n of s.names.split(',')) rememberName(n.trim());
    saveSettings();
    applyLook();
    // new names: look at that account (the first of them that has games here)
    if (namesBefore !== s.names) {
      invalidateAccount();
      const first = s.names.split(',').map((x) => x.trim().toLowerCase()).filter(Boolean)
        .map((n) => accounts().find((p) => p.name.toLowerCase() === n)).find(Boolean);
      if (first) setAccount(first.name); else renderAccountSwitch();
    }
    // the review style changes how every move is judged; your names only change the wording of games they played
    if (styleBefore !== s.reviewStyle) rescoreStale(S.games, { all: true });
    else if (namesBefore !== s.names) namesChanged(new Set((namesBefore || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean)));
    route();
  });
}

boot().catch((e) => {
  console.error(e);
  toast('Startup error: ' + e.message, 'err');
});
