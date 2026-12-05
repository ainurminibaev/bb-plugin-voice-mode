#!/usr/bin/env bash
# Version matrix for the TypeScript core (JVM rows run in core/jvm: ./gradlew test).
#  1. core v1  <-> this server (v1)              : test/core-integration.test.ts
#  2. core v1  <-> Voice Mode 0.2.9 (f126f8b)    : same test in a 0.2.9 checkout, legacy path
#  3. legacy clients <-> this server             : test/legacy-wire.test.ts + the 0.2.9 test suite
#  4. minor+1, unknown major, missing feature    : contract/v1/fixtures/traces (11, 12)
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
LEGACY_REF=${LEGACY_REF:-f126f8b3dffa51749b9e66dcbf881ffc917c4a48}
cd "$ROOT"
echo "== this server: full suite"
npx vitest run
TMP=$(mktemp -d /tmp/r77-matrix.XXXXXX)
trap 'git -C "$ROOT" worktree remove --force "$TMP/legacy" >/dev/null 2>&1 || true; rm -rf "$TMP"' EXIT
git -C "$ROOT" worktree add -q --detach "$TMP/legacy" "$LEGACY_REF"
ln -s "$ROOT/node_modules" "$TMP/legacy/node_modules"
mkdir -p "$TMP/legacy/core"
cp -r "$ROOT/core/ts" "$TMP/legacy/core/ts"
cp "$ROOT/test/core-integration.test.ts" "$TMP/legacy/test/"
echo "== core v1 <-> Voice Mode 0.2.9 ($LEGACY_REF)"
(cd "$TMP/legacy" && EXPECT_PROTOCOL=legacy npx vitest run test/core-integration.test.ts)
echo "matrix: OK"
