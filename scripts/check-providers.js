'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { plainText, modelKey, modelDial, monthlyCredits } = require('./provider-evidence.js');
const { officialRequests, estimateSource, managedModels, monthly, reconcilePublished } = require('./source-estimates.js');

const SOURCE_ID = /^[a-z0-9][a-z0-9-]*$/;
const MAX_GROUP_SIZE = 1;
const MULTIPLIER_TOLERANCE = 0.001;
const matchKey = value => String(value).toLowerCase().replace(/[\s\-_.]+/g, '');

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
  if (group === 'opencode') {
    return [...new Set(Array.from(
      text.matchAll(/[^.!?]{0,80}(?:\d+%\s*(?:off|discount)|\b(?:ends?|through|until)\s+[A-Z][a-z]+\s+\d{1,2}(?:,\s*\d{4})?|\d+(?:\.\d+)?\s*[×x]\s+(?:credits|usage))[^.!?]{0,80}/gi),
      match => match[0].replace(/\s+/g, ' ').trim()
    ))].filter(line => !/\b(?:ZDR|agreement is valid)\b/i.test(line)).sort();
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

function matchPatternRule(profile, label, provider) {
  const entries = profile?.nameIncludes || [];
  const candidates = [label];
  if (provider?.table && !matchKey(label).startsWith(matchKey(provider.table))) {
    candidates.push(provider.table + ' ' + label);
  }
  for (const candidate of candidates) {
    const exact = modelKey(candidate);
    const byExact = entries.find(entry => !entry.match.startsWith('/') && modelKey(entry.match) === exact);
    if (byExact) return byExact;
  }
  for (const candidate of candidates) {
    const target = matchKey(candidate);
    const bySubstring = entries.find(entry => !entry.match.startsWith('/') && target.includes(matchKey(entry.match)));
    if (bySubstring) return bySubstring;
  }
  return null;
}

function allowanceCalculations(table, profile, provider) {
  if (table?.currency !== '$' || !(table.fee > 0)) return null;
  return Object.fromEntries(Object.entries(table.models).flatMap(([key, row]) => {
    const monthlyUsd = monthly(row, 'usd');
    if (!monthlyUsd) return [];
    const hit = matchPatternRule(profile, row.model, provider);
    const current = hit?.rule;
    return [[key, {
      monthlyUsd,
      multiplier: Number((table.fee / monthlyUsd).toFixed(6)),
      ...(hit && { matchedPattern: hit.match }),
      ...(current?.type === 'multiplier' && { currentMultiplier: current.value }),
      ...(current && current.type !== 'multiplier' && { currentRule: current.type })
    }]];
  }));
}

const GENERIC_TOKENS = new Set([
  'new', 'pro', 'max', 'flash', 'mini', 'plus', 'lite', 'fast', 'ultra', 'super', 'small', 'large',
  'preview', 'free', 'open', 'code', 'latest', 'limited', 'regions', 'time', 'contributor', 'effective',
  'usage', 'credits', 'monthly', 'requests', 'cost', 'while', 'stealth', 'tier', 'lasts', 'discount',
  'applies', 'through', 'until', 'the', 'and', 'for', 'per', 'month', 'valid', 'current', 'agreement', 'goat'
]);

function familyTokens(text) {
  return (String(text || '').toLowerCase().match(/[a-z]{3,}|[a-z]+\d+/g) || [])
    .filter(token => !GENERIC_TOKENS.has(token));
}

function buildAgentTask(record) {
  const { id, profile, evidence } = record;
  const managed = managedModels(id);
  const managedKeys = new Set(managed.map(modelKey));
  const table = evidence.table;
  const calcs = evidence.calculations || {};
  const changes = [];
  let unchangedCount = 0;
  if (table?.models) {
    for (const [key, row] of Object.entries(table.models)) {
      const calc = calcs[key];
      const isManaged = managedKeys.has(modelKey(row.model));
      if (isManaged) {
        if (calc) {
          changes.push({
            action: 'info',
            managedByEstimator: true,
            model: row.model,
            period: row.period,
            monthlyUsd: calc.monthlyUsd,
            multiplier: calc.multiplier
          });
        }
        continue;
      }
      if (calc) {
        const same = calc.currentMultiplier != null && !calc.currentRule &&
          Math.abs(calc.multiplier - calc.currentMultiplier) <= MULTIPLIER_TOLERANCE;
        if (same) {
          unchangedCount++;
        } else {
          changes.push({
            action: calc.matchedPattern ? 'update' : 'add',
            model: row.model,
            period: row.period,
            ...calc
          });
        }
      } else {
        const hit = matchPatternRule(profile, row.model, evidence.provider);
        changes.push({
          action: 'info',
          model: row.model,
          period: row.period,
          ...(row.millionTokens != null && { millionTokens: row.millionTokens }),
          ...(row.availability && { availability: row.availability }),
          ...(hit && { matchedPattern: hit.match, currentRule: hit.rule?.type })
        });
      }
    }
  }
  const additional = (evidence.additional || []).filter(page => page.signals?.length);
  const nonManagedChanges = changes.filter(item => !item.managedByEstimator);
  const changeTokens = new Set([
    ...nonManagedChanges.flatMap(item => familyTokens(item.model)),
    ...nonManagedChanges.flatMap(item => familyTokens(item.matchedPattern)),
    ...(profile?.promos || []).flatMap(promo => familyTokens(promo.match)),
    ...additional.flatMap(page => page.signals.flatMap(familyTokens))
  ]);
  const matchedPatterns = new Set(nonManagedChanges.map(item => item.matchedPattern).filter(Boolean));
  const relatedPatterns = (profile?.nameIncludes || []).filter(entry =>
    matchedPatterns.has(entry.match) ||
    entry.rule?.type === 'exclude' ||
    familyTokens(entry.match).some(token => changeTokens.has(token))
  );
  const compactProfile = profile && {
    ...profile,
    notes: undefined,
    nameIncludes: undefined,
    existingNameIncludesCount: (profile.nameIncludes || []).length
  };
  return {
    id,
    ...(managed.length && { managedModels: managed }),
    profile: compactProfile,
    evidence: {
      provider: {
        sourceId: evidence.provider.sourceId,
        label: evidence.provider.label,
        group: evidence.provider.group,
        tier: evidence.provider.tier,
        urls: evidence.provider.pages.map(page => page.url)
      },
      fee: table?.fee ?? null,
      currency: table?.currency ?? null,
      changes,
      unchangedCount,
      ...(relatedPatterns.length && { relatedPatterns }),
      ...(table?.offers?.length && { offers: table.offers }),
      ...(table?.requests?.length && { requests: table.requests }),
      ...(additional.length && { additional }),
      ...(evidence.official && { official: evidence.official }),
      ...(evidence.officialUrls?.length && { officialUrls: evidence.officialUrls }),
      ...(evidence.errors?.length && { errors: evidence.errors }),
      ...(evidence.brief && { brief: evidence.brief }),
      runStartedAt: evidence.runStartedAt
    }
  };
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
    const additionalPages = provider.group === 'opencode' ? pages : pages.filter(page => page !== primary);
    const additional = additionalPages.map(page => ({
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
    const activeProfile = calculated || estimatedProfile;
    return {
      id, group: provider.group, version: profileHash(profile), agentFingerprint: fingerprint, needsAgent,
      verified, estimateComplete: !managed.length || estimate.complete, estimateChanged: estimate.changed,
      quoteChanged: !!calculated && calculated !== estimatedProfile,
      evidenceFingerprint: ready ? hash([table.fee, table.currency, inputRows, table.requests, table.offers, additional,
        dependencies?.parsed, effectiveRates]) : null,
      profile: activeProfile,
      evidence: {
        provider, table, calculations: allowanceCalculations(table, activeProfile, provider), additional,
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
    const taskFile = path.join(dir, 'tasks', record.id + '.json');
    fs.mkdirSync(path.dirname(taskFile), { recursive: true });
    fs.writeFileSync(taskFile, JSON.stringify(buildAgentTask(record)) + '\n', 'utf8');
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

module.exports = { byId, profileHash, readJson, writeJson, prepare, buildAgentTask };

if (require.main === module) main(process.argv[2]).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
