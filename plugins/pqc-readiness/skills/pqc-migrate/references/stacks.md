# Post-quantum migration by stack

Version support moves quickly. Treat the versions below as the starting point to check, confirm against the project's release notes, and verify the result with `pqc-tls-check`.

## The library underneath

Most servers get post-quantum TLS from their TLS library, not their own code.

- **OpenSSL 3.5 and later** implement ML-KEM, ML-DSA, and SLH-DSA, and include the hybrid `X25519MLKEM768` in the default TLS 1.3 groups. Older 3.x releases (3.0 to 3.4) cannot negotiate it. Check with `openssl version`; many long-term-support Linux releases still ship OpenSSL 3.0, so the fix there is a distribution upgrade or a server built against a newer OpenSSL.
- **Go 1.24 and later** enable `X25519MLKEM768` by default in `crypto/tls` when `Config.CurvePreferences` is left empty.
- **BoringSSL and AWS-LC** (used by Chrome and many cloud services) support the hybrid; check the specific product's settings.

## nginx

1. Check what it was built with: `nginx -V 2>&1 | grep -o "built with OpenSSL [^ ]*"`. It needs OpenSSL 3.5 or later at build and run time.
2. Require modern protocols:

   ```nginx
   ssl_protocols TLSv1.2 TLSv1.3;
   ```

3. If `ssl_ecdh_curve` is set, put the hybrid first; if it is not set, OpenSSL's defaults already include it:

   ```nginx
   ssl_ecdh_curve X25519MLKEM768:X25519:prime256v1;
   ```

4. `nginx -t`, reload, then run `pqc-tls-check` against the host.

## Apache httpd

Same dependency on the linked OpenSSL. If groups are pinned with `SSLOpenSSLConfCmd Groups` (or `Curves`), list `X25519MLKEM768` first. Set `SSLProtocol -all +TLSv1.2 +TLSv1.3`.

## Caddy

Caddy is built with Go, so releases built with Go 1.24 or later offer the hybrid by default. Upgrade Caddy, avoid pinning `curves` in the `tls` directive (or include `x25519mlkem768` if the release supports that name), and verify.

## Node.js

Node 24 and later bundle OpenSSL 3.5 (`node -p process.versions.openssl`). Leave `ecdhCurve` at its default, or include `X25519MLKEM768` first when setting it, for both `https.createServer` and outgoing `tls.connect`. Older Node lines bundle OpenSSL 3.0 and cannot negotiate the hybrid.

## Go

Use Go 1.24 or later and leave `tls.Config.CurvePreferences` empty, or include `tls.X25519MLKEM768` first if you must set it. `crypto/mlkem` provides ML-KEM for application-level key encapsulation.

## Python

The `ssl` module uses the OpenSSL Python was linked against: `python -c "import ssl; print(ssl.OPENSSL_VERSION)"`. With OpenSSL 3.5 or later the defaults include the hybrid. Behind a reverse proxy, the proxy's TLS library is what matters.

## Java

JDK 24 added ML-KEM (`KEM` API) and ML-DSA (`Signature` API) implementations. Hybrid TLS key-exchange support in JSSE depends on the release: check the release notes for your JDK, or terminate TLS at a proxy or load balancer that supports the hybrid. If `jdk.tls.namedGroups` is set, it must include the hybrid group once supported.

## CDNs and cloud load balancers

When TLS terminates at a CDN or load balancer, its settings decide the result. Many major CDNs already offer the hybrid to clients; check the provider's documentation for the security policy or TLS profile that enables it, and remember the origin connection is a separate hop to check.

## SSH (OpenSSH)

- OpenSSH 9.0 and later default to the hybrid `sntrup761x25519-sha512` key exchange.
- OpenSSH 9.9 added `mlkem768x25519-sha256`, and OpenSSH 10.0 made it the default.
- Check both ends: `ssh -V` locally, the server's version, and `ssh -vv host 2>&1 | grep "kex: algorithm"` to see what was negotiated.
- Host and user keys (`ssh-ed25519`, `ecdsa`, `rsa`) are still classical signatures. Keep them, and plan to rotate when post-quantum signature keys are supported in your tooling.

## JWT and JOSE

- `RS256`, `PS256`, `ES256`, and `EdDSA` are all quantum-vulnerable signature algorithms.
- Post-quantum JOSE algorithms (ML-DSA) are being standardized at the IETF and are not yet broadly supported by libraries and identity providers.
- Now: make the algorithm configurable rather than hard-coded, reject `alg: none`, pin the expected algorithm per key, keep access tokens short-lived, and rotate signing keys on a schedule. That makes the eventual switch a configuration change.

## Application crypto

- RSA encryption or key transport (`publicEncrypt`, OAEP, `Cipher RSA`): move to ML-KEM key encapsulation plus a symmetric cipher (AES-256-GCM or ChaCha20-Poly1305), ideally combined with a classical KEM as a hybrid.
- ECDH and X25519 key agreement: move to a hybrid with ML-KEM.
- Signing (code, documents, firmware): plan ML-DSA, or SLH-DSA where a conservative hash-based scheme is preferred. For firmware, LMS and XMSS are standardized stateful hash-based options.
- Symmetric encryption and hashes: keep them; prefer 256-bit keys (AES-256) and SHA-256 or stronger.

## Verification checklist

- [ ] No TLS 1.0 or 1.1 anywhere (`pqc-tls-check` warnings clear).
- [ ] Every owned HTTPS endpoint reports `PQ_READY`, including origins behind CDNs.
- [ ] SSH negotiates an ML-KEM or sntrup hybrid.
- [ ] No private keys in the repository or its history.
- [ ] Signature algorithms are configurable, with a written plan and owners for ML-DSA.
