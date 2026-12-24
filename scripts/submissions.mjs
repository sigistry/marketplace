// Pending submissions: one JSON file per plugin under submissions/, created by
// sigistry.com/submit. Each holds exactly one marketplace.json entry. They live
// in their own files so authors never edit the big manifest and two open
// submissions never conflict. After merge, fold-submissions.mjs moves them into
// marketplace.json.
//
// The entry is untrusted input that ends up in the manifest Claude Code reads,
// so only known fields with known shapes are accepted: an inline `hooks` or
// `mcpServers` block, for example, would bypass the checks that run on the
// plugin's own files.
import fs from 'node:fs';
import path from 'node:path';

const isText = (v, max) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;
const isUrl = (v) => isText(v, 300) && /^https:\/\/[^\s"'<>]+$/.test(v);

const FIELDS = {
  name: (v) => typeof v === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(v) && v !== 'verified', // sigistry.com/badge/verified.svg is taken
  description: (v) => isText(v, 1000),
  version: (v) => typeof v === 'string' && /^\d+\.\d+\.\d+(-[A-Za-z0-9.-]+)?(\+[A-Za-z0-9.-]+)?$/.test(v),
  author: (v) =>
    v !== null && typeof v === 'object' && isText(v.name, 100) &&
    (v.url === undefined || isUrl(v.url)) &&
    Object.keys(v).every((k) => k === 'name' || k === 'url'),
  source: (v) =>
    v !== null && typeof v === 'object' &&
    ['url', 'git-subdir'].includes(v.source) &&
    /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\.git$/.test(v.url ?? '') &&
    /^[0-9a-f]{40}$/.test(v.sha ?? '') &&
    (v.ref === undefined || /^[\w][\w./-]{0,200}$/.test(v.ref)) &&
    (v.source === 'git-subdir'
      ? /^[\w.-][\w./ -]{0,300}$/.test(v.path ?? '') && !v.path.split('/').includes('..')
      : v.path === undefined) &&
    Object.keys(v).every((k) => ['source', 'url', 'path', 'ref', 'sha'].includes(k)),
  category: (v) => typeof v === 'string' && /^[a-z][a-z-]{0,40}$/.test(v),
  license: (v) => isText(v, 60),
  strict: (v) => v === false,
};
const OPTIONAL = {
  homepage: isUrl,
  repository: isUrl,
  keywords: (v) => Array.isArray(v) && v.length <= 30 && v.every((k) => isText(k, 60)),
};

/** Reads every submission. Returns { entries: [{ file, entry }], problems: [string] }. */
export function readSubmissions(root, listedNames) {
  const dir = path.join(root, 'submissions');
  const entries = [];
  const problems = [];
  if (!fs.existsSync(dir)) return { entries, problems };
  const taken = new Set(listedNames);
  for (const file of fs.readdirSync(dir).sort()) {
    if (file === 'README.md') continue;
    const label = `submissions/${file}`;
    if (!file.endsWith('.json')) {
      problems.push(`${label}: only <plugin-name>.json files belong here`);
      continue;
    }
    let entry;
    try {
      entry = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    } catch (e) {
      problems.push(`${label}: not valid JSON (${e.message})`);
      continue;
    }
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      problems.push(`${label}: must be one plugin entry (a JSON object)`);
      continue;
    }
    const found = [];
    for (const [key, valid] of Object.entries(FIELDS)) {
      if (!valid(entry[key])) found.push(`${key} is missing or invalid`);
    }
    for (const [key, value] of Object.entries(entry)) {
      if (Object.hasOwn(FIELDS, key)) continue;
      if (!Object.hasOwn(OPTIONAL, key)) found.push(`unexpected field "${key}"`);
      else if (!OPTIONAL[key](value)) found.push(`${key} is invalid`);
    }
    if (file !== `${entry.name}.json`) found.push(`file must be named ${entry.name}.json`);
    if (taken.has(entry.name)) {
      found.push(`"${entry.name}" is already listed; to update it, edit its entry in .claude-plugin/marketplace.json`);
    }
    if (found.length > 0) problems.push(...found.map((f) => `${label}: ${f}`));
    else {
      taken.add(entry.name);
      entries.push({ file: path.join(dir, file), entry });
    }
  }
  return { entries, problems };
}
