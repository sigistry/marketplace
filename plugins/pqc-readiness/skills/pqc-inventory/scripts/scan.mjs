#!/usr/bin/env node
// pqc-readiness inventory scanner.
//
// Walks a directory and reports uses of public-key cryptography that a
// cryptographically relevant quantum computer (or a new mathematical attack)
// would break: RSA, finite-field and elliptic-curve Diffie-Hellman, ECDSA,
// EdDSA, JWT algorithms built on them, key material, and TLS settings. It
// also notes code that is already post-quantum ready.
//
// Read-only and offline: it never writes files, never runs other programs,
// and never opens a network connection. Private-key files are reported by
// location only; their contents are never printed.
//
// Usage: node scan.mjs [dir] [--json] [--max N] [--exclude <substring>]...

import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const excludes = args.flatMap((a, i) => (args[i - 1] === '--exclude' ? [a] : []));
const positional = args.filter((a, i) => !a.startsWith('--') && !['--max', '--exclude'].includes(args[i - 1]));
const root = path.resolve(positional[0] ?? '.');
const asJson = flag('--json');
const includeDocs = flag('--include-docs');
// Prose files mention algorithms without using them; by default they are
// scanned for key material only.
const DOC_EXT = new Set(['.md', '.txt']);
const maxPerRule = Number(opt('--max', '25')) || 25;

const SKIP_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', 'out', 'target', 'vendor', '.venv', 'venv',
  '__pycache__', '.next', '.nuxt', 'coverage', '.terraform', '.gradle', '.idea', '.cache',
]);
const TEXT_EXT = new Set([
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.py', '.go', '.java', '.kt', '.kts', '.scala',
  '.rb', '.php', '.cs', '.rs', '.swift', '.c', '.h', '.cc', '.cpp', '.hpp', '.m', '.sh', '.bash',
  '.ps1', '.json', '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf', '.env', '.xml', '.properties',
  '.tf', '.hcl', '.pem', '.key', '.crt', '.cer', '.pub', '.txt', '.md', '.gradle', '.mod', '.lock',
]);
const NAMED_FILES = new Set([
  'Dockerfile', 'Caddyfile', 'nginx.conf', 'httpd.conf', 'ssl.conf', 'sshd_config', 'ssh_config',
  'authorized_keys', 'known_hosts', 'go.mod', 'Gemfile', 'requirements.txt', 'Pipfile', 'pom.xml',
  'Cargo.toml',
]);
// Default OpenSSH private-key file names. These files are reported by name
// only and are never opened.
const SSH_PRIVATE_KEY_NAME = /^id_(dsa|ecdsa|ecdsa_sk|ed25519|ed25519_sk|rsa)$/;
const MAX_BYTES = 1_000_000;

// Built from parts so this scanner's own source never contains a full PEM
// private-key header (and is not mistaken for key material by other tools).
const PEM_PRIVATE = new RegExp('-----BEGIN (RSA |EC |DSA |OPENSSH |ENCRYPTED )?' + 'PRIVATE KEY-----');

// severity: high = fix first (key exchange protects data that can be recorded
// today and decrypted later; key material may be a leaked secret), medium =
// signatures and certificates, low = review, info = already post-quantum.
const RULES = [
  // Key exchange and public-key encryption: the harvest-now-decrypt-later risk.
  { id: 'kex-ecdh', category: 'key-exchange', severity: 'high', algo: 'ECDH / X25519',
    re: /\bcreateECDH\s*\(|crypto\.diffieHellman\s*\(|\bec\.ECDH\s*\(|\bX25519PrivateKey\b|\bX448PrivateKey\b|\becdh\.(P256|P384|P521|X25519)\s*\(|KeyAgreement\.getInstance\(\s*"(ECDH|X25519|X448)"|\bECDiffieHellman\b/,
    hint: 'Key agreement on elliptic curves. Move to a hybrid with ML-KEM (for TLS, X25519MLKEM768).' },
  { id: 'kex-dh', category: 'key-exchange', severity: 'high', algo: 'Finite-field DH',
    re: /\bcreateDiffieHellman(Group)?\s*\(|\bgetDiffieHellman\s*\(|\bdh\.generate_parameters\s*\(|KeyAgreement\.getInstance\(\s*"DH"|\bDHParameterSpec\b/,
    hint: 'Finite-field Diffie-Hellman is quantum-vulnerable. Move to ML-KEM (hybrid during transition).' },
  { id: 'enc-rsa', category: 'key-exchange', severity: 'high', algo: 'RSA encryption',
    re: /\bpublicEncrypt\s*\(|\bprivateDecrypt\s*\(|RSA_PKCS1_OAEP_PADDING|\bPKCS1_OAEP\b|\bpadding\.OAEP\s*\(|Cipher\.getInstance\(\s*"RSA|\brsa\.EncryptOAEP\s*\(|\brsa\.EncryptPKCS1v15\s*\(|\bRSACryptoServiceProvider\b/,
    hint: 'RSA used to wrap or transport keys or data. Replace with ML-KEM key encapsulation.' },

  // Key generation and signatures.
  { id: 'gen-node', category: 'signature', severity: 'medium', algo: 'Key generation (Node)',
    re: /\bgenerateKeyPair(Sync)?\s*\(\s*['"](rsa|rsa-pss|ec|ed25519|ed448|dsa|dh|x25519|x448)['"]/,
    hint: 'Generates a quantum-vulnerable key pair. Plan ML-DSA (signing) or ML-KEM (key exchange).' },
  { id: 'gen-python', category: 'signature', severity: 'medium', algo: 'Key generation (Python)',
    re: /\brsa\.generate_private_key\s*\(|\bec\.generate_private_key\s*\(|\bEd25519PrivateKey\.generate\s*\(|\bEd448PrivateKey\.generate\s*\(|\bRSA\.generate\s*\(|\bECC\.generate\s*\(|\bSigningKey\.generate\s*\(|\brsa\.newkeys\s*\(/,
    hint: 'Generates a quantum-vulnerable key pair. Plan ML-DSA (signing) or ML-KEM (key exchange).' },
  { id: 'gen-go', category: 'signature', severity: 'medium', algo: 'Key generation (Go)',
    re: /\brsa\.GenerateKey\s*\(|\becdsa\.GenerateKey\s*\(|\bed25519\.GenerateKey\s*\(/,
    hint: 'Generates a quantum-vulnerable key pair. Plan ML-DSA (signing) or ML-KEM (key exchange).' },
  { id: 'gen-jvm', category: 'signature', severity: 'medium', algo: 'Key generation (JVM/.NET)',
    re: /KeyPairGenerator\.getInstance\(\s*"(RSA|EC|DSA|Ed25519|Ed448|EdDSA)"|\bRSA\.Create\s*\(|\bECDsa\.Create\s*\(/,
    hint: 'Generates a quantum-vulnerable key pair. Plan ML-DSA (signing) or ML-KEM (key exchange).' },
  { id: 'sig-use', category: 'signature', severity: 'medium', algo: 'RSA / ECDSA / EdDSA signing',
    re: /\bcreateSign\s*\(|\bcreateVerify\s*\(|Signature\.getInstance\(\s*"\w*(RSA|ECDSA|Ed25519|EdDSA)|\becdsa\.Sign(ASN1)?\s*\(|\brsa\.SignPKCS1v15\s*\(|\brsa\.SignPSS\s*\(|\bed25519\.Sign\s*\(|\bpadding\.PSS\s*\(|\bpkcs1_15\.new\s*\(|\bDSS\.new\s*\(/,
    hint: 'Classical signatures. Inventory what verifies them and how long they must stay trusted; plan ML-DSA or SLH-DSA.' },
  { id: 'jwt-alg', category: 'signature', severity: 'medium', algo: 'JWT RS/PS/ES/EdDSA',
    re: /['"`](RS|PS|ES)(256|384|512)['"`]|['"`]EdDSA['"`]|\bSignatureAlgorithm\.(RS|PS|ES)(256|384|512)\b/,
    hint: 'JWT signed with RSA or ECDSA. Keep token lifetimes short and make the algorithm configurable for an ML-DSA switch.' },

  // Key material and certificates in the tree.
  { id: 'key-private', category: 'key-material', severity: 'high', algo: 'Private key file', redact: true,
    re: PEM_PRIVATE,
    hint: 'A private key is committed to the repository. Treat it as exposed: rotate it and remove it from history. Contents not shown.' },
  { id: 'key-ssh-pub', category: 'key-material', severity: 'low', algo: 'SSH public key', redact: true,
    re: /\b(ssh-rsa|ssh-dss|ecdsa-sha2-nistp(256|384|521)|ssh-ed25519) AAAA/,
    hint: 'Classical SSH key. OpenSSH 10 defaults to the hybrid mlkem768x25519-sha256 key exchange; host and user keys remain classical for now.' },
  { id: 'cert', category: 'key-material', severity: 'low', algo: 'X.509 certificate',
    re: /-----BEGIN CERTIFICATE-----/,
    hint: 'Certificate in the tree. Its key is almost certainly RSA or ECDSA; note where it is used and when it expires.' },

  // Transport configuration.
  { id: 'tls-legacy', category: 'tls-config', severity: 'high', algo: 'TLS 1.0 / 1.1 enabled',
    re: /\bssl_protocols\b[^;\n]*\bTLSv1(\.1)?(?![.\d])|\bSSLProtocol\b[^\n]*[+\s]TLSv1(\.1)?(?![.\d])|minVersion\s*:\s*['"]TLSv1(\.1)?['"]|\bTLS1[01]\b|tls\.VersionTLS1[01]\b|PROTOCOL_TLSv1(_1)?\b/,
    hint: 'Legacy TLS is enabled. Require TLS 1.3 (1.2 only where needed); post-quantum hybrids exist only in TLS 1.3.' },
  { id: 'tls-groups', category: 'tls-config', severity: 'medium', algo: 'TLS key-exchange groups pinned',
    re: /\bssl_ecdh_curve\b|\bSSLOpenSSLConfCmd\s+(Curves|Groups)\b|\becdhCurve\s*:|\bCurvePreferences\s*:|\bset_ecdh_curve\s*\(|jdk\.tls\.namedGroups/,
    unless: /X25519MLKEM768|SecP256r1MLKEM768/i,
    hint: 'Key-exchange groups are set explicitly. Make sure X25519MLKEM768 is listed first; otherwise the post-quantum hybrid is never negotiated.' },

  // Dependencies worth reviewing.
  { id: 'dep', category: 'dependency', severity: 'low', algo: 'Classical crypto library',
    re: /["'](node-rsa|jsrsasign|elliptic|node-forge|jsonwebtoken|jose|tweetnacl|ecdsa|rsa|pycryptodome|pycrypto|python-jose|pyjwt|PyJWT)["']\s*:|^\s*(rsa|ecdsa|pycryptodome|pycrypto|python-jose|pyjwt|PyJWT)\s*([=<>~!]=|$)|^\s*golang\.org\/x\/crypto\s/m,
    hint: 'Library that commonly provides RSA, ECDSA, or ECDH. Check which algorithms the code calls and whether the library has a post-quantum roadmap.' },

  // Already post-quantum.
  { id: 'pqc-ready', category: 'post-quantum', severity: 'info', algo: 'Post-quantum algorithm',
    re: /\bX25519MLKEM768\b|\bSecP256r1MLKEM768\b|\bmlkem768x25519\b|\bML-?KEM(-?(512|768|1024))?\b|\bML-?DSA(-?(44|65|87))?\b|\bSLH-?DSA\b|\bliboqs\b|\bKyber(512|768|1024)?\b|\bDilithium[235]?\b|\bSPHINCS\+?/i,
    hint: 'Post-quantum algorithm already in use or configured.' },
];

const SEVERITY_ORDER = { high: 0, medium: 1, low: 2, info: 3 };

function* walk(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (excludes.some((x) => full.includes(x))) continue;
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name) && !e.isSymbolicLink()) yield* walk(full);
    } else if (e.isFile()) {
      if (SSH_PRIVATE_KEY_NAME.test(e.name)) {
        keyFilesByName.push(full);
        continue;
      }
      const ext = path.extname(e.name).toLowerCase();
      if (TEXT_EXT.has(ext) || NAMED_FILES.has(e.name) || e.name.endsWith('.conf')) yield full;
    }
  }
}

// Never scan this plugin's own rule definitions.
const SELF_DIR = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

const findings = [];
const counts = {};
let filesScanned = 0;
const keyFilesByName = [];

for (const file of walk(root)) {
  if (path.resolve(file).startsWith(path.resolve(SELF_DIR))) continue;
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    continue;
  }
  if (stat.size > MAX_BYTES) continue;
  let src;
  try {
    src = fs.readFileSync(file, 'utf8');
  } catch {
    continue;
  }
  if (src.includes('\u0000')) continue; // binary
  filesScanned++;
  const rel = path.relative(root, file).split(path.sep).join('/');
  const lines = src.split(/\r?\n/);
  const isManifest = /(^|\/)(package\.json|requirements[^/]*\.txt|Pipfile|pyproject\.toml|go\.mod)$/.test(rel);
  const isDoc = DOC_EXT.has(path.extname(rel).toLowerCase()) && !isManifest;
  for (const rule of RULES) {
    if (rule.id === 'dep' && !isManifest) continue;
    if (isDoc && !includeDocs && rule.category !== 'key-material') continue;
    for (let i = 0; i < lines.length; i++) {
      if (!rule.re.test(lines[i]) || rule.unless?.test(lines[i])) continue;
      // A PEM header only counts as a key when key data follows it (a header
      // quoted in docs or a detector pattern is not a leaked key).
      if (rule.id === 'key-private' && !/^(Proc-Type:|[A-Za-z0-9+/=]{16,}$)/.test((lines[i + 1] ?? '').trim())) continue;
      counts[rule.id] = (counts[rule.id] ?? 0) + 1;
      if (counts[rule.id] > maxPerRule) continue;
      findings.push({
        file: rel,
        line: i + 1,
        rule: rule.id,
        category: rule.category,
        severity: rule.severity,
        algorithm: rule.algo,
        snippet: rule.redact ? '[redacted]' : lines[i].trim().slice(0, 140),
        hint: rule.hint,
      });
      if (rule.id === 'key-private' || rule.id === 'cert') break; // one hit per file is enough
    }
  }
}

for (const file of keyFilesByName) {
  findings.push({
    file: path.relative(root, file).split(path.sep).join('/'),
    line: 1,
    rule: 'key-private',
    category: 'key-material',
    severity: 'high',
    algorithm: 'SSH private key file (by name)',
    snippet: '[not opened]',
    hint: 'File has a default SSH private-key name. If it is a real key, treat it as exposed: rotate it and remove it from history.',
  });
}

findings.sort(
  (a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || a.file.localeCompare(b.file) || a.line - b.line
);

const byCategory = {};
for (const f of findings) byCategory[f.category] = (byCategory[f.category] ?? 0) + 1;
const truncated = Object.entries(counts)
  .filter(([, n]) => n > maxPerRule)
  .map(([id, n]) => ({ rule: id, total: n, shown: maxPerRule }));

const summary = {
  root,
  filesScanned,
  findings: findings.length,
  bySeverity: Object.fromEntries(
    ['high', 'medium', 'low', 'info'].map((s) => [s, findings.filter((f) => f.severity === s).length])
  ),
  byCategory,
  truncated,
};

if (asJson) {
  process.stdout.write(JSON.stringify({ summary, findings }, null, 2) + '\n');
} else {
  const out = [];
  out.push(`PQC inventory: ${root}`);
  out.push(`Scanned ${filesScanned} text files. ${findings.length} findings: ` +
    Object.entries(summary.bySeverity).map(([k, v]) => `${v} ${k}`).join(', ') + '.');
  if (truncated.length) {
    out.push('Truncated: ' + truncated.map((t) => `${t.rule} (${t.total} hits, ${t.shown} shown)`).join('; ') +
      '. Rerun with --max N to see more.');
  }
  let current = '';
  for (const f of findings) {
    if (f.severity !== current) {
      current = f.severity;
      out.push('', `== ${current.toUpperCase()} ==`);
    }
    out.push(`${f.file}:${f.line}  [${f.category}] ${f.algorithm}`);
    out.push(`    ${f.snippet}`);
    out.push(`    -> ${f.hint}`);
  }
  if (!findings.length) out.push('', 'No public-key cryptography found by pattern. This is a heuristic scan; review crypto done through config or wrapper libraries by hand.');
  process.stdout.write(out.join('\n') + '\n');
}
