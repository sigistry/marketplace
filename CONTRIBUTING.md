# Contributing to Sigistry

Thank you for your interest in contributing to Sigistry! We're excited to see what plugins and skills you'll create. Plugins install natively in Claude Code; the skills they ship are also listed individually at [sigistry.com/skills](https://sigistry.com/skills), served through our MCP server, and portable to any agent that reads the SKILL.md standard.

Listing is consent-first and free. You can request delisting of your own work at any time.

## How to Submit a Plugin

**The quick way: [sigistry.com/submit](https://sigistry.com/submit).** Paste your public GitHub repository. The page runs the checks in your browser, then opens a pull request that adds one ready-made file, `submissions/<your-plugin-name>.json`, pinned to the commit it checked. You get the **Verified at commit** tier described below, and you do not need to clone anything or regenerate any files.

**Writing the file yourself.** "Raise a pull request" on that page skips the browser check and opens the same file as a template. Replace every placeholder:

| Field | What to put |
|---|---|
| File name | `submissions/<name>.json`, where `<name>` matches the `name` field |
| `name`, `version`, `description`, `license` | The same values as your `plugin.json` |
| `source.sha` | The full 40-character commit SHA you want verified (`git rev-parse HEAD`) |
| `source.source` | `url` if the plugin is at the root of your repository. For a subfolder, use `git-subdir` and add `"path": "plugins/your-plugin"` |
| `category` | One value from [Categories](#categories) |

CI rejects leftover placeholders and runs the full checks on the commit you pinned.

The rest of this section is the manual route. Use it if your plugin is not on GitHub, if you want it vendored into this repository, or if you prefer to write the entry yourself.

### Listed vs. Verified

The registry has three tiers:

- **Listed**: your plugin stays in your own repository and `marketplace.json` points at it (the Git-URL flow below), with no commit pin. It gets structural validation and human review, and users install it directly from your repo. Listed plugins do not carry the verification badge, because nothing pins what the code is: you could change it at any time after review.
- **Verified at commit** (externally hosted): your plugin stays in your repository, and your `marketplace.json` entry uses a `git-subdir` source that pins an exact commit `sha` (the [source options](#source-field-options) below). That single `sha` is both what Claude Code installs and what we verify: the verifier clones exactly that commit and runs the full methodology against it. Your badge reads `verified @<short-sha>`, a claim that stays true forever, and a daily check flips it to `outdated` once your repo HEAD moves past the pin. The same check then compares your new commit with the verified one, reruns the eight checks and opens a pull request that the maintainer approves, so you do not have to do anything. See [Updates](#updates).
- **Verified** (strongest): your plugin is vendored into this repository under `plugins/<your-plugin-name>/` via PR. It must pass the eight-check [verification methodology](https://sigistry.com/verification) (manifest integrity, hook safety, agent tool scopes, command hygiene, skill structure, skill safety, no secrets, documentation) plus a human review of hook and agent code. CI re-verifies on every change, so the badge always describes exactly what users install:

[![Verified by Sigistry](https://sigistry.com/badge/verified.svg)](https://sigistry.com/verification)

To go for **Verified**, follow the same steps below, but include your full plugin under `plugins/<your-plugin-name>/` with `"source": "./plugins/your-plugin-name"` in your `marketplace.json` entry, and run the verifier before opening the PR:

```bash
# Self-check your plugin (the exact checks CI will run):
node scripts/verify-plugins.mjs path/to/your-plugin

# Then regenerate the registry state and commit both files with your PR:
node scripts/verify-plugins.mjs           # -> .claude-plugin/verified.json
node scripts/generate-skills-index.mjs    # -> .claude-plugin/skills.json
```

Prefer the browser? The [free checker](https://sigistry.com/claude-plugin-checker) runs the same eight checks against any public repository without uploading anything.

Regenerating is optional on a pull request: CI (`.github/workflows/verify.yml`) fails any PR where a plugin fails a check, and updates `verified.json` and `skills.json` itself after the merge.

### 1. Prepare Your Plugin

Your plugin must follow the Claude Code plugin structure:

```
your-plugin-name/
├── .claude-plugin/
│   └── plugin.json          # Required: Plugin metadata
├── commands/                # Optional: Custom slash commands
│   └── your-command.md
├── agents/                  # Optional: Custom agents
├── skills/                  # Optional: Skills (auto-loaded when they apply)
│   └── your-skill/
│       ├── SKILL.md         # name + description frontmatter, then the skill
│       └── references/      # Optional supporting files
├── hooks/                   # Optional: Event handlers
├── README.md                # Required: Usage documentation
└── LICENSE                  # Required: Open source license
```

#### If your plugin ships skills

Skills are held to the [skill-safety check](https://sigistry.com/verification/skills), because a SKILL.md is injected into the agent's context when it triggers:

- **Name**: alphanumeric with hyphens, exactly matching the directory name; must not shadow a built-in Claude Code command or one of your own commands. Lowercase-with-hyphens is the convention we recommend, and mixed case is accepted (Claude Code normalizes case when it matches names)
- **Description**: an honestly-scoped trigger describing when the skill applies (no "use on every request")
- **Content**: no instruction-override, concealment, or exfiltration language; documentation that teaches attack patterns defensively is fine
- **Scripts**: nothing that pipes remote content to a shell, decodes hidden payloads, touches credential files, or sends secrets off-machine; matches inside security-detector definitions and test fixtures are recorded as accepted context, not failed
- Container layouts (`skills/<container>/<variant>/SKILL.md`, e.g. i18n packs) are supported

#### If your plugin ships hooks or agents

Two of the eight checks apply here:

- **Hooks** must be advisory-only. Reference scripts through `${CLAUDE_PLUGIN_ROOT}`, and keep them to read-only work: no network calls, no filesystem writes, no reading credential files, and any subprocess limited to constant, read-only git commands. Each script needs a fail-safe (a `try`/`catch` and an unconditional `exit(0)`) so a hook can never block the session.
- **Agents** must declare an explicit `tools` list rather than inheriting every tool. An agent whose stated job is analysis (audit, review, scan, report) must not carry `Write` or `Edit`; only agents that exist to produce or change files should hold them.

#### Required: plugin.json

Your `plugin.json` must include:

```json
{
  "name": "your-plugin-name",
  "version": "1.0.0",
  "description": "Clear, concise description of what your plugin does",
  "author": {
    "name": "Your Name",
    "url": "https://github.com/yourusername"
  },
  "repository": "https://github.com/yourusername/your-plugin-repo",
  "license": "MIT"
}
```

#### Required: README.md

Your README should include:
- Clear description of what the plugin does
- Installation instructions
- Usage examples
- List of all commands/features
- Any dependencies or requirements
- License information

### 2. Test Your Plugin Locally

Before submitting, test your plugin thoroughly:

```bash
# Install Claude Code (if not already installed)
npm install -g @anthropic-ai/claude-code

# Test your plugin locally
cd your-plugin-directory
# Run your commands and verify they work as expected
```

### 3. Publish Your Plugin Repository

Your plugin should be hosted in a public Git repository (GitHub, GitLab, Bitbucket, etc.):

```bash
# Create a new repository for your plugin
# Example: https://github.com/yourusername/your-plugin-name

# Push your plugin code to the repository
git init
git add .
git commit -m "Initial plugin release"
git remote add origin https://github.com/yourusername/your-plugin-name.git
git push -u origin main
```

Ensure your repository is publicly accessible so users can install your plugin.

### 4. Fork and Clone the Marketplace

```bash
# Fork the marketplace repository on GitHub, then:
git clone https://github.com/YOUR_USERNAME/marketplace.git
cd marketplace
```

> **Check your commit email before committing.** Commits record the email in `git config user.email` permanently, and PR commits remain publicly visible on GitHub even after branches are deleted. If you don't want your personal or work email exposed, use GitHub's noreply address: enable **Settings → Emails → Keep my email addresses private** on GitHub (ideally with "Block command line pushes that expose my email"), then run `git config user.email "ID+USERNAME@users.noreply.github.com"` with the address shown on that settings page.

### 5. Add Your Plugin to marketplace.json

Edit `.claude-plugin/marketplace.json` to add your plugin entry:

```bash
# Create a new branch
git checkout -b add-your-plugin-name

# Edit the marketplace.json file
```

Add your plugin to the `plugins` array using the Git URL format:

```json
{
  "name": "your-plugin-name",
  "source": {
    "source": "url",
    "url": "https://github.com/yourusername/your-plugin-name.git"
  },
  "description": "Clear, concise description of what your plugin does",
  "version": "1.0.0",
  "author": {
    "name": "Your Name",
    "url": "https://github.com/yourusername"
  },
  "repository": "https://github.com/yourusername/your-plugin-name",
  "license": "MIT",
  "keywords": [
    "category",
    "relevant",
    "tags"
  ],
  "strict": false
}
```

**Important**: The `source` field tells Claude Code where to find your plugin. The Git URL format shown above supports any Git hosting service (GitHub, GitLab, Bitbucket, self-hosted, etc.) and gives you a **Listed** entry. To be **Verified at commit**, use the pinned `git-subdir` source in the [options below](#source-field-options) instead: it locks installs to the exact commit we verify.

The `strict` field is read by Claude Code's plugin loader, not by our verifier. External entries (Listed and Verified at commit) set it to `false`; vendored (Verified) plugins in this repo set it to `true`.

#### Source Field Options

The source field supports several formats. Which one you pick sets your tier:

1. **git-subdir with a pinned `sha` (Recommended for Verified at commit)** - pins the exact commit Claude Code installs, which is the same commit we clone and verify. `path` is your plugin's directory inside the repo (`"."` for the repo root), `ref` is the branch or tag the commit lives on (human-readable; `sha` is the actual pin):
```json
"source": {
  "source": "git-subdir",
  "url": "https://github.com/yourusername/your-plugin-name.git",
  "path": ".",
  "ref": "main",
  "sha": "0000000000000000000000000000000000000000"
}
```

2. **Git URL (Listed only)** - works with any Git hosting, but installs from your repo's current HEAD, so it cannot be verified (nothing pins what the code is):
```json
"source": {
  "source": "url",
  "url": "https://github.com/yourusername/your-plugin-name.git"
}
```

3. **GitHub (Listed only)** - shorthand for GitHub repositories, same unpinned caveat as the Git URL:
```json
"source": {
  "source": "github",
  "repo": "yourusername/your-plugin-name"
}
```

4. **Relative Path** - only for plugins vendored into this repository (the strongest **Verified** tier):
```json
"source": "./plugins/your-plugin-name"
```

For a verifiable external submission, use option 1 and set `sha` to the commit you want reviewed.

```bash
# Commit your changes
git add .claude-plugin/marketplace.json
git commit -m "Add [your-plugin-name] plugin to marketplace"

# Push to your fork
git push origin add-your-plugin-name
```

### 6. Create a Pull Request

1. Go to your fork on GitHub
2. Click "Pull Request"
3. Add `?template=plugin_submission.md` to the end of the page URL to load the submission template
4. Fill out all sections of the template:
   - Plugin name and description
   - Link to your plugin repository
   - Brief explanation of what it does
   - Testing steps you've completed
5. Submit your PR

### 7. Review Process

After submission:

1. **Automated Checks** - Our GitHub Actions will validate your:
   - Plugin repository accessibility
   - Plugin structure and metadata
   - marketplace.json syntax
   - For pinned (Verified at commit) and vendored (Verified) submissions: the full eight-check verification methodology, run against a clone of the pinned `sha` or the vendored code
2. **Manual Review** - We'll review your plugin for:
   - Code quality and security
   - Functionality and usefulness
   - Documentation completeness
   - Compatibility with Claude Code
3. **Feedback** - We may request changes or improvements to either:
   - Your plugin repository
   - Your marketplace.json entry
4. **Approval** - Once approved, we'll:
   - Merge your marketplace.json entry
   - Your plugin will be available for installation via Claude Code
   - Users will install directly from your repository

## Listing Policy

Passing the checks is necessary but not sufficient. We decline listings that:

- Require payment or a paid account to deliver their core function
- Gate basic functionality behind credentials to third-party services without clear, upfront disclosure
- Violate the terms of service of the tools they integrate with
- Ship their real payload as a fetch-and-run of a mutable remote artifact (for example a skill whose only step is `npm install <pkg>@latest && npx <pkg> init`), leaving no pinnable commit to read and letting the code change after review. Republish the plugin as a `git-subdir` source pinned to a tagged release and we will re-evaluate.
- Deliver no standalone value: skills that are only usage notes for an external CLI or hosted product rather than work an agent can act on directly. Companion skills for a separate tool are welcome when the listing says so plainly and the skill bodies are self-consistent, with no stale paths, env vars, or half-finished renames from another product.
- Conflict with the registry's values, even when the verifier passes cleanly; a clean static analysis does not obligate a listing

Declines are explained, and authors are welcome to address the reason and resubmit.

## Plugin Guidelines

### Do

- Write clear, helpful documentation
- Test thoroughly before submitting
- Use descriptive command names
- Handle errors gracefully
- Follow security best practices
- Keep dependencies minimal
- Use semantic versioning

### Don't

- Submit malicious code
- Include credentials or API keys
- Require paid services without clear documentation
- Copy other plugins without permission
- Use offensive or inappropriate content
- Submit untested code

## Quality Standards

We look for plugins that:

- **Solve a real problem** - Provide genuine value to Claude Code users
- **Are well-documented** - Clear README with examples
- **Work reliably** - Tested and functional
- **Are secure** - No vulnerabilities or malicious code
- **Follow conventions** - Use standard Claude Code patterns

## Categories

Set a single `category` on your entry. It decides where the plugin appears on the site: each recognized value maps to a homepage group. A value outside this set still lists, but lands under "Other" until a maintainer maps it.

| Homepage group | `category` values |
|----------------|-------------------|
| Code Quality | `auditing`, `testing`, `analysis`, `accessibility` |
| Docs & Onboarding | `documentation`, `education`, `onboarding` |
| Data & APIs | `data`, `database`, `api` |
| DevOps & Git | `git`, `devops` |
| Web & SEO | `seo`, `optimization` |
| AI & MCP | `ai`, `mcp` |

Add `keywords` for search; those are free-form.

## Versioning

Follow [Semantic Versioning](https://semver.org/):
- **MAJOR** version for incompatible API changes
- **MINOR** version for new functionality (backwards compatible)
- **PATCH** version for bug fixes

## Licensing

All plugins must use an open source license:
- MIT (recommended)
- Apache 2.0
- BSD
- GPL (any version)

## Updates

What you do depends on where your plugin is hosted. In every case, **raise the version in `plugin.json` when anything but the README changes**. Claude Code skips an update when the version is the same, so people who already installed your plugin would keep the old files.

**Verified at commit (your repository).** Push as usual. Once a day, a check looks for repositories that moved past their pin:

- Nothing your plugin uses changed: a pull request says so and moves the pin.
- Something changed: the pull request lists what is different in what the plugin can do, with the result of the checks.
- A check fails, or the plugin cannot be found: an issue says what is wrong. Push a fix and the next daily check picks it up.

The maintainer approves every renewal; nothing merges by itself. Files outside your plugin's folder count when the plugin uses them, for example through a link, a relative path, a download, or a program built from the same repository. In doubt they count. You can still move the pin yourself in a PR.

**Verified (hosted here under `plugins/`).** Change the files in a PR and raise the version in both `plugins/<name>/.claude-plugin/plugin.json` and the entry in `.claude-plugin/marketplace.json`. CI stops a change that keeps the old version. If another project owns the version numbers, add a suffix such as `1.4.2+sigistry.1`.

```bash
node scripts/check-version-bumps.mjs --base origin/main
```

**Listed.** Users install from your repository's current HEAD, so they get changes as soon as you push a new version.

## Getting Help

- **Questions?** Open a [GitHub Discussion](https://github.com/sigistry/marketplace/discussions) or email [hello@sigistry.com](mailto:hello@sigistry.com)
- **Issues?** Report bugs in [Issues](https://github.com/sigistry/marketplace/issues)
- **Security concerns?** See [SECURITY.md](SECURITY.md); do not open a public issue for vulnerabilities
- **Examples?** Check the marketplace.json to see existing plugins and their repository URLs

## Code of Conduct

Be respectful, constructive, and collaborative. We're building a community together.

---

Thank you for contributing to Sigistry!
