#!/usr/bin/env node
/*
 * Moves merged submissions/<name>.json files into .claude-plugin/marketplace.json
 * and deletes them. Run by the sync job in verify.yml after a merge to main; run
 * verify-plugins.mjs and generate-skills-index.mjs afterwards.
 * Refuses to touch anything if any submission is invalid.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readSubmissions } from './submissions.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifestPath = path.join(ROOT, '.claude-plugin', 'marketplace.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

const { entries, problems } = readSubmissions(ROOT, manifest.plugins.map((p) => p.name));
if (problems.length > 0) {
  for (const p of problems) console.error(`INVALID   ${p}`);
  process.exit(1);
}
if (entries.length === 0) {
  console.log('No pending submissions.');
  process.exit(0);
}
manifest.plugins.push(...entries.map((e) => e.entry));
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
for (const { file, entry } of entries) {
  fs.rmSync(file);
  console.log(`LISTED    ${entry.name}`);
}
