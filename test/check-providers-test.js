'use strict';

const assert = require('node:assert/strict');
const { prepare, buildAgentTask } = require('../scripts/check-providers');
const { modelDial, monthlyCredits, googleCoverage, googleRates } = require('../scripts/provider-evidence');
const { estimateSource } = require('../scripts/source-estimates');

const url = 'https://modeldial.com/en/subscriptions';
const providers = ['Pro', 'Max', 'Ultra'].map((tier, i) => ({
  sourceId: ['pro', 'max', 'new-tier'][i], group: 'claude', table: 'Claude', tier, pages: [{ url }]
}));
const table = (rows, attrs = '') => '<div ' + attrs + '><table>' + rows.map(
  row => '<tr>' + row.map(cell => '<td>' + cell + '</td>').join('') + '</tr>'
).join('') + '</table></div>';
const quota = dollars => '≈1.0×100M tokens/mo API equiv. ≈ $' + dollars;
const fixtures = (first = 30, second = 50) => table([
  ['Weekly allowance', 'Pro $20 / mo', 'Max Recommended $100 / mo', 'Ultra $200 / mo'],
  ['Model A', quota(first), quota(150), quota(300)],
  ['Model B', quota(second), quota(250), quota(500)]
], 'aria-label="Claude allowances, monthly"');

async function test() {
  const base = { sources: [{ id: 'pro' }, { id: 'max' }] };
  let fetched = 0;
  const initial = await prepare({ providers, sources: base, fetchText: async request => {
    assert.equal(request, url);
    fetched++;
    return fixtures();
  } });
  assert.equal(fetched, 1, 'tiers sharing a page fetch it once');
  assert.equal(modelDial(fixtures(), providers[0]).models.modela.period, 'month', 'cell unit wins over heading');
  assert.deepEqual(initial.records[0].evidence.calculations.modela, { monthlyUsd: 30, multiplier: 0.666667 });
  const older = fixtures().replace('Weekly allowance', 'Weekly usage 100M tokens · USD').replace(quota(30), '≈ 1.46 Per $1 ≈ 32M tokens');
  assert.equal(modelDial(older, providers[0]).models.modela.millionTokens, 146);
  const checkpoints = Object.fromEntries(initial.records.map(record => [record.id, record]));
  const next = await prepare({ providers, sources: base, checkpoints, fetchText: async () => fixtures(50, 30) });
  assert.deepEqual(next.records.filter(record => record.needsAgent).map(record => record.id), ['pro', 'new-tier']);

  const openCode = table([
    ['Model', 'Input', 'Monthly limit'],
    ['Example (≤ 100K tokens)', '$1', '$60'],
    ['Example (> 100K tokens)', '$2', '$60']
  ], 'data-plan-panel="go"');
  assert.equal(Object.keys(monthlyCredits(openCode, { group: 'opencode', tier: 'go' }).models).length, 2);
  const consoleTable = table([
    ['Model', 'Relative request allowances', 'Est. requests / 5 hr', 'Monthly limit'],
    ['Example', '', '50 250 Go: 50; Go Plus: 250', '$15 $45 Go: $15; Go Plus: $45'],
    ['', '100 1000', '']
  ]);
  const plus = monthlyCredits('', { group: 'opencode', tier: 'go-plus' }, consoleTable);
  assert.deepEqual(plus.models.example, { model: 'Example', period: 'month', usd: 45, requestsPerFiveHours: 250 });

  const rates = googleRates(table([
    ['Model', 'Type', 'Region', 'Price', 'Cache read'],
    ['Gemini 4 Hydrogen', 'Input', 'Global', '$1.50', '$0.075'],
    ['Gemini 4 Carbon * through November 30, 2026', 'Input', 'Global', '$2', '$0.10'],
    ['Gemini 4 Carbon (Starting December 1, 2026), Gemini 4 Carbon Cyber Permissive', 'Input', 'Global', '$4', '$0.20']
  ]));
  assert.deepEqual(rates.gemini4carbon, [
    { usd: 0.10, endsAt: '2026-11-30' }, { usd: 0.20, startsAt: '2026-12-01' }
  ]);
  const codex = { id: 'codex-plus', monthlyFee: 20, nameIncludes: [] };
  const proxy = estimateSource(codex, {
    fee: 20, models: { gpt61sol: { period: 'month', usd: 202.8 } }
  }, {
    anchorMessages: [15, 160], targetMessages: [350, 3000],
    anchorRates: [2, 0.1, 10], targetRates: [0.1, 0.01, 0.5]
  }).profile.nameIncludes[0];
  assert.equal(proxy.estimateKind, 'proxy');
  assert.equal(proxy.estimateInputs.capacityRatio, 18.75);
  assert.equal(proxy.rule.value, 0.105194);
  const direct = estimateSource(codex, {
    fee: 20, models: { gpt6luna: { period: 'month', usd: 40 } }
  }, null).profile.nameIncludes.find(entry => entry.match === 'gpt-6 luna');
  assert.equal(direct.rule.value, 0.5);
  assert.equal(direct.estimateKind, 'published');
  const google = { id: 'google-ai-pro', monthlyFee: 19.99, nameIncludes: [] };
  const googleEstimate = estimateSource(google, { fee: 19.99, models: {
    gemini4hydrogen: { period: 'month', millionTokens: 1668 },
    gemini4carbon: { period: 'month', availability: 'No sample' }
  } }, {
    coverage: { gemini4hydrogen: { pro: true }, gemini4carbon: { pro: true } }, rates
  });
  assert.equal(googleEstimate.complete, false);
  assert.equal(googleEstimate.profile.nameIncludes[0].rule.value, 0.159792);
  assert.equal(googleEstimate.profile.nameIncludes.length, 1);

  const kimi = {
    id: 'kimi-plus', monthlyFee: 14.746846, manualRatio: 0.2, defaultRule: { type: 'multiplier', value: 0.2 },
    nameIncludes: [
      { match: 'kimi k3.1 pro highspeed', rule: { type: 'exclude' } },
      { match: 'kimi k3.1 pro', rule: { type: 'multiplier', value: 0.2 } }
    ]
  };
  const kimiProvider = { sourceId: kimi.id, group: 'kimi', table: 'Kimi', tier: 'Plus', poolPeriod: 'month', pages: [{ url }] };
  const kimiRows = [['Weekly allowance', 'Plus $14.75 / mo'], ['K3.1 Pro', quota(74.5)]];
  const kimiPlan = rows => prepare({ providers: [kimiProvider], sources: { sources: [kimi] },
    fetchText: async () => table(rows, 'aria-label="Kimi allowances, weekly"') });
  const [quoted] = (await kimiPlan(kimiRows)).records;
  assert.equal(quoted.needsAgent, false);
  assert.equal(quoted.verified, true);
  assert.equal(quoted.profile.manualRatio, 0.197944);
  assert.deepEqual(quoted.profile.nameIncludes[0], kimi.nameIncludes[0]);
  const [unmapped] = (await kimiPlan([...kimiRows, ['New model', quota(50)]])).records;
  assert.equal(unmapped.needsAgent, true);

  const openCodeProvider = {
    sourceId: 'opencode-go-example', group: 'opencode', tier: 'go', label: 'OpenCode Go',
    pages: [
      { url: 'https://opencode.ai/go', expect: 'Go table' },
      { url: 'https://opencode.ai/docs/go', expect: 'Go docs' }
    ]
  };
  const openCodeDocsHtml = table([['Plan', 'Price'], ['Go', '$10/month']]) +
    '<p>Gemini 4 Argon: The 50% discount applies through November 30, 2026.</p>' +
    '<p>DeepSeek: ZDR agreement is renewed monthly. The current agreement is valid through December 31, 2026.</p>';
  const openCodeConsoleHtml = '<p>$10 per month $40 per month</p>' + table([
    ['Model', 'Relative request allowances', 'Est. requests / 5 hr', 'Monthly limit'],
    ['Hy4 flash New', '', 'Go: 1000; Go Plus: 2000', 'Go: $100; Go Plus: $200'],
    ['GLM-5.4 New', '', 'Go: 200; Go Plus: 800', 'Go: $15; Go Plus: $60'],
    ['Gemini 4 Argon', '', 'Go: 142; Go Plus: 566', 'Go: $15; Go Plus: $60'],
    ['Beam Contributor Free', '', 'Go: ∞; Go Plus: ∞', 'Go: ∞; Go Plus: ∞']
  ]);
  const openCodeProfile = {
    id: 'opencode-go-example', name: 'OpenCode Go', kind: 'subscription', monthlyFee: 10,
    manualRatio: 0.666667, defaultRule: { type: 'multiplier', value: 0.666667 }, rules: {},
    nameIncludes: [
      { match: 'hy4 flash', rule: { type: 'multiplier', value: 0.1 } },
      { match: 'gemini 4 argon', rule: { type: 'multiplier', value: 0.333 } }
    ]
  };
  const [ocRecord] = (await prepare({
    providers: [openCodeProvider],
    sources: { sources: [openCodeProfile] },
    fetchText: async req => req.endsWith('/docs/go') ? openCodeDocsHtml : openCodeConsoleHtml
  })).records;
  const ocTask = buildAgentTask(ocRecord);
  assert.equal(ocTask.profile.nameIncludes, undefined, 'unchanged nameIncludes omitted from agent task');
  assert.equal(ocTask.profile.existingNameIncludesCount, 2);
  assert.equal(ocTask.evidence.unchangedCount, 1);
  assert.deepEqual(ocTask.evidence.changes.map(c => [c.action, c.model]), [
    ['add', 'GLM-5.4 New'],
    ['update', 'Gemini 4 Argon'],
    ['info', 'Beam Contributor Free']
  ]);
  assert.equal(ocTask.evidence.changes[1].matchedPattern, 'gemini 4 argon');
  assert.equal(ocTask.evidence.changes[1].currentMultiplier, 0.333);
  assert.deepEqual(ocTask.evidence.relatedPatterns.map(p => p.match), ['gemini 4 argon']);
  assert.equal(ocTask.evidence.additional.length, 1, 'ignores $10/mo noise and ZDR date');
  assert.equal(ocTask.evidence.additional[0].signals.length, 1);
  assert.match(ocTask.evidence.additional[0].signals[0], /50% discount applies through November 30, 2026/);

  const googleProvider = {
    sourceId: 'google-ai-pro', group: 'google', table: 'Google', tier: 'AI Pro', label: 'Google AI Pro',
    pages: [{ url }]
  };
  const googleProfile = {
    id: 'google-ai-pro', name: 'Google AI Pro', kind: 'subscription', monthlyFee: 19.99,
    manualRatio: 0.307538, defaultRule: { type: 'multiplier', value: 0.307538 }, rules: {},
    nameIncludes: [
      { match: 'gemini 4 hydrogen', rule: { type: 'multiplier', value: 0.159792 }, estimateKind: 'proxy' },
      { match: 'gemini 4 neon', rule: { type: 'multiplier', value: 0.04388 } }
    ]
  };
  const googleHtml = table([
    ['Monthly allowance', 'AI Pro $19.99 / mo'],
    ['Gemini 4 Hydrogen', quota(455.56)],
    ['Gemini 4 Carbon', quota(151.67)],
    ['Gemini 4 Neon', quota(455.56)],
    ['Sonnet 5.5', '≈ 0.61 Per $1 ≈ 61M tokens']
  ], 'aria-label="Google allowances, monthly"');
  const [googleRecord] = (await prepare({
    providers: [googleProvider],
    sources: { sources: [googleProfile] },
    fetchText: async req => req === url ? googleHtml : ''
  })).records;
  const googleTask = buildAgentTask(googleRecord);
  assert.equal(googleTask.evidence.unchangedCount, 1);
  assert.deepEqual(googleTask.evidence.changes.map(c => [c.action, c.model, !!c.managedByEstimator]), [
    ['info', 'Gemini 4 Hydrogen', true],
    ['info', 'Gemini 4 Carbon', true],
    ['info', 'Sonnet 5.5', false]
  ]);
  assert.equal(googleTask.evidence.relatedPatterns, undefined, 'managed-only changes do not pull unrelated patterns');

  // ModelDial "Chart default" badge stripping & brand-prefix matching
  const badgeHtml = table([
    ['Monthly allowance', 'Pro $20 / mo'],
    ['Opus 5.6 Chart default', quota(838.2)],
    ['Sonnet 5.5', quota(1241)]
  ], 'aria-label="Claude allowances, monthly"');
  const claudeParsed = modelDial(badgeHtml, { table: 'Claude', tier: 'Pro' });
  assert.equal(claudeParsed.models.opus56.model, 'Opus 5.6', 'Chart default suffix stripped from model label and key');
  const claudeProvider = { sourceId: 'claude-pro', group: 'claude', table: 'Claude', tier: 'Pro', label: 'Claude Pro', pages: [{ url }] };
  const claudeProfile = {
    id: 'claude-pro', name: 'Claude Pro', kind: 'subscription', monthlyFee: 20,
    manualRatio: 0.02386, defaultRule: { type: 'multiplier', value: 0.02386 }, rules: {},
    nameIncludes: [
      { match: 'claude opus 5.6', rule: { type: 'multiplier', value: 0.02386 } },
      { match: 'claude sonnet 5.5', rule: { type: 'multiplier', value: 0.016116 } }
    ]
  };
  const [claudeRecord] = (await prepare({
    providers: [claudeProvider],
    sources: { sources: [claudeProfile] },
    fetchText: async () => badgeHtml
  })).records;
  const claudeTask = buildAgentTask(claudeRecord);
  assert.equal(claudeTask.evidence.unchangedCount, 2, 'short-name Claude rows match existing claude-prefixed rules');
  assert.deepEqual(claudeTask.evidence.changes, []);

  // googleCoverage handles unversioned Gemini Hydrogen/Carbon names & googleEstimate accepts direct USD even without coverage
  const unversionedCoverageHtml = table([
    ['Model', 'Free & Google AI Plus', 'Google AI Pro', 'Google AI Ultra', 'Enterprise'],
    ['Gemini Carbon', '❌', '✅ †', '✅', '✅'],
    ['Gemini Hydrogen', '✅', '✅', '✅', '✅']
  ]);
  assert.deepEqual(googleCoverage(unversionedCoverageHtml), {
    gemini4hydrogen: { pro: true, ultra: true },
    gemini4carbon: { pro: true, ultra: true }
  });
  const directWithoutCoverage = estimateSource(google, {
    fee: 19.99,
    models: {
      gemini4hydrogen: { period: 'month', usd: 455.56 },
      gemini4carbon: { period: 'month', usd: 151.67 }
    }
  }, { coverage: null, rates });
  assert.equal(directWithoutCoverage.complete, true, 'direct ModelDial USD completes even if coverage table is unavailable');
  assert.equal(directWithoutCoverage.profile.nameIncludes.length, 2);

  console.log('provider evidence tests passed');
}

test().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
