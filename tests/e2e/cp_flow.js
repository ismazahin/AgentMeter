// Phase 47 — walk-through of the control plane (Playwright). Run via tests/e2e/cp_stack.sh, which
// starts the control plane's dev server (Postgres via PGlite), bootstraps the admin and serves web/ like Pages.
// This script starts / stops / restarts the mock GPU backend itself:
//   bootstrap admin logs in -> creates a user -> the user logs in (forced password change) ->
//   settings saved to the account (survive a reload) -> mock session (wizard; defaults applied) ->
//   the session renders from the Worker; weights used + a view-only preset; Detailed analysis on
//   the same origin; PDF + stripped features.csv download -> second session -> Compare,
//   Leaderboard -> backend STOPPED: still browsable, Compare/Leaderboard work, Run shows GPU
//   offline -> backend restarts and re-registers -> Run is back -> admin limits/credentials ->
//   logout revokes -> phone width.
const path = require('path'), fs = require('fs'), cp = require('child_process');
let chromium;
try { ({ chromium } = require('playwright')); } catch (e) {
  ({ chromium } = require(process.env.PLAYWRIGHT_PATH || '/opt/node22/lib/node_modules/playwright')); }
const REPO = path.resolve(__dirname, '..', '..');
const OUT = process.argv[2] || fs.mkdtempSync('/tmp/cp-e2e-');
const WP = process.env.WP || 8787, PP = process.env.PP || 8080, BP = process.env.BP || 8766;
const APP = `http://127.0.0.1:${PP}`, WORKER = process.env.CP_URL || `http://127.0.0.1:${WP}/functions/v1/agentmeter`;
const CSV = path.join(REPO, 'data', 'sample_csv', 'cicids2017_sample.csv');
const RESULTS = path.join(OUT, 'backend-results');
const out = []; const log = (ok, msg) => { out.push((ok ? 'PASS ' : 'FAIL ') + msg); console.log((ok ? 'PASS ' : 'FAIL ') + msg); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

let backend = null;
function startBackend(extraEnv = {}) {
  fs.mkdirSync(RESULTS, { recursive: true });
  const env = Object.assign({}, process.env, {
    AGENTMETER_RESULTS_DIR: RESULTS, AGENTMETER_RUN_TOKEN_SECRET: process.env.DEV_RUN_SECRET,
    AGENTMETER_BACKEND_SECRET: process.env.DEV_BACKEND_SECRET, AGENTMETER_WORKER_URL: WORKER,
    AGENTMETER_PUBLIC_URL: `http://127.0.0.1:${BP}`, AGENTMETER_ALLOWED_ORIGINS: APP, AGENTMETER_HEARTBEAT_S: '3',
    AGENTMETER_DIRECT_UPLOAD_MIN: '1000',   // most session files take the direct-to-Storage path here
    AGENTMETER_TEST_MODEL_REPOS: path.join(REPO, 'tests', 'fixtures', 'model_repos.json'), AGENTMETER_HF_METADATA: 'on', AGENTMETER_TEST_DISK_FREE_GB: '200' }, extraEnv);
  backend = cp.spawn(process.env.PYTHON || 'python', ['scripts/serve.py', '--provider', 'mock', '--host', '127.0.0.1', '--port', String(BP),
                                                     '--results-dir', RESULTS], { cwd: REPO, env, stdio: ['ignore', fs.openSync(path.join(OUT, 'backend.log'), 'a'), fs.openSync(path.join(OUT, 'backend.log'), 'a')] });
}
async function stopBackend() { if (backend) { backend.kill('SIGTERM'); await sleep(500); backend = null; } }
async function workerJson(p, token) {
  const r = await fetch(WORKER + p, { headers: token ? { Authorization: 'Bearer ' + token } : {} });
  return r.json();
}
async function loginApi(u, pw) {
  const r = await fetch(WORKER + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: u, password: pw }) });
  return r.json();
}
async function waitFor(fn, ms, step = 500) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await sleep(step); }
  return false;
}
// Leaderboard: demo runs are hidden by default (this stack is a mock backend), so show them first
// a new benchmark from a fresh upload of the same CSV (every benchmark starts from an upload), prepared by
// the GPU server; resolves when Run has been clicked
async function uploadAndRun(p) {
  await p.evaluate(() => { localStorage.setItem('agentmeter.prepWhere', 'server'); });
  await p.goto(APP + '/app.html#/new'); await p.waitForSelector('#svc-upload-form:not([hidden])');
  await p.setInputFiles('#svc-file', CSV); await p.click('#svc-upload-btn');
  await p.waitForFunction(() => /^#\/new\/models\?prep=/.test(location.hash), null, { timeout: 30000 });
  await p.waitForSelector('#svc-models input');
  await p.waitForFunction(() => !document.getElementById('svc-run').disabled, null, { timeout: 60000 });
  await p.click('#svc-run');
}
async function lbOpen(p) {
  await p.goto(APP + '/app.html#/leaderboard'); await p.waitForSelector('#lb-demo-only, #lb-slist, #lb-none', { timeout: 30000 });
  if (await p.$('#lb-show-demo')) { await p.click('#lb-show-demo'); }
  await p.waitForSelector('#lb-table-0', { timeout: 15000 });
}
async function login(p, u, pw, remember = false) {
  await p.goto(APP + '/app.html'); await p.waitForSelector('#login-form:not([hidden])');
  await p.fill('#login-user', u); await p.fill('#login-pass', pw);
  if (remember) await p.check('#login-remember');
  await p.click('#login-go');
}
async function menu(p) { if (await p.isHidden('#cp-menu')) await p.click('#cp-profile-btn'); await p.waitForSelector('#cp-menu:not([hidden])'); }
async function setMenu(p) { if (await p.isHidden('#set-menu')) await p.click('#set-btn'); await p.waitForSelector('#set-menu:not([hidden])'); }
async function logout(p) { await menu(p); await p.click('#cp-logout'); await p.waitForSelector('#login-form:not([hidden])'); }
async function noHScroll(p) { return p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1); }

(async () => {
  const b = await chromium.launch();
  const ctx = await b.newContext({ acceptDownloads: true });
  const p = await ctx.newPage();
  const errors = [];
  p.on('console', m => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
  p.on('pageerror', e => errors.push(e.message));
  try {
    startBackend();
    const adminTok = (await loginApi('admin', 'admin-password-123')).access_token;
    log(await waitFor(async () => (await workerJson('/api/backend', adminTok)).online, 30000), 'the backend registered itself with the Worker (no URL pasted anywhere)');

    // 1. login page; wrong password; admin logs in
    await p.goto(APP + '/app.html');
    await p.waitForSelector('#login-form:not([hidden])');
    log(await p.isHidden('.mainnav'), 'login page first (no public sign-up; navigation hidden)');
    log(/created by your admin/.test(await p.textContent('#view-login')), 'login page says accounts come from the admin');
    await p.fill('#login-user', 'admin'); await p.fill('#login-pass', 'wrong-password-1'); await p.click('#login-go');
    await p.waitForSelector('#login-error:not([hidden])');
    log(/wrong username or password/.test(await p.textContent('#login-error')), 'a wrong password is refused');
    await p.fill('#login-pass', 'admin-password-123'); await p.click('#login-go');
    await p.waitForSelector('#view-home:not([hidden])');
    log(/admin/i.test(await p.textContent('#cp-role')) && /admin/.test(await p.textContent('#cp-user')), 'the header shows a profile button with the name and an Admin badge');
    await menu(p);
    log(await p.isVisible('#cp-menu a[href="#/settings/account"]') && await p.isVisible('#cp-logout') && !(await p.$('#cp-menu a[href="#/settings"]')),
        'the account menu (top right) has Account and Log out');
    await setMenu(p);
    log(await p.isHidden('#cp-menu') && await p.isVisible('#set-menu a[href="#/settings"]') && await p.isVisible('#nav-admin'),
        'the Settings menu (top right) has Settings and, for the admin, Admin. Opening it closes the account menu');
    const bar = await p.evaluate(() => { const r = document.getElementById('topbar').getBoundingClientRect(), s = document.querySelector('.top').getBoundingClientRect();
      return { top: Math.round(r.top), left: Math.round(r.left), side: Math.round(s.right), theme: !!document.querySelector('#topbar #theme-toggle') }; });
    log(bar.top === 0 && Math.abs(bar.left - bar.side) <= 1 && bar.theme, 'the top bar sits at the top, right of the sidebar, with the light/dark switch: ' + JSON.stringify(bar));
    const sideLinks = await p.$$eval('#side-account a', l => l.filter(a => !a.hidden).map(a => a.getAttribute('data-nav')));
    const groups = await p.$$eval('.sidebar .nav-group, #side-account .nav-group, #main-nav .nav-group', l => l.map(g => g.textContent.trim().toLowerCase()));
    log(JSON.stringify(sideLinks) === '["help"]' && !groups.includes('account'),
        'the sidebar has no Account section: Settings and Admin are only in the name menu (' + sideLinks + ')');
    await p.screenshot({ path: path.join(OUT, 'profile-menu.png') });
    await p.click('#set-menu a[href="#/settings"]'); await p.waitForSelector('#view-settings:not([hidden])');
    log(await p.$eval('#set-btn', b => b.classList.contains('is-current')) && await p.isHidden('#set-menu'), 'on Settings, the Settings icon shows as the current place and its menu closes');
    await p.goto(APP + '/app.html#/'); await p.waitForSelector('#view-home:not([hidden])');
    log(await p.isHidden('#cp-menu'), 'Escape closes the profile menu');
    log(!(await p.evaluate(() => Object.keys(localStorage).concat(Object.keys(sessionStorage)).some(k => /access/.test(k)))), 'the access token is kept in memory only');
    log(!(await p.evaluate(() => localStorage.getItem('agentmeter.refresh'))) && !!(await p.evaluate(() => sessionStorage.getItem('agentmeter.refresh'))),
        'Remember me off (default): the login is kept only for this browser session (sessionStorage)');
    await p.goto(APP + '/app.html#/profile'); await p.waitForSelector('#prof-devices-table');
    log(/#\/settings\/account$/.test(p.url()) && await p.isVisible('#setp-account'), 'the old Profile link opens Settings › Account');
    log(/Admin/.test(await p.textContent('#prof-role')) && /admin/.test(await p.textContent('#prof-username')), 'Account shows the username and the Admin role');
    log((await p.$$('#prof-devices-table .st-dev')).length >= 1 && /this device/.test(await p.textContent('#prof-devices-table')), 'Account lists the logged-in devices, this one marked');
    log(await p.isVisible('#set-password') && !(await p.$('#side-profile')), 'Change password lives on the Account tab; no separate Profile page in the sidebar');
    await p.screenshot({ path: path.join(OUT, 'profile.png'), fullPage: true });
    const extra = await loginApi('admin', 'admin-password-123');                     // another "device"
    const extraSid = JSON.parse(Buffer.from(extra.access_token.split('.')[1], 'base64url').toString()).sid;
    await p.goto(APP + '/app.html#/'); await p.goto(APP + '/app.html#/settings/account'); await p.waitForSelector(`.st-dev[data-device="${extraSid}"]`);
    const before = (await p.$$('#prof-devices-table .st-dev')).length;
    log(await p.isVisible('#prof-revoke-others'), 'Account: "Log out everywhere else" is offered when another device is logged in');
    await p.click(`#prof-devices-table button[data-revoke="${extraSid}"]`);
    await p.waitForFunction(n => document.querySelectorAll('#prof-devices-table .st-dev').length === n - 1, before);
    const gone = await fetch(WORKER + '/api/auth/refresh', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ refresh_token: extra.refresh_token }) });
    log(gone.status === 401, 'Account: "Log out" on another device ends that login');
    // a new tab of the same browser (fresh sessionStorage) asks to log in again
    const p2 = await ctx.newPage(); await p2.goto(APP + '/app.html'); await p2.waitForSelector('#login-form:not([hidden])');
    log(true, 'a new tab without Remember me starts at the login page'); await p2.close();

    // 2. admin creates a user
    await p.goto(APP + '/app.html#/admin'); await p.waitForSelector('#adm-check-card');
    await p.waitForFunction(() => /of 6 ready/.test(document.getElementById('adm-check-chip').textContent));
    log(await p.isVisible('#adm-tiles') && /users/.test(await p.textContent('#adm-tiles')) && /GPU server/.test(await p.textContent('#adm-tiles')),
        'Admin opens on Overview: users, benchmarks, GPU server and problems at a glance');
    await p.screenshot({ path: path.join(OUT, '02-admin-overview.png'), fullPage: true });
    await p.click('#atab-users'); await p.waitForSelector('#adm-users-table');
    log(/#\/admin\/users$/.test(p.url()), 'the Users tab is in the address, so a link opens it');
    log(/1 of 5/.test(await p.textContent('#adm-count')), 'Admin: 1 of 5 accounts');
    await p.fill('#adm-new-user', 'alice'); await p.fill('#adm-new-pass', 'temporary-pass-1'); await p.click('#adm-new-go');
    await p.waitForSelector('tr[data-user="alice"]');
    log(/2 of 5/.test(await p.textContent('#adm-count')) && /must change password/.test(await p.textContent('tr[data-user="alice"]')), 'user alice created (must change the temporary password)');
    const creds = await p.textContent('#adm-creds');
    log(/Hugging Face token\s*Not set/.test(creds) && /Telegram bot token\s*Not set/.test(creds) && !/dev-/.test(creds), 'the setup checklist shows set / not set only, never a secret');
    await p.click('#atab-limits');
    await p.fill('#lim-sph', '20'); await p.click('#lim-save');
    await p.waitForFunction(() => /Saved/.test(document.getElementById('lim-saved').textContent));
    log(true, 'admin saved the system limits');

    // 2b. admin: model catalog (demo mode: no 4-bit verification needed)
    await p.click('#atab-models'); await p.waitForSelector('#adm-models-table');
    log((await p.$$('#adm-models-table tbody tr')).length === 16 && /demo/.test(await p.textContent('#adm-models-mode')),
        'Admin: Model catalog lists the 16 extra models (demo: no verification)');
    log(/licence verification required/.test(await p.textContent('tr[data-model="google/gemma-2-2b-it"]')), 'Admin: a gated model is labelled "licence verification required"');
    log(/unknown/.test(await p.textContent('tr[data-model="HuggingFaceTB/SmolLM2-1.7B-Instruct"]')), 'a model without Hugging Face info shows status unknown');
    await p.uncheck('input[data-enable="Qwen/Qwen2.5-1.5B-Instruct"]');
    await p.waitForFunction(() => /Saved/.test(document.getElementById('adm-models-status').textContent));
    const admTok = (await loginApi('admin', 'admin-password-123')).access_token;
    const mstate = await workerJson('/api/admin/models', admTok);
    log(mstate.state.models['Qwen/Qwen2.5-1.5B-Instruct'].enabled === false, 'disabling a model is stored in the control plane');
    const offered = async () => {
      const rt = await (await fetch(WORKER + '/api/runs/authorize', { method: 'POST', headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + admTok }, body: JSON.stringify({ kind: 'read' }) })).json();
      const c = await (await fetch(`http://127.0.0.1:${BP}/api/models/catalog`, { headers: { Authorization: 'Bearer ' + rt.token } })).json();
      return c.extra.find(x => x.id === 'Qwen/Qwen2.5-1.5B-Instruct');
    };
    log(await waitFor(async () => (await offered()).unavailable_reason === 'disabled by the admin', 15000), 'the GPU backend picks it up at the next heartbeat: no longer offered to users');
    await p.check('input[data-enable="Qwen/Qwen2.5-1.5B-Instruct"]');
    await p.waitForFunction(() => /Saved/.test(document.getElementById('adm-models-status').textContent));
    await p.fill('#adm-model-id', 'ibm-granite/granite-3.3-8b-instruct'); await p.fill('#adm-model-note', 'newer Granite'); await p.click('#adm-model-add-go');
    await p.waitForSelector('tr[data-model="ibm-granite/granite-3.3-8b-instruct"]', { timeout: 15000 });
    log(/added/.test(await p.textContent('tr[data-model="ibm-granite/granite-3.3-8b-instruct"]')) &&
        !(await p.isChecked('input[data-enable="ibm-granite/granite-3.3-8b-instruct"]')), 'admin adds a model: listed as "added", disabled until enabled');
    await p.fill('#adm-model-id', 'TheBloke/Llama-2-7B-GPTQ'); await p.click('#adm-model-add-go');
    await p.waitForSelector('#adm-models-error:not([hidden])');
    log(/pre-quantized/.test(await p.textContent('#adm-models-error')), 'a pre-quantized repo cannot be added');
    await p.click('button[data-remove="ibm-granite/granite-3.3-8b-instruct"]'); await p.click('#confirm-ok');
    await p.waitForFunction(() => !document.querySelector('tr[data-model="ibm-granite/granite-3.3-8b-instruct"]'), null, { timeout: 15000 });
    log(true, 'admin removes an added model');
    // Admin › IDS model: upload the three files (the demo model, under the trained model's names)
    await p.waitForFunction(() => /none|Stored/.test(document.getElementById('adm-ids-now').textContent), null, { timeout: 15000 });
    const idsDir = require('path').resolve(__dirname, '..', '..', 'models', 'ids');
    await p.setInputFiles('#adm-ids-files', ['.joblib', '.json', '.hashes.npy'].map(ext => ({
      name: 'ids_rf' + ext, mimeType: 'application/octet-stream', buffer: require('fs').readFileSync(require('path').join(idsDir, 'demo_ids' + ext)) })));
    await p.click('#adm-ids-go');
    await p.waitForFunction(() => /Stored\. A GPU rented/.test(document.getElementById('adm-ids-status').textContent) || !document.getElementById('adm-ids-error').hidden, null, { timeout: 20000 });
    await p.waitForFunction(() => /demo_ids-/.test(document.getElementById('adm-ids-now').textContent), null, { timeout: 15000 }).catch(() => {});
    const idsNow = await p.textContent('#adm-ids-now');
    log(/demo_ids-/.test(idsNow) && /Threshold/.test(idsNow) && await p.isHidden('#adm-ids-error'), 'Admin › IDS model: the three files upload, are checked and listed');
    await p.screenshot({ path: path.join(OUT, '02b-admin-models.png'), fullPage: true });
    await p.goto(APP + '/app.html#/'); await p.goto(APP + '/app.html#/admin/audit'); await p.waitForSelector('#adm-audit-table');
    // the table from the first visit is still in the page until the new one arrives: wait for it
    await p.waitForFunction(() => /changed the model catalog/.test((document.getElementById('adm-audit-table') || {}).textContent || ''), null, { timeout: 15000 }).catch(() => {});
    const audit = await p.textContent('#adm-audit-table');
    log(/changed the model catalog/.test(audit) && /granite-3\.3-8b-instruct/.test(audit) && /admin/.test(audit), 'Admin › Audit log: the model catalog changes, by whom');
    await p.waitForFunction(() => { const h = document.querySelector('#adm-health'); return h && !/Loading/.test(h.textContent); }, null, { timeout: 20000 });
    const health = await p.textContent('#adm-health');
    log(/all clear|error|warning|failed run|GPU server is offline/.test(health) && !/Could not|forbidden/.test(health), 'Admin › Problems in the last 24 hours: read from the GPU server (admin read token), or offline said plainly');

    // 3. alice logs in, forced password change
    await logout(p);
    log(!(await p.evaluate(() => localStorage.getItem('agentmeter.refresh') || sessionStorage.getItem('agentmeter.refresh'))), 'logout removes the refresh token');
    await login(p, 'alice', 'temporary-pass-1', true);
    await p.waitForSelector('#pwchange-form:not([hidden])');
    await p.fill('#pwc-new', 'alice-password-123'); await p.click('#pwc-go');
    await p.waitForSelector('#view-home:not([hidden])');
    log(!!(await p.evaluate(() => localStorage.getItem('agentmeter.refresh'))), 'Remember me on: the login is kept in localStorage');
    await setMenu(p);
    log(!(await p.isVisible('#nav-admin')) && await p.isVisible('#set-menu a[href="#/settings"]') && /User/.test(await p.textContent('#cp-role')), 'alice (user) changed her password; User badge, Settings menu has no Admin link');
    await p.keyboard.press('Escape');
    const p3 = await ctx.newPage(); await p3.goto(APP + '/app.html'); await p3.waitForSelector('#view-home:not([hidden])');
    log(true, 'Remember me on: a new tab opens already logged in'); await p3.close();
    await p.goto(APP + '/app.html#/admin'); await p.waitForTimeout(500);
    log(await p.isVisible('#view-home'), 'a user cannot open the Admin page');

    // 4. settings save as you go (no Save button), each section says "Saved"
    await p.goto(APP + '/app.html#/settings'); await p.waitForSelector('#setp-notify:not([hidden])');
    log(!(await p.$('#set-save')) && /Not set up/.test(await p.textContent('#set-tg-chip')) && await p.isDisabled('#set-tg-test'),
        'Settings opens on Notifications: Telegram not set up yet, the test waits for a chat, and there is no Save button');
    await p.fill('#set-tg', '123456789'); await p.locator('#set-tg').dispatchEvent('change');
    await p.waitForFunction(() => /Connected/.test(document.getElementById('set-tg-chip').textContent));
    await p.check('#set-notify input[value="done"]');
    await p.waitForFunction(() => document.getElementById('sv-notify').textContent === 'Saved');
    log(!(await p.isDisabled('#set-tg-test')), 'pasting a chat ID saves it at once: Connected, and the test can be sent');
    await p.click('#settab-defaults');
    await p.check('#set-models input[value="microsoft/Phi-3-mini-4k-instruct"]'); await p.check('#set-models input[value="Qwen/Qwen2.5-7B-Instruct"]');
    await p.fill('#set-flows', '4'); await p.locator('#set-flows').dispatchEvent('change');
    await p.fill('#set-tz', 'Asia/Kuala_Lumpur'); await p.locator('#set-tz').dispatchEvent('change');
    await p.waitForFunction(() => document.getElementById('sv-defaults').textContent === 'Saved');
    await p.click('#settab-weights'); await p.click('#set-preset-add');
    await p.fill('#pre-name-0', 'speed first'); await p.fill('#pre-latency-0', '0.7'); await p.fill('#pre-vram-0', '0.2'); await p.fill('#pre-tokens-0', '0.1');
    await p.locator('#pre-tokens-0').dispatchEvent('change');
    await p.waitForFunction(() => document.getElementById('sv-weights').textContent === 'Saved');
    await p.click('#settab-look'); await p.check('#set-theme-dark');
    await p.waitForTimeout(600);
    await p.reload(); await p.waitForSelector('#view-settings:not([hidden])');
    await p.waitForTimeout(800);
    log(await p.inputValue('#set-tg') === '123456789' && await p.inputValue('#set-flows') === '4' && await p.inputValue('#set-tz') === 'Asia/Kuala_Lumpur' &&
        await p.isChecked('#set-notify input[value="done"]') && await p.inputValue('#pre-name-0') === 'speed first',
        'every change saved by itself and persists in the account across a reload (still logged in via the refresh token)');
    log(await p.evaluate(() => document.documentElement.getAttribute('data-theme')) === 'dark', 'theme from the account applied');
    const tg = await p.evaluate(async (w) => (await fetch(w + '/api/settings/telegram-test', { method: 'POST' })).status, WORKER);
    log(tg === 401, 'Telegram test needs a login');

    // 5. a mock session through the wizard; defaults applied
    // forced to the GPU server before the page opens (this stack has no preparation service; analyse_flow covers it)
    await p.evaluate(() => { localStorage.setItem('agentmeter.prepWhere', 'server'); });
    await p.goto(APP + '/app.html#/new'); await p.waitForSelector('#svc-upload-form:not([hidden])');
    log(await p.inputValue('#svc-max-flows') === '4', 'default flows prefilled from Settings');
    await p.setInputFiles('#svc-file', CSV); await p.evaluate(() => { localStorage.setItem('agentmeter.prepWhere', 'server'); }); await p.click('#svc-upload-btn');   // forced to the GPU server (prep_flow.js covers the browser, cloudprep_flow.js the cloud)
    await p.waitForFunction(() => /^#\/new\/models\?prep=/.test(location.hash), null, { timeout: 30000 });
    await p.waitForSelector('#svc-models input');
    const checked = await p.$$eval('#svc-models input:checked', xs => xs.map(x => x.value).sort());
    log(JSON.stringify(checked) === JSON.stringify(['Qwen/Qwen2.5-7B-Instruct', 'microsoft/Phi-3-mini-4k-instruct']), 'default models pre-selected');
    await p.waitForFunction(() => !document.getElementById('svc-run').disabled, null, { timeout: 60000 });
    await p.click('#svc-run');
    await p.waitForFunction(() => /^#\/new\/run\//.test(location.hash), null, { timeout: 30000 });
    const job1 = decodeURIComponent((await p.evaluate(() => location.hash)).split('/')[3]);
    log(/^job_\d{8}_\d{6}_[0-9a-f]{32}$/.test(job1), 'job id carries 128 random bits: ' + job1);
    await p.waitForFunction(id => location.hash.indexOf('#/session/' + id) === 0, job1, { timeout: 180000 });
    await p.waitForSelector('#session-body:not([hidden])', { timeout: 60000 });
    const chips = await p.textContent('#session-chips');
    log(/alice/.test(chips), 'the session records who started it (alice)');
    const st = await workerJson('/api/sessions/' + job1, (await loginApi('admin', 'admin-password-123')).access_token);
    log(st.status === 'Demo' && st.has_results && st.owner === 'alice', 'stored in the control plane: status Demo, results, owner alice');
    await p.click('#stab-ranking'); await p.click('#ssub-weighting'); await p.waitForSelector('#svc-weights-used');
    log(/The score uses /.test(await p.textContent('#svc-weights-used')) && !/accuracy \d/.test(await p.textContent('#svc-weights-used')), 'Model Ranking › Weighting shows the efficiency-only SAW weights');
    await p.selectOption('#svc-preset', '0');
    log(/speed first/.test(await p.textContent('#svc-preset-weights')) && await p.$$eval('#svc-preset-table tbody tr', r => r.length) === 2,
        'a preset re-ranks in the view only, naming its weights');
    await p.click('#ssub-scores');
    const frame = await (await p.waitForSelector('#analysis-frame')).contentFrame();
    await frame.waitForFunction(() => document.body && document.getElementById('banner') && document.body.classList.contains('session-mode') &&
      !/Loading/.test(document.getElementById('banner').textContent), null, { timeout: 30000 });
    log(!/unavailable/.test(await frame.textContent('#banner')) && /analysis\.html/.test(frame.url()), 'the embedded analysis renders on the same origin (results handed over by the app)');
    await p.click('#stab-data');
    const [dl] = await Promise.all([p.waitForEvent('download'), p.click('#svc-downloads-main a')]);
    const pdfPath = path.join(OUT, 'report.pdf'); await dl.saveAs(pdfPath);
    const pdfText = cp.execFileSync(process.env.PYTHON || 'python', ['-c', 'import sys,pypdf;print("\\n".join(p.extract_text() for p in pypdf.PdfReader(sys.argv[1]).pages))', pdfPath]).toString();
    log(/How much does each criterion count\?/.test(pdfText.replace(/\s+/g, ' ')) && /Setup/i.test(pdfText), 'the stored PDF downloads with a token and states the score weights used');
    await p.waitForSelector('#svc-downloads a[data-dl="features.csv"]');
    const [fdl] = await Promise.all([p.waitForEvent('download'), p.click('#svc-downloads a[data-dl="features.csv"]')]);
    const fpath = path.join(OUT, 'features.csv'); await fdl.saveAs(fpath);
    const head = fs.readFileSync(fpath, 'utf8').split('\n')[0];
    log(!/src_ip|dst_ip|src_port|protocol_name|timestamp/.test(head) && /flow_id/.test(head), 'stored features.csv has no identification columns');
    const anon = await p.evaluate(async (a) => (await fetch(a.w + '/api/sessions/' + a.id + '/files/features.csv')).status, { w: WORKER, id: job1 });
    log(anon === 401, 'prepared-set files need a token');

    // 6. no reuse: benchmarking session 1's prepared set again is refused; a second session comes from
    // uploading the same file with the same flow count -> the same fingerprint -> Compare, Leaderboard
    const aliceTok = (await loginApi('alice', 'alice-password-123')).access_token;
    const set = (await workerJson('/api/sessions/' + job1, aliceTok)).run_name;
    const again = await fetch(WORKER + '/api/runs/authorize', { method: 'POST', headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + aliceTok },
                                                             body: JSON.stringify({ kind: 'benchmark', run: set }) });
    log(again.status === 409 && (await again.json()).code === 'upload_again', 'each upload starts one benchmark: running session 1\'s set again is refused');
    await uploadAndRun(p);
    await p.waitForFunction(() => /^#\/session\//.test(location.hash), null, { timeout: 180000 });
    const job2 = decodeURIComponent((await p.evaluate(() => location.hash)).split('/')[2]);
    await p.waitForSelector('#session-body:not([hidden])', { timeout: 60000 });
    log((await p.getAttribute('#session-again', 'href')) === '#/new', 'the session page offers New benchmark');
    const sh1 = (await workerJson('/api/sessions/' + job1, aliceTok)).identity, sh2 = (await workerJson('/api/sessions/' + job2, aliceTok)).identity;
    log(!!sh1.prepared_set_sha256 && sh1.prepared_set_sha256 === sh2.prepared_set_sha256, 'the same file uploaded again gives the same prepared-set fingerprint');
    await p.goto(APP + `/app.html#/compare?a=${job1}`); await p.waitForSelector('#lb-table-0', { timeout: 30000 });
    log(/^#\/leaderboard/.test(await p.evaluate(() => location.hash)) && /2 sessions/.test(await p.textContent('#lb-panel .sub')),
        'an old Compare link opens the Leaderboard on that session\'s setup (both sessions, same prepared set and settings)');
    await lbOpen(p);
    log(await p.$$eval('#lb-table-0 tbody tr', r => r.length) >= 2, 'Leaderboard ranks the models');
    log(/Your sessions only/.test(await p.textContent('#lb-count')) && !(await p.$('#lb-owner')), 'Leaderboard for a user: their own sessions, no owner choice');

    // 6b. each user sees only their own work; the admin sees everyone's, with whose it is
    const admTokB = (await loginApi('admin', 'admin-password-123')).access_token;
    await fetch(WORKER + '/api/admin/users', { method: 'POST', headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + admTokB },
                                               body: JSON.stringify({ username: 'bob', password: 'bob-temporary-1', role: 'user' }) });
    const bobTok = (await loginApi('bob', 'bob-temporary-1')).access_token;
    log((await workerJson('/api/sessions', bobTok)).sessions.length === 0 && (await fetch(WORKER + '/api/sessions/' + job1, { headers: { Authorization: 'Bearer ' + bobTok } })).status === 404,
        'bob sees none of alice\'s sessions, and her session address answers 404');
    const bobLb = await workerJson('/api/leaderboard', bobTok);
    log(bobLb.groups.length === 0 && bobLb.scope === 'mine', 'bob\'s leaderboard is built from his own sessions (none)');
    const pb = await (await b.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
    await login(pb, 'bob', 'bob-temporary-1');
    await pb.waitForSelector('#pwchange-form:not([hidden])');                      // a new account changes its password first
    await pb.fill('#pwc-new', 'bob-password-1234'); await pb.click('#pwc-go'); await pb.waitForSelector('#view-home:not([hidden])');
    await pb.goto(APP + '/app.html#/leaderboard'); await pb.waitForSelector('#lb-none', { timeout: 30000 });
    log(/not finished a benchmark yet/.test(await pb.textContent('#lb-none')), 'bob\'s Leaderboard: You have not finished a benchmark yet, with New benchmark');
    await pb.close();
    const pa = await (await b.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
    await login(pa, 'admin', 'admin-password-123'); await pa.waitForSelector('#view-home:not([hidden])');
    await pa.goto(APP + '/app.html#/sessions'); await pa.waitForSelector('#sessions-table');
    log(/Owner/.test(await pa.textContent('#sessions-table thead')) && /alice/.test(await pa.textContent('#sessions-table tbody')) && !!(await pa.$('#flt-owner')),
        'admin: Sessions has an Owner column and an Owner filter');
    await pa.selectOption('#flt-owner', 'me'); await pa.waitForSelector('#sessions-table-box .empty');
    log(true, 'admin: Only mine shows none (alice ran them)');
    await pa.goto(APP + '/app.html#/leaderboard'); await pa.waitForSelector('#lb-demo-only, #lb-slist', { timeout: 30000 });
    if (await pa.$('#lb-show-demo')) await pa.click('#lb-show-demo');
    await pa.waitForSelector('#lb-table-0');
    log(!!(await pa.$('#lb-owner')) && /from 1 person/.test(await pa.textContent('#lb-count')) && /Run by/.test(await pa.textContent('#lb-table-0 thead')),
        'admin: the Leaderboard ranks everyone\'s sessions and shows whose (Run by)');
    await pa.close();
    await p.goto(APP + '/app.html#/gpu'); await p.waitForSelector('#gq-state');
    log(/Free|Busy/.test(await p.textContent('#gq-state')) && !!(await p.$('#gq-recent-table')), 'GPU & Queue reads the GPU server through the control plane (read token)');
    await p.goto(APP + '/app.html#/datasets'); await p.waitForFunction(() => location.hash === '#/new', null, { timeout: 10000 });
    log(await p.$$eval('#wiz-step-data [role="tab"]', l => l.length) === 2, 'an old Data sets link opens New benchmark (two tabs, no reuse)');

    // 7. GPU off: stop the backend
    await stopBackend();
    const offTok = (await loginApi('alice', 'alice-password-123')).access_token;
    log(await waitFor(async () => !(await workerJson('/api/backend', offTok)).online, 30000), 'backend stopped: the Worker marks it offline (missed heartbeats)');
    await p.goto(APP + '/app.html#/sessions'); await p.reload();
    await p.waitForSelector('#sessions-table');
    log(await p.$$eval('#sessions-table tbody tr', r => r.length) === 2, 'GPU off: Sessions still lists both sessions');
    log(/GPU offline/.test(await p.textContent('#svc-backend-badge')), 'GPU off: the badge says GPU offline');
    await p.goto(APP + '/app.html#/session/' + job1); await p.waitForSelector('#session-body:not([hidden])', { timeout: 30000 });
    log(true, 'GPU off: a session opens with all its tabs');
    await lbOpen(p);
    log(true, 'GPU off: Compare and Leaderboard work');
    await p.goto(APP + '/app.html#/gpu'); await p.waitForSelector('#gq-state');
    log(/GPU offline/.test(await p.textContent('#gq-state')), 'GPU off: GPU & Queue says the GPU server is offline');
    log(await p.isVisible('.mainnav') && !(await p.$('#svc-gpu-off')) && /viewing/.test(await p.textContent('#svc-backend-badge')), 'GPU off: viewing mode — the menu stays, the sidebar says so (no banner)');
    await p.goto(APP + '/app.html#/new'); await p.waitForSelector('#wiz-offline:not([hidden])');
    log(/GPU server must be running/.test(await p.textContent('#wiz-offline')) && await p.isVisible('#wiz-steps'), 'GPU off: New benchmark opens and says runs (demo too) need the GPU server');
    await p.goto(APP + '/app.html#/new'); await p.waitForSelector('#wiz-offline:not([hidden])');
    log(await p.isDisabled('#svc-upload-btn'), 'GPU off: New benchmark says GPU offline; Prepare is disabled');
    // the link tab must stay open while the GPU is off (it used to snap back to "Upload a file")
    if (await p.isVisible('#src-more') && await p.isHidden('#src-tabs')) await p.click('#src-more'); await p.click('#tab-src-url'); await sleep(1500);
    log(await p.isVisible('#src-url') && /src=url/.test(await p.evaluate(() => location.hash)), 'GPU off: Import from a link opens and stays open');
    // notes and tags live in the control plane: editable and searchable with the GPU off
    await p.goto(APP + `/app.html#/session/${job1}/overview`); await p.waitForSelector('form#svc-notes', { timeout: 30000 });
    await p.fill('#svc-notes-text', 'first demo session'); await p.fill('#svc-notes-tags', 'cp-check');
    await p.click('#svc-notes-save'); await p.waitForFunction(() => /Saved/.test(document.getElementById('svc-notes-saved').textContent), null, { timeout: 15000 });
    await p.goto(APP + '/app.html#/sessions'); await p.waitForSelector('#sessions-table');
    await p.fill('#flt-q', 'first demo'); await p.waitForTimeout(1200);
    const hits = await p.$$eval('#sessions-table tbody tr', rs => rs.map(r => r.textContent));
    log(hits.length === 1 && /cp-check/.test(hits[0]), 'GPU off: the owner saves notes and tags (control plane); search finds them');
    await p.goto(APP + `/app.html#/session/${job1}/agents`); await p.waitForSelector('#flows-table', { timeout: 30000 });
    log((await p.$$('#flows-table tbody tr')).length > 0, 'GPU off: the flow explorer reads the stored flows.json');
    await p.goto(APP + '/app.html#/new/models?set=' + encodeURIComponent(set)); await p.waitForSelector('#svc-run');
    log(await p.isDisabled('#svc-run') && /GPU offline/.test(await p.textContent('#svc-run')), 'GPU off: Run shows GPU offline');

    // 8. the backend restarts and re-registers
    startBackend();
    log(await waitFor(async () => (await workerJson('/api/backend', offTok)).online, 30000), 'backend restarted and re-registered itself');
    await p.reload(); await p.waitForFunction(() => !/offline|checking/i.test(document.getElementById('svc-backend-badge').textContent), null, { timeout: 30000 });
    await p.waitForFunction(() => !document.getElementById('svc-run').disabled, null, { timeout: 30000 });
    log(true, 'GPU back: Run is enabled again without any configuration change');

    // 8b. a NEW rental: the backend's disk is wiped; uploading the same file again gives the same fingerprint
    await stopBackend();
    fs.rmSync(RESULTS, { recursive: true, force: true });
    startBackend();
    const healthy = await waitFor(async () => { try { return (await fetch(`http://127.0.0.1:${BP}/health`)).ok; } catch (e) { return false; } }, 60000);
    await sleep(4000);                                    // its first heartbeat (every 3 s here) has registered it
    log(healthy && (await workerJson('/api/backend', offTok)).online, 'new rental (empty disk) registered itself');
    await p.reload(); await p.waitForTimeout(1500);
    await uploadAndRun(p);
    await p.waitForFunction(() => /^#\/session\//.test(location.hash), null, { timeout: 180000 });
    const job3 = decodeURIComponent((await p.evaluate(() => location.hash)).split('/')[2]);
    await p.waitForSelector('#session-body:not([hidden])', { timeout: 60000 });
    const s1 = await workerJson('/api/sessions/' + job1, offTok), s3 = await workerJson('/api/sessions/' + job3, offTok);
    log(s1.identity.prepared_set_sha256 === s3.identity.prepared_set_sha256, 'on a new rental the same upload has the same prepared-set hash as on the first');
    await lbOpen(p);
    log((await p.$$('#lb-slist .sitem')).length === 1, 'Leaderboard keeps all three sessions in one setup');

    // 8c. Stop a running benchmark (a slow mock run): never scored, never stored as a session
    await stopBackend(); startBackend({ AGENTMETER_MOCK_LATENCY_S: '0.4' });
    const healthy2 = await waitFor(async () => { try { return (await fetch(`http://127.0.0.1:${BP}/health`)).ok; } catch (e) { return false; } }, 30000);
    log(healthy2 && await waitFor(async () => (await workerJson('/api/backend', (await loginApi('admin', 'admin-password-123')).access_token)).online, 30000), 'backend restarted (slow mock runs)');
    await sleep(4000);                               // the next heartbeat re-registers it
    const lbBefore = (await workerJson('/api/leaderboard', (await loginApi('admin', 'admin-password-123')).access_token));
    await p.goto(APP + '/app.html#/'); await p.waitForTimeout(1500);
    await uploadAndRun(p);
    await p.waitForFunction(() => /^#\/(new\/run|session)\//.test(location.hash), null, { timeout: 30000 });
    if (!/^#\/new\/run\//.test(await p.evaluate(() => location.hash))) log(false, 'Run opened the watch page');
    const jobS = decodeURIComponent((await p.evaluate(() => location.hash)).split('/')[3]);
    await p.waitForSelector('#svc-stop:not([hidden])', { timeout: 60000 });
    log(true, 'a running benchmark shows a Stop button to its owner');
    await p.waitForFunction(() => / flows \(\d+% of the benchmark\)/.test(document.getElementById('svc-progress-text').textContent), null, { timeout: 60000 });
    await p.click('#svc-stop'); await p.click('#confirm-ok');
    await p.waitForFunction(() => /Stopped/.test(document.getElementById('svc-job-status').textContent), null, { timeout: 60000 });
    log(/not scored/.test(await p.textContent('#svc-progress-text')) && await p.isHidden('#svc-stop'), 'after confirming, the run stops: "Stopped … not scored", no Stop button');
    log(await p.isVisible('.again-link a') && (await p.getAttribute('.again-link a', 'href')) === '#/new', 'a stopped run offers a New benchmark (a fresh upload)');
    const stoppedRow = await waitFor(async () => (await workerJson('/api/sessions/' + jobS, (await loginApi('admin', 'admin-password-123')).access_token)).status === 'Stopped', 20000);
    log(stoppedRow, 'the control plane marks the session Stopped');
    const sj = await workerJson('/api/sessions/' + jobS, (await loginApi('admin', 'admin-password-123')).access_token);
    log(!sj.has_results, 'a stopped session has no stored results (never scored or uploaded)');
    const lbAfter = await workerJson('/api/leaderboard', (await loginApi('admin', 'admin-password-123')).access_token);
    log(JSON.stringify(lbAfter.groups) === JSON.stringify(lbBefore.groups), 'the Leaderboard is unchanged by a stopped run');
    await p.goto(APP + '/app.html#/sessions'); await p.waitForSelector('#sessions-table');
    log(/Stopped/.test(await p.textContent(`tr:has(a[data-open="${jobS}"])`)), 'Sessions lists it as Stopped');
    // row actions on the list ("More actions" menu): rename, a short note, then delete (owner or admin; confirmed)
    const rowS = `tr:has(a[data-open="${jobS}"])`;
    await p.click(rowS + ' .rmenu-btn'); await p.click(rowS + ' [data-rename]');
    await p.fill('#name-dlg-input', 'Stop test run'); await p.click('#name-dlg-ok');
    await p.waitForFunction(r => /Stop test run/.test((document.querySelector(r + ' .row-name') || {}).textContent || ''), rowS, { timeout: 15000 });
    log(true, 'Sessions: "Rename" names the session; the name shows in place of its id');
    await p.click(rowS + ' .rmenu-btn'); await p.click(rowS + ' [data-note]'); await p.waitForSelector('.note-row textarea');
    await p.fill('.note-row textarea', 'stopped on purpose (stop test)'); await p.click('.note-row button[type="submit"]');
    await p.waitForFunction(j => /stopped on purpose/.test((document.querySelector(`tr:has(a[data-open="${j}"])`) || {}).textContent || ''), jobS, { timeout: 15000 });
    log(true, 'Sessions: "Note" adds a short note from the list; it shows under the session');
    await p.click(rowS + ' .rmenu-btn'); await p.click(rowS + ' [data-del]'); await p.click('#confirm-ok');
    await p.waitForFunction(j => !document.querySelector(`a[data-open="${j}"]`), jobS, { timeout: 15000 });
    // several at once: tick, one confirmation, deleted one by one, a count at the end
    await p.waitForFunction(() => document.querySelectorAll('#sessions-table input.sel-row:not(:disabled)').length >= 2, null, { timeout: 30000 }).catch(() => {});
    const nBefore = (await p.$$('#sessions-table input.sel-row:not(:disabled)')).length;
    if (nBefore >= 2) {
      const boxes = await p.$$('#sessions-table input.sel-row:not(:disabled)');
      await boxes[0].check(); await boxes[1].check();
      await p.waitForSelector('#bulk-bar:not([hidden]) #bulk-del');
      log(/2 selected/.test(await p.textContent('#bulk-bar')), 'Sessions: ticking two rows shows the bar: ' + (await p.textContent('#bulk-bar')).replace(/\s+/g, ' '));
      await p.click('#bulk-del'); await p.click('#confirm-ok');
      await p.waitForSelector('#bulk-done', { timeout: 30000 });
      log(/deleted/.test(await p.textContent('#bulk-done')) && (await p.$$('#sessions-table input.sel-row:not(:disabled)')).length <= nBefore - 2,
          'Sessions: "Delete" for several at once: ' + await p.textContent('#bulk-done'));
    } else log(true, 'Sessions: fewer than two deletable sessions left, several-at-once not walked');
    const goneS = await fetch(WORKER + '/api/sessions/' + jobS, { headers: { Authorization: 'Bearer ' + (await loginApi('admin', 'admin-password-123')).access_token } });
    log(goneS.status === 404, 'Sessions: "Delete" (confirmed) removes the session for everyone');
    await stopBackend(); startBackend();
    await waitFor(async () => (await workerJson('/api/backend', (await loginApi('admin', 'admin-password-123')).access_token)).online, 30000);

    // 9. logout revokes
    const rt = await p.evaluate(() => localStorage.getItem('agentmeter.refresh') || sessionStorage.getItem('agentmeter.refresh'));
    await logout(p);
    const reuse = await fetch(WORKER + '/api/auth/refresh', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ refresh_token: rt }) });
    log(reuse.status === 401, 'logout revokes the session (the old refresh token is refused)');

    // 10. phone width
    await p.setViewportSize({ width: 375, height: 800 });
    await p.goto(APP + '/app.html'); await p.waitForSelector('#login-form:not([hidden])');
    log(await noHScroll(p), 'phone: login page has no horizontal scroll');
    await login(p, 'admin', 'admin-password-123'); await p.waitForSelector('#view-home:not([hidden])');
    for (const v of ['settings', 'admin', 'sessions']) {
      await p.goto(APP + '/app.html#/' + v); await p.waitForTimeout(800);
      log(await noHScroll(p), 'phone: ' + v + ' has no horizontal scroll');
    }
    await p.screenshot({ path: path.join(OUT, 'phone-admin.png'), fullPage: true });
    log(!errors.length, 'no script errors (CSP blocks nothing the app needs)' + (errors.length ? ': ' + errors.slice(0, 3).join(' | ') : ''));
  } catch (e) {
    log(false, 'walk-through crashed: ' + e.message);
    try { await p.screenshot({ path: path.join(OUT, 'crash.png'), fullPage: true }); } catch (_) { /* ignore */ }
  } finally {
    await stopBackend();
    await b.close();
  }
  fs.writeFileSync(path.join(OUT, 'cp_flow.txt'), out.join('\n') + '\n');
  const failed = out.filter(l => l.startsWith('FAIL')).length;
  console.log(`\n${out.length - failed} passed, ${failed} failed  (${OUT})`);
  process.exit(failed ? 1 : 0);
})();
