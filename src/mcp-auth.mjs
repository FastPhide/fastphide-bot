import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { DATA_DIR } from './config.mjs';
import { readRecords, updateRecords } from './storage.mjs';

export const SCOPES = ['read', 'reply', 'download', 'stats'];
const digest = token => createHash('sha256').update(token).digest();

function metadata({ hash, ...info }) {
  return info;
}

export function allowsChat(token, chatId) {
  return !token.allowedChatIds.length || token.allowedChatIds.includes(chatId);
}

export class McpTokenStore {
  constructor(dataDir = DATA_DIR) {
    this.file = path.join(dataDir, 'mcp-tokens.json');
  }

  create({ name = 'MCP', scopes = ['read'], allowedChatIds = [] } = {}) {
    if (typeof name !== 'string' || !name.trim() || name.length > 100) throw new Error('Invalid token name');
    if (!Array.isArray(scopes) || !scopes.length || scopes.some(s => !SCOPES.includes(s))) {
      throw new Error('Invalid scopes. Choose read, reply, download or stats.');
    }
    if (!Array.isArray(allowedChatIds) || allowedChatIds.some(id => typeof id !== 'string' || !id.trim())) {
      throw new Error('Invalid allowedChatIds');
    }
    const token = 'fp_' + randomBytes(32).toString('base64url');
    const info = {
      id: randomUUID(), name: name.trim(), scopes: [...new Set(scopes)],
      allowedChatIds: [...new Set(allowedChatIds.map(id => id.trim()))],
      enabled: true, createdAt: new Date().toISOString(), revokedAt: null,
    };
    updateRecords(this.file, rows => [...rows, { ...info, hash: digest(token).toString('hex') }]);
    return { ...info, token };
  }

  list() {
    return readRecords(this.file).map(metadata);
  }

  verify(token) {
    if (typeof token !== 'string' || !token) return null;
    const hash = digest(token);
    const found = readRecords(this.file).find(row => row.enabled && !row.revokedAt &&
      timingSafeEqual(hash, Buffer.from(row.hash, 'hex')));
    return found ? metadata(found) : null;
  }

  toggle(id) {
    return this.change(id, row => {
      if (row.revokedAt) throw new Error('Token revoked');
      row.enabled = !row.enabled;
    });
  }

  revoke(id) {
    return this.change(id, row => {
      row.enabled = false;
      row.revokedAt ||= new Date().toISOString();
    });
  }

  change(id, edit) {
    let info;
    updateRecords(this.file, rows => {
      const row = rows.find(r => r.id === id);
      if (!row) throw new Error('Unknown token ID');
      edit(row);
      info = metadata(row);
      return rows;
    });
    return info;
  }
}
