#!/usr/bin/env node
// Content hash of the guard-daemon tree: sha256 over sorted relative paths + file bytes.
// install-root.sh writes it to <dest>/.tree-hash; server.mjs returns it from /health; check-guard-drift.mjs
// recomputes it from the repo and compares. The .tree-hash file itself is excluded.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const HASH_FILE = '.tree-hash';

function files(dir, rel = '') {
  const out = [];
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (r === HASH_FILE || e.name === 'node_modules') continue;
    if (e.isDirectory()) out.push(...files(dir, r));
    else if (e.isFile()) out.push(r);
  }
  return out;
}

export function treeHash(dir) {
  const h = crypto.createHash('sha256');
  for (const rel of files(dir).sort()) {
    h.update(rel); h.update('\0');
    h.update(fs.readFileSync(path.join(dir, rel))); h.update('\0');
  }
  return h.digest('hex');
}

export function installedTreeHash(dir) {
  try { return fs.readFileSync(path.join(dir, HASH_FILE), 'utf8').trim() || null; } catch { return null; }
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) console.log(treeHash(path.resolve(process.argv[2] || '.')));
