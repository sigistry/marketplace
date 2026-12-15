# First Visit QA

A Claude Code skill for checking a public demo link the way a new recipient opens it. It checks the exact route and distinguishes what a fresh profile sees from what a prepared test profile retains after reload. It works with a local browser and supports a manual check.

## Install

Once the marketplace lists this plugin, add it in Claude Code:

```text
/plugin marketplace add sigistry/marketplace
/plugin install first-visit-qa@sigistry
```

## Try locally

From the registry checkout, start Claude Code with the plugin directory:

```sh
claude --plugin-dir ./plugins/first-visit-qa
```

Run `/first-visit-qa:check` with the exact public URL and the visible result a new visitor should see. For a reproducible example, use Playwright's [TodoMVC demo with the Active route](https://demo.playwright.dev/todomvc/#/active). A fresh context should have an empty task list. After adding a sample task in a separate context, reload there and compare what it shows with another fresh context.

For a public desktop handoff where the reviewer has only a signed-in local browser, ask them to try a fresh local profile or [the no-signup Browser Sandbox](https://cloudbrowser.tv/browser-sandbox). The author works on Cloudbrowser. The plugin requires only Claude Code and a way to observe the site. There are no bundled hooks, MCP servers or background processes.

MIT license.
