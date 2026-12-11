#!/usr/bin/env bash
# Build the plugin and copy it into a local Obsidian vault.
#
# Usage:
#   scripts/deploy-to-vault.sh [/path/to/vault]
#
# The vault path comes from the first argument, or from OBSIDIAN_VAULT
# (which may be set in a git-ignored .env.local file at the repo root).
set -euo pipefail

repo_root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$repo_root"

if [[ -f .env.local ]]; then
  # shellcheck disable=SC1091
  source .env.local
fi

vault="${1:-${OBSIDIAN_VAULT:-}}"
if [[ -z "$vault" ]]; then
  echo "Vault path is not set. Pass it as an argument or set OBSIDIAN_VAULT in .env.local" >&2
  exit 1
fi
if [[ ! -d "$vault/.obsidian" ]]; then
  echo "Not an Obsidian vault (no .obsidian folder): $vault" >&2
  exit 1
fi

plugin_id="$(node -p "require('./manifest.json').id")"
target="$vault/.obsidian/plugins/$plugin_id"

echo "→ Building main.js"
node esbuild.config.mjs production
echo "→ Building styles.css"
node release-artifacts.mjs

mkdir -p "$target"
# data.json (plugin settings) is left untouched.
cp main.js manifest.json "$target/"
cp dist/styles.css "$target/styles.css"
echo "✓ Installed $plugin_id $(node -p "require('./manifest.json').version") into $target"

# Reload the plugin in a running Obsidian if its CLI is available.
# if command -v obsidian >/dev/null 2>&1; then
#   obsidian plugin:reload id="$plugin_id" >/dev/null 2>&1 \
#     && echo "✓ Reloaded plugin in Obsidian" \
#     || echo "  (could not reload automatically — reload the plugin in Obsidian)"
# else
#   echo "  Reload the plugin in Obsidian (Settings → Community plugins → toggle Abyss Tasks)"
# fi
