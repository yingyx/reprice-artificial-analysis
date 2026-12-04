'use strict';

const assert = require('node:assert/strict');
const { profileHash } = require('../scripts/check-providers');
const { planUpdates, formatPullRequestBody } = require('../scripts/plan-source-updates');

const source = id => ({
  id, name: id, kind: 'subscription', monthlyFee: 10,
  manualRatio: 0.1, defaultRule: { type: 'multiplier', value: 0.1 },
  rules: {}, nameIncludes: [], asOf: '2020-01-01', notes: 'Previously verified.'
});
const base = { sources: ['alpha', 'beta'].map(source) };
const plan = {
  now: '2026-11-28T23:58:00.000Z',
  records: base.sources.map(profile => ({
    id: profile.id, profile, needsAgent: true, agentFingerprint: 'evidence-' + profile.id,
    estimateComplete: true, evidence: { errors: [] }
  }))
};
const update = profile => ({ status: 'update', source: { ...profile, notes: 'Verified new evidence.', manualRatio: 0.2 } });

const empty = planUpdates(base, plan, {}, () => null);
assert.equal(empty.publish, false);
assert.deepEqual(empty.summary.map(row => row.status), ['failed', 'failed']);
assert.equal(empty.checkpoints.alpha.agentFingerprint, undefined);

const confirmed = planUpdates(base, plan, {}, () => ({ status: 'unchanged' }));
assert.equal(confirmed.publish, false);
assert.deepEqual(confirmed.doc, base);
assert.equal(confirmed.checkpoints.alpha.agentFingerprint, 'evidence-alpha');

const unresolved = planUpdates(base, plan, {}, () => ({ status: 'incomplete', detail: 'No usage sample' }));
assert.equal(unresolved.publish, false);
assert.equal(unresolved.summary[0].status, 'incomplete');
assert.equal(unresolved.summary[0].detail, 'No usage sample');
assert.equal(unresolved.checkpoints.alpha.agentFingerprint, undefined);

const partial = planUpdates(base, plan, {}, id => {
  if (id === 'beta') throw new SyntaxError('Interrupted result write');
  return { status: 'update', patch: { notes: 'Verified new evidence.', manualRatio: 0.2 } };
});
assert.equal(partial.publish, true);
assert.deepEqual(partial.summary.map(row => row.status), ['pending review', 'failed']);
assert.equal(partial.doc.sources[0].asOf, '2026-11-28');
assert.equal(partial.doc.sources[0].publishedAt, plan.now);
assert.equal(partial.doc.sources[0].manualRatio, 0.2);
assert.deepEqual(partial.doc.sources[1], base.sources[1]);

const fromReview = partial.doc.sources[0];
const nextPlan = { ...plan, records: [{ ...plan.records[0], profile: fromReview }, plan.records[1]] };
const combined = planUpdates(base, nextPlan, { alpha: fromReview }, id =>
  id === 'alpha' ? { status: 'unchanged' } : update(base.sources[1]));
assert.equal(combined.publish, true);
assert.deepEqual(combined.doc.sources[0], fromReview);
assert.equal(combined.checkpoints.alpha.version, profileHash(fromReview));
assert.equal(planUpdates(base, { ...plan, records: [] }, {}, () => null).publish, false);

const patternBase = {
  sources: [{
    ...source('goat'),
    name: 'Command Code GOAT',
    nameIncludes: [
      { match: 'glm-5.3', rule: { type: 'multiplier', value: 0.143 } },
      { match: 'glm-5', rule: { type: 'multiplier', value: 0.5 } },
      { match: 'old-model', rule: { type: 'multiplier', value: 0.5 } }
    ]
  }]
};
const patternPlan = {
  now: '2026-12-04T04:00:00.000Z',
  records: [{
    id: 'goat', profile: patternBase.sources[0], needsAgent: true, agentFingerprint: 'ev-goat',
    estimateComplete: true, evidence: { errors: [] }
  }]
};
const patched = planUpdates(patternBase, patternPlan, {}, () => ({
  status: 'update',
  patch: {
    upsertNameIncludes: [
      { match: 'glm-5.4', rule: { type: 'multiplier', value: 0.666667 } },
      { match: 'glm-5.3', rule: { type: 'multiplier', value: 0.2 } }
    ],
    removeNameIncludes: ['old-model'],
    notes: '2026-12-04 updated glm-5.3 and added glm-5.4.'
  }
}));
assert.equal(patched.publish, true);
assert.deepEqual(patched.doc.sources[0].nameIncludes.map(e => [e.match, e.rule.value]), [
  ['glm-5.3', 0.2],
  ['glm-5.4', 0.666667],
  ['glm-5', 0.5]
]);

const conflictPatch = planUpdates(patternBase, patternPlan, {}, () => ({
  status: 'update',
  patch: {
    nameIncludes: [],
    upsertNameIncludes: [{ match: 'glm-5.4', rule: { type: 'multiplier', value: 0.667 } }],
    notes: 'Ambiguous patch.'
  }
}));
assert.equal(conflictPatch.publish, false);
assert.equal(conflictPatch.summary[0].status, 'failed');

const body = formatPullRequestBody(patternBase, patched.doc, [
  ...patched.summary,
  { id: 'google-ai-pro', status: 'incomplete', detail: 'Direct or proxy estimate inputs unavailable' }
], 'https://github.com/example/repo/actions/runs/123');
assert.match(body, /### Command Code GOAT \(`goat`\)/);
assert.match(body, /Updated `glm-5\.3`: `0\.143×` → `0\.2×`/);
assert.match(body, /Added `glm-5\.4`: `0\.666667×`/);
assert.match(body, /Removed `old-model` \(was `0\.5×`\)/);
assert.match(body, /\*\*Notes\*\*: 2026-12-04 updated glm-5\.3 and added glm-5\.4\./);
assert.match(body, /## Unresolved or failed sources/);
assert.match(body, /`google-ai-pro` \(incomplete\)/);
assert.match(body, /actions\/runs\/123/);
console.log('source update planning tests passed');
