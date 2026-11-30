// Phases 45/46 — a session's full analysis (Overview + Detailed) now lives in the app's
// Detailed-analysis tab (embedded /analysis?session=<id>&embed=1). Old "View full analysis"
// links (/?session=<id>) redirect there. CSV (2 models) and PCAP (1 model, accuracy hidden);
// the PDF has the stage-3 section and the "Rules fired" table.
//   python scripts/serve.py --port 8766        (mock demo mode, fresh results dir)
//   node tests/e2e/session_analysis.js [base_url] [out_dir]
const path = require('path'), os = require('os'), fs = require('fs'), cp = require('child_process');
let chromium;
try { ({ chromium } = require('playwright')); } catch (e) {
  ({ chromium } = require(process.env.PLAYWRIGHT_PATH || '/opt/node22/lib/node_modules/playwright')); }
const ORIGIN = process.argv[2] || 'http://127.0.0.1:8766';
const REPO = path.resolve(__dirname, '..', '..');
const S = process.argv[3] || fs.mkdtempSync(path.join(os.tmpdir(), 'session-e2e-'));
fs.mkdirSync(S, { recursive: true });
const out = []; const log = (ok, msg) => out.push((ok ? 'PASS ' : 'FAIL ') + msg);
const pdfText = f => cp.execFileSync(process.env.PYTHON || 'python', ['-c',
  'import sys,pypdf;print("\\n".join(p.extract_text() for p in pypdf.PdfReader(sys.argv[1]).pages))', f]).toString();

async function session(p, file, flows, idx, tau) {
  await p.goto(ORIGIN + '/app.html#/new'); await p.waitForSelector('#svc-upload-form:not([hidden])');
  await p.setInputFiles('#svc-file', file); await p.fill('#svc-max-flows', String(flows));
  await p.evaluate(() => { localStorage.setItem('agentmeter.prepWhere', 'server'); }); await p.click('#svc-upload-btn');   // forced to the GPU server (prep_flow.js covers the browser, cloudprep_flow.js the cloud)
  await p.waitForFunction(() => /^#\/new\/models\?prep=/.test(location.hash), null, { timeout: 30000 });
  await p.waitForSelector('#svc-models input');
  const boxes = await p.$$('#svc-models input');
  for (const i of idx) await boxes[i].check();
  if (tau) await p.fill('#svc-ids-tau', String(tau));   // the IDS gate is always on; a low threshold keeps benign alerts in the mix
  await p.click('#svc-run');
  await p.waitForFunction(() => /^#\/session\//.test(location.hash), null, { timeout: 180000 });
  await p.waitForSelector('#session-body:not([hidden])', { timeout: 30000 });
  return decodeURIComponent((await p.evaluate(() => location.hash)).split('/')[2]);
}
async function embedded(p, job, labelled, nModels, tag) {
  await p.goto(ORIGIN + '/?session=' + job);                        // an old "View full analysis" link
  await p.waitForFunction(j => location.pathname === '/app.html' && location.hash === '#/session/' + j + '/detailed', job, { timeout: 15000 });
  log(true, tag + ': old /?session= link redirects to the app\'s Detailed-analysis tab');
  if (nModels < 2) {                                                // one model: nothing to rank, the embed opens under Performance
    await p.waitForSelector('#rank-one');
    log(!(await p.$('#analysis-frame:visible')), tag + ': one model, so Model Ranking says there is nothing to rank (no embedded score tables)');
    await p.click('#stab-performance'); await p.click('#ssub-latency');
  }
  await p.waitForSelector('#analysis-frame');
  const fr = await (await p.$('#analysis-frame')).contentFrame();
  await fr.waitForSelector('#saw-body tr', { timeout: 20000, state: 'attached' });
  log((await fr.$$('#saw-body tr')).length === nModels, tag + ': embedded Overview ranks the session\'s ' + nModels + ' model(s)');
  log(/Session analysis \(non-validated\)/.test(await fr.textContent('#ov-title')), tag + ': labelled Session analysis (non-validated)');
  const cls = await fr.evaluate(() => [document.body.classList.contains('no-accuracy'), document.body.classList.contains('eff-view')]);
  log(cls[0] && cls[1] === labelled, tag + ': efficiency view — accuracy panels hidden' + (labelled ? ', no "not measured" notes (labelled)' : ''));
  const accCol = await fr.evaluate(() => { const th = document.querySelector('#saw th:nth-child(3)'); return th ? getComputedStyle(th).display : 'none'; });
  log(accCol === 'none', tag + ': the embedded SAW table has no accuracy column');
  if (labelled) {
    const miss = await fr.$$eval('.acc-missing', els => els.filter(e => e.offsetParent !== null).length);
    log(miss === 0, tag + ': nothing reads "accuracy not measured" on labelled data');
  }
  if (!labelled) {
    const miss = await fr.$$eval('.acc-missing', (els, all) => els.filter(e => all || e.offsetParent !== null).map(e => e.textContent).join(' '), nModels < 2);   // one model: the score part is not on screen
    log(/not measured for unlabelled input/i.test(miss), tag + ': "accuracy not measured for unlabelled input"');
  }
  if (nModels < 2) {                                                // one model: no model-against-model test is embedded
    await p.click('#stab-performance'); await p.click('#ssub-statistics'); await p.waitForTimeout(400);
    log(!(await fr.$$eval('[data-part="stats"].part-on', xs => xs.some(x => x.offsetParent))), tag + ': Performance › Statistics has no model-against-model test for one model');
    await p.screenshot({ path: S + '/' + tag + '-detailed.png', fullPage: true });
    return;
  }
  await p.click('#stab-performance'); await p.click('#ssub-statistics');
  await fr.waitForFunction(() => [...document.querySelectorAll('[data-part="stats"].part-on')].some(x => x.offsetParent), null, { timeout: 10000 });
  log((await p.$$('#analysis-frame')).length === 1, tag + ': Performance › Statistics shows the embedded statistics (same page, no reload)');
  await p.screenshot({ path: S + '/' + tag + '-detailed.png', fullPage: true });
}

(async () => {
  const b = await chromium.launch(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {});
  const p = await (await b.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true })).newPage();
  const errs = []; p.on('pageerror', e => errs.push(e.message));
  p.on('console', m => { if (m.type() === 'error' && !/fonts|ERR_|Failed to load resource/.test(m.text())) errs.push(m.text()); });

  const csvJob = await session(p, REPO + '/data/sample_csv/cicids2017_sample.csv', 10, [0, 3], 0.05);
  // Output Reliability: accuracy ranges + model-vs-model test, confusion matrices, the realistic SOC
  // projection (its slider recomputes in the browser) and verdict agreement (2026-11-10)
  await p.goto(ORIGIN + '/app.html#/session/' + csvJob + '/reliability'); await p.waitForSelector('#spanel-reliability:not([hidden]) #rel-small', { timeout: 20000 });
  // fewer than 20 flows: the cards that need more are hidden behind one card that says why
  log(await p.isHidden('#rel-accuracy-stats') && await p.isHidden('#rel-confusion') && await p.isHidden('#rel-soc') && /4 cards are hidden/.test(await p.textContent('#rel-small')) && await p.isHidden('#rel-workload') &&
      !/mix up/.test(await p.textContent('#spanel-reliability .report-toc')) && !!(await p.$('#triage-gate-small')) && !/Triage gate/.test(await p.textContent('#triage-table thead')),
      'reliability (few flows): ranges, confusion and SOC projection hidden with the reason, no triage gate verdict: ' + await p.textContent('#rel-small'));
  await p.click('#rel-small [data-show-small]');
  await p.waitForSelector('#rel-accuracy-stats:not([hidden])');
  log(!(await p.$('#rel-small')) && await p.isVisible('#rel-soc'), 'reliability: Show anyway shows them');
  log((await p.$$('#acc-ci-table tbody tr')).length === 2 && (await p.$$('#acc-pairs-table tbody tr')).length === 1 && !!(await p.$('#acc-ci-table .ci-dot')),
      'reliability: accuracy with a 95% range per model, and one model-vs-model test');
  log((await p.$$('#rel-confusion .cm-model')).length === 2 && (await p.$$('#rel-confusion .cm-diag')).length > 0, 'reliability: a confusion matrix per model');
  const q99 = await p.textContent('#soc-table tbody tr td:nth-child(6)');           // missed attacks: the mock answers Benign
  await p.$eval('#soc-share', e => { e.value = '0.5'; e.dispatchEvent(new Event('input', { bubbles: true })); });
  const q50 = await p.textContent('#soc-table tbody tr td:nth-child(6)');
  log(/50\.0%/.test(await p.textContent('#soc-share-v')) && q50 !== q99, 'reliability: the SOC projection recomputes for another benign share (' + q99 + ' -> ' + q50 + ')');
  log(!!(await p.$('#rel-agreement #agree-bars .hbar')), 'reliability: verdict agreement per model');
  await p.screenshot({ path: S + '/reliability.png', fullPage: true });
  await p.goto(ORIGIN + '/app.html#/session/' + csvJob); await p.waitForSelector('#session-body:not([hidden])');
  await p.click('#stab-recommendations'); await p.click('#ssub-context'); await p.waitForSelector('#svc-stage3');
  log(await p.isVisible('#svc-stage3') && /Measured verdict/.test(await p.textContent('#svc-stage3')), 'Recommendations › Model context: stage 3, measured verdict first');
  const [pdf] = await Promise.all([p.waitForEvent('download'), p.click('#svc-dl-pdf')]);
  await pdf.saveAs(S + '/csv-report.pdf');
  const txt = pdfText(S + '/csv-report.pdf');
  log(/What is known about these models\?/.test(txt) && /Which model should I deploy\?/.test(txt), 'PDF has the model context section after the deploy advice');
  log(/gated_access/.test(txt) && /custom_licence/.test(txt), 'PDF names the context rules by id');
  log(/never changes a score/.test(txt.replace(/\s+/g, ' ')), 'PDF states metadata never changes a score');
  const pcapJob = await session(p, REPO + '/data/sample_pcaps/sample_small.pcap', 8, [2]);

  await embedded(p, csvJob, true, 2, 'csv');
  await embedded(p, pcapJob, false, 1, 'pcap');

  await p.goto(ORIGIN + '/app.html#/session/job_20990101_000000_abcdef');
  await p.waitForSelector('#session-watch .notice.error', { timeout: 15000 });
  log(/no such job/i.test(await p.textContent('#session-watch')), 'unknown session id: a clear error');
  log(errs.length === 0, 'no JS errors ' + errs.join(' | '));
  console.log(out.join('\n')); await b.close();
  if (out.some(l => l.startsWith('FAIL'))) process.exit(1);
})().catch(e => { console.log(out.join('\n')); console.log('CRASH', e.message); process.exit(1); });
