const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
require('../src/content/extract.js');
const { readFlightRecords } = globalThis.RepriceAA.extract;
const pixelTolerance = 2;
const DEFAULT_PR_TITLE = 'fix: restore AA chart repricing';
const CONVENTIONAL_TITLE_RE = /^(?:feat|fix|refactor|perf|chore|docs|style|test|build|ci|revert)(?:\([a-z0-9][a-z0-9._/-]*\))?!?: [^\s\r\n][^\r\n]*$/;
const MAX_PR_TITLE_LENGTH = 72;

function readJson(dir, file) {
  return JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
}

function readBaseline(dir) {
  const confirmed = new Set(readJson(dir, 'confirmed.json'));
  const retry = readJson(dir, 'retry/report.json');
  const byFailure = new Map();
  for (const chart of retry.charts) {
    if (!confirmed.has(chart.chart) || chart.status !== 'regression') continue;
    const key = JSON.stringify([chart.stage, chart.anchor || chart.chart]);
    if (!byFailure.has(key)) byFailure.set(key, []);
    byFailure.get(key).push(chart);
  }
  const groups = [...byFailure.values()].sort((a, b) => b.length - a.length);
  return { retry, groups };
}

function readEvidence(before, file) {
  return file && fs.existsSync(path.join(before, file)) ? fs.readFileSync(path.join(before, file), 'utf8') : '';
}

function attribute(tag, name) {
  return tag.match(new RegExp(' ' + name + '="([^"]+)"'))?.[1];
}

function fitAxis(ticks, logarithmic) {
  if (ticks.length < 2) return null;
  const transform = logarithmic ? Math.log : value => value;
  const build = (a, b) => {
    const denom = transform(b.value) - transform(a.value);
    if (!Number.isFinite(denom) || !denom) return null;
    const slope = (b.pixel - a.pixel) / denom;
    if (!Number.isFinite(slope) || !slope) return null;
    return value => a.pixel + (transform(value) - transform(a.value)) * slope;
  };
  const exact = build(ticks[0], ticks.at(-1));
  if (exact && ticks.every(tick => Math.abs(exact(tick.value) - tick.pixel) <= pixelTolerance)) return exact;
  if (ticks.length < 4) return null;
  // Recharts can nudge an outer edge tick inward to avoid clipping at the SVG border.
  for (const [a, b] of [[ticks[0], ticks.at(-2)], [ticks[1], ticks.at(-1)], [ticks[1], ticks.at(-2)]]) {
    const pixelAt = build(a, b);
    if (!pixelAt) continue;
    const interior = ticks.slice(1, -1);
    if (!interior.every(tick => Math.abs(pixelAt(tick.value) - tick.pixel) <= pixelTolerance)) continue;
    const firstExpected = pixelAt(ticks[0].value);
    const lastExpected = pixelAt(ticks.at(-1).value);
    const dir = Math.sign(lastExpected - firstExpected);
    const firstErr = (ticks[0].pixel - firstExpected) * dir;
    const lastErr = (lastExpected - ticks.at(-1).pixel) * dir;
    const edgeOk = err => Math.abs(err) <= pixelTolerance || (err > 0 && err <= 16);
    if (edgeOk(firstErr) && edgeOk(lastErr)) return pixelAt;
  }
  return null;
}

function nativeGeometry(html, axes) {
  if (!axes.some(axis => /cost per .*task.*\bUSD\b/i.test(axis))) return null;
  const x = [], y = [];
  const points = new Map();
  for (const [, tag, body] of html.matchAll(/(<text\b[^>]*class="[^"]*recharts-cartesian-axis-tick-value[^"]*"[^>]*>)([\s\S]*?)<\/text>/g)) {
    const label = body.replace(/<[^>]*>/g, '').trim();
    if (!/^\$?-?\d[\d,]*(?:\.\d+)?%?$/.test(label)) continue;
    const value = Number(label.replace(/[$,%]/g, ''));
    if (label.startsWith('$')) x.push({ label, value, pixel: Number(attribute(tag, 'x')) });
    else if (attribute(tag, 'orientation') === 'left') y.push({ label, value, pixel: Number(attribute(tag, 'y')) });
  }
  for (const [tag] of html.matchAll(/<circle\b[^>]* data-chart-item-id="[^"]+"[^>]*>/g)) {
    const point = { x: Number(attribute(tag, 'cx')), y: Number(attribute(tag, 'cy')) };
    if (Number.isFinite(point.x) && Number.isFinite(point.y)) points.set(attribute(tag, 'data-chart-item-id'), point);
  }
  const costPixel = fitAxis(x, axes.some(axis => /log scale/i.test(axis)));
  const scorePixel = fitAxis(y, false);
  if (!costPixel || !scorePixel || points.size < 3) return null;
  return { points, costPixel, scorePixel, percent: y.every(tick => tick.label.endsWith('%')),
    ticks: { cost: x.map(tick => tick.label), score: y.map(tick => tick.label) } };
}

function matchesPoint(geometry, id, cost, score) {
  const point = geometry.points.get(id);
  return point && Math.abs(geometry.costPixel(cost) - point.x) <= pixelTolerance &&
    Math.abs(geometry.scorePixel(score) - point.y) <= pixelTolerance;
}

function matchRows(records, geometry) {
  const { points, costPixel, scorePixel, percent, ticks } = geometry;
  const visited = new WeakSet();
  let best;
  function visit(value, keyPath, parent) {
    if (!value || typeof value !== 'object' || visited.has(value)) return;
    visited.add(value);
    if (Array.isArray(value)) {
      const matches = new Map();
      for (const row of value) {
        const point = points.get(row?.id);
        if (!point) continue;
        for (const [costField, cost] of Object.entries(row)) {
          if (!/cost|price/i.test(costField) || !Number.isFinite(cost) ||
              !(Math.abs(costPixel(cost) - point.x) <= pixelTolerance)) continue;
          for (const [scoreField, score] of Object.entries(row)) {
            if (scoreField === costField || !Number.isFinite(score)) continue;
            for (const scale of percent ? [1, 100] : [1]) {
              if (!(Math.abs(scorePixel(score * scale) - point.y) <= pixelTolerance)) continue;
              const key = JSON.stringify([costField, scoreField, scale]);
              if (!matches.has(key)) matches.set(key, new Map());
              matches.get(key).set(row.id, row);
            }
          }
        }
      }
      const ranked = [...matches].sort((a, b) => b[1].size - a[1].size);
      const [mapping, rows] = ranked[0] || [];
      if (rows && rows.size >= Math.max(3, points.size / 2) && rows.size > (ranked[1]?.[1].size || 0) &&
          rows.size > (best?.matchedPoints || 0)) {
        const [costField, scoreField, scoreScale] = JSON.parse(mapping);
        if (new Set([...rows.values()].map(row => row[scoreField])).size >= 3) {
          best = { recordPath: keyPath, containerFields: parent && !Array.isArray(parent) ? Object.keys(parent) : null,
            costField, scoreField, scoreScale, scoreUnit: percent ? '%' : null,
            matchedPoints: rows.size, nativePoints: points.size, ticks,
            rowShape: Object.fromEntries(Object.entries(rows.values().next().value).map(([key, value]) =>
              [key, value && typeof value === 'object' ? Object.keys(value).slice(0, 12) : typeof value])),
            examples: [...rows.values()].slice(0, 3).map(row => ({
              id: row.id, name: row.shortName || row.name, score: row[scoreField], costUsd: row[costField]
            })) };
        }
      }
    }
    for (const [key, child] of Object.entries(value)) visit(child, keyPath.concat(key), value);
  }
  records.forEach((record, index) => visit(record, [String(index)]));
  return best;
}

function writeTriage(before, output, targetFile) {
  const { retry, groups } = readBaseline(before);
  const evidenceByPage = new Map();
  function evidenceFor(sample) {
    const page = retry.pages.find(page => sample.evidence.startsWith(page.evidence + '/'));
    const html = `retry/${sample.evidence}/chart.html`;
    const payload = page && `retry/${page.evidence}/aa-payload.txt`;
    const geometry = nativeGeometry(readEvidence(before, html), sample.axes || []);
    let records = [];
    if (payload && geometry) {
      if (!evidenceByPage.has(payload)) {
        // Artifact wrapping inserts literal newlines; serialized Flight line breaks are escaped.
        const raw = readEvidence(before, payload).replace(/[\r\n]/g, '');
        evidenceByPage.set(payload, readFlightRecords(raw));
      }
      records = evidenceByPage.get(payload);
    }
    const mapping = geometry && matchRows(records, geometry);
    let evidenceStatus = 'matched';
    if (!geometry) evidenceStatus = 'native coordinates unavailable';
    else if (!records.length) evidenceStatus = 'inline Flight records unavailable';
    else if (!mapping) evidenceStatus = 'no unambiguous inline row mapping';
    return { chart: sample.chart, stage: sample.stage, anchor: sample.anchor, axes: sample.axes,
      badge: sample.badge, nativeId: sample.sampleNativeId,
      html, payload, evidenceStatus, mapping, publicData: page?.publicData, extraction: page?.extraction };
  }
  const triage = groups.map((charts, index) => {
    const evidence = charts.map(evidenceFor);
    return {
      target: index + 1,
      occurrences: charts.length,
      evidence
    };
  });
  const ready = triage.filter(group => group.evidence.every(chart => chart.anchor && chart.mapping));
  const selected = ready.sort((a, b) => b.occurrences - a.occurrences ||
    b.evidence[0].mapping.matchedPoints - a.evidence[0].mapping.matchedPoints)[0] || null;
  fs.writeFileSync(output, triage.map(group => JSON.stringify(group)).join('\n') + '\n');
  fs.writeFileSync(targetFile, JSON.stringify(selected, null, 2) + '\n');
  return selected;
}

function nativeIdentity(chart) {
  return chart.anchor && JSON.stringify([chartRoute(chart.chart), chart.kind, chart.anchor, chart.title, chart.axes]);
}

function chartRoute(chart) {
  const route = chart.split(' | ', 1)[0];
  if (!/^\/(?:[a-z0-9-]+(?:\/[a-z0-9-]+)*)?$/i.test(route)) throw new Error('Invalid AA chart route: ' + route);
  return route;
}

function uniqueNativeCharts(charts) {
  const byNative = new Map();
  for (const chart of charts) {
    const key = nativeIdentity(chart);
    if (key) byNative.set(key, byNative.has(key) ? null : chart);
  }
  return byNative;
}

function mergeAfterRetry(after, afterRetry) {
  if (!afterRetry) return after;
  const pageByRoute = new Map((after.pages || []).map(page => [page.route, page]));
  for (const page of afterRetry.pages || []) pageByRoute.set(page.route, page);
  const chartById = new Map((after.charts || []).map(chart => [chart.chart, chart]));
  for (const chart of afterRetry.charts || []) chartById.set(chart.chart, chart);
  const pages = [...pageByRoute.values()];
  const charts = [...chartById.values()];
  const discovery = after.discovery?.error ? after.discovery : (afterRetry.discovery?.error ? afterRetry.discovery : (after.discovery || {}));
  let status;
  if (after.status === 'error' || afterRetry.status === 'error' || after.error || afterRetry.error) {
    status = 'error';
  } else if (discovery.error || pages.some(page => page.issues.length) || charts.some(chart => chart.status === 'site-unavailable')) {
    status = 'site-unavailable';
  } else if (charts.some(chart => chart.status === 'regression')) {
    status = 'regression';
  } else {
    status = 'pass';
  }
  return { ...after, status, discovery, pages, charts };
}

function loadVerificationContext(before, after, targetFile) {
  const { retry, groups } = readBaseline(before);
  const target = JSON.parse(fs.readFileSync(targetFile, 'utf8'));
  const selected = groups[target?.target - 1];
  if (!selected || selected.length !== target.evidence?.length ||
      selected.some((chart, index) => chart.chart !== target.evidence[index].chart)) {
    throw new Error('The selected repair target does not match a confirmed failure group.');
  }
  const baseline = new Map(readJson(before, 'initial/report.json').charts.map(chart => [chart.chart, chart]));
  for (const chart of retry.charts) {
    if (chart.status !== 'site-unavailable' || !baseline.has(chart.chart)) baseline.set(chart.chart, chart);
  }
  const scope = after.scope && new Set(after.scope);
  const baselineCharts = [...baseline.values()].filter(chart => !scope || scope.has(chartRoute(chart.chart)));
  const afterById = new Map((after.charts || []).map(chart => [chart.chart, chart]));
  const beforeById = new Map(baselineCharts.map(chart => [chart.chart, chart]));
  const beforeByNative = uniqueNativeCharts(baselineCharts);
  const afterByNative = uniqueNativeCharts(after.charts || []);
  const paired = new Map();
  for (const chart of baselineCharts) {
    let observed = afterById.get(chart.chart);
    if (!observed) {
      // AA can move the same scatter out of a tab, changing only its display identity.
      const key = nativeIdentity(chart);
      const sameNative = afterByNative.get(key);
      if (beforeByNative.get(key) === chart && sameNative && !beforeById.has(sameNative.chart)) observed = sameNative;
    }
    if (observed) paired.set(chart.chart, observed);
  }
  return { selected, scope, baselineCharts, paired };
}

function buildAfterRetryReport(before, afterDir, targetFile) {
  const after = readJson(afterDir, 'report.json');
  if (after.status === 'error' || after.discovery?.error) return null;
  const { selected, baselineCharts, paired } = loadVerificationContext(before, after, targetFile);
  const retryRoutes = new Set((after.pages || []).filter(page => page.issues.length).map(page => page.route));
  const retryCharts = new Map();
  const addChart = (chart, status = 'regression') => {
    if (!retryCharts.has(chart)) retryCharts.set(chart, { chart, status });
  };
  for (const chart of selected) {
    const observed = paired.get(chart.chart);
    if (!observed) retryRoutes.add(chartRoute(chart.chart));
    else if (observed.status !== 'pass' || !observed.verifiedCoordinates) addChart(observed.chart, observed.status === 'site-unavailable' ? 'site-unavailable' : 'regression');
  }
  const previousRegressions = new Set();
  for (const chart of baselineCharts) {
    const observed = paired.get(chart.chart);
    if (['pass', 'regression'].includes(chart.status) && !observed) {
      retryRoutes.add(chartRoute(chart.chart));
      continue;
    }
    if (!observed) continue;
    if (chart.status === 'pass' && observed.status !== 'pass') {
      addChart(observed.chart, observed.status === 'site-unavailable' ? 'site-unavailable' : 'regression');
    }
    if (chart.status === 'regression') {
      previousRegressions.add(observed.chart);
      if (chart.stage === 'repricing' && observed.stage === 'mount') {
        addChart(observed.chart, 'regression');
      }
    }
  }
  for (const chart of after.charts || []) {
    if (chart.status === 'site-unavailable') addChart(chart.chart, 'site-unavailable');
    else if (chart.status === 'regression' && !previousRegressions.has(chart.chart)) addChart(chart.chart, 'regression');
  }
  if (!retryRoutes.size && !retryCharts.size) return null;
  return {
    pages: [...retryRoutes].map(route => ({ route, issues: ['retry'] })),
    charts: [...retryCharts.values()]
  };
}

function verify(before, afterDir, targetFile, retryDir) {
  const rawAfter = readJson(afterDir, 'report.json');
  const afterRetry = retryDir ? readJson(retryDir, 'report.json') : null;
  const after = mergeAfterRetry(rawAfter, afterRetry);
  const { selected, scope, baselineCharts, paired } = loadVerificationContext(before, after, targetFile);
  if (!['pass', 'regression'].includes(after.status) || after.discovery?.error ||
      after.pages.some(page => page.issues.length) ||
      after.charts.some(chart => !['pass', 'regression'].includes(chart.status))) {
    throw new Error('The after-scan could not inspect all discovered pages and charts.');
  }
  if (scope && (selected.some(chart => !scope.has(chartRoute(chart.chart))) ||
      after.pages.length !== scope.size || after.pages.some(page => !scope.has(page.route)))) {
    throw new Error('The after-scan did not cover all selected routes.');
  }
  for (const chart of selected) {
    const observed = paired.get(chart.chart);
    if (observed?.status !== 'pass' || !observed.verifiedCoordinates) {
      throw new Error('A selected chart did not pass the after-scan: ' + chart.chart);
    }
  }
  const previousRegressions = new Set();
  for (const chart of baselineCharts) {
    const observed = paired.get(chart.chart);
    if (['pass', 'regression'].includes(chart.status) && !observed) {
      throw new Error('A previously inspected chart disappeared: ' + chart.chart);
    }
    if (chart.status === 'pass' && observed.status !== 'pass') {
      throw new Error('A previously passing chart failed: ' + chart.chart);
    }
    if (chart.status === 'regression') {
      previousRegressions.add(observed.chart);
      if (chart.stage === 'repricing' && observed.stage === 'mount') {
        throw new Error('An existing repricing failure now fails to mount: ' + chart.chart);
      }
    }
  }
  const remaining = after.charts.filter(chart => chart.status === 'regression');
  for (const chart of remaining) {
    if (!previousRegressions.has(chart.chart)) {
      throw new Error('The after-scan found a new regression: ' + chart.chart);
    }
  }
  return { fixed: selected.length, remaining: remaining.length };
}

function fingerprint(target) {
  const hash = crypto.createHash('sha256');
  for (const file of ['src/content/extract.js', 'src/content/chart-integration.js']) hash.update(fs.readFileSync(file));
  const charts = target.evidence.map(({ chart, anchor, stage, mapping }) => [
    chart, anchor, stage, mapping.recordPath.at(-1), mapping.idField, mapping.costField, mapping.scoreField, mapping.scoreScale
  ]).sort();
  return hash.update(JSON.stringify(charts)).digest('hex');
}

function needsFullVerification() {
  const file = 'src/content/chart-integration.js';
  if (execFileSync('git', ['diff', '--name-only', 'HEAD', '--', 'src/content/extract.js'], { encoding: 'utf8' }).trim()) return true;
  const stripRegistrations = text => text.replace(/^  var (?:TASK_CHARTS|RELEASE_ANCHORS) = [\s\S]*?^  [}\]];$/gm, '')
    .replace(/\r\n/g, '\n');
  return stripRegistrations(fs.readFileSync(file, 'utf8')) !==
    stripRegistrations(execFileSync('git', ['show', 'HEAD:' + file], { encoding: 'utf8' }));
}

function sanitizePrTitle(candidate) {
  if (typeof candidate !== 'string') return null;
  let title = candidate.trim().replace(/^`+([^`]+)`+$/, '$1').trim();
  if ((title.startsWith('"') && title.endsWith('"')) || (title.startsWith("'") && title.endsWith("'"))) {
    title = title.slice(1, -1).trim();
  }
  title = title.replace(/[\t ]+/g, ' ').replace(/\.$/, '').trim();
  if (!title || title.length > MAX_PR_TITLE_LENGTH || /[\x00-\x1f\x7f]/.test(title)) return null;
  return CONVENTIONAL_TITLE_RE.test(title) ? title : null;
}

function extractPrTitle(logText) {
  const texts = [];
  for (const line of String(logText || '').split(/\r?\n/)) {
    try {
      const event = JSON.parse(line);
      if (event?.type === 'text' && typeof event.part?.text === 'string' && event.part.text.trim()) {
        texts.push(event.part.text);
      }
    } catch {
      // Fall back to plain text logs below when not JSONL.
    }
  }
  const blocks = texts.length ? texts.slice().reverse() : [String(logText || '')];
  for (const block of blocks) {
    const lines = block.split(/\r?\n/).reverse();
    for (const line of lines) {
      const match = line.trim().match(/^(?:[-*]\s*)?(?:\*\*)?PR_TITLE(?:\*\*)?\s*:\s*(.+)$/i);
      if (match) {
        const valid = sanitizePrTitle(match[1]);
        if (valid) return valid;
      }
    }
    try {
      const fenced = block.match(/(?:^|\n)```(?:json)?[^\S\n]*\n([\s\S]*?)\n```\s*$/i)?.[1] || block.trim();
      const parsed = JSON.parse(fenced);
      const valid = sanitizePrTitle(parsed?.prTitle ?? parsed?.pr_title ?? parsed?.title);
      if (valid) return valid;
    } catch {
      // Ignore non-JSON assistant messages.
    }
  }
  return DEFAULT_PR_TITLE;
}

if (require.main === module) {
  const [, , mode, before, output, targetFile, extra] = process.argv;
  try {
    if (mode === 'triage') {
      const selected = writeTriage(before, output, targetFile);
      console.log(selected ? 'true' : 'false');
    } else if (mode === 'verify') {
      const { fixed, remaining } = verify(before, output, targetFile, extra);
      console.log(`Verified the selected repair on ${fixed} chart(s). Unresolved regressions in the verified scope: ${remaining}.`);
    } else if (mode === 'retry-report') {
      const report = buildAfterRetryReport(before, output, targetFile);
      if (report) fs.writeFileSync(extra, JSON.stringify(report, null, 2) + '\n');
      console.log(report ? 'true' : 'false');
    } else if (mode === 'fingerprint') {
      console.log(fingerprint(JSON.parse(fs.readFileSync(before, 'utf8'))));
    } else if (mode === 'needs-full') {
      console.log(needsFullVerification());
    } else if (mode === 'pr-title') {
      const text = before && fs.existsSync(before) ? fs.readFileSync(before, 'utf8') : '';
      console.log(extractPrTitle(text));
    } else if (mode === 'validate-title') {
      const text = before && fs.existsSync(before) ? fs.readFileSync(before, 'utf8') : '';
      console.log(sanitizePrTitle(text) || DEFAULT_PR_TITLE);
    } else throw new Error('Expected the triage, verify, retry-report, fingerprint, needs-full, pr-title, or validate-title command.');
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}

module.exports = {
  writeTriage, verify, mergeAfterRetry, buildAfterRetryReport, nativeGeometry, matchesPoint, chartRoute,
  DEFAULT_PR_TITLE, sanitizePrTitle, extractPrTitle
};
