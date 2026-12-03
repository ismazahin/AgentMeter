// Full live test on the real site with a rented GPU: start the benchmark plan through New benchmark,
// wait for every run, then open every result view and save screenshots and a report.
//
//   AM_USER=<user> AM_PW=<password> node tests/e2e/live_full.js [out_dir] [runs]
//
//   runs   which runs to start, default "A,B,C,D" (see PLAN below); "none" only walks the results
//   BASE   the app, default https://agentmeter.win/app
//   HEADED=1  open a visible browser window, slowed down, to watch the test live
//
// Credentials come only from the environment and are never written anywhere. The script never edits
// settings, users or limits: it uploads files, starts benchmarks, and clicks tabs and sub-tabs.
// Every run uses the same file and number of flows, so the Leaderboard and Consistency can compare them.
const path = require('path'), fs = require('fs'), os = require('os');
let chromium;
try { ({ chromium } = require('playwright')); } catch (e) {
  ({ chromium } = require(process.env.PLAYWRIGHT_PATH || '/opt/node22/lib/node_modules/playwright')); }

const BASE = (process.env.BASE || 'https://agentmeter.win/app').replace(/\/$/, '');
const OUT = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'live-full-'));
const RUNS = (process.argv[3] || 'A,B,C,D').split(',').map(s => s.trim()).filter(r => r && r !== 'none');
const REPO = path.resolve(__dirname, '..', '..');
const CSV = REPO + '/data/cicids_full_300.csv', PCAP = REPO + '/data/sample_pcaps/sample_small.pcap';
const QWEN = 'Qwen/Qwen2.5-7B-Instruct', LLAMA = 'meta-llama/Meta-Llama-3-8B-Instruct',
      MISTRAL = 'mistralai/Mistral-7B-Instruct-v0.3', PHI = 'microsoft/Phi-3-mini-4k-instruct';
const FLOWS = Number(process.env.FLOWS || 50);
const PLAN = {
  A: { what: 'Main comparison: 4 models, standard setup', file: CSV, flows: FLOWS, models: [QWEN, LLAMA, MISTRAL, PHI] },
  B: { what: 'Size & agents: 2 models x 4/8-bit x 2/4 agents', file: CSV, flows: FLOWS, models: [QWEN, PHI], precisions: ['4bit', '8bit'], agents: ['2', '4'] },
  C: { what: 'Repeat of A with 2 models (Consistency)', file: CSV, flows: FLOWS, models: [QWEN, PHI] },
  D: { what: 'PCAP without labels: 2 models', file: PCAP, flows: FLOWS, models: [QWEN, PHI] },
};
fs.mkdirSync(OUT, { recursive: true });
const lines = [], issues = [];
const note = s => { lines.push(s); console.log(s); };
const shot = async (p, name) => { const f = name.replace(/[^a-z0-9]+/gi, '_').slice(0, 90) + '.png'; await p.screenshot({ path: path.join(OUT, f), fullPage: true }); return f; };
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  if (!process.env.AM_USER || !process.env.AM_PW) { console.error('set AM_USER and AM_PW'); process.exit(2); }
  // HEADED=1 opens a visible browser window (slowed down so a person can follow along)
  const headed = process.env.HEADED === '1';
  const b = await chromium.launch(headed ? { headless: false, slowMo: 250 } : { args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader'] });
  const ctx = await b.newContext({ viewport: { width: 1440, height: 1000 }, acceptDownloads: true });
  const p = await ctx.newPage();
  let where = 'login';
  p.on('pageerror', e => issues.push(where + ' :: JS :: ' + e.message));
  p.on('response', r => { if (r.status() >= 500 && !/cloudflareinsights/.test(r.url())) issues.push(where + ' :: HTTP ' + r.status() + ' :: ' + r.url().replace(/^https:\/\/[^/]+/, '').slice(0, 140)); });

  // ---- log in ----
  await p.goto(BASE + '#/login', { waitUntil: 'networkidle' });
  await p.fill('#login-user', process.env.AM_USER);
  await p.fill('#login-pass', process.env.AM_PW);
  // stay logged in through long waits (without it the site logs out after 30 idle minutes)
  if (await p.$('#login-remember')) await p.check('#login-remember');
  await p.waitForFunction(() => !document.getElementById('login-go').disabled);
  await p.click('#login-go');
  await p.waitForFunction(() => document.getElementById('view-login').hidden, null, { timeout: 60000 });
  const api = (u) => p.evaluate(u => api(u).then(r => ({ ok: r.ok, status: r.status, data: r.data })), u);

  // ---- wait for the GPU ----
  where = 'gpu';
  const t0 = Date.now();
  while (RUNS.length && !(await p.evaluate(() => window.ONLINE === true || (typeof ONLINE !== 'undefined' && ONLINE)))) {
    if (Date.now() - t0 > 45 * 60000) { note('GPU did not come online within 45 min'); await b.close(); process.exit(1); }
    await p.goto(BASE + '#/gpu'); await sleep(30000);
  }
  if (RUNS.length) { note('GPU online after ' + Math.round((Date.now() - t0) / 1000) + ' s'); await p.goto(BASE + '#/gpu'); await sleep(3000); await shot(p, '00_gpu_online'); }

  const before = new Set(((await api('/api/sessions?limit=200&offset=0')).data.sessions || []).map(s => s.session_id));

  // ---- start one run and wait until every job it made has finished ----
  async function startRun(key) {
    const r = PLAN[key]; where = 'run ' + key;
    note('\n## Run ' + key + ': ' + r.what);
    await p.goto(BASE + '#/new'); await p.waitForSelector('#svc-upload-form:not([hidden])');
    await p.setInputFiles('#svc-file', r.file);
    await p.fill('#svc-max-flows', String(r.flows));
    await p.click('#svc-upload-btn');
    // the live site shows step 3 "Your data" at #/new/prep/<id> first, with a Continue button to models and settings
    await p.waitForFunction(() => /^#\/new\/models\?/.test(location.hash) || !!document.getElementById('an-bench-go') || /Failed/.test(document.body.innerText.slice(0, 4000)) && /^#\/new\/prep\//.test(location.hash), null, { timeout: 30 * 60000 });
    if (await p.$('#an-bench-go')) {
      await shot(p, key + '_01_your_data');
      await p.waitForFunction(() => !document.getElementById('an-bench-go').disabled, null, { timeout: 10 * 60000 });
      // the GPU server holds at most 4 waiting sessions: while it is full, try again every 2 min
      const until = Date.now() + Number(process.env.WAIT_MIN || 120) * 60000;
      for (;;) {
        await p.click('#an-bench-go');
        const ok = await p.waitForFunction(() => /^#\/new\/models\?/.test(location.hash) || /did not accept/.test((document.getElementById('an-bench-msg') || {}).textContent || ''), null, { timeout: 5 * 60000 })
          .then(() => p.evaluate(() => /^#\/new\/models\?/.test(location.hash)));
        if (ok) break;
        const msg = await p.textContent('#an-bench-msg');
        if (!/queue is full/.test(msg) || Date.now() > until) { issues.push('run ' + key + ' :: ' + msg); return null; }
        note('  queue full, trying again in 2 min');
        await sleep(120000);
        await p.waitForFunction(() => !document.getElementById('an-bench-go').disabled);
      }
    }
    await p.waitForFunction(() => /Ready|Failed/.test((document.querySelector('#wiz-data-chip') || {}).textContent || ''), null, { timeout: 30 * 60000 });
    if (/Failed/.test(await p.textContent('#wiz-data-chip'))) { issues.push('run ' + key + ' :: data preparation failed'); await shot(p, key + '_prep_failed'); return null; }
    await p.waitForSelector('#svc-models input');
    for (const m of r.models) {
      const box = p.locator('#svc-models input[value="' + m + '"], #svc-extra-models input[value="' + m + '"]');
      if (await box.count()) await box.first().setChecked(true, { force: true }); else issues.push('run ' + key + ' :: model not offered: ' + m);
    }
    if (r.precisions || r.agents) {
      await p.evaluate(() => { const d = document.getElementById('cmp-box'); d.hidden = false; d.open = true; d.scrollIntoView(); });
      for (const box of await p.$$('#cmp-prec input')) { const v = await box.getAttribute('value'); await box.setChecked((r.precisions || ['4bit']).includes(v), { force: true }); }
      for (const box of await p.$$('#cmp-agents input')) { const v = await box.getAttribute('value'); await box.setChecked((r.agents || ['4']).includes(v), { force: true }); }
    }
    await shot(p, key + '_02_models');
    if (await p.isDisabled('#svc-run')) { issues.push('run ' + key + ' :: Run is disabled: ' + (await p.textContent('#svc-run'))); return null; }
    await p.click('#svc-run');
    await p.waitForFunction(() => /^#\/new\/run\//.test(location.hash), null, { timeout: 120000 });
    const job = decodeURIComponent((await p.evaluate(() => location.hash)).split('/')[3]);
    note('started ' + job);
    await sleep(20000); await shot(p, key + '_03_running');
    // wait: every session created since the start has finished, and the queue is empty
    const start = Date.now();
    for (;;) {
      await sleep(60000);
      const all = (await api('/api/sessions?limit=200&offset=0')).data.sessions || [];
      const mine = all.filter(s => !before.has(s.session_id));
      const busy = mine.filter(s => !/Done|Failed|Stopped|Interrupted|Demo/.test(s.status));
      note('  ' + Math.round((Date.now() - start) / 60000) + ' min: ' + mine.length + ' new sessions, ' + busy.length + ' still running or queued');
      if (mine.length && !busy.length) {
        mine.forEach(s => before.add(s.session_id));
        mine.forEach(s => { note('  ' + s.session_id + ' ' + s.status + (s.variant ? ' ' + s.variant.precision + '/' + s.variant.agents + ' agents' : '') + ' ' + (s.models || []).join(', ')); if (s.status !== 'Done') issues.push('run ' + key + ' :: ' + s.session_id + ' ended ' + s.status + ': ' + (s.error || s.message || '')); });
        return mine.map(s => s.session_id);
      }
      if (Date.now() - start > Number(process.env.WAIT_MIN || 120) * 60000) { issues.push('run ' + key + ' :: still running after ' + (process.env.WAIT_MIN || 120) + ' min'); return mine.map(s => s.session_id); }
    }
  }

  const made = {};
  for (const k of RUNS) made[k] = await startRun(k) || [];
  if (!RUNS.length) made.existing = [...before].slice(0, Number(process.env.WALK || 2));   // walk only: the latest sessions

  // ---- walk every result view ----
  // click every visible tab, then every sub-tab inside it; elements are looked up fresh each time,
  // because a click changes the address and the view may redraw
  const TOP = '.view:not([hidden]) [role=tab]:not([data-sub])', SUB = '.view:not([hidden]) [role=tab][data-sub]';
  const visibleLabels = sel => p.$$eval(sel, els => els.filter(e => e.offsetParent).map(e => e.textContent.trim().replace(/\s+/g, ' ')));
  async function clickLabel(sel, label) {
    const i = (await visibleLabels(sel)).indexOf(label);
    if (i < 0) return false;
    await p.locator(sel).filter({ visible: true }).nth(i).click(); return true;
  }
  async function tabs(name) {
    for (const label of await visibleLabels(TOP)) {
      where = name + ' > ' + label;
      if (!(await clickLabel(TOP, label))) continue;
      await sleep(2500); await shot(p, name + '_' + label);
      for (const sl of (await visibleLabels(SUB)).slice(1)) {    // the first sub-tab is already open
        where = name + ' > ' + label + ' > ' + sl;
        if (!(await clickLabel(SUB, sl))) continue;
        await sleep(2000); await shot(p, name + '_' + label + '_' + sl);
      }
    }
  }
  async function page(hash, name) { where = name; await p.goto(BASE + hash); await sleep(6000); await shot(p, name); await tabs(name); }

  note('\n## Results');
  for (const [k, ids] of Object.entries(made)) {
    for (const id of ids) {
      await page('#/session/' + id, 'S_' + k + '_' + id.slice(-8));
      try {
        await p.goto(BASE + '#/session/' + id); await p.waitForSelector('#svc-dl-pdf:not([hidden])', { timeout: 30000 });
        const [dl] = await Promise.all([p.waitForEvent('download', { timeout: 120000 }), p.click('#svc-dl-pdf')]);
        const f = path.join(OUT, 'S_' + k + '_' + id.slice(-8) + '.pdf'); await dl.saveAs(f);
        const size = fs.statSync(f).size; note('  PDF ' + path.basename(f) + ' ' + Math.round(size / 1024) + ' KB'); if (size < 20000) issues.push(id + ' :: PDF only ' + size + ' bytes');
      } catch (e) { issues.push(id + ' :: PDF: ' + e.message.split('\n')[0]); }
    }
  }
  for (const [h, n] of [['#/', 'Home'], ['#/sessions', 'Sessions'], ['#/leaderboard?tab=setup', 'Leaderboard'], ['#/trends', 'Consistency'], ['#/planner', 'Cost_planner'], ['#/gpu', 'GPU']]) await page(h, n);
  where = 'consistency cards';
  await p.goto(BASE + '#/trends'); await sleep(6000);
  const cards = await p.$$('#tr-cards [data-tr-open]');
  for (let i = 0; i < Math.min(cards.length, 3); i++) { await (await p.$$('#tr-cards [data-tr-open]'))[i].click(); await sleep(4000); await shot(p, 'Consistency_card_' + (i + 1)); await p.goto(BASE + '#/trends'); await sleep(5000); }

  note('\n## Issues (' + issues.length + ')');
  issues.forEach(i => note('- ' + i));
  fs.writeFileSync(path.join(OUT, 'report.md'), lines.join('\n') + '\n');
  note('\nscreenshots and report: ' + OUT);
  where = 'logout';
  await p.evaluate(() => document.getElementById('cp-logout').click()); await sleep(2000);
  await b.close();
})().catch(e => { console.error('CRASH', e.message); process.exit(1); });
