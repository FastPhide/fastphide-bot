#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { loadConfig, ROOT_DIR } from '../src/config.mjs';
import { listPersonas } from '../src/personas.mjs';
import { McpTokenStore } from '../src/mcp-auth.mjs';
import { runSetup, SetupError } from '../src/setup.mjs';

const usage = [
  'fastphide-bot setup [--help] [--non-interactive] [--mode host-inbox|openai|custom-http|command]',
  'fastphide-bot start | adapter | status | stats | personas | check',
  'fastphide-bot mcp-create-token [--name NAME] [--scopes read,reply,download,stats] [--chats ID,ID]',
  'fastphide-bot mcp-list-tokens | mcp-revoke-token ID',
].join('\n');

const csv = value => value?.split(',').map(item => item.trim());

export async function runCli([command, ...args], options = {}) {
  const { store = new McpTokenStore(options.dataDir), getConfig = loadConfig } = options;
  switch (command) {
    case 'setup': return runSetup(args, { ...options, store });
    case 'start': return (await import('../src/index.mjs')).main();
    case 'adapter':
      await import('../src/antigravity-adapter.mjs');
      return;
    case 'status':
    case 'stats': {
      const { host, port } = getConfig().server;
      const hostname = host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '[::1]' : host.includes(':') ? '[' + host + ']' : host;
      const route = command === 'stats' ? 'stats' : 'logs';
      const response = await fetch('http://' + hostname + ':' + port + '/api/' + route,
        { signal: AbortSignal.timeout(5000), redirect: 'error' });
      if (!response.ok) throw new Error('Admin unavailable');
      return (await response.json())[command];
    }
    case 'personas': return listPersonas();
    case 'mcp-create-token': {
      const { values } = parseArgs({ args, options: {
        name: { type: 'string' }, scopes: { type: 'string' }, chats: { type: 'string' },
      } });
      return store.create({ name: values.name, scopes: csv(values.scopes), allowedChatIds: csv(values.chats) });
    }
    case 'mcp-list-tokens': return store.list();
    case 'mcp-revoke-token':
      if (args.length !== 1) throw new Error('Expected one token ID');
      return store.revoke(args[0]);
    case 'check': {
      const dirs = args.includes('--tests') ? ['src', 'bin', 'test'] : ['src', 'bin'];
      const files = dirs.flatMap(dir => fs.readdirSync(path.join(ROOT_DIR, dir))
        .filter(file => file.endsWith('.mjs')).map(file => path.join(dir, file)));
      for (const file of files) {
        const checked = spawnSync(process.execPath, ['--check', file], { cwd: ROOT_DIR, stdio: 'inherit' });
        if (checked.status !== 0) throw new Error('Syntax check failed');
      }
      console.log('Syntax OK (' + files.length + ' modules)');
      return;
    }
    case undefined:
    case 'help':
    case '--help':
      return console.log(usage);
    default:
      throw new Error('Unknown command');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  try {
    const output = await runCli(process.argv.slice(2));
    if (output !== undefined) process.stdout.write(JSON.stringify(output, null, 2) + '\n');
  } catch (err) {
    const safe = err instanceof SetupError ||
      /^(Invalid (scopes|allowedChatIds|token name)|Unknown token ID|Expected one token ID|Syntax check failed)/.test(err.message);
    console.error(safe ? err.message : 'Command failed. Check arguments, local service and configuration.\n' + usage);
    process.exitCode = 1;
  }
}
