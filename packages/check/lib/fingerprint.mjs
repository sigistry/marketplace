/*
 * Fingerprints of a folder of files.
 *
 * A fingerprint is built from git blob ids, so anyone can recompute it from the
 * public commit alone, without this tool:
 *
 *   git ls-tree -r <commit>:<plugin path>
 *
 * One line per file, sorted by path (as UTF-8 bytes):
 *
 *   <git blob id> <"f" file | "l" symbolic link> <path>\n
 *
 * The fingerprint is the first 22 characters (132 bits) of the base64url SHA-256
 * of those lines. The set of executable files has its own short code, because
 * Windows does not keep that bit.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** Length of a file code: 24 bits, enough to tell apart the files of one plugin. */
export const CODE = 4;
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('base64url');

export function blobId(buf) {
  return crypto.createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
}

const line = (e) => `${e.id} ${e.link ? 'l' : 'f'} ${e.path}\n`;

/** Short code of one file: enough to name what changed, never used as proof. */
export const fileCode = (e) => sha256(line(e)).slice(0, CODE);

// JavaScript compares UTF-16 units. That is the same order as UTF-8 bytes except with surrogate pairs.
const byPath = (a, b) => /[\ud800-\udfff]/.test(a.path + b.path) ? Buffer.compare(Buffer.from(a.path), Buffer.from(b.path))
  : a.path < b.path ? -1 : a.path > b.path ? 1 : 0;

/** Short code of a path, to say which files are meant to have Windows line endings. */
export const pathCode = (p) => sha256(p).slice(0, 5);

/** Short code of a commit: its first 30 bits. Tells apart the commits of one repository. */
export const commitCode = (sha) => Buffer.from(sha.slice(0, 8), 'hex').toString('base64url').slice(0, 5);

/** entries: [{ path, id, link, exec }] */
export function fingerprint(entries) {
  return sha256(entries.slice().sort(byPath).map(line).join('')).slice(0, 22);
}

export function execCode(entries) {
  const x = entries.filter((e) => e.exec && !e.link).sort(byPath).map((e) => e.path + '\n').join('');
  return x ? sha256(x).slice(0, 8) : '';
}

/** Parse `git ls-tree -r -z` output. Submodules are returned apart: git holds no files for them. */
export function parseLsTree(out) {
  const entries = [];
  const submodules = [];
  for (const row of out.split('\0')) {
    const m = row.match(/^(\d{6}) \w+ ([0-9a-f]+)\t([\s\S]*)$/);
    if (!m) continue;
    const p = m[3].normalize('NFC');
    if (m[1] === '160000') submodules.push(p);
    else entries.push({ path: p, id: m[2], link: m[1] === '120000', exec: m[1] === '100755' });
  }
  return { entries, submodules };
}

/**
 * Files Claude Code itself adds to an installed copy: `.in_use/<process id>` and
 * `.orphaned_at`. Only those exact shapes are skipped, so nothing can hide there.
 */
function isInstallerMarker(rel, stat, file) {
  if (stat.size > 4096 || !stat.isFile()) return false;
  if (/^\.in_use\/\d+$/.test(rel)) {
    const m = fs.readFileSync(file, 'utf8').match(/^\{"pid":(\d+)(?:,"procStart":"[\w :.,+-]{0,64}")?\}\s*$/);
    return !!m && m[1] === rel.slice(8);
  }
  if (rel === '.orphaned_at') return /^[\d\s.:TZ+-]*$/.test(fs.readFileSync(file, 'utf8'));
  return false;
}

/**
 * Read a folder from disk. Never follows a link out of the folder: a link is
 * recorded as a link, exactly as git does.
 * Returns { entries, unreadable }; each entry keeps `file`, its absolute path.
 */
export function readFolder(dir, { git = false } = {}) {
  const entries = [];
  const unreadable = [];
  const go = (abs, rel) => {
    let names;
    try { names = fs.readdirSync(abs); } catch { unreadable.push(rel || '.'); return; }
    for (const name of names) {
      const file = path.join(abs, name);
      const r = (rel ? `${rel}/${name}` : name).normalize('NFC');
      try {
        const st = fs.lstatSync(file);
        if (st.isDirectory()) {
          // A checkout has its own .git, which git never lists. An installed copy must not have one.
          if (r === '.git' && git) continue;
          go(file, r);
        } else if (st.isSymbolicLink()) {
          const target = Buffer.from(fs.readlinkSync(file).replace(/\\/g, process.platform === 'win32' ? '/' : '\\'));
          entries.push({ path: r, id: blobId(target), link: true, exec: false, file });
        } else if (st.isFile()) {
          if (isInstallerMarker(r, st, file)) continue;
          entries.push({ path: r, id: blobId(fs.readFileSync(file)), link: false, exec: !!(st.mode & 0o111), file });
        } else unreadable.push(r);
      } catch { unreadable.push(r); }
    }
  };
  go(dir, '');
  return { entries, unreadable };
}

/**
 * Other forms the same committed file can have on disk: Windows line endings, a
 * link written as text, or a Git LFS file where the commit holds only its pointer.
 */
export function alternativeIds(file) {
  const buf = fs.readFileSync(file);
  const out = [];
  if (buf.includes('\r\n') && !buf.subarray(0, 8000).includes(0))
    out.push({ id: blobId(Buffer.from(buf.toString('latin1').replace(/\r\n/g, '\n'), 'latin1')), why: 'line endings' });
  // Without permission to make links, Git for Windows writes a link as a small file holding its target.
  if (process.platform === 'win32' && buf.length < 1024 && !buf.includes('\n')) out.push({ id: blobId(buf), link: true, why: 'link' });
  const oid = crypto.createHash('sha256').update(buf).digest('hex');
  out.push({
    id: blobId(Buffer.from(`version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${buf.length}\n`)),
    why: 'Git LFS',
  });
  return out;
}
