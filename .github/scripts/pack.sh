#!/usr/bin/env bash
set -euo pipefail

artifacts=${1:?Usage: bash .github/scripts/pack.sh OUTPUT_DIRECTORY}
mkdir -p "$artifacts"
artifacts="$(cd "$artifacts" && pwd)"
version="$(node -p "require('./package.json').version")"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || {
  echo 'Expected a stable major.minor.patch package version.' >&2
  exit 1
}
filename="csucli-${version}.tgz"
smoke="$(mktemp -d)"
trap 'rm -rf "$smoke"' EXIT

npm pack --ignore-scripts --pack-destination "$artifacts"
npm install --prefix "$smoke" "$artifacts/$filename" \
  --no-save --no-package-lock --ignore-scripts --no-audit --no-fund
bin="$smoke/node_modules/.bin/csucli"
(
  cd "$smoke"
  test "$("$bin" --version)" = "$version"
  "$bin" tronclass login --help > /dev/null
  "$bin" txl search --help > /dev/null
  "$bin" news --help > /dev/null
  CSUCLI_DATA_DIR="$smoke/data" "$bin" --json auth status | node -e '
    const {ok,data} = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    if (ok !== true || data.platform !== "cas" || data.local_session !== false) process.exitCode = 1;
  '
  if "$bin" --json ecard recharge > "$smoke/invalid.json"; then
    echo 'A missing required option must fail.' >&2
    exit 1
  fi
  node -e '
    const result = require(process.argv[1]);
    if (result.ok !== false || result.error?.code !== "INVALID_INPUT") process.exitCode = 1;
  ' "$smoke/invalid.json"
  "$bin" --json self commands ecard recharge | node -e '
    const {ok,data} = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    const command = data?.commands?.[0];
    if (ok !== true || data.commands.length !== 1 ||
        command?.path.join(" ") !== "ecard recharge" || command.supports_dry_run !== true ||
        !command.effects.some(effect => effect.kind === "remote_write")) process.exitCode = 1;
  '
  export CODEX_HOME="$smoke/codex"
  "$bin" --json self skill sync --dry-run | node -e '
    const {ok,data} = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    if (ok !== true || data.dry_run !== true || !data.changes.add.includes("SKILL.md")) process.exitCode = 1;
  '
  test ! -e "$CODEX_HOME"
  "$bin" self skill sync --yes > /dev/null
  "$bin" --json self skill status | node -e '
    const {ok,data} = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    const fs = require("node:fs");
    const path = require("node:path");
    if (ok !== true || data.status !== "current" || data.managed !== true) process.exit(1);
    const skill = fs.readFileSync(path.join(data.target, "SKILL.md"), "utf8");
    const links = [...skill.matchAll(/\]\((references\/[^)]+)\)/g)];
    if (!links.length || links.some(match => !fs.statSync(path.join(data.target, match[1])).isFile())) process.exitCode = 1;
  '
)
(
  cd "$artifacts"
  if command -v sha256sum >/dev/null; then
    sha256sum "$filename" > "$filename.sha256"
  else
    shasum -a 256 "$filename" > "$filename.sha256"
  fi
)
