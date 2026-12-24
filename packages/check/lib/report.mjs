import { SIGNALS } from './signals.mjs';

const WORDS = {
  changed: ['CHANGED', 31], unreadable: ['UNREADABLE', 31], extra: ['ADDED FILES', 33], unrecorded: ['VERSION NOT RECORDED', 33], unknown: ['NO RECORD', 33],
  accepted: ['CHANGE ACCEPTED', 36], recorded: ['MATCHES PUBLIC COPY', 36], reviewed: ['MATCHES REVIEWED CODE', 32], yours: ['YOUR SETTINGS', 90],
};
const ORDER = Object.keys(WORDS);
// Names come from files other people wrote: strip anything a terminal would act on.
const safe = (s) => String(s).replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069]/g, '?');

export function render({ results, problems, index }, { color, all }) {
  const paint = (n, s) => (color ? `\u001b[${n}m${s}\u001b[0m` : s);
  const out = [];
  const count = (s) => results.filter((r) => r.status === s).length;
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  if (!results.length) out.push('Nothing to check: no plugins, skills, hooks or MCP servers were found.');
  const sorted = results.slice().sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status) || a.id.localeCompare(b.id));
  for (const r of sorted) {
    const [w, c] = WORDS[r.status];
    const kind = { plugin: 'plugin', skill: 'skill', hook: 'hook', mcp: 'MCP server', marketplace: 'marketplace list' }[r.kind];
    out.push(`${paint(c, w.padEnd(22))}${paint(1, safe(r.id))}  ${paint(90, `${kind}${r.version ? ' ' + safe(r.version) : ''}${r.enabled === false ? ', turned off' : ''}${r.agent === 'Claude Code' ? '' : ', ' + r.agent}`)}`);
    const pad = ' '.repeat(22);
    if (r.detail && r.status !== 'yours') out.push(pad + safe(r.detail));
    if (r.files?.length) {
      const shown = all ? r.files : r.files.slice(0, 6);
      for (const f of shown) out.push(`${pad}  ${paint(c, r.status === 'extra' ? '+' : '!')} ${safe(f)}`);
      if (shown.length < r.files.length) out.push(`${pad}  and ${r.files.length - shown.length} more (--all shows them)`);
    }
    if (r.status === 'changed' && r.files === null) out.push(`${pad}This plugin is too large for the database to name the files.`);
    if (r.missing) out.push(`${pad}  ${plural(r.missing, 'published file')} missing or altered`);
    if (r.match && r.status !== 'changed') out.push(`${pad}${paint(90, `${safe(r.match.repo)}${r.match.path ? '/' + safe(r.match.path) : ''} at ${r.match.commit.slice(0, 7)}, ${r.match.date}${r.review ? `; reviewed ${r.review.date}` : ''}`)}`);
    for (const s of r.later) out.push(`${pad}${paint(s.canChange ? 33 : 90, 'later:')} ${SIGNALS[s.code].text} ${paint(90, `(${safe(s.what)})`)}`);
  }
  const moving = results.filter((r) => r.later.some((s) => s.canChange)).length;
  out.push('');
  out.push([
    `${results.length} checked`, count('changed') ? paint(31, `${count('changed')} changed`) : '0 changed',
    `${count('reviewed')} match reviewed code`, `${count('recorded')} match a public copy nobody has reviewed`,
    `${count('unknown') + count('unrecorded')} without a record`, `${moving} can fetch different code later`,
    ...(count('extra') ? [`${count('extra')} with added files`] : []), ...(count('unreadable') ? [paint(31, `${count('unreadable')} unreadable`)] : []),
  ].join(', ') + '.');
  for (const p of problems) out.push(paint(31, safe(p)));
  out.push(paint(90, `Database of ${index.date}: ${index.plugins.toLocaleString('en-US')} plugins. Checked offline. A match means "same files", not "safe".`));
  return out.join('\n');
}
