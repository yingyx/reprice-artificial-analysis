'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  DEFAULT_PR_TITLE, sanitizePrTitle, extractPrTitle, nativeGeometry,
  verify, buildAfterRetryReport
} = require('../scripts/check-aa-ui-repair');

// Conventional Commit title sanitization & extraction
assert.equal(sanitizePrTitle('fix(aa-ui): restore Harvey LAB-AA chart repricing'), 'fix(aa-ui): restore Harvey LAB-AA chart repricing');
assert.equal(sanitizePrTitle('`feat(extract)!: support GPQA Diamond cost scatter.`'), 'feat(extract)!: support GPQA Diamond cost scatter');
assert.equal(sanitizePrTitle('Update chart extraction'), null, 'non-conventional title rejected');
assert.equal(sanitizePrTitle('fix: ' + 'a'.repeat(80)), null, 'overlong title rejected');
assert.equal(sanitizePrTitle('fix: line1\nline2'), null, 'multiline title rejected');

const jsonlLog = [
  JSON.stringify({ type: 'step_start' }),
  JSON.stringify({ type: 'text', part: { text: 'Inspecting target.json...' } }),
  JSON.stringify({ type: 'text', part: { text: 'Applied fix to extract.js.\nPR_TITLE: fix(aa-ui): support Harvey LAB-AA cost scatter' } })
].join('\n');
assert.equal(extractPrTitle(jsonlLog), 'fix(aa-ui): support Harvey LAB-AA cost scatter');

const plainLog = 'Done!\n- **PR_TITLE**: `feat(aa-ui): add GPQA Diamond chart repricing`\n';
assert.equal(extractPrTitle(plainLog), 'feat(aa-ui): add GPQA Diamond chart repricing');

const jsonMessageLog = JSON.stringify({
  type: 'text',
  part: { text: '```json\n{"title": "fix: handle nested benchmark score rows"}\n```' }
});
assert.equal(extractPrTitle(jsonMessageLog), 'fix: handle nested benchmark score rows');

const invalidLog = JSON.stringify({
  type: 'text',
  part: { text: 'PR_TITLE: Fixed the chart!' }
});
assert.equal(extractPrTitle(invalidLog), DEFAULT_PR_TITLE);
assert.equal(extractPrTitle(''), DEFAULT_PR_TITLE);

// nativeGeometry handles an edge tick nudged inward by Recharts (e.g. $200 clipped at border)
function makeSvg(xTicks, yTicks, points) {
  const ticks = [
    ...xTicks.map(([label, x]) => `<text orientation="bottom" x="${x}" y="341" class="recharts-cartesian-axis-tick-value"><tspan>${label}</tspan></text>`),
    ...yTicks.map(([label, y]) => `<text orientation="left" x="55" y="${y}" class="recharts-cartesian-axis-tick-value"><tspan>${label}</tspan></text>`)
  ].join('');
  const dots = points.map(([id, cx, cy]) => `<circle cx="${cx}" cy="${cy}" data-chart-item-id="${id}"></circle>`).join('');
  return `<svg>${ticks}${dots}</svg>`;
}

const logX = value => 311.77339266875106 + Math.log(value) * (351.633100241551 / Math.log(10));
const linY = value => 331 - value * 13.04;
const nudgedHtml = makeSvg(
  [['$0.2', logX(0.2)], ['$1', logX(1)], ['$10', logX(10)], ['$100', logX(100)], ['$200', logX(200) - 6.6]],
  [['0%', linY(0)], ['10%', linY(10)], ['20%', linY(20)], ['25%', linY(25)]],
  [['m1', logX(1), linY(10)], ['m2', logX(10), linY(15)], ['m3', logX(50), linY(20)]]
);
const geom = nativeGeometry(nudgedHtml, ['Cost per Task (USD, Log Scale)', 'Score']);
assert(geom, 'should recover log axis when only the outer edge tick is nudged inward');
assert(Math.abs(geom.costPixel(10) - logX(10)) < 0.01);

const brokenHtml = makeSvg(
  [['$1', 100], ['$10', 220], ['$100', 500], ['$1000', 600]],
  [['0%', 300], ['50%', 200], ['100%', 100]],
  [['m1', 100, 300], ['m2', 220, 200], ['m3', 500, 100]]
);
assert.equal(nativeGeometry(brokenHtml, ['Cost per Task (USD, Log Scale)', 'Score']), null, 'nonlinear interior ticks still rejected');

// After-full targeted retry handles flaky charts without masking genuine regressions
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-ui-repair-test-'));
try {
  const write = (rel, data) => {
    const file = path.join(tmpRoot, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data, null, 2));
    return file;
  };
  const intelId = '/evaluations/artificial-analysis-intelligence-index | Intelligence Index vs. Cost per Task | 1';
  const harveyId = '/evaluations/harvey-lab-aa | Score vs. Cost per Task | 1';
  const cyberId = '/evaluations/cwe-bench-aa | Score vs. Cost per Task | 1';
  const makeChart = (chart, status, stage, extra = {}) => ({
    chart, status, stage, anchor: chart.split(' | ')[0].slice(1), title: 'T', axes: ['Cost per Task (USD)', 'Score'], ...extra
  });
  write('before/confirmed.json', [harveyId, cyberId]);
  write('before/initial/report.json', {
    status: 'regression', discovery: {}, pages: [
      { route: '/evaluations/artificial-analysis-intelligence-index', issues: [] },
      { route: '/evaluations/harvey-lab-aa', issues: [] },
      { route: '/evaluations/cwe-bench-aa', issues: [] }
    ],
    charts: [
      makeChart(intelId, 'regression', 'repricing'),
      makeChart(harveyId, 'regression', 'mount'),
      makeChart(cyberId, 'regression', 'repricing')
    ]
  });
  write('before/retry/report.json', {
    status: 'regression', discovery: {}, pages: [
      { route: '/evaluations/artificial-analysis-intelligence-index', issues: [] },
      { route: '/evaluations/harvey-lab-aa', issues: [] },
      { route: '/evaluations/cwe-bench-aa', issues: [] }
    ],
    charts: [
      makeChart(intelId, 'pass', 'complete'),
      makeChart(harveyId, 'regression', 'mount'),
      makeChart(cyberId, 'regression', 'repricing')
    ]
  });
  const targetFile = write('before/target.json', {
    target: 1,
    occurrences: 1,
    evidence: [{ chart: harveyId }]
  });
  write('after-full/report.json', {
    status: 'regression', discovery: {}, pages: [
      { route: '/evaluations/artificial-analysis-intelligence-index', issues: [] },
      { route: '/evaluations/harvey-lab-aa', issues: [] },
      { route: '/evaluations/cwe-bench-aa', issues: [] }
    ],
    charts: [
      makeChart(intelId, 'regression', 'repricing'),
      makeChart(harveyId, 'pass', 'complete', { verifiedCoordinates: true }),
      makeChart(cyberId, 'regression', 'repricing')
    ]
  });
  assert.throws(() => verify(path.join(tmpRoot, 'before'), path.join(tmpRoot, 'after-full'), targetFile),
    /previously passing chart failed/);
  const retryScope = buildAfterRetryReport(path.join(tmpRoot, 'before'), path.join(tmpRoot, 'after-full'), targetFile);
  assert.deepEqual(retryScope, { pages: [], charts: [{ chart: intelId, status: 'regression' }] },
    'retry scope only includes the newly failing chart, not pre-existing regressions');
  write('after-full-retry-pass/report.json', {
    status: 'pass', discovery: {},
    scope: ['/evaluations/artificial-analysis-intelligence-index'],
    pages: [{ route: '/evaluations/artificial-analysis-intelligence-index', issues: [] }],
    charts: [makeChart(intelId, 'pass', 'complete')]
  });
  const passed = verify(
    path.join(tmpRoot, 'before'),
    path.join(tmpRoot, 'after-full'),
    targetFile,
    path.join(tmpRoot, 'after-full-retry-pass')
  );
  assert.deepEqual(passed, { fixed: 1, remaining: 1 });
  write('after-full-retry-fail/report.json', {
    status: 'regression', discovery: {},
    scope: ['/evaluations/artificial-analysis-intelligence-index'],
    pages: [{ route: '/evaluations/artificial-analysis-intelligence-index', issues: [] }],
    charts: [makeChart(intelId, 'regression', 'repricing')]
  });
  assert.throws(() => verify(
    path.join(tmpRoot, 'before'),
    path.join(tmpRoot, 'after-full'),
    targetFile,
    path.join(tmpRoot, 'after-full-retry-fail')
  ), /previously passing chart failed/);
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

console.log('AA UI repair tests passed');
