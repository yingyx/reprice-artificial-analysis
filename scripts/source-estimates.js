'use strict';

const settings = require('../data/estimates.json');
const evidence = require('./provider-evidence.js');
const { isDeepStrictEqual } = require('node:util');
const { modelKey } = evidence;

const MONTHLY_FACTOR = { week: 52 / 12, month: 1 };
const GOOGLE_MODELS = ['Gemini 4 Hydrogen', 'Gemini 4 Carbon'];
const LUNA_BASIS = 'Proxy from same-tier GPT-6.1 Sol and Plus local message ranges';
const GOOGLE_BASIS = 'Proxy from ModelDial token projection and global Standard cache-read rate';
const PUBLISHED_BASELINE = new Map([
  ['Google', 'gemini4argon'], ['Kimi', 'k31pro'], ['MiMo', 'mimov26pro'], ['MiniMax', 'minimaxm31flash']
]);

function managedModels(id) {
  if (settings.codex.sourceIds.includes(id)) return [settings.codex.target];
  if (settings.google.sourceIds.includes(id)) return GOOGLE_MODELS;
  return [];
}

function officialRequests() {
  const { codex, google } = settings;
  return {
    codex: {
      urls: [codex.usage, codex.usageGuide, codex.anchorApi, codex.targetApi],
      parse: ([usage, guide, anchor, target]) => ({
        anchorMessages: evidence.quotaRange(usage, codex.anchor) || evidence.quotaRange(guide, codex.anchor),
        targetMessages: evidence.quotaRange(usage, codex.target) || evidence.quotaRange(guide, codex.target),
        anchorRates: evidence.openAiRates(anchor),
        targetRates: evidence.openAiRates(target)
      })
    },
    google: {
      urls: [google.models, google.api],
      parse: ([models, api]) => ({
        coverage: evidence.googleCoverage(models),
        rates: evidence.googleRates(api)
      })
    }
  };
}

function positive(value) {
  return Number.isFinite(value) && value > 0;
}

function monthly(record, key) {
  const value = record?.[key] * MONTHLY_FACTOR[record?.period];
  return positive(value) ? value : null;
}

function rule(profile, label, monthlyUsd, kind, estimateBasis, inputs) {
  return {
    match: label.toLowerCase(),
    rule: { type: 'multiplier', value: Number((profile.monthlyFee / monthlyUsd).toFixed(6)) },
    estimateKind: kind,
    estimateBasis,
    estimateInputs: { monthlyUsd, ...inputs }
  };
}

function installRules(profile, label, entry, scheduled = []) {
  const key = modelKey(label);
  const index = profile.nameIncludes.findIndex(item => modelKey(item.match) === key);
  // Explicitly maintained prices remain authoritative until replaced by their maintainer.
  if (index !== -1 && !profile.nameIncludes[index].estimateKind) return;
  if (index !== -1) profile.nameIncludes.splice(index, 1);
  if (entry) profile.nameIncludes.splice(index === -1 ? 0 : index, 0, entry);
  const promos = (profile.promos || []).filter(item => !(item.estimateKind && modelKey(item.match) === key));
  if (scheduled.length || profile.promos) profile.promos = [...scheduled, ...promos];
}

function minimumRatio(target, anchor, length) {
  if (target?.length !== length || anchor?.length !== length || !target.every(positive) || !anchor.every(positive)) return null;
  return Math.min(...target.map((value, i) => value / anchor[i]));
}

function codexEstimate(profile, models, official) {
  const { target, anchor } = settings.codex;
  const direct = monthly(models[modelKey(target)], 'usd');
  if (direct) {
    installRules(profile, target, rule(profile, target, direct, 'published', 'ModelDial published API-equivalent allowance'));
    return true;
  }
  const capacity = minimumRatio(official?.targetMessages, official?.anchorMessages, 2);
  const rate = minimumRatio(official?.targetRates, official?.anchorRates, 3);
  const reference = monthly(models[modelKey(anchor)], 'usd');
  if (!capacity || !rate || !reference) return false;
  const basis = LUNA_BASIS + (profile.id === 'codex-plus' ? '' : ' extrapolated to Pro');
  installRules(profile, target, rule(profile, target, reference * capacity * rate, 'proxy', basis, {
    anchorMonthlyUsd: reference, capacityRatio: capacity, priceRatio: rate
  }));
  return true;
}

function googleEstimate(profile, models, official) {
  if (!official?.coverage) return false;
  const tier = profile.id === 'google-ai-pro' ? 'pro' : 'ultra';
  let complete = true;
  for (const label of GOOGLE_MODELS) {
    const key = modelKey(label);
    if (official.coverage[key]?.[tier] === false) {
      installRules(profile, label, null);
      continue;
    }
    if (official.coverage[key]?.[tier] !== true) {
      complete = false;
      continue;
    }
    const direct = monthly(models[key], 'usd');
    if (direct) {
      installRules(profile, label, rule(profile, label, direct, 'published', 'ModelDial published API-equivalent allowance'));
      continue;
    }
    const tokens = monthly(models[key], 'millionTokens');
    if (!tokens && /no sample|no comparable sample|无可比样本/i.test(models[key]?.availability || '')) {
      installRules(profile, label, null);
      complete = false;
      continue;
    }
    const rates = official.rates?.[key]?.slice().sort((a, b) => (a.startsAt || '').localeCompare(b.startsAt || ''));
    const latest = rates?.at(-1);
    if (!tokens || !positive(latest?.usd) || latest.endsAt || rates[0].startsAt ||
      rates.slice(0, -1).some((item, i) => !positive(item.usd) || !item.endsAt ||
        new Date(Date.parse(item.endsAt) + 86400000).toISOString().slice(0, 10) !== rates[i + 1].startsAt)) {
      complete = false;
      continue;
    }
    const atRate = item => rule(profile, label, tokens * item.usd, 'proxy', GOOGLE_BASIS, {
      monthlyMillionTokens: tokens, usdPerMillion: item.usd
    });
    const entry = atRate(latest);
    const overlays = rates.slice(0, -1).map(item => ({
      ...atRate(item),
      startsAt: item.startsAt || null,
      endsAt: item.endsAt,
      reason: 'Public global Standard cache-read rate in effect through ' + item.endsAt
    }));
    installRules(profile, label, entry, overlays);
  }
  return complete;
}

function estimateSource(profile, table, official) {
  if (!profile || !table || !managedModels(profile.id).length || !positive(profile.monthlyFee)) {
    return { profile, changed: false, complete: false };
  }
  // A changed plan fee belongs to the plan update along with its other prices.
  if (table.currency != null && table.currency !== '$' ||
      table.fee != null && Math.abs(table.fee - profile.monthlyFee) > 0.01) {
    return { profile, changed: false, complete: false };
  }
  const result = structuredClone(profile);
  const complete = profile.id.startsWith('codex-')
    ? codexEstimate(result, table.models, official)
    : googleEstimate(result, table.models, official);
  return { profile: result, changed: !isDeepStrictEqual(profile, result), complete };
}

function reconcilePublished(profile, table, provider) {
  const baseline = PUBLISHED_BASELINE.get(provider.table);
  if (!baseline || !profile || table.currency !== '$' || !positive(table.fee) || !positive(profile.monthlyFee) ||
      table.fee.toFixed(2) !== profile.monthlyFee.toFixed(2) || Object.keys(profile.rules || {}).length ||
      profile.defaultRule?.type !== 'multiplier' || profile.defaultRule.value !== profile.manualRatio) return null;

  const managed = new Set(managedModels(profile.id).map(modelKey));
  if (profile.promos?.some(entry => !managed.has(modelKey(entry.match)))) return null;
  // ModelDial's Kimi table omits the brand prefix used by the extension's rules.
  const keyFor = label => provider.table === 'Kimi' ? modelKey(label).replace(/^kimi/, '') : modelKey(label);
  const paid = new Map();
  for (const row of Object.values(table.models)) {
    const key = keyFor(row.model);
    const usd = monthly(row, 'usd');
    if (!usd || managed.has(key)) continue;
    if (paid.has(key)) return null;
    paid.set(key, { model: row.model, usd, value: Number((profile.monthlyFee / usd).toFixed(6)) });
  }
  const baselineRule = profile.nameIncludes?.find(entry => keyFor(entry.match) === baseline)?.rule;
  if (!paid.has(baseline) || baselineRule?.type !== 'multiplier' || baselineRule.value !== profile.manualRatio) return null;

  const existing = new Set();
  const nameIncludes = [];
  for (const entry of profile.nameIncludes) {
    const key = keyFor(entry.match);
    if (existing.has(key)) return null;
    existing.add(key);
    const quote = paid.get(key);
    if (managed.has(key) || (entry.rule.type === 'exclude' && !quote)) {
      nameIncludes.push(entry);
      continue;
    }
    if (!quote || entry.estimateKind || entry.rule.type !== 'multiplier') return null;
    nameIncludes.push({ ...entry, rule: { ...entry.rule, value: quote.value } });
  }
  for (const [key, quote] of paid) {
    if (existing.has(key)) continue;
    // Neon is a separately measured Antigravity model with its own published dollar allowance.
    if (provider.table !== 'Google' || key !== 'gemini4neon' ||
      [...existing].some(match => key.includes(match) || match.includes(key))) return null;
    nameIncludes.push({ match: quote.model.toLowerCase(), rule: { type: 'multiplier', value: quote.value } });
  }
  const manualRatio = paid.get(baseline).value;
  if (manualRatio === profile.manualRatio && isDeepStrictEqual(nameIncludes, profile.nameIncludes)) return profile;
  const allowances = Array.from(paid.values(), ({ model, usd }) => model + ' $' + Number(usd.toFixed(6))).join(', ');
  const source = provider.pages[0].url;
  const notes = `ModelDial third-party estimate from ${source}, ${provider.table} tier ${provider.tier}. ` +
    `Monthly fee $${profile.monthlyFee}. Per-model API-equivalent USD per month: ${allowances}. ` +
    'Weekly allowances were converted by 52/12. Monthly pools were used as published. ' +
    'Multipliers divide the monthly fee by the applicable allowance. Shared allowances cannot be added. ' +
    'Realized value depends on workload, caching, and short-window quotas.' +
    (provider.table === 'Google' ? ' Hydrogen and Carbon proxy inputs are described in data/estimates.json.' : '');
  return { ...profile, manualRatio, defaultRule: { ...profile.defaultRule, value: manualRatio }, nameIncludes, notes };
}

module.exports = { officialRequests, estimateSource, managedModels, monthly, reconcilePublished };
