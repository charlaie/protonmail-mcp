#!/usr/bin/env bash
set -euo pipefail

version=$(node -p 'require("./package.json").version')
package_manager=$(node -p 'require("./package.json").packageManager')
smoke_directory=$(mktemp -d)
trap 'rm -rf -- "$smoke_directory"' EXIT

pnpm pack --pack-destination "$smoke_directory"
cd "$smoke_directory"
printf '{"name":"protonmail-package-smoke","private":true,"packageManager":"%s"}\n' "$package_manager" > package.json
pnpm add "./protonmail-mcp-${version}.tgz"

installed_version=$(pnpm exec protonmail-mcp --version)
if [[ "${installed_version%$'\r'}" != "$version" ]]; then
  printf 'Expected installed version %s, got %s\n' "$version" "$installed_version" >&2
  exit 1
fi

installed_package=node_modules/protonmail-mcp
test -f "$installed_package/README.md"
test -f "$installed_package/LICENSE"
test ! -d "$installed_package/build/bridge/testing"
cp "$installed_package/config.example.json" config.json
cp "$installed_package/policy.example.json" read-policy.json
pnpm exec protonmail-mcp client-config --client codex --config config.json > codex.toml

node --input-type=module <<'JS'
import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { checkMcpStartup } from "./node_modules/protonmail-mcp/build/cli/diagnostics/mcp.js";

const require = createRequire(realpathSync("node_modules/protonmail-mcp/package.json"));
const { parse } = require("smol-toml");
const config = parse(readFileSync("codex.toml", "utf8"));
console.log(await checkMcpStartup(config.mcp_servers.protonmail));
JS
