# sigistry check

One command that looks at every plugin, skill, hook and MCP server your coding agent loads, and tells you:

- whether its files are still the ones its author published, and which files **changed**
- whether that exact code was **reviewed** by Sigistry
- whether it can **download different code later**, without any file on your disk changing

```
node packages/check/bin/sigistry.mjs check
```

Needs Node 20 or newer and Git. (Once the package is published, `npx sigistry check` will do the same.)

## How it works

There is no database. When you run it, each plugin is looked up at its own public source.

1. It reads which plugins are installed, where they came from and at which commit.
2. Git asks that repository, usually on github.com, for the names and hashes of the files at that commit. It does not download the plugin again and runs nothing from it.
3. The files on your disk are compared with that list. Git checks the answer against the commit id, so a wrong answer cannot pass for the commit.
4. Sigistry's public [`verified.json`](../../.claude-plugin/verified.json) says which commits were reviewed.

**Who sees what:** the host of each plugin sees that somebody asked for that repository. Nothing is sent to Sigistry, and your files are never sent anywhere. `--offline` asks nobody, and compares only with what is on your computer.

## What the answers mean

| Answer | Meaning |
|---|---|
| `MATCHES REVIEWED CODE` | The files that passed [Sigistry's checks](https://sigistry.com/verification). |
| `MATCHES ITS SOURCE` | What the author published at the commit shown. Sigistry has not reviewed it. |
| `CHANGED` | Not the files of the commit it was installed from, or not what this command saw last time. |
| `ADDED FILES` | Every published file is intact, but files appeared later that cannot be compared, such as Python's cache. |
| `NOT CONFIRMED` | The source is private or gone, or the installed version was withdrawn. |
| `COULD NOT ASK` | The source did not answer, for example because you are not online. |
| `SOURCE UNKNOWN` | Nothing says where it came from, such as a skill copied by hand. |
| `YOUR SETTINGS` | A hook or server you set up yourself. |

**A match means "same files". It does not mean "safe".**

Whatever cannot be compared with a source is remembered at the first check, so a later edit still shows as changed. If a change was yours, `sigistry accept <name>` remembers it. What it saw is kept in `~/.sigistry/seen.json`, as hashes only. Something that can edit your plugins can edit that file too.

`--json` gives a machine-readable result and `--strict` also fails on anything not confirmed. Exit code 0 means nothing changed, 1 means something changed or could not be read, 2 means the check could not run or a source did not answer.

Run it before you start your agent. A check that runs as a session hook is too late: the plugin's own hooks and servers have already started.

## What it cannot tell you

- A remote server can change its behaviour at any time. A file check can only say that this is possible, and does.
- Finding later downloads reads the text of hooks, server settings and the scripts they start. Code that hides what it downloads can escape it.
- If the author's own repository was taken over, the bad code is what was published, and it matches.
- Files that a plugin wrote outside its own folder, files in a git submodule, and plugins installed from npm are not compared.
- On Windows, permission bits are not compared, because Windows does not keep them.

## Testing it

```
npm test                                              # planted changes, line endings, links, missing sources; no network
node evals/untouched.mjs <list.txt> <work-folder>     # Claude Code installs real plugins; no alarm may follow
```
