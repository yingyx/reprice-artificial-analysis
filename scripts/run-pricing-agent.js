'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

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
const config = { provider: { [provider]: { options } }, agent: { build: { steps: 12 } } };
const toolOutput = path.join(os.homedir(), '.local', 'share', 'opencode', 'tool-output', '*');

for (const id of process.argv.slice(2)) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) throw new Error('Invalid source id');
  const input = dir + '/tasks/' + id + '.json';
  const output = dir + '/results/' + id + '.json';
  const permissions = {
    '*': 'deny',
    read: { '*': 'deny', [input]: 'allow', ['**/' + input]: 'allow', [toolOutput]: 'allow' },
    external_directory: { '*': 'deny', [toolOutput]: 'allow' },
    edit: { '*': 'deny', [output]: 'allow', ['**/' + output]: 'allow' },
    webfetch: 'allow'
  };
  const log = fs.openSync(path.join(resultDir, id + '.log'), 'w');
  let result;
  try {
    result = spawnSync('timeout', ['--kill-after=10s', '7m', 'opencode', 'run', '--pure', '--agent', 'build', '--model', model,
      prompt + '\nRead ' + input + '. Write your verified result to ' + output + '.'], {
      stdio: ['ignore', log, log],
      env: { ...process.env, OPENCODE_CONFIG_CONTENT: JSON.stringify(config), OPENCODE_PERMISSION: JSON.stringify(permissions) }
    });
  } finally {
    fs.closeSync(log);
  }
  console.log(id + ': ' + (result.error?.message || 'OpenCode exit ' + (result.status ?? result.signal)));
  if (!fs.existsSync(output)) console.warn(id + ': no result recorded');
}
