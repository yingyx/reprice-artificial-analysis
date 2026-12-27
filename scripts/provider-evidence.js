'use strict';

const NUMBER = '[0-9][0-9,.]*';
const number = value => Number(value.replaceAll(',', ''));
const modelKey = value => value.toLowerCase().replace(/[^a-z0-9]/g, '');

function plainText(html) {
  return html.replace(/<!--[^]*?-->|<(script|style)\b[^>]*>[^]*?<\/\1>/gi, '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(#x[0-9a-f]+|#\d+|amp|nbsp|ndash|mdash|times|dollar);/gi, (entity, value) => {
      if (value.startsWith('#')) {
        const point = value[1].toLowerCase() === 'x' ? parseInt(value.slice(2), 16) : Number(value.slice(1));
        return point <= 0x10ffff ? String.fromCodePoint(point) : entity;
      }
      return { amp: '&', nbsp: ' ', ndash: '–', mdash: '—', times: '×', dollar: '$' }[value.toLowerCase()];
    }).replace(/\s+/g, ' ').trim();
}

function tables(html) {
  const body = html.replace(/<!--[^]*?-->|<(script|style)\b[^>]*>[^]*?<\/\1>/gi, '');
  return Array.from(body.matchAll(/<table\b[^>]*>([^]*?)<\/table>/gi), match => ({
    wrapper: body.slice(Math.max(0, match.index - 450), match.index),
    rows: Array.from(match[1].matchAll(/<tr\b[^>]*>([^]*?)<\/tr>/gi), row => (
      Array.from(row[1].matchAll(/<t[dh]\b[^>]*>([^]*?)<\/t[dh]>/gi), cell => plainText(cell[1]))
    )).filter(row => row.length)
  })).filter(table => table.rows.length >= 2);
}

function numeric(text, pattern) {
  const hit = new RegExp(pattern, 'i').exec(text);
  return hit ? number(hit[1]) : null;
}

function modelDialRecord(text, header, poolPeriod) {
  const period = /tokens?\s*\/\s*mo|亿\s*token\s*\/\s*月/i.test(text) ? 'month'
    : /tokens?\s*\/\s*(?:wk|week)|亿\s*token\s*\/\s*周/i.test(text) ? 'week'
      : poolPeriod || (/weekly|每周/i.test(header) ? 'week' : 'month');
  const dollars = numeric(text, '(?:API equiv\\.?|API 等值)\\s*[≈~]?\\s*\\$(' + NUMBER + ')');
  const amount = '^\\s*[≈~]\\s*(' + NUMBER + ')';
  const hundreds = numeric(text, amount + '\\s*(?:[×x]\\s*100M\\s*tokens?\\b|亿\\s*token\\b)') ??
    (/100M\s*tokens?|亿\s*token/i.test(header) ? numeric(text, amount + '(?=\\s|$)') : null);
  return {
    period,
    usd: dollars,
    millionTokens: hundreds === null ? null : hundreds * 100,
    ...(dollars === null && hundreds === null ? { availability: text } : {})
  };
}

function cleanModelDialLabel(text) {
  return String(text || '')
    .replace(/\s*(?:Chart default|图表默认)\s*$/i, '')
    .trim();
}

function modelDial(html, provider) {
  const table = tables(html).find(item => item.wrapper
    .includes('aria-label="' + provider.table + ' allowances,'));
  if (!table) return null;
  const [header, ...rows] = table.rows;
  if (!/weekly|monthly|每周|月/i.test(header[0])) return null;
  const columns = header.map(cell => cell.split(/[$¥€£]/, 1)[0].replace(/Recommended|推荐/g, '').trim());
  const col = columns.indexOf(provider.tier);
  if (col < 1) return null;
  const currency = header[col].match(/[$¥€£]/)?.[0] || null;
  const fee = numeric(header[col], '[$¥€£](' + NUMBER + ')');
  const models = {};
  for (const row of rows) {
    if (row.length !== header.length || !row[0]) return null;
    const model = cleanModelDialLabel(row[0]);
    const key = modelKey(model);
    if (!key || Object.hasOwn(models, key)) return null;
    models[key] = { model, ...modelDialRecord(row[col], header[0], provider.poolPeriod) };
  }
  return { fee, currency, models };
}

function openCodeConsoleModels(html, tier) {
  const table = tables(html).find(({ rows: [header] }) => header[0] === 'Model' &&
    header.includes('Est. requests / 5 hr') && header.at(-1) === 'Monthly limit');
  if (!table) return null;
  const tierName = tier === 'go-plus' ? 'Go Plus' : 'Go';
  const field = new RegExp('\\b' + tierName + ':\\s*(\\$?' + NUMBER + '|∞)(?=\\s|;|$)');
  const models = {};
  for (const [model, , requests, limit] of table.rows.slice(1)) {
    if (!model) continue; // The chart legend is rendered as an unlabeled table row.
    const cap = limit?.match(field)?.[1];
    const window = requests?.match(field)?.[1];
    const key = model.toLowerCase();
    if (!cap || !window || Object.hasOwn(models, key)) return null;
    models[key] = {
      model, period: 'month',
      usd: cap.startsWith('$') ? number(cap.slice(1)) : null,
      ...(cap === '∞' && { availability: 'Unlimited' }),
      requestsPerFiveHours: window === '∞' ? 'Unlimited' : number(window)
    };
  }
  return Object.keys(models).length ? models : null;
}

function monthlyCredits(html, provider, consoleHtml = '') {
  const needle = provider.group === 'opencode' ? 'Monthly limit' : 'Monthly credits';
  const all = tables(html);
  const selected = all.filter(table => table.rows[0].at(-1) === needle &&
    (provider.group !== 'opencode' || table.wrapper.includes('data-plan-panel="' + provider.tier + '"')));
  const models = selected.length ? {} :
    provider.group === 'opencode' ? openCodeConsoleModels(consoleHtml, provider.tier) : null;
  if (!models) return null;
  for (const { rows } of selected) {
    for (const [model, ...cells] of rows.slice(1)) {
      // Context bands share a normalized model name but have different rates.
      const key = model.toLowerCase();
      if (!key || Object.hasOwn(models, key)) return null;
      const quota = cells.at(-1);
      const usd = numeric(quota, '^\\$(' + NUMBER + ')$');
      models[key] = { model, period: 'month', usd, rates: cells.slice(0, -1),
        ...(usd === null ? { availability: quota } : {}) };
    }
  }
  if (provider.group !== 'opencode') {
    const offers = all.filter(table => table.rows[0].some(cell => cell === 'Context') &&
      table.rows[0].some(cell => /^input/i.test(cell)))
      .flatMap(table => table.rows.slice(1).filter(row => /%|discount|preview|free/i.test(row.join(' '))))
      .sort();
    const fee = numeric(plainText(html), '\\bYour\\s*\\$(' + NUMBER + ')\\s+buys\\b');
    return { fee, currency: fee === null ? null : '$', models, offers };
  }
  const plan = all.find(table => table.rows[0][0] === 'Plan' && table.rows[0][1] === 'Price');
  const planFee = plan?.rows.slice(1).find(row => row[0].toLowerCase().replaceAll(' ', '-') === provider.tier)?.[1];
  const fee = numeric(planFee || '', '^\\$(' + NUMBER + ')');
  const requests = all.find(table => /Requests per month/i.test(table.rows[0].at(-1)) &&
    table.wrapper.includes('data-plan-panel="' + provider.tier + '"'));
  return { fee, currency: fee === null ? null : '$', models, requests: requests?.rows.slice(1).sort() };
}

function quotaRange(html, label) {
  const row = tables(html).flatMap(table => table.rows).find(row => modelKey(row[0]) === modelKey(label));
  const range = row?.[1]?.match(/([\d,]+)\s*[-–—]\s*([\d,]+)/);
  return range ? [number(range[1]), number(range[2])] : null;
}

function openAiRates(html) {
  const text = plainText(html);
  const rates = ['Input', 'Cached input', 'Output'].map(label =>
    numeric(text, '\\b' + label + '\\s*\\$(' + NUMBER + ')'));
  return rates.every(value => value > 0) ? rates : null;
}

function googleCoverage(html) {
  const table = tables(html).find(table => table.rows[0].some(cell => /Google AI Ultra/i.test(cell)));
  if (!table) return null;
  const pro = table.rows[0].findIndex(cell => /Google AI Pro/i.test(cell));
  const ultra = table.rows[0].findIndex(cell => /Google AI Ultra/i.test(cell));
  const coverage = {};
  for (const [model, aliases] of [
    ['Gemini 4 Hydrogen', ['Gemini 4 Hydrogen', 'Gemini Hydrogen']],
    ['Gemini 4 Carbon', ['Gemini 4 Carbon', 'Gemini Carbon']]
  ]) {
    const keys = new Set(aliases.map(modelKey));
    const row = table.rows.find(row => keys.has(modelKey(row[0])));
    if (pro < 0 || ultra < 0 || !row || ![row[pro], row[ultra]].every(cell => /[✅❌]/u.test(cell || ''))) return null;
    coverage[modelKey(model)] = { pro: row[pro].includes('✅'), ultra: row[ultra].includes('✅') };
  }
  return coverage;
}

function googleRates(html) {
  const table = tables(html).find(table =>
    table.rows.some(row => /^Gemini 4 Hydrogen\b/i.test(row[0])) &&
    table.rows.some(row => row.some(cell => /cache read/i.test(cell))));
  if (!table) return null;
  const rates = {};
  for (const [label, type, region, price, cache] of table.rows) {
    const model = /^Gemini 4 (Hydrogen|Carbon)\b/i.exec(label);
    if (!model || /cyber/i.test(label) && !/starting/i.test(label)
        || !/^input\b/i.test(type) || region !== 'Global') continue;
    const usd = numeric(cache || '', '\\$(' + NUMBER + ')');
    if (!(usd > 0)) return null;
    const until = /through\s+([A-Za-z]+ \d{1,2}, \d{4})/i.exec(label);
    const next = /starting\s+([A-Za-z]+ \d{1,2}, \d{4})/i.exec(label);
    if (!until && !next && /\b(through|starting)\b/i.test(label)) return null;
    const date = value => new Date(value + ' UTC').toISOString().slice(0, 10);
    const key = modelKey(model[0]);
    (rates[key] ||= []).push({ usd, ...(until && { endsAt: date(until[1]) }), ...(next && { startsAt: date(next[1]) }) });
  }
  return rates.gemini4carbon?.length && rates.gemini4hydrogen?.length ? rates : null;
}

module.exports = { plainText, tables, modelKey, modelDial, monthlyCredits, quotaRange, openAiRates, googleCoverage, googleRates };
