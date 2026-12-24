/*
 * What an installed copy looks like when a plugin's folder holds links.
 *
 * Git stores a link as a link. When Claude Code copies a plugin out of its
 * repository it does this instead (seen with version 2.1.358):
 *
 *   the link leads to a place inside the plugin        it stays a link, with its text made short
 *   it leaves the plugin but stays in the repository   the files it leads to are copied in its place
 *   it leaves the repository, or goes round in circles it is left out
 *   it leads nowhere                                   it stays as it was, unless it points out of the plugin
 *
 * So the same commit gives a second, equally genuine set of files. Everything
 * here comes from the commit alone, never from the computer being checked.
 */
import path from 'node:path';
import { blobId } from './fingerprint.mjs';

const posix = path.posix;
const LIMIT = 20000;

/**
 * all: every entry of the repository at one commit. dir: the plugin's folder.
 * read(id): the text of a link. wide: whether links may reach the rest of the repository.
 * Returns { entries, self }, or null when the folder is too large. `self` is
 * true when nothing outside the plugin's folder played a part.
 */
export function installedForm(all, dir, read, { wide = true } = {}) {
  const files = new Map();
  const folders = new Map([['', []]]);
  const folder = (d) => {
    if (folders.has(d)) return folders.get(d);
    const kids = [];
    folders.set(d, kids);
    folder(d.includes('/') ? posix.dirname(d) : '').push(d);
    return kids;
  };
  for (const e of all) { files.set(e.path, e); folder(e.path.includes('/') ? posix.dirname(e.path) : '').push(e.path); }
  const inside = (p, base) => base === '' || p === base || p.startsWith(base + '/');
  let self = true;

  /** Where a path really leads: { at }, or { lost } when it leads nowhere, or null when it leaves the repository or never ends. */
  const follow = (p) => {
    let at = [];
    const todo = p.split('/');
    let hops = 0;
    while (todo.length) {
      const part = todo.shift();
      if (part === '' || part === '.') continue;
      if (part === '..') { if (!at.length) return null; at.pop(); continue; }
      const next = [...at, part].join('/');
      const e = files.get(next);
      if (e?.link) {
        const to = read(e.id);
        if (typeof to !== 'string' || to.startsWith('/') || ++hops > 40) return null;
        todo.unshift(...to.normalize('NFC').split('/'));
      } else if (e || folders.has(next)) {
        if (e && todo.some((x) => x !== '' && x !== '.')) return { lost: true };
        at.push(part);
      } else return { lost: true };
    }
    return { at: at.join('/') };
  };

  const out = [];
  const copy = (from, to, root, rootTo, stack) => {
    for (const p of folders.get(from) ?? []) {
      if (out.length > LIMIT) return;
      const dest = to ? `${to}/${posix.basename(p)}` : posix.basename(p);
      const e = files.get(p);
      if (!e) { copy(p, dest, root, rootTo, stack); continue; }
      if (!e.link) { out.push({ ...e, path: dest }); continue; }
      const text = read(e.id);
      if (typeof text !== 'string') { self = false; continue; }
      const end = follow(p);
      if (!end) { self = false; continue; }
      if (end.lost) {
        // The answer can change when the rest of the repository does.
        if (!text.startsWith('/') && !posix.join(posix.dirname(dest), text).startsWith('..')) out.push({ ...e, path: dest });
        self = false;
        continue;
      }
      if (inside(end.at, root)) {
        const target = root === '' ? end.at : end.at.slice(root.length + 1);
        const short = posix.relative(posix.dirname(dest), posix.join(rootTo || '.', target || '.')) || '.';
        out.push({ ...e, path: dest, ...(short === text.normalize('NFC') ? {} : { id: blobId(Buffer.from(short)) }) });
        continue;
      }
      self = false;
      if (!wide) continue;
      const target = files.get(end.at);
      if (target) { out.push({ ...target, path: dest }); continue; }
      if (inside(p, end.at) || inside(dir, end.at) || stack.includes(end.at) || stack.length > 12) continue;
      copy(end.at, dest, end.at, dest, [...stack, end.at]);
    }
  };
  copy(dir, '', dir, '', [dir]);
  return out.length > LIMIT ? null : { entries: out, self };
}
