// Copies the open database into the package, so an installed command needs no network.
import fs from 'node:fs';
fs.rmSync(new URL('../data', import.meta.url), { recursive: true, force: true });
fs.cpSync(new URL('../../../.claude-plugin/fingerprints', import.meta.url), new URL('../data', import.meta.url), { recursive: true });
