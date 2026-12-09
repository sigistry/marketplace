# pqc-readiness

Find, test, and fix the cryptography that quantum computers (and new mathematical attacks) will break.

NIST IR 8547 deprecates RSA and elliptic-curve cryptography after 2030 and disallows it after 2035. In December 2026 the NSA urged national security systems to move to post-quantum cryptography immediately, and Anthropic and OpenAI moved their own migrations to the first half of 2027. This plugin helps a team see where it stands in minutes, and work through the migration in the right order. Background: [Post-Quantum Cryptography: AI Just Moved the 2030 Deadline](https://sigistry.com/blog/post-quantum-cryptography-ai-deadline).

## Install

```
/plugin marketplace add sigistry/marketplace
/plugin install pqc-readiness@sigistry
```

Requires Node 18+ for the inventory and Node 24+ (OpenSSL 3.5) for the post-quantum TLS probe.

## What it includes

| Component | What it does |
|---|---|
| `/pqc-audit [dir] [host ...]` | Full audit: inventory, endpoint checks, and an ordered migration plan. Changes nothing. |
| `pqc-inventory` skill | Scans a repo for RSA, ECDSA, ECDH, X25519, Ed25519, DH, JWT `RS256`/`ES256`, committed private keys, certificates, legacy TLS, pinned TLS groups, and classical crypto libraries. Ranks findings and notes what is already post-quantum. |
| `pqc-tls-check` skill | Tests endpoints for the hybrid `X25519MLKEM768` key exchange, TLS 1.3, legacy TLS 1.0/1.1, and certificate type and expiry. One verdict per host. |
| `pqc-migrate` skill | Step-by-step fixes for nginx, Apache, Caddy, Node, Go, Python, Java, CDNs, OpenSSH, JWT, and application crypto, with a verification checklist. |
| `crypto-inventory` agent | Read-only analyzer (Read, Grep, Glob, Bash for the scanner) that confirms findings and drops false positives. |

## Usage

In Claude Code:

- "Run a post-quantum readiness audit on this repo." or `/pqc-audit`
- "Is example.com using post-quantum TLS?"
- "How do I enable ML-KEM on our nginx?"

The scripts also run on their own:

```bash
node skills/pqc-inventory/scripts/scan.mjs path/to/repo            # add --json for a CBOM-style export
node skills/pqc-tls-check/scripts/tls-check.mjs example.com api.example.com:8443
```

Example TLS check output:

```
cloudflare.com:443  PQ_READY
  protocol TLSv1.3, cipher TLS_AES_256_GCM_SHA384
  post-quantum X25519MLKEM768: accepted
```

## What it touches

- **The inventory scanner** reads files under the directory you give it. It writes nothing, runs no other programs, and makes no network calls. Private-key files are reported by path only; their contents are never printed.
- **The TLS checker** opens TLS handshakes to the hosts you pass on the command line, and nothing else. It sends no HTTP request and no data, and uses only Node's built-in `tls` module. The skill only checks hosts you name or confirm.
- **The migrate skill** proposes changes and applies them only after you approve each one.

No accounts, API keys, telemetry, or dependencies.

## Limits

The inventory is a pattern scan: it finds the common APIs and config directives, not every wrapper library, KMS call, or cloud setting, and the agent is told to confirm findings before reporting them. A `PQ_READY` endpoint has post-quantum key exchange; its certificate is still classical, because public CAs do not issue post-quantum certificates yet.

## License

MIT
