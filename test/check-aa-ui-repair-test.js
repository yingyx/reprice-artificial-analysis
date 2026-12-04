'use strict';

const assert = require('node:assert/strict');
const {
  DEFAULT_PR_TITLE, sanitizePrTitle, extractPrTitle, nativeGeometry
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

console.log('AA UI repair tests passed');
