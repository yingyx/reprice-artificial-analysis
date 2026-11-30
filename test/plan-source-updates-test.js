'use strict';

const assert = require('node:assert/strict');
const { profileHash } = require('../scripts/check-providers');
const { planUpdates } = require('../scripts/plan-source-updates');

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
console.log('source update planning tests passed');
