// The experiment walk-through (Playwright, mock backend):
//   python scripts/serve.py --provider mock --port 8766
//   node tests/e2e/experiment_flow.js [base_url] [out_dir]
// New benchmark -> open "Compare model sizes and number of agents" -> 1 model x 4-bit + 8-bit x
// 1, 4 and 10 agents = 6 runs -> the runs go one after another -> the session's "Size & agents"
// tab shows a chart per model, a heatmap, every run and what changed.
const path = require('path'), os = require('os'), fs = require('fs');
let chromium;
try { ({ chromium } = require('playwright')); } catch (e) {
  ({ chromium } = require(process.env.PLAYWRIGHT_PATH || '/opt/node22/lib/node_modules/playwright')); }
const BASE = process.argv[2] || 'http://127.0.0.1:8766';
const S = process.argv[3] || fs.mkdtempSync(path.join(os.tmpdir(), 'experiment-e2e-'));
fs.mkdirSync(S, { recursive: true });
const SAMPLE = path.resolve(__dirname, '..', '..', 'data', 'sample_csv', 'cicids2017_sample.csv');
const out = []; const log = (ok, msg) => out.push((ok ? 'PASS ' : 'FAIL ') + msg);

(async () => {
  const b = await chromium.launch(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {});
  const p = await (await b.newContext({ viewport: { width: 1280, height: 1000 } })).newPage();
  const errs = []; p.on('pageerror', e => errs.push(e.message));
  try {
    await p.goto(BASE + '/app.html#/new'); await p.waitForSelector('#svc-upload-form:not([hidden])');
    await p.setInputFiles('#svc-file', SAMPLE);
    await p.waitForFunction(() => /CICFlowMeter flows/.test(document.getElementById('svc-precheck').textContent), null, { timeout: 10000 });
    const pre = await p.textContent('#svc-precheck');
    log(/CICFlowMeter flows/.test(pre) && /labels/.test(pre) && /about \d+ flows/.test(pre), 'the file is checked before upload: ' + pre.trim());
    await p.fill('#svc-max-flows', '8');
    await p.evaluate(() => { localStorage.setItem('agentmeter.prepWhere', 'server'); });
    await p.click('#svc-upload-btn');
    await p.waitForFunction(() => /^#\/new\/models\?prep=/.test(location.hash), null, { timeout: 30000 });
    await p.waitForSelector('#svc-models input');
    await p.locator('#svc-models input').nth(0).check();
    await p.waitForFunction(() => /Ready/.test(document.querySelector('#wiz-data-chip').textContent), null, { timeout: 90000 });
    log(/Run benchmark/.test(await p.textContent('#svc-run')), 'a standard benchmark by default (4-bit, 4 agents)');
    log(await p.isVisible('#wiz-pick') && (await p.$$('#pick-cls input')).length >= 2, 'what to triage: the number of alerts and the attack classes, after seeing the data');
    await p.locator('#pick-cls input').first().uncheck();
    log(/of the ticked classes/.test(await p.textContent('#pick-line')), 'unticking a class narrows the alerts: ' + await p.textContent('#pick-line'));
    await p.locator('#pick-cls input').first().check();
    await p.click('#cmp-box summary');
    await p.check('#cmp-prec input[value="8bit"]');
    await p.check('#cmp-agents input[value="1"]'); await p.check('#cmp-agents input[value="10"]');
    const line = await p.textContent('#cmp-line');
    log(/^6 runs: 1 model × 2 sizes × 3 numbers of agents/.test(line), 'the runs are counted as they are ticked: ' + line);
    log(/Run 6 benchmarks/.test(await p.textContent('#svc-run')), 'Run says how many benchmarks');
    log(/10 agents/.test(await p.textContent('#cmp-pipes')) && /Justify/.test(await p.textContent('#cmp-pipes')), 'each number of agents lists its pipeline');
    await p.check('#cmp-prec input[value="16bit"]'); await p.check('#cmp-agents input[value="2"]'); await p.check('#cmp-agents input[value="6"]');
    log(await p.isDisabled('#svc-run') && /At most 12 runs/.test(await p.textContent('#cmp-line')), 'more than 12 runs cannot start (3 sizes x 5 = 15 ticked)');
    await p.uncheck('#cmp-prec input[value="16bit"]'); await p.uncheck('#cmp-agents input[value="2"]'); await p.uncheck('#cmp-agents input[value="6"]');
    await p.screenshot({ path: S + '/01-compare.png', fullPage: true });
    await p.click('#svc-run');
    await p.waitForFunction(() => /^#\/new\/run\//.test(location.hash), null, { timeout: 30000 });
    await p.waitForFunction(() => /Run \d of 6/.test(document.querySelector('#svc-job-phase').textContent), null, { timeout: 60000 });
    log(true, 'the watch page names the run: ' + await p.textContent('#svc-job-phase'));
    await p.waitForFunction(() => /^#\/session\/[^/]+$/.test(location.hash) || /^#\/session\/[^/]+\/overview$/.test(location.hash), null, { timeout: 300000 });
    log(true, 'after the last run the group opens on Overview');
    await p.evaluate(() => { location.hash = location.hash.replace(/\/overview$/, '') + '/variants'; });
    await p.waitForSelector('#xp-charts svg', { timeout: 60000 });
    log(await p.isVisible('#stab-variants'), 'the session shows the Size & agents tab');
    log(/6 of 6 runs finished/.test(await p.textContent('#xp-head')), 'every run finished: ' + (await p.textContent('#xp-head')).trim().slice(0, 60));
    log((await p.$$('#xp-charts svg polyline')).length === 2 && (await p.$$('#xp-charts svg circle')).length === 6, 'one line per model size, a point per run');
    log((await p.$$('#xp-cells tbody tr')).length === 6, 'the table lists every run');
    log(/matters more/.test(await p.textContent('#xp-effect-lede')) && (await p.$$('#xp-effect .ac-row')).length >= 4, 'what matters more, model size or number of agents: ' + await p.textContent('#xp-effect-lede'));
    log(/From 1 to 10 agents/.test(await p.textContent('#xp-changed')), 'what changed: ' + (await p.textContent('#xp-changed')).trim().slice(0, 120));
    await p.screenshot({ path: S + '/02-variants.png', fullPage: true });
    await p.click('[data-xp-measure="mean_tokens_per_flow"]');
    log(/Tokens per flow/.test(await p.textContent('#xp-charts h2')), 'the measure can be switched');
    await p.click('#xp-cells tbody tr:first-child a');
    await p.waitForSelector('#session-chips .chip');
    log(/6 setups/.test(await p.textContent('#session-chips')) && !/Run \d of/.test(await p.textContent('#session-chips')), 'the header names the group: 6 setups');
    // Overview: the group, from the selected runs (no "this run", no numbers of the opened run)
    await p.waitForSelector('#svc-group', { timeout: 30000 });
    const grp = await p.textContent('#svc-group');
    log(/The 6 runs/.test(grp) && (await p.$$('#svc-group-table tbody tr')).length === 6 && !/this run/.test(grp) &&
        /best setup for triage|No setup meets the triage gate/.test(await p.textContent('#svc-headline')) && /Fastest/.test(await p.textContent('#svc-group-findings')) &&
        (await p.isHidden('#svc-tiles')) && (await p.isHidden('#svc-scores')),
        'Overview: the group headline, findings and every run; the opened run\'s tiles and scores hidden: ' + (await p.textContent('#svc-headline')) + ' | ' + (await p.textContent('#svc-group-findings')).trim().slice(0, 120));
    // Best for triage: the triage gate first, then SAW efficiency (funnel, then the gate table)
    const gate = await p.textContent('#svc-gate');
    const head = await p.textContent('#svc-headline');
    log((await p.$$('#svc-gate .gate-stage')).length === 3 && (await p.$$('#svc-gate-table tbody tr')).length === 6 && await p.isVisible('#svc-gate-table tr.gate-top') &&
        /1\. Setups tested/.test(gate) && /2\. Meet the triage gate/.test(gate) && /3\. Most efficient that passes/.test(gate) &&
        /at most 15%/.test(gate) && /at least 95%/.test(gate) &&
        (/best setup for triage/.test(head) ? /Passes the triage gate/.test(gate) : /Closest: /.test(gate) && /alerts? away/.test(gate)) &&
        /Small sample \(8 flows\)/.test(gate) && /triage gate/.test(await p.textContent('#svc-group-findings li:first-child')) && !/;/.test(gate),
        'Overview: best for triage, gate first then efficiency: ' + head + ' | ' + (await p.textContent('#svc-gate-why')));
    await p.screenshot({ path: S + '/02b-gate.png', fullPage: true });
    const sid = (await p.evaluate(() => location.hash)).split('/')[2];
    await p.goto(BASE + '/app.html#/session/' + sid + '/agents');
    await p.waitForSelector('#agents-handoffs', { timeout: 30000 });
    log(/Nothing\. This run has one agent/.test(await p.textContent('#agents-handoffs')) && !(await p.$('#agents-remove')),
        'Agent Analysis (1 agent): nothing passed on, no removal card');
    await p.waitForSelector('#across-agents #across-agents-table', { timeout: 30000 });
    const acr = await p.$$eval('#across-agents-table tbody tr', trs => trs.map(t => t.cells[0].innerText));
    log(acr.length === 6 && (await p.$$('#across-agents .ac-row.me')).length === 0 && !acr.some(t => /this run/.test(t)) && (await p.$$('#across-agents .ac-stack i')).length === 2 * (1 + 4 + 10) &&
        /From 1 to 10 agents the time per flow grows/.test(await p.textContent('#across-agents')),
        'Agent Analysis: across the 6 runs, time per agent for each, no run marked: ' + acr.join(' | '));
    // the run bar: one chip per setup; hiding one takes its lane out of every card, and it comes back
    const chips = await p.$$('#run-bar [data-run-toggle^="s:"]');
    log(chips.length === 6 && /6 of 6 runs shown/.test(await p.textContent('#run-bar')), 'run bar: a chip for each of the 6 setups');
    await chips[0].click();
    await p.waitForFunction(() => /5 of 6 runs shown/.test(document.getElementById('run-bar').textContent));
    log((await p.$$('#across-agents .ac-row')).length === 5 && (await p.$$('#run-bar .rchip.off')).length === 1, 'run bar: hiding a setup removes its lane');
    log((await p.$$('#svc-group-table tbody tr')).length === 5 && (await p.$$('#agents-handoffs [data-pick-run]')).length === 5 &&
        /Fastest|fastest|Every run/.test(await p.textContent('#spanel-performance .takeaway .tk-h')) && !(await p.$('#spanel-performance .takeaway .tk-list')),
        'run bar: the Overview runs table, the pickers and the tab headlines follow it: ' + await p.textContent('#spanel-performance .takeaway .tk-h'));
    await (await p.$('#run-bar .rchip.off')).click();
    await p.waitForFunction(() => /6 of 6 runs shown/.test(document.getElementById('run-bar').textContent));
    log((await p.$$('#across-agents .ac-row')).length === 6, 'run bar: showing it again brings the lane back');
    // detail cards follow the runs too: hand-offs have a lane per run and a picker that redraws the diagram
    log((await p.$$('#agents-handoffs .ac-row')).length === 6 && (await p.$$('#agents-handoffs [data-pick-run]')).length === 6 && (await p.$$('#agents-composition [data-pick-run]')).length === 6,
        'Agent Analysis: hand-offs per run, and a run picker in the hand-off and prompt cards');
    const many = await p.$$eval('#agents-handoffs [data-pick-run]', bs => (bs.find(b => /10 agents/.test(b.textContent)) || {}).dataset);
    await p.click('#agents-handoffs [data-pick-run="' + many.pickRun + '"]');
    await p.waitForSelector('#agents-handoff-matrix');
    log(/Justify/.test(await p.textContent('#agents-handoffs')) && /What do agents pass to each other/.test(await p.textContent('#agents-handoffs h2')),
        'Agent Analysis: picking the 10-agent run redraws the hand-offs for it');
    await p.goto(BASE + '/app.html#/session/' + sid + '/cost');
    await p.waitForSelector('#gpu-timeline [data-pick-run]', { timeout: 30000 });
    log((await p.$$('#cost-runs-table tbody tr')).length === 6 && (await p.$$('#proj-table tbody tr')).length === 6 && (await p.$$('#gpu-timeline [data-pick-run]')).length === 6,
        'Cost & Energy: a row per run in the cost table and the volume projection, a run picker on the GPU timeline');
    // Performance and Agent Analysis detail cards: a run picker in each; the embedded views and the flows follow the pick
    await p.goto(BASE + '/app.html#/session/' + sid + '/performance/latency');
    await p.waitForSelector('#stats-depth [data-pick-run]', { timeout: 30000 });
    await p.waitForSelector('#embed-pick:not([hidden]) [data-pick-run]', { timeout: 30000 });
    log((await p.$$('#stats-trend [data-pick-run]')).length === 6, 'Performance › Latency: run pickers on the distribution, the trend and the embedded views');
    await p.goto(BASE + '/app.html#/session/' + sid + '/agents');
    await p.waitForSelector('#agents-model-0 [data-pick-run]', { timeout: 30000 });
    const tenA = await p.$$eval('#agents-model-0 [data-pick-run]', bs => (bs.find(b => /10 agents/.test(b.textContent)) || {}).dataset.pickRun);
    await p.click('#agents-model-0 [data-pick-run="' + tenA + '"]');
    await p.waitForFunction(() => document.querySelectorAll('#agents-model-0 .agents-table tbody tr').length === 10);
    log(/where does the time go/.test(await p.textContent('#agents-model-0 h2')) && !!(await p.$('#agents-timeline-card [data-pick-run]')) && !!(await p.$('#flows-card [data-pick-run]')),
        'Agent Analysis: the per-agent table redraws for the 10-agent run; pickers on the flow timeline and the flow explorer');
    const on = await p.$$eval('#spanel-agents .run-pick .rchip.on, #spanel-performance .run-pick .rchip.on, #spanel-reliability .run-pick .rchip.on', bs => bs.map(b => b.textContent.trim()));
    log(on.length >= 6 && on.every(t => /10 agents/.test(t)), 'one pick for the page: every detail card on every tab shows the 10-agent run (' + on.length + ' cards)');
    // Reliability and Recommendations follow the runs too
    await p.goto(BASE + '/app.html#/session/' + sid + '/reliability');
    await p.waitForSelector('#rel-triage [data-pick-run]', { timeout: 30000 });
    log(['rel-card', 'rel-consistency', 'rel-agreement', 'rel-failures'].every(async () => true) && (await p.$$('#rel-card [data-pick-run]')).length === 6 &&
        (await p.$$('#rel-consistency [data-pick-run]')).length === 6 && (await p.isHidden('#rel-confusion')), 'Reliability: run pickers on the detail cards; the small-sample cards stay hidden');
    await p.goto(BASE + '/app.html#/session/' + sid + '/recommendations/limits');
    await p.waitForSelector('#fit-table thead th:nth-child(7)', { timeout: 30000 });
    log((await p.$$('#fit-table thead th')).length === 7 && /fits/.test(await p.textContent('#fit-card')) && (await p.$$('#dh-form [data-pick-run]')).length === 6,
        'Recommendations: deployment fit with a column per run, a run picker on the limits check');
    await p.goto(BASE + '/app.html#/session/' + sid + '/recommendations/context');
    await p.waitForSelector('#svc-stage3 [data-pick-run]', { timeout: 30000 });
    log(true, 'Recommendations › Model context: a run picker');
    for (const t of ['performance', 'reliability']) {
      await p.goto(BASE + '/app.html#/session/' + sid + '/' + (t === 'performance' ? 'performance/comparison' : t));
      await p.waitForSelector('#across-' + t + ' .ac-row', { timeout: 30000 });
      log((await p.$$('#across-' + t + ' .ac-row')).length === 6, t + ': across the 6 runs');
    }
    await p.goto(BASE + '/app.html#/session/' + sid + '/agents');
    await p.waitForSelector('#agents-handoffs', { timeout: 30000 });
    // the 4-bit, 10-agent run: a hand-off matrix, ten named agents, advice from the 1-agent run
    await p.goto(BASE + '/app.html#/session/' + sid + '/variants');
    await p.waitForSelector('#xp-cells tbody tr', { timeout: 30000 });
    const id10 = await p.$$eval('#xp-cells tbody tr', trs => { const t = trs.find(r => r.cells[1].innerText === '4-bit' && r.cells[2].innerText === '10'); return t && t.querySelector('a').getAttribute('href').split('/')[2]; });
    await p.goto(BASE + '/app.html#/session/' + id10 + '/agents');
    await p.waitForSelector('#agents-handoff-matrix', { timeout: 30000 });
    const mx = await p.$$eval('#agents-handoff-matrix tbody tr', trs => trs.map(t => t.cells[0].innerText));
    log(mx.length === 10 && mx[0] === 'Perceive' && mx[9] === 'Act' && /re-reads the most/.test(await p.textContent('#agents-handoffs')),
        'Agent Analysis (10 agents): a matrix of who re-reads whom, agents by name: ' + mx.join(', '));
    await p.goto(BASE + '/app.html#/session/' + id10 + '/recommendations/limits');
    await p.waitForSelector('#rec-picks .pick', { timeout: 30000 });
    log(/Which setup should I use/.test(await p.textContent('#rec-main h2')) && /Speed/.test(await p.textContent('#rec-picks')),
        'Recommendations (10 agents): which setup to use, from the measured runs: ' + (await p.textContent('#rec-picks')).replace(/\s+/g, ' ').trim());
    await p.goto(BASE + '/app.html#/sessions');
    await p.waitForSelector('#sessions-table');
    log((await p.$$('#sessions-table .xp-chip')).length === 1 && /Size & agents: 6 runs/.test(await p.textContent('#sessions-table')),
        'the Sessions list shows the 6 runs as one experiment row');
    log(/^#\/session\/[^/]+$/.test(await p.$eval('#sessions-table .xp-chip', e => e.closest('tr').querySelector('a[data-open]').getAttribute('href'))),
        'the experiment row opens its Overview');
    // Leaderboard: standard setups by default, each labelled; the others behind Model size / Agents
    await p.evaluate(() => { try { localStorage.removeItem('agentmeter.lbf'); } catch (e) {} });
    await p.goto(BASE + '/app.html#/leaderboard?tab=setup');
    await p.waitForSelector('#lb-slist', { timeout: 30000 });
    const std = await p.$$eval('#lb-slist .sitem .chip', cs => cs.map(c => c.textContent));
    log(std.length >= 1 && std.every(t => t === '4-bit, 4 agents') && /at another model size or number of agents/.test(await p.textContent('#lb-hidden')),
        'Leaderboard: standard setups by default, labelled, the others counted: ' + JSON.stringify(std));
    await p.selectOption('#lb-size', '8bit');
    await p.selectOption('#lb-agents', '');
    await p.waitForFunction(() => [...document.querySelectorAll('#lb-slist .sitem .chip')].some(c => /^8-bit, (1|4|10) agents?$/.test(c.textContent)));
    const v8 = await p.$$eval('#lb-slist .sitem .chip', cs => cs.map(c => c.textContent));
    log(v8.length === 3 && v8.every(t => /^8-bit/.test(t)) && !/experiment/i.test(await p.textContent('#lb-slist')),
        'Leaderboard: 8-bit setups by their size and agents, no other label: ' + JSON.stringify(v8));
    await p.selectOption('#lb-size', '4bit'); await p.selectOption('#lb-agents', '4');
    // By setup › Size & agents: the group's 6 setups compared fairly, a model against itself
    await p.click('#lb-kind [data-lbkind="setups"]');
    await p.waitForSelector('#lb-sg-table tbody tr', { timeout: 30000 });
    const sg = await p.$$eval('#lb-sg-table tbody tr', trs => trs.map(t => t.cells[0].innerText.trim() + ' ' + t.cells[1].innerText.trim()));
    log(sg.length === 6 && /same \d+ alerts/.test(await p.textContent('#lb-sg-same')) && /fastest/.test(await p.textContent('#lb-sg-answer')) &&
        !(await p.$('#lb-size')) && /1 comparison/.test(await p.textContent('#lb-count')),
        'Leaderboard › Size & agents: one comparison, 6 setups ranked, what is the same, the answer: ' + sg.join(' | '));
    await p.click('#lb-sgm [data-sgm="tokens_per_flow"]');
    await p.waitForFunction(() => /Tokens/.test(document.querySelector('#lb-sg-table thead').textContent));
    log((await p.$$('#lb-sg-table tr.first')).length >= 1 && !/SAW/.test(await p.textContent('#lb-sgpanel')), 'Leaderboard › Size & agents: ranked by tokens, no SAW score');
    await p.click('#lb-kind [data-lbkind="models"]');
    await p.waitForSelector('#lb-slist', { timeout: 30000 });
    log(!!(await p.$('#lb-size')), 'Leaderboard › Models: the ranking and its size and agents filters are back');
    // Cost planner: plan from the group, one price for every setup
    await p.goto(BASE + '/app.html#/planner');
    await p.waitForSelector('#pl-from-field:not([hidden]) #pl-from option[value^="exp"]', { state: 'attached', timeout: 30000 });
    await p.selectOption('#pl-from', { index: 1 });
    await p.waitForSelector('#pl-price-field:not([hidden])');
    await p.fill('#pl-price', '1');
    await p.waitForFunction(() => document.querySelectorAll('#pl-table tbody tr').length === 6 && /\$1\.00/.test(document.getElementById('pl-group-lede').textContent));
    const pl = await p.$$eval('#pl-table tbody tr', trs => trs.map(t => t.cells[0].innerText.replace(/\s+/g, ' ').trim()));
    log(pl.length === 6 && !pl.every(t => /Cheapest/i.test(t)) && pl.some(t => /Fastest/i.test(t)) && /GPU/.test(await p.textContent('#pl-group-answer')) && /same \d+ alerts/.test(await p.textContent('#pl-group-lede')),
        'Cost planner › Plan from a Size & agents group: a row per setup at one price: ' + pl.join(' | '));
    await p.screenshot({ path: S + '/09-planner-group.png', fullPage: true });
    await p.selectOption('#pl-from', '');
    await p.waitForFunction(() => document.getElementById('pl-price-field').hidden);
    log(true, 'Cost planner: back to each model\'s standard run');
  } catch (e) {
    log(false, 'walk-through crashed: ' + e.message.split('\n')[0]);
  }
  log(errs.length === 0, 'no JS errors ' + errs.join(' | '));
  await b.close();
  console.log(out.join('\n'));
  process.exit(out.some(l => l.startsWith('FAIL')) ? 1 : 0);
})();
