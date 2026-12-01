// Screenshots for the How to use guide (web/assets/guide/*.png), taken on the control-plane stack with
// the mock GPU backend, a regular user and the sample CSV. Run via tests/e2e/cp_stack.sh with
// CP_SCRIPT=tests/e2e/guide_shots.js. Writes PNGs to web/assets/guide/ (light theme, 1280 wide, 2x).
const path = require('path'), fs = require('fs'), cp = require('child_process');
let chromium;
try { ({ chromium } = require('playwright')); } catch (e) {
  ({ chromium } = require(process.env.PLAYWRIGHT_PATH || '/opt/node22/lib/node_modules/playwright')); }
const REPO = path.resolve(__dirname, '..', '..');
const OUT = process.argv[2] || fs.mkdtempSync('/tmp/guide-');
const DEST = process.env.GUIDE_DEST || path.join(REPO, 'web', 'assets', 'guide');
const WP = process.env.WP || 8787, PP = process.env.PP || 8080, BP = process.env.BP || 8766;
const APP = `http://127.0.0.1:${PP}`, WORKER = process.env.CP_URL || `http://127.0.0.1:${WP}/functions/v1/agentmeter`;
const CSV = path.join(REPO, 'data', 'sample_csv', 'cicids2017_sample.csv');
const RESULTS = path.join(OUT, 'backend-results');
const sleep = ms => new Promise(r => setTimeout(r, ms));
let backend = null;
function startBackend() {
  fs.mkdirSync(RESULTS, { recursive: true });
  const env = Object.assign({}, process.env, {
    AGENTMETER_RESULTS_DIR: RESULTS, AGENTMETER_RUN_TOKEN_SECRET: process.env.DEV_RUN_SECRET,
    AGENTMETER_BACKEND_SECRET: process.env.DEV_BACKEND_SECRET, AGENTMETER_WORKER_URL: WORKER,
    AGENTMETER_PUBLIC_URL: `http://127.0.0.1:${BP}`, AGENTMETER_ALLOWED_ORIGINS: APP, AGENTMETER_HEARTBEAT_S: '3',
    AGENTMETER_DIRECT_UPLOAD_MIN: '1000', AGENTMETER_MOCK_LATENCY_S: '0.25',
    AGENTMETER_TEST_MODEL_REPOS: path.join(REPO, 'tests', 'fixtures', 'model_repos.json'), AGENTMETER_HF_METADATA: 'on', AGENTMETER_TEST_DISK_FREE_GB: '200' });
  backend = cp.spawn(process.env.PYTHON || 'python', ['scripts/serve.py', '--provider', 'mock', '--host', '127.0.0.1', '--port', String(BP), '--results-dir', RESULTS],
    { cwd: REPO, env, stdio: ['ignore', fs.openSync(path.join(OUT, 'backend.log'), 'a'), fs.openSync(path.join(OUT, 'backend.log'), 'a')] });
}
async function api(p, method, token, body) {
  const r = await fetch(WORKER + p, { method, headers: Object.assign({ 'content-type': 'application/json' }, token ? { Authorization: 'Bearer ' + token } : {}), body: body ? JSON.stringify(body) : undefined });
  return r.json();
}
async function waitFor(fn, ms) { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(500); } return false; }

(async () => {
  fs.mkdirSync(DEST, { recursive: true });
  const adm = (await api('/api/auth/login', 'POST', null, { username: 'admin', password: 'admin-password-123' })).access_token;
  startBackend();
  await waitFor(async () => (await api('/api/backend', 'GET', adm)).online, 30000);
  await api('/api/admin/users', 'POST', adm, { username: 'aina', password: 'aina-temporary-1', role: 'user' });
  const b = await chromium.launch();
  const ctx = await b.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2, colorScheme: 'light' });
  const p = await ctx.newPage();
  const errs = []; p.on('pageerror', e => errs.push(e.message));
  const shot = async (name, sel, opts) => {
    await p.waitForTimeout(600);
    const el = sel ? await p.$(sel) : null;
    if (el) await el.screenshot({ path: path.join(DEST, name + '.png') }); else await p.screenshot(Object.assign({ path: path.join(DEST, name + '.png') }, opts || {}));
    console.log('shot', name);
  };
  await p.goto(APP + '/app.html'); await p.waitForSelector('#login-form:not([hidden])');
  await p.fill('#login-user', 'aina'); await p.fill('#login-pass', 'aina-temporary-1'); await p.click('#login-go');
  await p.waitForSelector('#pwchange-form:not([hidden])'); await p.fill('#pwc-new', 'aina-password-1234'); await p.click('#pwc-go');
  await p.waitForSelector('#view-home:not([hidden])');
  await p.evaluate(() => { try { localStorage.setItem('agentmeter.prepWhere', 'server'); localStorage.setItem('agentmeter.theme', 'light'); } catch (e) {} });

  // 1. upload
  await p.goto(APP + '/app.html#/new'); await p.waitForSelector('#svc-upload-form:not([hidden])');
  await p.setInputFiles('#svc-file', CSV);
  await p.waitForFunction(() => /CICFlowMeter flows/.test(document.getElementById('svc-precheck').textContent), null, { timeout: 10000 });
  await p.fill('#svc-max-flows', '12');
  await shot('01-upload', null);
  await p.click('#svc-upload-btn');
  await p.waitForFunction(() => /^#\/new\/models\?prep=/.test(location.hash), null, { timeout: 30000 });
  // 2. models (and the size & agents choice)
  await p.waitForSelector('#svc-models input');
  if (!(await p.$$('#svc-models input:checked')).length) { const ms = await p.$$('#svc-models input'); await ms[0].check(); await ms[1].check(); }
  await p.waitForFunction(() => !document.getElementById('svc-run').disabled, null, { timeout: 90000 });
  await shot('02-models', null);
  await p.click('#cmp-box summary'); await p.check('#cmp-prec input[value="8bit"]'); await p.check('#cmp-agents input[value="2"]');
  await p.locator('#cmp-box').scrollIntoViewIfNeeded();
  await shot('03-size-agents', '#cmp-box');
  // 3. run: live progress
  await p.click('#svc-run');
  await p.waitForFunction(() => /^#\/new\/run\/|\/variants$|^#\/session\//.test(location.hash), null, { timeout: 60000 });
  await p.waitForTimeout(2500);
  await shot('04-progress', null);
  await p.waitForFunction(() => /\/variants$/.test(location.hash) || /^#\/session\//.test(location.hash), null, { timeout: 600000 });
  // wait for every run of the group to finish
  const tok = (await api('/api/auth/login', 'POST', null, { username: 'aina', password: 'aina-password-1234' })).access_token;
  await waitFor(async () => { const s = (await api('/api/sessions', 'GET', tok)).sessions || []; return s.length >= 4 && s.every(x => /Done|Demo/.test(x.status)); }, 900000);
  const sess = (await api('/api/sessions', 'GET', tok)).sessions;
  const std = sess.find(s => (s.variant || {}).precision === '4bit' && (s.variant || {}).agents === 4) || sess[0];
  // 4. a session: Overview with the run bar
  await p.goto(APP + '/app.html#/session/' + std.session_id + '/overview'); await p.waitForSelector('#run-bar [data-run-toggle]', { timeout: 60000 });
  await p.waitForTimeout(2500);
  await shot('05-overview', null);
  await p.goto(APP + '/app.html#/session/' + std.session_id + '/performance/latency'); await p.waitForSelector('#stats-depth [data-pick-run]', { timeout: 60000 });
  await p.locator('#stats-depth').scrollIntoViewIfNeeded(); await shot('06-pick-run', '#stats-depth');
  await p.goto(APP + '/app.html#/session/' + std.session_id + '/variants'); await p.waitForSelector('#xp-effect', { timeout: 60000 });
  await shot('07-size-agents-tab', null);
  // 5. Leaderboard, Cost planner
  await p.goto(APP + '/app.html#/leaderboard?tab=setup&kind=setups'); await p.waitForSelector('#lb-sg-table tbody tr, #lb-sg-matrix tbody tr', { timeout: 60000 });
  await shot('08-leaderboard', null);
  await p.goto(APP + '/app.html#/planner'); await p.waitForSelector('#pl-from option[value^="exp"]', { state: 'attached', timeout: 60000 });
  await p.selectOption('#pl-from', { index: 1 }); await p.fill('#pl-price', '0.40'); await p.waitForSelector('#pl-group-lede');
  await shot('09-planner', null);
  // 6. Sessions: several at once
  await p.goto(APP + '/app.html#/sessions'); await p.waitForSelector('#sessions-table');
  const boxes = await p.$$('#sessions-table input.sel-row:not(:disabled)');
  if (boxes.length) { await boxes[0].check(); await p.waitForSelector('#bulk-bar:not([hidden])'); }
  await shot('10-sessions', null);
  // 7. Home
  await p.goto(APP + '/app.html#/'); await p.waitForSelector('#home-latest:not([hidden])', { timeout: 30000 });
  await shot('00-home', null);
  console.log('errors:', errs.join(' | ') || 'none');
  await b.close();
  if (backend) backend.kill('SIGTERM');
})().catch(e => { console.error(e); if (backend) backend.kill('SIGTERM'); process.exit(1); });
