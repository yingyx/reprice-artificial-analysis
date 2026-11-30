'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { plainText, modelKey, modelDial, monthlyCredits } = require('./provider-evidence.js');
const { officialRequests, estimateSource, managedModels, monthly, reconcilePublished } = require('./source-estimates.js');

const SOURCE_ID = /^[a-z0-9][a-z0-9-]*$/;
const MAX_GROUP_SIZE = 3;

const byId = doc => new Map(doc.sources.map(source => [source.id, source]));
const hash = value => crypto.createHash('sha256').update(JSON.stringify(value, (_, item) =>
  item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item
)).digest('hex');

function profileHash(profile) {
  if (!profile) return null;
  const { asOf, publishedAt, ...data } = profile;
  return hash(data);
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (fallback !== undefined && error.code === 'ENOENT') return fallback;
    throw error;
  }
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

async function fetchPage(url) {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(25000),
    headers: { 'user-agent': 'Mozilla/5.0 (compatible; RepriceAA pricing research)' }
  });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.text();
}

function supplementalSignals(html, group) {
  const text = plainText(html);
  if (group === 'command') {
    const goat = Array.from(text.matchAll(/\bGOAT\s*\$[\d,.]+\s*\/mo\b([^]*?)(?=\bPro\s*\$[\d,.]+\s*\/mo\b|$)/gi))
      .find(match => /Monthly credits/i.test(match[1]));
    if (goat) {
      const rates = Array.from(goat[0].matchAll(/(?:Monthly credits|[\w. -]{1,44} effective usage)\s*[^$]{0,100}?(\$[\d,.]+|Free)/gi),
        match => match[0].replace(/\s+/g, ' ').trim());
      return [goat[0].slice(0, goat[0].indexOf('/mo') + 3), ...rates];
    }
  }
  // Marketing copy and counters should not invalidate every plan on a site.
  // Keep changes to advertised prices and dated offers visible to review.
  return [...new Set(Array.from(text.matchAll(
    /(?:\$[\d,.]+\s*(?:\/\s*mo(?:nth)?|per month)|\d+%\s*off|\b(?:ends?|through|until)\s+[A-Z][a-z]+\s+\d{1,2}(?:,\s*\d{4})?|\d+(?:\.\d+)?\s*[×x]\s+(?:credits|usage))/gi
  ), match => match[0].toLowerCase()))].sort();
}

function plannedBatches(records) {
  const batches = [];
  const groups = new Map();
  for (const record of records.filter(record => record.needsAgent)) {
    if (!groups.has(record.group)) groups.set(record.group, []);
    groups.get(record.group).push(record.id);
  }
  for (const [group, ids] of groups) {
    for (let i = 0; i < ids.length; i += MAX_GROUP_SIZE) {
      batches.push({ batch: group + '-' + (i / MAX_GROUP_SIZE + 1), sources: ids.slice(i, i + MAX_GROUP_SIZE).join(' ') });
    }
  }
  return batches;
}

function allowanceCalculations(table, profile) {
  if (table?.currency !== '$' || !(table.fee > 0)) return null;
  const rules = new Map((profile?.nameIncludes || []).map(entry => [modelKey(entry.match), entry.rule]));
  return Object.fromEntries(Object.entries(table.models).flatMap(([key, row]) => {
    const monthlyUsd = monthly(row, 'usd');
    if (!monthlyUsd) return [];
    const current = rules.get(modelKey(row.model));
    return [[key, { monthlyUsd, multiplier: Number((table.fee / monthlyUsd).toFixed(6)),
      ...(current?.type === 'multiplier' && { currentMultiplier: current.value }) }]];
  }));
}

async function prepare({ providers, sources, checkpoints = {}, pending = {}, forced = [], forceAll = false,
  brief = '', fetchText = fetchPage, now = new Date().toISOString() }) {
  const current = byId(sources);
  const unconfigured = [...new Set(forced)].filter(id => !providers.some(p => p.sourceId === id));
  const configured = [...providers, ...unconfigured.map(sourceId => ({ sourceId, group: 'manual', pages: [] }))];
  const requests = new Map();
  const optional = officialRequests();
  const official = new Map();
  const lookup = url => {
    if (!requests.has(url)) requests.set(url, Promise.resolve().then(() => fetchText(url)).then(
      html => ({ url, html }),
      error => ({ url, html: '', error: error.message })
    ));
    return requests.get(url);
  };
  const officialFor = group => {
    if (!optional[group]) return Promise.resolve(null);
    if (!official.has(group)) {
      const { urls, parse } = optional[group];
      official.set(group, Promise.all(urls.map(lookup)).then(pages => ({
        parsed: parse(pages.map(page => page.html)),
        errors: pages.filter(page => page.error).map(({ url, error }) => ({ url, error }))
      })).catch(error => ({ parsed: null, errors: [{ error: error.message }] })));
    }
    return official.get(group);
  };

  const records = await Promise.all(configured.map(async provider => {
    const id = provider.sourceId;
    const builtIn = current.get(id);
    const previous = Object.hasOwn(checkpoints, id) ? checkpoints[id] : null;
    const waiting = Object.hasOwn(pending, id) ? pending[id] : null;
    const profile = waiting || builtIn;
    if (!SOURCE_ID.test(id) || /^glm-coding-|^kimi-allegretto$/.test(id) || profile?.paused) {
      return { id, skipped: 'manually maintained or invalid source id' };
    }
    const [pages, dependencies] = await Promise.all([
      Promise.all(provider.pages.map(page => lookup(page.url))),
      officialFor(provider.group)
    ]);
    const errors = pages.filter(page => page.error).map(({ url, error }) => ({ url, error }));
    const primary = pages.find(page => provider.table ? page.url.includes('modeldial.com')
      : page.url === 'https://opencode.ai/docs/go' || page.url === 'https://commandcode.ai/docs/plans/goat');
    const consolePage = provider.group === 'opencode' && pages.find(page => page.url === 'https://opencode.ai/go');
    const table = primary && (provider.table ? modelDial(primary.html, provider)
      : monthlyCredits(primary.html, provider, consolePage?.html));
    if (primary && !table && !primary.error) errors.push({ url: primary.url, error: 'Expected pricing table is missing or ambiguous' });
    const additional = pages.filter(page => page !== primary).map(page => ({
      url: page.url, signals: supplementalSignals(page.html, provider.group)
    }));
    const managed = managedModels(id).map(modelKey);
    const ordinaryModels = Object.fromEntries(Object.entries(table?.models || {}).filter(([key]) => !managed.includes(key)).sort());
    const ready = !!table && !errors.length;
    const fingerprint = ready ? hash([table.fee, table.currency, ordinaryModels, table.requests, table.offers, additional]) : null;
    const checkpointVerified = previous?.agentFingerprint === fingerprint && previous?.version === profileHash(profile);
    const requested = forceAll || forced.includes(id);
    const estimate = estimateSource(profile, table, dependencies?.parsed);
    const estimatedProfile = estimate.changed ? estimate.profile : profile;
    const calculated = !requested && ready && !additional.some(page => page.signals.length) &&
      reconcilePublished(estimatedProfile, table, provider);
    const verified = checkpointVerified || !!calculated;
    const needsAgent = requested || !profile || (ready && !verified);
    const inputRows = Object.fromEntries(Object.entries(table?.models || {}).sort());
    const relevantDate = now.slice(0, 10);
    const effectiveRates = Object.values(dependencies?.parsed?.rates || {}).flat()
      .filter(rate => (!rate.startsAt || rate.startsAt <= relevantDate) && (!rate.endsAt || relevantDate <= rate.endsAt));
    return {
      id, group: provider.group, version: profileHash(profile), agentFingerprint: fingerprint, needsAgent,
      verified, estimateComplete: !managed.length || estimate.complete, estimateChanged: estimate.changed,
      quoteChanged: !!calculated && calculated !== estimatedProfile,
      evidenceFingerprint: ready ? hash([table.fee, table.currency, inputRows, table.requests, table.offers, additional,
        dependencies?.parsed, effectiveRates]) : null,
      profile: calculated || estimatedProfile,
      evidence: {
        provider, table, calculations: allowanceCalculations(table, profile), additional,
        official: dependencies?.parsed, officialUrls: optional[provider.group]?.urls,
        errors: [...errors, ...(dependencies?.errors || [])], brief, runStartedAt: now
      }
    };
  }));
  return { now, records, batches: plannedBatches(records) };
}

async function main(dir) {
  const sources = readJson('data/sources.json');
  const { providers } = readJson('data/providers.json');
  const checkpoint = readJson(path.join(dir, 'checkpoints.json'), {});
  const pending = readJson(path.join(dir, 'pending.json'), {});
  const forced = (process.env.FORCE_SOURCES || '').split(/\s+/).filter(Boolean);
  const plan = await prepare({
    providers, sources, checkpoints: checkpoint.version === 1 ? checkpoint.sources : {}, pending, forced,
    forceAll: process.env.FORCE === 'true', brief: process.env.BRIEF || ''
  });
  writeJson(path.join(dir, 'plan.json'), plan);
  for (const record of plan.records) {
    if (!record.needsAgent) continue;
    const profile = record.profile && { ...record.profile, notes: undefined };
    writeJson(path.join(dir, 'tasks', record.id + '.json'), {
      id: record.id, profile, managedModels: managedModels(record.id), evidence: record.evidence
    });
  }
  console.log(plan.records.map(record => record.id + '  ' + (record.skipped || [
    record.needsAgent ? 'agent' : 'no agent', record.estimateChanged && 'estimate updated',
    record.quoteChanged && 'published allowance updated',
    record.evidence.errors.length && record.evidence.errors.map(error => error.error).join(', ')
  ].filter(Boolean).join(', '))).join('\n'));
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, 'matrix=' + JSON.stringify({ include: plan.batches }) +
      '\nagent=' + (plan.batches.length > 0) + '\n');
  }
}

module.exports = { byId, profileHash, readJson, writeJson, prepare };

if (require.main === module) main(process.argv[2]).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
