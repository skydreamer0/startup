#!/usr/bin/env bash
# Rebuild the reviewed AR-00 tree from two permanent master commits.
set -euo pipefail
root="$(git rev-parse --show-toplevel)"
product=21be453606b8c0a4583bd8f6f2709ad970877f60
publication=df0b2a2203ea1d4c9e2cd1c2f525df8dda6ff628
reviewed_tree=be5f84412e0f879ba2d51148983696047d8ead27
if (( $# > 1 )) || { (( $# == 1 )) && [[ ! "$1" =~ ^[0-9a-f]{40}$ ]]; }; then
  echo 'Usage: bash scripts/architecture/verify-ar00-frozen.sh [AR01_FULL_COMMIT_SHA]' >&2
  exit 2
fi
scratch="$(mktemp -d)"
trap 'rm -rf -- "$scratch"' EXIT
checkout="$scratch/checkout"
git clone --quiet --local --shared --no-checkout -- "$root" "$checkout"
git -C "$checkout" checkout --quiet --detach "$product"
git -C "$root" diff --binary "$publication^" "$publication" > "$scratch/publication.patch"
if ! git -C "$checkout" apply --binary --index --3way "$scratch/publication.patch" 2>"$scratch/apply.log"; then
  cat "$scratch/apply.log" >&2
  exit 1
fi
actual_tree="$(git -C "$checkout" write-tree)"
if [[ "$actual_tree" != "$reviewed_tree" ]]; then
  echo "Reconstructed AR-00 tree $actual_tree differs from reviewed tree $reviewed_tree" >&2
  exit 1
fi
cd "$checkout"
node scripts/architecture/verify-plan.mjs --check-source
node scripts/architecture/http-writers-verify.mjs
node scripts/architecture/verify-seed-migrations.mjs
python3 -c 'import sys; assert sys.version_info[:2] == (3, 12), "frozen Python AST inventory requires CPython 3.12.x"'
python3 scripts/architecture/verify-print-inventory.py
node --test scripts/architecture/*.test.mjs
node --test systems/enterprise-admin/infrastructure/verification/architecture-v2/ar00-closeout-20261108/gate-acceptance.test.mjs
python3 -m unittest discover -s scripts/architecture -p 'test_*.py'
echo "Verified AR-00 publication tree $actual_tree using product $product and master publication $publication"
if (( $# == 1 )); then
  # Keep the historical verifier and inventory. Replace only its backend source input.
  git restore --source="$1" --worktree --staged -- systems/enterprise-admin/backend/src
  if node scripts/architecture/verify-plan.mjs --check-source > "$scratch/drift.json"; then
    echo "Historical AR-00 verifier incorrectly accepted the changed AR-01 source" >&2
    exit 1
  fi
  node --input-type=module - "$scratch/drift.json" <<'JS'
import fs from 'node:fs';
import assert from 'node:assert/strict';
const { result, sourceChecked, errors } = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
assert.equal(result, 'FAIL');
assert.equal(sourceChecked, true);
assert.ok(errors.includes('runtime source coverage mismatch'));
assert.ok(errors.includes('source drift systems/enterprise-admin/backend/src/modules/pos/checkout.service.ts'));
assert.ok(errors.every(error => error === 'runtime source coverage mismatch' || error.startsWith('source drift systems/enterprise-admin/backend/src/')));
console.log(JSON.stringify({ historicalVerifierOnAr01Backend: 'EXPECTED_DRIFT', errors }));
JS
fi
