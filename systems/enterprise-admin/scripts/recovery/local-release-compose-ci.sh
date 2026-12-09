#!/usr/bin/env bash
# No local or self-hosted operation. Do not log Compose config, secrets or login payloads.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_EVENT_NAME:-} == workflow_dispatch &&
   ${RUNNER_ENVIRONMENT:-} == github-hosted && ${RUNNER_OS:-} == Linux &&
   ${GITHUB_REPOSITORY:-} == skydreamer0/startup ]] ||
  { echo 'Requires a manually selected GitHub-hosted Ubuntu CI job.' >&2; exit 2; }

checkout=$(git rev-parse HEAD)
[[ "$(uname -s)" == Linux && "$checkout" =~ ^[a-f0-9]{40}$ && "$checkout" == "${GITHUB_SHA:-}" ]]
[[ -z "$(git status --porcelain)" ]]
sha=${PHARMACY_CI_CANDIDATE_SHA:-$checkout}
expected=${PHARMACY_CI_ARCHIVE_SHA256:-}
[[ "$sha" =~ ^[a-f0-9]{40}$ ]]
git merge-base --is-ancestor "$sha" "$checkout"
if [[ -n "${PHARMACY_CI_CANDIDATE_SHA:-}" || -n "$expected" ]]; then
  [[ "$expected" =~ ^[a-f0-9]{64}$ ]]
fi
scratch=$(realpath "${RUNNER_TEMP:?}")
[[ -d "$scratch" && -O "$scratch" ]]
socket=$(realpath /var/run/docker.sock)
[[ -S "$socket" ]]
docker=(docker --host "unix://$socket")
"${docker[@]}" info --format '{{.ServerVersion}}' >/dev/null
"${docker[@]}" compose version --short
selector=com.docker.compose.project=pharmacy-rc1
containers=$("${docker[@]}" ps -aq --filter "label=$selector")
volumes=$("${docker[@]}" volume ls --format '{{.Name}}')
project_volumes=$("${docker[@]}" volume ls -q --filter "label=$selector")
networks=$("${docker[@]}" network ls -q --filter "label=$selector")
[[ -z "$containers" && -z "$project_volumes" && -z "$networks" &&
   ! "$volumes" =~ (^|$'\n')pharmacy-rc1_(pgdata|originals)($'\n'|$) ]] ||
  { echo 'An existing Compose project is present; no change made.' >&2; exit 2; }
# Assert exclusivity before putting a short-lived synthetic test URL on loopback.
node -e 'require("node:net").createServer().on("error",()=>process.exit(1)).listen(18770,"127.0.0.1",function(){this.close()})'

umask 077
root=$(mktemp -d "$scratch/phrc.XXXXXX")
mkdir "$root/private" "$root/extracted"
product=systems/enterprise-admin
source_kit="pharmacy-rc1-$sha-v2.tar.gz"
node --test "$product/scripts/recovery/source-kit-gzip.test.mjs" "$product/scripts/recovery/local-release-identity.test.mjs" "$product/scripts/recovery/host-preflight.test.mjs"
manifest=$(node "$product/scripts/recovery/package-local-release.mjs" "$sha" "$root")
digests=$(node -e '
const m=JSON.parse(process.argv[1]);
if(m.sourceSha!==process.argv[2]||m.format!=="canonical-gzip-v2"||
   ![m.sha256,m.tarSha256].every(h=>typeof h==="string"&&/^[a-f0-9]{64}$/.test(h))) process.exit(1);
console.log(m.sha256,m.tarSha256);
' "$manifest" "$sha")
read -r archive_sha tar_sha <<< "$digests"
printf '%s  %s\n' "$archive_sha" "$root/$source_kit" | sha256sum -c --status
raw=$(gzip -dc "$root/$source_kit" | sha256sum)
[[ "${raw%% *}" == "$tar_sha" ]]
printf 'Source %s; v2 archive SHA-256 %s; raw tar SHA-256 %s\n' "$sha" "$archive_sha" "$tar_sha"
if [[ -n "$expected" && "$expected" != "$archive_sha" ]]; then
  echo 'Rebuilt archive differs from the independently supplied SHA-256; no service started.' >&2
  exit 2
fi
# The parent and keys stay 0700/0600. Build context and bind-mounted shipped
# files must retain normal readability for the non-root container runtime.
(umask 022; tar --no-same-owner -xzf "$root/$source_kit" -C "$root/extracted")
diagnostic="$(pwd)/$product/scripts/recovery/compose-smoke-diagnostic.mjs"
cd "$root/extracted/pharmacy-rc1-$sha/$product"
release=scripts/recovery/local-release.mjs
keys="$root/private/keys.json"
store="$root/private/store.json"
attempted=0
probe=
finish() {
  if [[ "$probe" =~ ^[a-f0-9]{64}$ ]]; then "${docker[@]}" stop --time 1 "$probe" >/dev/null; fi
  # The hosted runner is discarded; never delete volumes from the operator helper.
  if [[ "$attempted" == 1 ]]; then
    node "$release" stop "$keys" "$socket" >/dev/null || { echo 'Could not stop isolated services before runner disposal.' >&2; return 1; }
  fi
}
trap finish EXIT
node "$release" init "$keys"
node "$release" check "$keys" "$socket"
node - "$store" <<'NODE'
const { randomUUID, randomBytes } = require('node:crypto');
const { writeFileSync } = require('node:fs');
writeFileSync(process.argv[2], JSON.stringify({
  tenantId: randomUUID(), adminId: randomUUID(), storeName: 'Synthetic CI store',
  adminName: 'Synthetic CI setup', adminEmail: 'setup@example.test',
  password: randomBytes(32).toString('base64url'),
}), { flag: 'wx', mode: 0o600 });
NODE
attempted=1
if ! node "$release" start "$keys" "$socket"; then
  node "$diagnostic" "$socket" || true # do not mask the original failure
  exit 1
fi
node "$release" first-store "$keys" "$socket" < "$store"

# Newer extracted kits can provision one location while all application writers are stopped.
if grep -q "cmd==='first-location'" "$release"; then
  node --input-type=module - "$release" "$store" "$keys" "$socket" <<'NODE'
import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
const [release,storeFile,keys,socket]=process.argv.slice(2), store=JSON.parse(await readFile(storeFile,'utf8'));
const location={tenantId:store.tenantId,storeId:store.tenantId,locationId:randomUUID(),code:'QA',name:'Synthetic shelf'};
const call=(command,input)=>spawnSync(process.execPath,[release,command,keys,socket],{input:JSON.stringify(input),encoding:'utf8',timeout:120000,stdio:['pipe','pipe','pipe']});
assert.notEqual(call('first-location',location).status,0,'active installation must refuse setup');
execFileSync(process.execPath,[release,'stop',keys,socket],{stdio:'ignore',timeout:120000});
assert.notEqual(call('first-location',{...location,storeId:randomUUID()}).status,0,'foreign store must be refused');
assert.equal(call('first-location',location).status,0,'location setup');
assert.equal(call('first-location',location).status,0,'identical replay');
assert.notEqual(call('first-location',{...location,locationId:randomUUID()}).status,0,'different location must be refused');
await writeFile(storeFile,JSON.stringify({...store,locationId:location.locationId}),{mode:0o600});
execFileSync(process.execPath,[release,'resume',keys,socket],{stdio:'ignore',timeout:120000});
console.log('Installed-kit stopped location creation, replay and refusal cases passed.');
NODE
fi

snapshot() {
  "${docker[@]}" ps -aq --filter "label=$selector" | sort
}
verify_http() {
  node --input-type=module - "$store" <<'NODE'
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
const origin = 'http://127.0.0.1:18770';
const request = (path, options) => fetch(origin + path, {
  ...options, redirect: 'error', signal: AbortSignal.timeout(10_000),
});
const account = JSON.parse(await readFile(process.argv[2], 'utf8'));
for (const path of ['/', '/pos/']) {
  const page = await request(path);
  assert.equal(page.status, 200, path);
  assert.match(page.headers.get('content-type') ?? '', /^text\/html/);
  const html = await page.text();
  const asset = html.match(/<script\b[^>]*\bsrc="((?:\/pos)?\/assets\/[^"]+\.js)"/i)?.[1];
  assert.ok(asset && asset.startsWith(path + 'assets/'), 'Missing versioned asset for ' + path);
  const js = await request(asset);
  assert.equal(js.status, 200, 'Bundled entry not served for ' + path);
  assert.match(js.headers.get('content-type') ?? '', /(?:application|text)\/javascript/);
  await js.body.cancel();
}
const api = '/api/v1/admin';
const login = await request(api + '/auth/login', {
  method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin },
  body: JSON.stringify({ email: account.adminEmail, password: account.password }),
});
assert.equal(login.status, 200, 'Synthetic setup login');
const accessToken = (await login.json()).data?.accessToken;
assert.equal(typeof accessToken, 'string', 'Scope-bearing token not issued');
const headers = { Authorization: 'Bearer ' + accessToken, Origin: origin };
const me = await request(api + '/auth/me', { headers });
assert.equal(me.status, 200, 'Setup identity');
const profile = (await me.json()).data;
assert.ok(profile.id === account.adminId, 'Setup identity changed');
assert.deepEqual(profile.permissions.slice().sort(), ['read:roles', 'read:users']);
for (const route of ['/roles', '/users', '/pos/checkout', '/pos/refund-commands']) {
  const result = await request(api + route, { method: 'POST', headers });
  assert.equal(result.status, 403, route);
  await result.body.cancel();
}
console.log('Admin/POS pages and actual entry assets served; setup scope and denial verified.');
NODE
}
before=$(snapshot)
[[ -n "$before" ]]
boot_volumes=$("${docker[@]}" volume ls -q --filter "label=$selector" | sort)
[[ "$boot_volumes" == $'pharmacy-rc1_originals
pharmacy-rc1_pgdata' ]]
verify_http
# Older pinned kits do not contain the new operator entry. For newer ones,
# exercise the real extracted program with protected stdin and a synthetic identity.
if [[ -f "$(dirname "$release")/source-kit-ocr-files.txt" ]]; then
  node --input-type=module - "$release" "$store" "$keys" "$socket" <<'NODE'
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID,randomBytes} from 'node:crypto';
import {readFile} from 'node:fs/promises';
const [release,storeFile,keys,socket]=process.argv.slice(2), store=JSON.parse(await readFile(storeFile,'utf8')),
  userId=randomUUID(), email='synthetic.clerk@example.test',password=randomBytes(32).toString('base64url'),profile='CASHIER';
const input={tenantId:store.tenantId,storeId:store.tenantId,readerId:store.adminId,userId,profile,
  operationId:randomUUID(),email,password,fullName:'Synthetic archive clerk',reason:'Hosted clean installation proof',
  confirmation:'ENROLL:'+store.tenantId+':'+userId+':'+profile};
const operate=(cmd,data)=>JSON.parse(execFileSync(process.execPath,[release,cmd,keys,socket],
  {input:JSON.stringify(data),encoding:'utf8',timeout:60000,stdio:['pipe','pipe','pipe']})).status;
assert.equal(operate('enroll-operator',input),'ENROLLED');assert.equal(operate('enroll-operator',input),'ALREADY_APPLIED');
const api='http://127.0.0.1:18770/api/v1/admin', call=(p,o)=>fetch(api+p,{...o,redirect:'error',signal:AbortSignal.timeout(10000)});
const login=await call('/auth/login',{method:'POST',headers:{'Content-Type':'application/json',Origin:'http://127.0.0.1:18770'},body:JSON.stringify({email,password})});
assert.equal(login.status,200);const headers={Authorization:'Bearer '+(await login.json()).data.accessToken};
const proof=await call('/auth/me',{headers});assert.equal(proof.status,200);
assert.deepEqual((await proof.json()).data.permissions.sort(),['manage:pos']);
const {email:unusedEmail,fullName:unusedName,password:unusedPW,...revoke}=input;
Object.assign(revoke,{operationId:randomUUID(),reason:'Complete hosted proof',confirmation:'SUSPEND:'+store.tenantId+':'+userId+':'+profile});
assert.equal(operate('suspend-operator',revoke),'SUSPENDED');const former=await call('/auth/me',{headers});assert.equal(former.status,401);await former.body.cancel();
console.log('Installed-kit operator password login and old-token suspension verified. No policy was activated.');
NODE
fi
# Browser dependency lives in the CI checkout, not in the immutable kit or operator container.
if [[ -f scripts/recovery/installed-pos-browser-ci.mjs ]]; then
  dbid=$("${docker[@]}" ps --no-trunc -q --filter "label=$selector" --filter label=com.docker.compose.service=postgres)
  [[ "$dbid" =~ ^[a-f0-9]{64}$ ]]
  node scripts/recovery/installed-pos-browser-ci.mjs "$release" "$store" "$keys" "$socket" "$GITHUB_WORKSPACE/$product/pos-ui/package.json" "$dbid"
fi
node "$release" stop "$keys" "$socket"
# A present volume must block another install before touching the stopped containers.
if node "$release" start "$keys" "$socket"; then
  echo 'Installation unexpectedly permitted replacement of existing synthetic volumes.' >&2
  exit 1
fi
after=$(snapshot)
running=$("${docker[@]}" ps -q --filter "label=$selector")
[[ "$after" == "$before" && -z "$running" ]]
# A real foreign attachment is unacceptable even when existing names and IDs
# have not changed. This isolated probe listens on no ports.
probe=$("${docker[@]}" run --rm -d --network pharmacy-rc1_default --entrypoint sh postgres:15-alpine -c 'sleep 120')
[[ "$probe" =~ ^[a-f0-9]{64}$ ]]
if node "$release" resume "$keys" "$socket"; then
  echo 'Resume unexpectedly accepted a foreign network member.' >&2
  exit 1
fi
running=$("${docker[@]}" ps -q --filter "label=$selector")
[[ -z "$running" && "$(snapshot)" == "$before" ]]
"${docker[@]}" stop --time 1 "$probe" >/dev/null
probe=
echo 'Resume rejected an unexpected live network member before starting any project container.'
node "$release" resume "$keys" "$socket"
after=$(snapshot)
[[ "$after" == "$before" ]]
verify_http
node "$release" stop "$keys" "$socket"
running=$("${docker[@]}" ps -q --filter "label=$selector")
[[ -z "$running" ]]
attempted=0
printf 'Source archive smoke PASS: source %s; archive SHA-256 %s; raw tar SHA-256 %s\n' "$sha" "$archive_sha" "$tar_sha"
printf '%s\n' 'NOT_RUN: in-place upgrade, promotion of a held restore, and production rollback.'
