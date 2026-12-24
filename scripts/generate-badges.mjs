#!/usr/bin/env node
/*
 * Writes badges/<plugin-id>.svg for every plugin in .claude-plugin/verified.json,
 * plus the generic badges/verified.svg. sigistry.com/badge/<id>.svg serves these
 * files from main, so a badge follows verified.json without a website deploy.
 *
 * The output must stay byte identical to the website repo's
 * scripts/generate-badges.js, whose static copies are the fallback when GitHub
 * is unreachable. Change both together.
 *
 * A plugin that leaves verified.json keeps a badge file that reads "not
 * verified". Deleting the file would make GitHub answer 404, and the website
 * would then fall back to its last static copy, which may still say "verified".
 *
 * Pure Node, no dependencies.
 * Usage: node scripts/generate-badges.mjs           write what changed
 *        node scripts/generate-badges.mjs --check   write nothing, exit 1 if out of date
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VERIFIED = path.join(ROOT, '.claude-plugin', 'verified.json');
const OUT_DIR = path.join(ROOT, 'badges');
const CHECK = process.argv.includes('--check');

// Same shape the website's nginx location accepts. It also keeps ids safe as file names.
const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const GENERIC = 'verified';

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
const escapeXml = (s) => s.replace(/[&<>"]/g, (c) => ESCAPES[c]);

// Shields-style flat badge. Widths approximate 11px Verdana at ~6.5px/char.
function badgeSvg(value, valueBg, valueFg) {
  const label = 'Sigistry';
  const width = (s) => Math.round(s.length * 6.5 + 10);
  const labelW = width(label);
  const valueW = width(value);
  const total = labelW + valueW;
  const text = escapeXml(value);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${total}" height="20" role="img" aria-label="${label}: ${text}">
  <title>${label}: ${text}</title>
  <clipPath id="r"><rect width="${total}" height="20" rx="3" fill="#fff"/></clipPath>
  <g clip-path="url(#r)">
    <rect width="${labelW}" height="20" fill="#24222a"/>
    <rect x="${labelW}" width="${valueW}" height="20" fill="${valueBg}"/>
  </g>
  <g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" font-size="11">
    <text x="${labelW / 2}" y="14">${label}</text>
    <text x="${labelW + valueW / 2}" y="14" fill="${valueFg}">${text}</text>
  </g>
</svg>
`;
}

const NOT_VERIFIED = badgeSvg('not verified', '#4a4652', '#ffffff');

function pluginBadge(info) {
  // Attested plugins (audited, not listed in the catalog) say "code-verified" in teal.
  const attested = info.tier === 'attested';
  if (info.status === 'verified') {
    // External plugins are verified at one commit, so the badge names it.
    const at = info.hosting === 'external' && info.commit ? ` @${info.commit.slice(0, 7)}` : '';
    return attested
      ? badgeSvg(`code-verified${at}`, '#5ac4c4', '#04201f')
      : badgeSvg(`verified${at}`, '#e8a55a', '#1a1206');
  }
  if (info.status === 'stale') {
    return badgeSvg(attested ? 'code outdated' : 'outdated', '#b5852f', '#1a1206');
  }
  return NOT_VERIFIED;
}

const { plugins } = JSON.parse(fs.readFileSync(VERIFIED, 'utf8'));
const wanted = new Map();
for (const [id, info] of Object.entries(plugins)) {
  if (!ID.test(id) || id === GENERIC) {
    console.error(`INVALID   plugin id ${JSON.stringify(id)} cannot have a badge; nothing written`);
    process.exit(1);
  }
  wanted.set(`${id}.svg`, pluginBadge(info));
}
wanted.set(`${GENERIC}.svg`, badgeSvg('verified', '#e8a55a', '#1a1206'));

const existing = fs.existsSync(OUT_DIR) ? fs.readdirSync(OUT_DIR) : [];
for (const file of existing) {
  if (file.endsWith('.svg') && !wanted.has(file)) wanted.set(file, NOT_VERIFIED);
}

const onDisk = new Set(existing);
const changed = [...wanted].filter(
  ([file, svg]) => !onDisk.has(file) || fs.readFileSync(path.join(OUT_DIR, file), 'utf8') !== svg,
);

if (!CHECK) fs.mkdirSync(OUT_DIR, { recursive: true });
for (const [file, svg] of changed) {
  if (!CHECK) fs.writeFileSync(path.join(OUT_DIR, file), svg);
  console.log(`${CHECK ? 'OUTDATED ' : 'WROTE    '} badges/${file}`);
}
console.log(`${wanted.size} badge(s), ${changed.length} ${CHECK ? 'out of date' : 'written'}.`);
if (CHECK && changed.length > 0) process.exit(1);
