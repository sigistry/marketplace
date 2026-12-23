# Pending submissions

Submit a plugin at [sigistry.com/submit](https://sigistry.com/submit). It checks your repository, then opens a pull request that adds one file here: `submissions/<plugin-name>.json`.

Each file holds a single plugin entry pinned to the commit that was checked. CI runs the full verification against that commit on the pull request. After a maintainer merges it, CI moves the entry into `.claude-plugin/marketplace.json` and removes the file, so this folder is normally empty.
