'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function readResponse(events) {
  let text = '';
  for (const line of events.split(/\r?\n/)) {
    try {
      const event = JSON.parse(line);
      if (event?.type === 'text' && typeof event.part?.text === 'string' && event.part.text.trim()) {
        text = event.part.text.trim();
      }
    } catch {
      // OpenCode may print a notice outside the event stream.
    }
  }
  const json = text.match(/(?:^|\n)```(?:json)?[^\S\n]*\n([\s\S]*?)\n```\s*$/i)?.[1] || text;
  const response = JSON.parse(json);
  if (!['unchanged', 'update', 'incomplete'].includes(response?.status)) throw new Error('No pricing response');
  return response;
}

const dir = 'dist/pricing';
const resultDir = path.join(dir, 'results');
const model = process.env.AGENT_MODEL;
if (!model?.includes('/') || !process.env.AGENT_API_KEY) {
  throw new Error('Configure AGENT_MODEL and AGENT_API_KEY for pricing research');
}
fs.mkdirSync(resultDir, { recursive: true });
const prompt = fs.readFileSync('.github/update-sources-prompt.md', 'utf8');
const provider = process.env.AGENT_PROVIDER_ID || model.split('/')[0];
const options = { apiKey: '{env:AGENT_API_KEY}' };
if (process.env.AGENT_BASE_URL) options.baseURL = process.env.AGENT_BASE_URL;
const config = { provider: { [provider]: { options } }, agent: { build: { steps: 8, prompt } } };
const dataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
const toolOutput = path.join(dataHome, 'opencode', 'tool-output', '*');
const permissions = {
  '*': 'deny',
  // OpenCode checks the external directory by absolute path and the read by worktree-relative path.
  read: { '*': 'deny', [path.relative(process.cwd(), toolOutput).split(path.sep).join('/')]: 'allow' },
  external_directory: { '*': 'deny', [toolOutput.split(path.sep).join('/')]: 'allow' },
  webfetch: 'allow'
};

const MAX_ATTEMPTS = 2;
const ATTEMPT_TIMEOUT = '8m';

for (const id of process.argv.slice(2)) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) throw new Error('Invalid source id');
  const input = dir + '/tasks/' + id + '.json';
  const output = dir + '/results/' + id + '.json';
  const task = fs.readFileSync(input, 'utf8');
  const logFile = path.join(resultDir, id + '.log');
  fs.writeFileSync(logFile, '', 'utf8');
  let response = null;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const args = ['--kill-after=10s', ATTEMPT_TIMEOUT, 'opencode', 'run', '--pure', '--agent', 'build',
      '--model', model, '--format', 'json', '--title', `Verify ${id} (attempt ${attempt})`];
    if (process.env.AGENT_VARIANT) args.push('--variant', process.env.AGENT_VARIANT);
    const log = fs.openSync(logFile, 'a');
    let result;
    try {
      result = spawnSync('timeout', args, {
        input: task,
        encoding: 'utf8',
        maxBuffer: 8 * 1024 * 1024,
        stdio: ['pipe', 'pipe', log],
        env: { ...process.env, OPENCODE_CONFIG_CONTENT: JSON.stringify(config), OPENCODE_PERMISSION: JSON.stringify(permissions) }
      });
      if (result.stdout) fs.writeFileSync(log, result.stdout);
    } finally {
      fs.closeSync(log);
    }
    console.log(`${id} (attempt ${attempt}): ${result.error?.message || 'OpenCode exit ' + (result.status ?? result.signal)}`);
    if (result.error || result.status !== 0) continue;
    try {
      response = readResponse(result.stdout);
      break;
    } catch {
      console.warn(`${id} (attempt ${attempt}): no valid JSON result recorded`);
    }
  }
  if (response) fs.writeFileSync(output, JSON.stringify(response, null, 2) + '\n', 'utf8');
}
