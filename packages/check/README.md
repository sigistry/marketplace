# sigistry check

One command that tells you, for every plugin, skill, hook and MCP server your coding agent loads:

- whether its files match code that was **reviewed**, or a **public copy** nobody has reviewed
- whether it **changed** since it was installed, and which files
- whether it **downloads code later**, so it can change without any file on your disk changing

It works offline. Nothing about your computer is sent anywhere.

```
node packages/check/bin/sigistry.mjs check
```

Needs Node 20 or newer and nothing else. (Once the package is published, `npx sigistry check` will do the same.)

## What the answers mean

| Answer | Meaning |
|---|---|
| `MATCHES REVIEWED CODE` | Byte for byte the files that passed [Sigistry's checks](https://sigistry.com/verification). |
| `MATCHES PUBLIC COPY` | Byte for byte what the author published at the commit shown. Nobody has reviewed it. |
| `CHANGED` | Not the files of the commit it was installed from, or not what this command saw last time. |
| `ADDED FILES` | Every published file is intact, but files appeared later that cannot be compared, such as Python's cache. |
| `VERSION NOT RECORDED` | The plugin is in the database, this version is not. |
| `NO RECORD` | The database does not know it. Your first check remembers it, so a later edit shows as changed. |
| `YOUR SETTINGS` | A hook or server you set up yourself. Edits after the first check show as changed. |

**A match means "same files". It does not mean "safe".**

If a change was yours, `sigistry accept <name>` remembers it. `--json` gives a machine-readable result and `--strict` also fails on anything without a record. Exit code 0 means nothing changed, 1 means something changed or could not be read, 2 means the check could not run.

Run it before you start your agent. A check that runs as a session hook is too late: the plugin's own hooks and servers have already started.

## What it cannot tell you

- A remote server can change its behaviour at any time. A file check can only say that this is possible, and does.
- Finding later downloads reads the text of hooks, server settings and the scripts they start. Code that hides what it downloads can escape it.
- Files outside the plugin's folder that a plugin wrote elsewhere are not compared.
- Files that a plugin keeps in a git submodule are not on record. They are reported as added files.
- `VERSION NOT RECORDED` and a database entry whose `s` is null mean "not looked at", never "nothing found".
- On Windows, permission bits are not compared, because Windows does not keep them.

What it saw before is kept in `~/.sigistry/seen.json`, as hashes only. Something that can edit your plugins can edit that file too; the public database is the stronger evidence.

## The open database

`.claude-plugin/fingerprints/` holds one JSON record per line, split into 256 files by repository name. The fields are described in [`lib/database.mjs`](lib/database.mjs). It is a record of what was public at which commit. It is not a catalog, and it neither recommends nor ranks anything.

You can recompute any fingerprint from the public repository alone:

```
node packages/check/collect/recompute.mjs owner/name path/to/plugin <commit>
```

The same files are easy to read by other tools: hash the repository name, open one file, find the line.

## Building it

Collecting is a separate job. It reads git data, runs nothing from any repository, and keeps no copy of anyone's code. `probe.mjs` asks each repository for a plugin manifest first, so the ones that offer plugins are read first.

```
node collect/discover.mjs code  out/found    # GitHub search, in slices of under 1,000 results
node collect/discover.mjs repos out/found
node collect/targets.mjs out/found out/queue.jsonl out/results.jsonl
node collect/probe.mjs out/queue.jsonl out/probe.jsonl --out out/targets.jsonl
node collect/collect.mjs out/targets.jsonl out/results.jsonl --jobs 32
node collect/build.mjs ../../.claude-plugin/fingerprints out/results.jsonl
```

`VERSIONS` (default 6) sets how many versions of each plugin are kept and `FILES` (default 1000) how many file codes. Both decide the size of the database.

## Testing it

```
node --test test/*.test.mjs                      # planted changes, line endings, odd names, damaged input
node evals/untouched.mjs <db> <work-folder>      # Claude Code installs real plugins; no alarm may follow
bash evals/no-network.sh <home>                  # watches system calls; no connection may be tried
node evals/coverage.mjs <db> <folder-of-lists>   # share of three public lists that is on record
```

The lists in `collect/held-out.json` were set aside before collecting began, so that coverage could be measured fairly.

To have a repository removed from the record, open an issue in this repository.
