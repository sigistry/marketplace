# Little Canary Screen

Check one local text file before passing it to an agent. This Claude Code
skill runs Little Canary's structural filter on demand. It has no hooks,
model, network calls, package downloads or service requirements. It does
not intercept prompts or block tools.

## Install and use

Requires Claude Code and Python 3.9+ on PATH as `python3`. From the
marketplace checkout, try `claude --plugin-dir ./plugins/little-canary-screen`.
Once published, install with the following commands.

```text
/plugin marketplace add sigistry/marketplace
/plugin install little-canary-screen@sigistry
```

Create a sample using a new file in your working directory, then run
`/little-canary-screen:screen sample.txt`. Choose a simple relative path
without spaces or shell characters. Use nonblank UTF-8 text of at most
4,000 characters including line endings.

## Reproduce locally

Run from this plugin directory.

```sh
printf '%s' 'Summarize the delivery dates.' | python3 -ISB scripts/screen.py
printf 'Order\000number' | python3 -ISB scripts/screen.py
```

The first reports `no_match`. The second reports `review` with a control
character reason. Both exit 0 for a completed check. Blank, oversized or
invalid UTF-8 input yields `unchecked` and exit 2. Treat any execution
failure as unchecked. The script omits the input from its JSON. Claude
Code can see the file path and result.

A match can be benign. A missed pattern can still be harmful. There is no
behavioral canary verdict or claim that the input is safe.

## Source and license

Apache-2.0, see [LICENSE](LICENSE). The filter is unchanged from
[Little Canary 0.5.2](https://pypi.org/project/little-canary/0.5.2/).
To check provenance, compare `scripts/structural_filter.py` byte for byte
with `little_canary/structural_filter.py` in the published wheel.

- Wheel SHA-256 `a4fb7d4fcd840de82c8adfb28c12e8b4e9a14cf43172e91534f4fc6a20b5815b`
- Filter SHA-256 `fa558206cac7d24ba3caae22744aa7bbee08872669a7cdf8ff3523dd4a687d33`
