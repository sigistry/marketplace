import { SIGNALS } from './signals.mjs';

const WORDS = {
  changed: ['CHANGED', 31], unreadable: ['UNREADABLE', 31], extra: ['ADDED FILES', 33], unreached: ['COULD NOT ASK', 33], unconfirmed: ['NOT CONFIRMED', 33], unknown: ['SOURCE UNKNOWN', 33],
  accepted: ['CHANGE ACCEPTED', 36], matches: ['MATCHES ITS SOURCE', 36], reviewed: ['MATCHES REVIEWED CODE', 32], yours: ['YOUR SETTINGS', 90],
};
const ORDER = Object.keys(WORDS);
// Names come from files other people wrote: strip anything a terminal would act on.
const safe = (s) => String(s).replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069]/g, '?');

export function render({ results, problems, offline }, { color, all }) {
  const paint = (n, s) => (color ? `\u001b[${n}m${s}\u001b[0m` : s);
  const out = [];
  const count = (s) => results.filter((r) => r.status === s).length;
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
    if (r.missing) {
      const shown = all ? r.missing : r.missing.slice(0, 6);
      for (const f of shown) out.push(`${pad}  ${paint(c, '-')} ${safe(f)} is missing`);
      if (shown.length < r.missing.length) out.push(`${pad}  and ${r.missing.length - shown.length} more missing (--all shows them)`);
    }
    if (r.match && r.status !== 'changed') out.push(`${pad}${paint(90, `${safe(r.match.repo)}${r.match.path ? '/' + safe(r.match.path) : ''} at ${r.match.commit.slice(0, 7)}, ${r.match.date}${r.review ? `; reviewed ${r.review.date}` : ''}`)}`);
    if (r.note) out.push(`${pad}${paint(33, 'note:')} ${safe(r.note)}`);
    for (const s of r.later) out.push(`${pad}${paint(s.canChange ? 33 : 90, 'later:')} ${SIGNALS[s.code].text} ${paint(90, `(${safe(s.what)})`)}`);
  }
  const moving = results.filter((r) => r.later.some((s) => s.canChange)).length;
  out.push('');
  out.push([
    `${results.length} checked`, count('changed') ? paint(31, `${count('changed')} changed`) : '0 changed',
    `${count('reviewed')} match reviewed code`, `${count('matches')} match their public source, not reviewed`,
    `${count('unknown') + count('unconfirmed') + count('unreached')} not confirmed`, `${moving} can fetch different code later`,
    ...(count('extra') ? [`${count('extra')} with added files`] : []), ...(count('unreadable') ? [paint(31, `${count('unreadable')} unreadable`)] : []),
  ].join(', ') + '.');
  for (const p of problems) out.push(paint(31, safe(p)));
  if (count('unreached')) out.push(paint(33, 'Some sources did not answer, so this check is not complete. Try again when you are online.'));
  out.push(paint(90, `${offline ? 'Checked without the network.' : 'Compared with the public source of each plugin just now.'} A match means "same files", not "safe".`));
  return out.join('\n');
}
