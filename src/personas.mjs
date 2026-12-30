import fs from 'node:fs';
import path from 'node:path';
import { ROOT_DIR } from './config.mjs';

export const PERSONAS_DIR = path.join(ROOT_DIR, 'personas');
const MAX_BYTES = 64 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true });

// Only open directory entries we discovered ourselves, never a caller-supplied path.
function discover(dir) {
  if (!fs.existsSync(dir)) return [];
  const personas = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const name = entry.name;
    if (!entry.isFile() || name.startsWith('.') || !/\.md$/i.test(name) || /^readme\.md$/i.test(name)) continue;
    const file = path.join(dir, name);
    try {
      if (fs.statSync(file).size > MAX_BYTES) continue;
      const bytes = fs.readFileSync(file);
      if (bytes.length > MAX_BYTES) continue;
      const prompt = utf8.decode(bytes).trim();
      if (!prompt) continue;
      const id = name.slice(0, -3);
      const title = prompt.match(/^#\s+(.+)$/m)?.[1]?.trim() || id;
      personas.push({ id, name: title, prompt });
    } catch (err) {
      // An editor may be replacing the file. Ignore invalid UTF-8 as well.
      if (err.code !== 'ENOENT' && err.code !== 'ERR_ENCODING_INVALID_ENCODED_DATA') throw err;
    }
  }
  return personas.sort((a, b) => a.id.localeCompare(b.id));
}

export function listPersonas(dir = PERSONAS_DIR) {
  return discover(dir).map(({ id, name }) => ({ id, name }));
}

export function applyPersona(ai, dir = PERSONAS_DIR) {
  const all = discover(dir);
  const persona = all.find(p => p.id === ai.personaId) || all.find(p => p.id === 'default');
  return {
    ...ai,
    personaId: persona?.id || '',
    systemPrompt: [ai.systemPrompt, persona?.prompt].filter(Boolean).join('\n\n'),
  };
}
