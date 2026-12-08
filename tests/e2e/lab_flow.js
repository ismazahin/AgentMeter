// Phase 7 slice 3 — the live lab, from the browser (Playwright). Run via tests/e2e/lab_stack.sh,
// which starts the control plane's dev server with LAB_SECRET set and serves web/ like Pages. This
// script is BOTH the browser and a simulated lab agent (lab/agent.py): it signs with LAB_SECRET,
// registers, claims the waiting run, reports progress, uploads the four artifacts and reports done,
// while the browser drives the New Benchmark lab panel and the lab queue.
//   admin logs in -> New benchmark shows the lab panel (not the upload form) -> lab offline, Start
//   disabled -> the agent comes online -> admin picks attacks + length and starts -> the agent
//   claims it, reports progress (shown live), the Queue lists it -> the agent uploads and reports
//   done -> the app opens the prepare step -> the finished run is listed under recent lab runs.
const path = require('path'), fs = require('fs'), crypto = require('crypto');
let chromium;
try { ({ chromium } = require('playwright')); } catch (e) {
  ({ chromium } = require(process.env.PLAYWRIGHT_PATH || '/opt/node22/lib/node_modules/playwright')); }
const OUT = process.argv[2] || fs.mkdtempSync('/tmp/lab-e2e-');
const PP = process.env.PP || 8080, APP = `http://127.0.0.1:${PP}`;
const WORKER = process.env.CP_URL || `http://127.0.0.1:${process.env.WP || 8787}/functions/v1/agentmeter`;
const LAB_SECRET = process.env.LAB_SECRET;
const ARTIFACTS = ['capture.pcap', 'nginx_access.json', 'eve.json', 'manifest.json'];
const out = []; const log = (ok, msg) => { out.push((ok ? 'PASS ' : 'FAIL ') + msg); console.log((ok ? 'PASS ' : 'FAIL ') + msg); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---- the simulated lab agent: signs exactly like lab/agent.py (over the ROUTE path) ----
function sign(method, p, ts, body) {
  const h = crypto.createHash('sha256').update(body).digest('hex');
  return crypto.createHmac('sha256', LAB_SECRET).update(`${method}\n${p}\n${ts}\n${h}`).digest('hex');
}
async function signedPost(url, routePath, payload) {
  const body = Buffer.from(JSON.stringify(payload || {}));
  const ts = String(Math.floor(Date.now() / 1000));
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'X-AM-Timestamp': ts, 'X-AM-Signature': sign('POST', routePath, ts, body) }, body });
  return { status: r.status, data: await r.json().catch(() => ({})) };
}
const agentRegister = () => signedPost(WORKER + '/api/lab/register', '/api/lab/register', { version: 'e2e' });
const agentClaim = async () => (await signedPost(WORKER + '/api/lab/claim', '/api/lab/claim', {})).data.job;
const agentReport = (job, payload) => signedPost(job.report_url, job.report_path, payload);
const artBytes = name => Buffer.from(name + ' bytes');
async function agentUpload(job) {
  for (const name of ARTIFACTS) {
    const r = await fetch(job.uploads[name], { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: artBytes(name) });
    if (!r.ok) throw new Error('upload failed for ' + name + ': ' + r.status);
  }
}
const artifactsManifest = () => Object.fromEntries(ARTIFACTS.map(n => [n, { bytes: artBytes(n).length, sha256: crypto.createHash('sha256').update(artBytes(n)).digest('hex') }]));

async function waitFor(fn, ms, step = 500) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await sleep(step); }
  return false;
}
async function login(p, u, pw) {
  await p.goto(APP + '/app.html'); await p.waitForSelector('#login-form:not([hidden])');
  await p.fill('#login-user', u); await p.fill('#login-pass', pw); await p.click('#login-go');
  await p.waitForSelector('#view-home:not([hidden])');
}

(async () => {
  const b = await chromium.launch();
  const ctx = await b.newContext();
  const p = await ctx.newPage();
  const errors = [];
  p.on('console', m => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
  p.on('pageerror', e => errors.push(e.message));
  try {
    await login(p, 'admin', 'admin-password-123');

    // 1. with a control plane the lab panel replaces the upload form on step 1
    await p.goto(APP + '/app.html#/new'); await p.waitForSelector('#wiz-lab:not([hidden])', { timeout: 30000 });
    log(await p.isHidden('#wiz-step-data'), 'New benchmark shows the lab panel, not the upload form (control plane configured)');
    log(/Lab run/.test(await p.textContent('#wiz-step1-label')), 'step 1 is labelled "Lab run"');

    // the agent has not reported in yet: offline, Start disabled
    await p.waitForFunction(() => /Offline/.test(document.getElementById('lab-status-chip').textContent), null, { timeout: 20000 });
    log(await p.isDisabled('#lab-start') && /Lab offline/.test(await p.textContent('#lab-start')), 'lab offline: Start is disabled and says "Lab offline"');
    log(/owner's laptop/.test(await p.textContent('#lab-notice')), 'the offline notice explains the lab runs on the owner\'s laptop');

    // 2. the lab agent comes online (signed register); reloading forces an immediate status poll
    log((await agentRegister()).status === 200, 'the lab agent registers itself (signed with LAB_SECRET)');
    const badSig = await (async () => {
      const body = Buffer.from('{}'), ts = String(Math.floor(Date.now() / 1000));
      return (await fetch(WORKER + '/api/lab/claim', { method: 'POST', headers: { 'content-type': 'application/json', 'X-AM-Timestamp': ts, 'X-AM-Signature': 'a'.repeat(64) }, body })).status;
    })();
    log(badSig === 401, 'a wrong signature is refused (the lab secret never reaches a browser)');
    await p.goto(APP + '/app.html#/new'); await p.waitForSelector('#wiz-lab:not([hidden])');
    await p.waitForFunction(() => /Online/.test(document.getElementById('lab-status-chip').textContent), null, { timeout: 20000 });
    log(!(await p.isDisabled('#lab-start')) && /Start lab run/.test(await p.textContent('#lab-start')), 'lab online: the admin may start a run');
    await p.waitForSelector('#lab-scenarios input[name="lab-attack"]');
    const atk = await p.$$eval('#lab-scenarios input[name="lab-attack"]', xs => xs.map(x => x.value));
    log(atk.length === 5 && atk.includes('port_scan') && atk.includes('web_attack'), 'the five attacks are offered (benign traffic always on): ' + atk.join(', '));

    // 3. pick two attacks and a length, then start
    await p.check('#lab-scenarios input[value="port_scan"]'); await p.check('#lab-scenarios input[value="web_attack"]');
    await p.check('#lab-lengths input[value="4"]');
    await agentRegister();                                       // keep the agent fresh right before the start
    await p.click('#lab-start');
    await p.waitForSelector('#lab-active:not([hidden])', { timeout: 15000 });
    log(true, 'starting a run opens the live run card');

    // 4. the agent claims it and reports progress, shown live
    let job = null;
    log(await waitFor(async () => { job = await agentClaim(); return !!job; }, 15000), 'the agent claims the waiting run');
    log(job && job.attacks.join(',') === 'port_scan,web_attack' && job.scenario_set[0] === 'benign' && job.length_min === 4,
        'the claimed run carries the chosen attacks (benign first) and length: ' + JSON.stringify({ a: job && job.attacks, l: job && job.length_min }));
    log((await agentReport(job, { event: { phase: 'attack', message: 'port scan runs' } })).status === 200, 'the agent reports a progress event');
    await p.waitForFunction(() => /port scan runs/.test((document.getElementById('lab-run-log') || {}).textContent || ''), null, { timeout: 15000 });
    await p.waitForFunction(() => /Running/.test(document.getElementById('lab-run-chip').textContent), null, { timeout: 10000 });
    log(await p.isVisible('#lab-stop'), 'the run shows its progress live, with an emergency Stop');

    // 5. the lab queue lists the in-flight run (slice 1)
    const pq = await ctx.newPage();
    await pq.goto(APP + '/app.html#/queue'); await pq.waitForSelector('#qu-lab-card', { timeout: 20000 });
    log(/Lab runs \(1\)/.test(await pq.textContent('#qu-lab-card')) && !!(await pq.$(`[data-lab="${job.job_id}"]`)), 'the Queue lists the running lab run');
    await pq.close();

    // 6. the agent uploads the four artifacts and reports done; the app opens the prepare step
    log((await agentReport(job, { uploading: true })).status === 200, 'the agent marks the run as uploading');
    await agentUpload(job);
    const done = await agentReport(job, { done: { artifacts: artifactsManifest(), lab_run_id: 'lab_20261208_120000' } });
    log(done.status === 200 && /^[0-9a-f]{32}$/.test(done.data.prep_job_id || ''), 'the run reports done and a preparation job is created: ' + done.data.prep_job_id);
    await p.waitForFunction(id => location.hash === '#/new/prep/' + id, done.data.prep_job_id, { timeout: 20000 });
    log(true, 'when the capture is ready the app opens the prepare step for the lab data (#/new/prep/...)');

    // 7. the finished run is listed under recent lab runs, with a link to its data
    await p.goto(APP + '/app.html#/new'); await p.waitForSelector('#wiz-lab:not([hidden])');
    await p.waitForFunction(() => /Your recent lab runs/.test((document.getElementById('lab-mine') || {}).textContent || ''), null, { timeout: 20000 });
    const mine = await p.textContent('#lab-mine');
    log(/see the data/.test(mine) && /Port scan/.test(mine), 'the finished run is listed under recent lab runs with a link to its data');

    log(!errors.length, 'no script errors on the lab panel (CSP blocks nothing it needs)' + (errors.length ? ': ' + errors.slice(0, 3).join(' | ') : ''));
  } catch (e) {
    log(false, 'walk-through crashed: ' + e.message);
    try { await p.screenshot({ path: path.join(OUT, 'lab-crash.png'), fullPage: true }); } catch (_) { /* ignore */ }
  } finally {
    await b.close();
  }
  fs.writeFileSync(path.join(OUT, 'lab_flow.txt'), out.join('\n') + '\n');
  const failed = out.filter(l => l.startsWith('FAIL')).length;
  console.log(`\n${out.length - failed} passed, ${failed} failed  (${OUT})`);
  process.exit(failed ? 1 : 0);
})();
