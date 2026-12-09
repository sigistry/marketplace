---
description: Post-quantum readiness audit - inventory quantum-vulnerable crypto in this repo, optionally test endpoints for X25519MLKEM768, and produce a prioritized migration plan
argument-hint: "[repo-dir] [host ...]"
model: inherit
---

Run a post-quantum cryptography readiness audit.

Arguments: $ARGUMENTS (an optional directory to scan, defaulting to the current project, and optional hostnames to test).

1. **Inventory.** Dispatch the `crypto-inventory` agent on the directory. It is read-only and returns confirmed findings plus candidate endpoints found in configuration.
2. **Endpoints.** Test the hosts given in the arguments with the `pqc-tls-check` skill. For candidate endpoints the agent found, list them and ask the user which ones they own and want tested before contacting any of them.
3. **Plan.** Using the `pqc-migrate` skill, turn the findings into an ordered plan: leaked keys, legacy TLS, TLS key exchange, SSH, application key exchange, then signatures. Do not change any file in this command; offer to apply fixes one at a time afterwards.
4. **Report.** One summary paragraph, the findings table, the endpoint verdicts, and the plan. Be explicit about what stays classical (certificates, signatures) so the result is an honest status, not a "quantum safe" stamp.
