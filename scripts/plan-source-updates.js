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
  'name', 'monthlyFee', 'manualRatio', 'defaultRule', 'rules',
  'nameIncludes', 'upsertNameIncludes', 'removeNameIncludes', 'promos', 'notes'
]);
const matchKey = value => String(value).toLowerCase().replace(/[\s\-_.]+/g, '');
const MAX_PR_BODY_LENGTH = 60000;

function applyNameIncludesPatch(existing, upserts, removes) {
  let list = (existing || []).map(entry => ({ ...entry }));
  if (removes != null) {
    if (!Array.isArray(removes) || removes.some(item => typeof item !== 'string' || !item.trim())) {
      throw new Error('Invalid pricing patch for this source');
    }
    const drop = new Set(removes.map(matchKey));
    list = list.filter(entry => !drop.has(matchKey(entry.match)));
  }
  if (upserts != null) {
    if (!Array.isArray(upserts) || upserts.some(entry => !entry || typeof entry.match !== 'string' || !entry.match.trim())) {
      throw new Error('Invalid pricing patch for this source');
    }
    const seen = new Set();
    for (const entry of upserts) {
      const key = matchKey(entry.match);
      if (seen.has(key)) throw new Error('Invalid pricing patch for this source');
      seen.add(key);
      const existingIdx = list.findIndex(item => matchKey(item.match) === key);
      if (existingIdx !== -1) {
        list[existingIdx] = { ...entry };
      } else {
        const shadowIdx = list.findIndex(item => key.includes(matchKey(item.match)));
        if (shadowIdx !== -1) list.splice(shadowIdx, 0, { ...entry });
        else list.push({ ...entry });
      }
    }
  }
  return list;
}

function candidateProfile(record, result) {
  if (result?.status === 'unchanged' && record.profile) return record.profile;
  if (result?.status !== 'update') throw new Error('No completed result for this source');
  let source = result.source;
  if (result.patch != null) {
    if (!record.profile || source || typeof result.patch !== 'object' || Array.isArray(result.patch) ||
      !Object.keys(result.patch).every(field => PATCH_FIELDS.has(field))) {
      throw new Error('Invalid pricing patch for this source');
    }
    const { upsertNameIncludes, removeNameIncludes, ...rest } = result.patch;
    if (rest.nameIncludes != null && (upsertNameIncludes != null || removeNameIncludes != null)) {
      throw new Error('Invalid pricing patch for this source');
    }
    source = { ...record.profile, ...rest };
    if (upsertNameIncludes != null || removeNameIncludes != null) {
      source.nameIncludes = applyNameIncludesPatch(record.profile.nameIncludes, upsertNameIncludes, removeNameIncludes);
    }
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

function inlineText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function formatRule(rule) {
  if (!rule || typeof rule !== 'object') return 'none';
  let text;
  if (rule.type === 'exclude') text = 'exclude';
  else if (rule.type === 'multiplier') text = `${rule.value}×`;
  else if (rule.type === 'absolute') text = `$${rule.value}`;
  else if (rule.type === 'formula') text = `formula(${rule.expr})`;
  else text = JSON.stringify(rule);
  return rule.until ? `${text} (until ${rule.until})` : text;
}

function formatWindow(promo) {
  if (promo.startsAt && promo.endsAt) return `${promo.startsAt} to ${promo.endsAt}`;
  if (promo.endsAt) return `until ${promo.endsAt}`;
  if (promo.startsAt) return `from ${promo.startsAt}`;
  return 'ongoing';
}

function formatSourceChanges(prev, next) {
  const lines = [];
  if (!prev) {
    lines.push(`### ${inlineText(next.name)} (\`${next.id}\`) — new`);
    if (next.monthlyFee != null) lines.push(`- **Monthly fee**: $${next.monthlyFee}/mo`);
    lines.push(`- **Default rule**: \`${formatRule(next.defaultRule)}\``);
    for (const [id, rule] of Object.entries(next.rules || {})) {
      lines.push(`- Added exact rule \`${id}\`: \`${formatRule(rule)}\``);
    }
    for (const entry of next.nameIncludes || []) {
      const kind = entry.estimateKind ? ` (${entry.estimateKind})` : '';
      lines.push(`- Added \`${inlineText(entry.match)}\`: \`${formatRule(entry.rule)}\`${kind}`);
    }
    for (const promo of next.promos || []) {
      lines.push(`- Added promo \`${inlineText(promo.match)}\`: \`${formatRule(promo.rule)}\` (${formatWindow(promo)})`);
    }
    if (next.notes) lines.push(`- **Notes**: ${inlineText(next.notes)}`);
    return lines;
  }
  if (!next) {
    lines.push(`### ${inlineText(prev.name)} (\`${prev.id}\`) — removed`);
    return lines;
  }

  lines.push(`### ${inlineText(next.name)} (\`${next.id}\`)`);
  if (prev.name !== next.name) {
    lines.push(`- **Name**: ${inlineText(prev.name)} → ${inlineText(next.name)}`);
  }
  if (prev.monthlyFee !== next.monthlyFee) {
    lines.push(`- **Monthly fee**: $${prev.monthlyFee} → $${next.monthlyFee}`);
  }
  if (!isDeepStrictEqual(prev.defaultRule, next.defaultRule)) {
    lines.push(`- **Default rule**: \`${formatRule(prev.defaultRule)}\` → \`${formatRule(next.defaultRule)}\``);
  } else if (prev.manualRatio !== next.manualRatio) {
    lines.push(`- **Manual ratio**: \`${prev.manualRatio}\` → \`${next.manualRatio}\``);
  }

  const prevRules = prev.rules || {};
  const nextRules = next.rules || {};
  for (const key of new Set([...Object.keys(prevRules), ...Object.keys(nextRules)])) {
    if (!Object.hasOwn(prevRules, key)) {
      lines.push(`- Added exact rule \`${key}\`: \`${formatRule(nextRules[key])}\``);
    } else if (!Object.hasOwn(nextRules, key)) {
      lines.push(`- Removed exact rule \`${key}\` (was \`${formatRule(prevRules[key])}\`)`);
    } else if (!isDeepStrictEqual(prevRules[key], nextRules[key])) {
      lines.push(`- Updated exact rule \`${key}\`: \`${formatRule(prevRules[key])}\` → \`${formatRule(nextRules[key])}\``);
    }
  }

  const prevPatterns = new Map((prev.nameIncludes || []).map(entry => [matchKey(entry.match), entry]));
  const nextPatterns = new Map((next.nameIncludes || []).map(entry => [matchKey(entry.match), entry]));
  for (const [key, entry] of nextPatterns) {
    const old = prevPatterns.get(key);
    const kind = entry.estimateKind ? ` (${entry.estimateKind})` : '';
    if (!old) {
      lines.push(`- Added \`${inlineText(entry.match)}\`: \`${formatRule(entry.rule)}\`${kind}`);
    } else if (!isDeepStrictEqual(old.rule, entry.rule) || old.estimateKind !== entry.estimateKind) {
      const oldKind = old.estimateKind ? ` (${old.estimateKind})` : '';
      lines.push(`- Updated \`${inlineText(entry.match)}\`: \`${formatRule(old.rule)}\`${oldKind} → \`${formatRule(entry.rule)}\`${kind}`);
    }
  }
  for (const [key, old] of prevPatterns) {
    if (!nextPatterns.has(key)) {
      lines.push(`- Removed \`${inlineText(old.match)}\` (was \`${formatRule(old.rule)}\`)`);
    }
  }

  const promoKey = promo => `${matchKey(promo.match)}|${promo.startsAt || ''}|${promo.endsAt || ''}`;
  const prevPromos = new Map((prev.promos || []).map(promo => [promoKey(promo), promo]));
  const nextPromos = new Map((next.promos || []).map(promo => [promoKey(promo), promo]));
  for (const [key, promo] of nextPromos) {
    const old = prevPromos.get(key);
    if (!old) {
      const reason = promo.reason ? ` — ${inlineText(promo.reason)}` : '';
      lines.push(`- Added promo \`${inlineText(promo.match)}\`: \`${formatRule(promo.rule)}\` (${formatWindow(promo)})${reason}`);
    } else if (!isDeepStrictEqual(old.rule, promo.rule) || old.reason !== promo.reason) {
      lines.push(`- Updated promo \`${inlineText(promo.match)}\`: \`${formatRule(old.rule)}\` → \`${formatRule(promo.rule)}\` (${formatWindow(promo)})`);
    }
  }
  for (const [key, old] of prevPromos) {
    if (!nextPromos.has(key)) {
      lines.push(`- Removed promo \`${inlineText(old.match)}\` (was \`${formatRule(old.rule)}\`, ${formatWindow(old)})`);
    }
  }

  if (prev.notes !== next.notes && next.notes) {
    lines.push(`- **Notes**: ${inlineText(next.notes)}`);
  }
  return lines;
}

function formatPullRequestBody(baseDoc, nextDoc, summary = [], runUrl = '') {
  const base = byId(baseDoc);
  const next = byId(nextDoc);
  const sections = [];
  for (const source of nextDoc.sources) {
    const prev = base.get(source.id);
    if (profileHash(source) !== profileHash(prev)) {
      sections.push(formatSourceChanges(prev, source).join('\n'));
    }
  }
  for (const source of baseDoc.sources) {
    if (!next.has(source.id)) {
      sections.push(formatSourceChanges(source, null).join('\n'));
    }
  }

  const parts = [
    'Proposed pricing changes based on provider evidence and validated estimates.',
    '',
    '## Pricing updates',
    '',
    sections.length ? sections.join('\n\n') : '_No pricing preset differences relative to `main`._'
  ];

  const attention = summary.filter(row => row.status === 'failed' || row.status === 'incomplete');
  if (attention.length) {
    parts.push('', '## Unresolved or failed sources', '');
    for (const row of attention) {
      parts.push(`- \`${row.id}\` (${row.status})${row.detail ? `: ${inlineText(row.detail)}` : ''}`);
    }
  }

  const footer = runUrl
    ? `\nSee the [workflow summary](${runUrl}) for full source-level verification.\n`
    : '\n';
  let body = parts.join('\n') + '\n' + footer;
  if (body.length > MAX_PR_BODY_LENGTH) {
    const notice = '\n\n_(Truncated to fit PR description limit; see the git diff and workflow summary for full details.)_\n' + footer;
    body = body.slice(0, MAX_PR_BODY_LENGTH - notice.length) + notice;
  }
  return body;
}

function collectResultFiles(dir) {
  const results = new Map();
  const record = (file, full) => {
    if (!file.endsWith('.json')) return;
    const id = file.slice(0, -5);
    results.set(id, results.has(id) ? null : full);
  };
  const scan = folder => {
    if (!fs.existsSync(folder)) return;
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory() && entry.name.startsWith('pricing-result-')) {
        scan(full);
      } else if (entry.isFile()) {
        record(entry.name, full);
      }
    }
  };
  scan(path.join(dir, 'results'));
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name.startsWith('pricing-result-')) {
      scan(path.join(dir, entry.name));
    }
  }
  return results;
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
  const results = collectResultFiles(dir);
  const baseDoc = readJson('data/sources.json');
  const result = planUpdates(baseDoc, plan, pending, id => {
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
  if (result.publish) {
    writeJson('data/sources.json', result.doc);
    const runUrl = process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY && process.env.GITHUB_RUN_ID
      ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` : '';
    fs.writeFileSync(path.join(dir, 'pr-body.md'), formatPullRequestBody(baseDoc, result.doc, result.summary, runUrl), 'utf8');
  }
  if (process.env.GITHUB_OUTPUT) {
    const failed = result.summary.filter(row => row.status === 'failed').length;
    fs.appendFileSync(process.env.GITHUB_OUTPUT, 'publish=' + result.publish + '\nfailed=' + failed + '\n');
  }
}

module.exports = { planUpdates, formatPullRequestBody, collectResultFiles };
if (require.main === module) main(process.argv[2], process.argv[3]);
