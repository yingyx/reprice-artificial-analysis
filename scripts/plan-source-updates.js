'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { isDeepStrictEqual } = require('node:util');
const { byId, profileHash, readJson, writeJson } = require('./check-providers.js');
const { validateProfile } = require('./build-sources.js');
const { modelKey } = require('./provider-evidence.js');
const { estimateSource, managedModels } = require('./source-estimates.js');

const PATCH_FIELDS = new Set([
  'name', 'monthlyFee', 'manualRatio', 'defaultRule', 'rules', 'nameIncludes', 'promos', 'notes'
]);

function candidateProfile(record, result) {
  if (result?.status === 'unchanged' && record.profile) return record.profile;
  if (result?.status !== 'update') throw new Error('No completed result for this source');
  let source = result.source;
  if (result.patch != null) {
    if (!record.profile || source || typeof result.patch !== 'object' || Array.isArray(result.patch) ||
      !Object.keys(result.patch).every(field => PATCH_FIELDS.has(field))) {
      throw new Error('Invalid pricing patch for this source');
    }
    source = { ...record.profile, ...result.patch };
  }
  if (source?.id !== record.id) throw new Error('No completed result for this source');
  const mustKeep = new Set(managedModels(record.id).map(modelKey));
  for (const property of ['nameIncludes', 'promos']) {
    const managed = profile => (profile?.[property] || []).filter(entry => mustKeep.has(modelKey(entry.match)));
    if (!isDeepStrictEqual(managed(source), managed(record.profile))) throw new Error('Estimator-owned rules were edited');
  }
  const candidate = { ...source, asOf: record.profile?.asOf || '2000-01-01' };
  delete candidate.publishedAt;
  validateProfile(candidate, record.id);
  if (!['subscription', 'usage'].includes(candidate.kind) || !Array.isArray(candidate.nameIncludes) ||
    (candidate.kind === 'subscription' && (!(candidate.monthlyFee > 0) || !(candidate.manualRatio > 0))) ||
    typeof candidate.notes !== 'string' || !candidate.notes.trim() || candidate.paused) {
    throw new Error('Incomplete pricing source or evidence notes');
  }
  if (profileHash(candidate) !== profileHash(record.profile) && record.profile?.notes === candidate.notes) {
    throw new Error('Changed pricing requires updated evidence notes');
  }
  return candidate;
}

function repriceForNewFee(previous, candidate, evidence) {
  if (previous?.monthlyFee === candidate.monthlyFee || !managedModels(candidate.id).length) return candidate;
  const estimated = estimateSource(candidate, evidence.table, evidence.official).profile;
  for (const entry of [...estimated.nameIncludes, ...(estimated.promos || [])]) {
    if (!entry.estimateInputs) continue;
    entry.rule = { ...entry.rule, value: Number((candidate.monthlyFee / entry.estimateInputs.monthlyUsd).toFixed(6)) };
  }
  validateProfile(estimated, candidate.id);
  return estimated;
}

function publishVersion(source, current, startedAt) {
  const day = startedAt.slice(0, 10);
  const revision = current?.publishedAt >= startedAt
    ? new Date(Date.parse(current.publishedAt) + 1).toISOString() : startedAt;
  return { ...source, asOf: current?.asOf > day ? current.asOf : day, publishedAt: revision };
}

function planUpdates(doc, plan, pending, getResult) {
  const base = byId(doc);
  const next = new Map([...base, ...Object.entries(pending)]);
  const checkpoints = {};
  const summary = [];
  let publish = false;
  for (const record of plan.records) {
    const { id } = record;
    if (record.skipped) {
      summary.push({ id, status: record.skipped });
      continue;
    }
    const previous = next.get(id);
    let candidate = record.profile;
    let checked = record.verified;
    let error;
    let unresolved;
    if (record.needsAgent) {
      try {
        const result = getResult(id);
        if (result?.status === 'incomplete' && typeof result.detail === 'string' && result.detail.trim()) {
          unresolved = result.detail.trim().slice(0, 500);
          checked = false;
        } else {
          const verified = candidateProfile(record, result);
          candidate = repriceForNewFee(record.profile, verified, record.evidence);
          checked = true;
        }
      } catch (failure) {
        error = failure.message;
      }
    }
    const changed = candidate && profileHash(candidate) !== profileHash(previous);
    if (changed) {
      if (profileHash(candidate) === profileHash(base.get(id))) {
        next.set(id, base.get(id));
      } else {
        candidate = publishVersion(candidate, previous, plan.now);
        validateProfile(candidate, id);
        next.set(id, candidate);
      }
      publish = true;
    }
    const state = profileHash(next.get(id));
    const inReview = state !== profileHash(base.get(id));
    checkpoints[id] = {
      ...(checked && record.agentFingerprint && { agentFingerprint: record.agentFingerprint }),
      evidenceFingerprint: record.evidenceFingerprint,
      version: state,
      status: error ? 'failed' : unresolved || !record.estimateComplete || record.evidence.errors.length ? 'incomplete' :
        inReview ? 'pending review' : checked ? 'verified' : 'unavailable'
    };
    summary.push({
      id, status: checkpoints[id].status, inReview, checkedAt: plan.now,
      detail: [error, unresolved, ...record.evidence.errors.map(item => item.error),
        !record.estimateComplete && 'Direct or proxy estimate inputs unavailable'].filter(Boolean).join('. ')
    });
  }

  return { doc: { ...doc, sources: [...next.values()] }, checkpoints, summary, publish };
}

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8' }).trim();
}

function previousCandidates(ref) {
  if (!ref) return {};
  const prices = 'data/sources.json';
  const fork = byId(JSON.parse(git('show', git('merge-base', 'HEAD', ref) + ':' + prices)));
  const proposed = byId(JSON.parse(git('show', ref + ':' + prices)));
  const current = byId(readJson(prices));
  return Object.fromEntries([...proposed].filter(([id, entry]) => {
    const previous = profileHash(fork.get(id));
    return profileHash(entry) !== previous && profileHash(current.get(id)) === previous &&
      !/^glm-coding-|^kimi-allegretto$/.test(id) && !current.get(id)?.paused;
  }));
}

function cell(value) {
  return String(value).replace(/[&<>|]/g, char => '&#' + char.charCodeAt() + ';').replace(/\s+/g, ' ');
}

function main(mode, dir) {
  const pendingFile = path.join(dir, 'pending.json');
  if (mode === 'pending') {
    writeJson(pendingFile, previousCandidates(process.env.REVIEW_REF));
    return;
  }
  if (mode !== 'collect') throw new Error('Expected pending or collect');
  const plan = readJson(path.join(dir, 'plan.json'));
  const pending = readJson(pendingFile, {});
  const dirs = fs.readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isDirectory() && entry.name.startsWith('pricing-result-'));
  const results = new Map();
  for (const folder of dirs) {
    for (const file of fs.readdirSync(path.join(dir, folder.name)).filter(name => name.endsWith('.json'))) {
      const id = file.slice(0, -5);
      const full = path.join(dir, folder.name, file);
      results.set(id, results.has(id) ? null : full);
    }
  }
  const result = planUpdates(readJson('data/sources.json'), plan, pending, id => {
    const file = results.get(id);
    if (!file) throw new Error('Agent did not supply a unique result');
    return readJson(file);
  });
  writeJson(path.join(dir, 'checkpoints.json'), { version: 1, sources: result.checkpoints });
  const markdown = [
    '## Pricing verification', '',
    '| Source | Result | Pending price update | Detail |',
    '| --- | --- | --- | --- |',
    ...result.summary.map(row => '| ' + [row.id, row.status, row.inReview ? 'yes' : '', row.detail || ''].map(cell).join(' | ') + ' |'),
    ''
  ].join('\n');
  console.log(markdown);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown + '\n');
  if (result.publish) writeJson('data/sources.json', result.doc);
  if (process.env.GITHUB_OUTPUT) {
    const failed = result.summary.filter(row => row.status === 'failed').length;
    fs.appendFileSync(process.env.GITHUB_OUTPUT, 'publish=' + result.publish + '\nfailed=' + failed + '\n');
  }
}

module.exports = { planUpdates };
if (require.main === module) main(process.argv[2], process.argv[3]);
