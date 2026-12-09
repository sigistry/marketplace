#!/usr/bin/env node
// pqc-readiness TLS checker.
//
// For each host the user names, opens TLS handshakes (no HTTP request, no data
// sent) and reports:
//   - whether the server accepts the hybrid post-quantum group X25519MLKEM768
//     (probe that offers ONLY that group: success means post-quantum ready);
//   - the protocol, cipher, and classical group it negotiates by default;
//   - whether it still accepts TLS 1.0 or 1.1;
//   - the certificate's key type and expiry (certificates stay classical for
//     now; this is for the inventory, not a failure).
//
// Uses only Node's built-in tls module. It contacts only the hosts given on the
// command line. Post-quantum probing needs Node built with OpenSSL 3.5 or later
// (Node 24+); on older builds it says so and prints the openssl command to run
// instead.
//
// Usage: node tls-check.mjs <host[:port] | https://url> ... [--json] [--timeout ms]

import tls from 'node:tls';

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const ti = args.indexOf('--timeout');
const timeout = ti >= 0 ? Number(args[ti + 1]) || 8000 : 8000;
const targets = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--timeout');

const HOST_RE = /^(?=.{1,253}$)([A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;

function parseTarget(raw) {
  let s = raw.trim();
  if (/^[a-z]+:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      return { host: u.hostname, port: Number(u.port) || 443 };
    } catch {
      return null;
    }
  }
  const m = s.match(/^\[?([^\]]+?)\]?(?::(\d{1,5}))?$/);
  if (!m) return null;
  const port = m[2] ? Number(m[2]) : 443;
  if (port < 1 || port > 65535) return null;
  if (!HOST_RE.test(m[1]) && !/^[\d.]+$/.test(m[1]) && !/^[0-9a-f:]+$/i.test(m[1])) return null;
  return { host: m[1], port };
}

const [maj, min] = process.versions.openssl.split('.').map(Number);
const localPq = maj > 3 || (maj === 3 && min >= 5);

function handshake(host, port, opts) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (r) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(r);
    };
    const socket = tls.connect(
      {
        host,
        port,
        servername: /^[\d.:]+$/.test(host) ? undefined : host,
        // Certificate problems are reported, not fatal: this is a protocol probe
        // and no application data is ever sent.
        rejectUnauthorized: false,
        ...opts,
      },
      () => {
        const cert = socket.getPeerCertificate();
        const eph = socket.getEphemeralKeyInfo() ?? {};
        finish({
          ok: true,
          protocol: socket.getProtocol(),
          cipher: socket.getCipher()?.name,
          group: eph.name ?? null,
          authorized: socket.authorized,
          authError: socket.authorizationError ? String(socket.authorizationError) : null,
          certKey: cert?.asn1Curve ? `ECDSA ${cert.asn1Curve}` : cert?.bits ? `RSA-${cert.bits}` : cert?.pubkey ? 'other' : null,
          certExpires: cert?.valid_to ?? null,
        });
      }
    );
    socket.setTimeout(timeout, () => finish({ ok: false, error: 'timeout' }));
    socket.on('error', (e) => finish({ ok: false, error: e.code || e.message }));
  });
}

// One retry for transient network errors, so a reset connection is not
// mistaken for a protocol refusal.
const TRANSIENT = new Set(['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'timeout', 'EAI_AGAIN']);
async function handshakeRetry(host, port, opts) {
  const first = await handshake(host, port, opts);
  if (first.ok || !TRANSIENT.has(first.error)) return first;
  await new Promise((r) => setTimeout(r, 750));
  return handshake(host, port, opts);
}

async function check(target) {
  const t = parseTarget(target);
  if (!t) return { target, verdict: 'INVALID', note: 'Not a hostname, host:port, or https URL.' };
  const { host, port } = t;
  const base = await handshakeRetry(host, port, {
    minVersion: 'TLSv1.2',
    ...(localPq ? { ecdhCurve: 'X25519MLKEM768:X25519:P-256:P-384' } : {}),
  });
  const legacy = await handshakeRetry(host, port, {
    minVersion: 'TLSv1',
    maxVersion: 'TLSv1.1',
    ciphers: 'DEFAULT@SECLEVEL=0',
  });
  if (!base.ok) {
    if (legacy.ok) {
      return { target: `${host}:${port}`, verdict: 'LEGACY_ONLY', protocol: legacy.protocol, cipher: legacy.cipher,
        postQuantum: false, legacyTls: legacy.protocol, certKey: legacy.certKey, certExpires: legacy.certExpires,
        certTrusted: legacy.authorized, certError: legacy.authError, warnings: [] };
    }
    return { target: `${host}:${port}`, verdict: 'UNREACHABLE', error: base.error };
  }

  const pq = localPq
    ? await handshakeRetry(host, port, { minVersion: 'TLSv1.3', ecdhCurve: 'X25519MLKEM768' })
    : null;

  const result = {
    target: `${host}:${port}`,
    protocol: base.protocol,
    cipher: base.cipher,
    postQuantum: pq ? pq.ok : null,
    classicalGroup: base.group,
    legacyTls: legacy.ok ? legacy.protocol : false,
    certKey: base.certKey,
    certExpires: base.certExpires,
    certTrusted: base.authorized,
    certError: base.authError,
  };
  result.verdict = pq === null ? 'UNKNOWN_PQ' : pq.ok ? 'PQ_READY' : 'CLASSICAL_ONLY';
  result.warnings = [];
  if (legacy.ok) result.warnings.push(`Accepts ${legacy.protocol}: disable TLS 1.0 and 1.1 (downgrade surface; post-quantum hybrids exist only in TLS 1.3).`);
  if (base.protocol !== 'TLSv1.3') result.warnings.push('TLS 1.3 not negotiated: post-quantum key exchange requires TLS 1.3.');
  if (!base.authorized) result.warnings.push(`Certificate not trusted: ${base.authError}.`);
  return result;
}

const ADVICE = {
  PQ_READY: 'Key exchange is post-quantum hybrid (X25519MLKEM768). Certificates are still classical; track them for the signature migration.',
  CLASSICAL_ONLY: 'Server refuses X25519MLKEM768. Usually the server TLS library is older than OpenSSL 3.5 / Go 1.24, or the group list is pinned without it. See the pqc-migrate skill.',
  LEGACY_ONLY: 'Server only completes a TLS 1.0/1.1 handshake. Upgrade it to TLS 1.3 before anything else.',
  UNKNOWN_PQ: `This Node uses OpenSSL ${process.versions.openssl}, which cannot offer ML-KEM. Use Node 24+ or run: echo | openssl s_client -connect HOST:443 -groups X25519MLKEM768 (OpenSSL 3.5+).`,
  UNREACHABLE: 'No TLS handshake completed. Check the host, port, and network.',
  INVALID: 'Pass a hostname, host:port, or https URL.',
};

if (!targets.length) {
  process.stderr.write('Usage: node tls-check.mjs <host[:port] | https://url> ... [--json] [--timeout ms]\n');
  process.exit(2);
}

const results = [];
for (const t of targets) results.push(await check(t));

if (asJson) {
  process.stdout.write(JSON.stringify({ node: process.version, openssl: process.versions.openssl, results }, null, 2) + '\n');
} else {
  const out = [`PQC TLS check (Node ${process.version}, OpenSSL ${process.versions.openssl})`];
  for (const r of results) {
    out.push('', `${r.target}  ${r.verdict}`);
    if (r.protocol) {
      out.push(`  protocol ${r.protocol}, cipher ${r.cipher}`);
      out.push(`  post-quantum X25519MLKEM768: ${r.postQuantum === null ? 'not testable here' : r.postQuantum ? 'accepted' : 'refused'}` +
        (r.classicalGroup ? `; default group ${r.classicalGroup}` : ''));
      out.push(`  TLS 1.0/1.1: ${r.legacyTls ? `accepted (${r.legacyTls})` : 'refused'}`);
      out.push(`  certificate: ${r.certKey ?? 'unknown'}, expires ${r.certExpires ?? 'unknown'}${r.certTrusted ? '' : `, NOT trusted (${r.certError})`}`);
    }
    for (const w of r.warnings ?? []) out.push(`  warning: ${w}`);
    if (r.error) out.push(`  error: ${r.error}`);
    out.push(`  -> ${ADVICE[r.verdict]}`);
  }
  process.stdout.write(out.join('\n') + '\n');
}
