import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync, mkdtempSync, mkdirSync, rmSync, writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {join,relative} from 'node:path';
const workflow=readFileSync(new URL('../../.github/workflows/ci.yml',import.meta.url),'utf8');
const jobs=Object.fromEntries([...workflow.matchAll(/^  ([a-z][\w-]*):\n([\s\S]*?)(?=^  [a-z][\w-]*:\n|$(?![\s\S]))/gm)].map(m=>[m[1],m[2]]));
test('four stable required names are unique; agent context remains unconditional',()=>{
 for(const name of ['Agent Context Validation','Backend CI','Admin UI CI','POS UI CI'])assert.equal([...workflow.matchAll(new RegExp(`^    name: ${name}$`,'gm'))].length,1);
 assert.ok(!/^    if:/m.test(jobs['agent-context']));
 for(const command of ['validate-agent-context.sh','validate-dependency-locks.mjs','scripts/ocr-evaluation/verify.py'])assert.ok(jobs['agent-context'].includes(command));
});
test('required aggregates wire every selected worker and always evaluate',()=>{
 for(const [group,ids]of Object.entries({backend:['backend','products-pagination','batch-audit','order-sequence','receiving-drafts'],admin:['admin-ui'],pos:['pos-ui','pos-sku-acceptance','pos-dialog-acceptance']})){
  const gate=jobs[group+'-required'];assert.ok(gate.includes('if: ${{ always() }}'));assert.ok(gate.includes(`needs: [plan, ${ids.join(', ')}]`));assert.ok(gate.includes('CI_NEEDS: ${{ toJSON(needs) }}'));assert.ok(gate.includes(`CI_GROUP: ${group}`));assert.ok(gate.includes('node scripts/ci/gate.mjs'));
  const selected=Object.entries(jobs).filter(([,source])=>source.includes(`if: \${{ needs.plan.outputs.${group} == 'true' }}`)).map(([id])=>id);assert.deepEqual(selected.sort(),[...ids].sort(),'Every selected worker must be represented by its required aggregate');
  for(const id of ids){assert.ok(jobs[id].includes('needs: plan'));assert.ok(jobs[id].includes(`if: \${{ needs.plan.outputs.${group} == 'true' }}`));}
 }
});
test('only metadata step receives token; browser reads step-bound digest',()=>{
 assert.equal([...workflow.matchAll(/UI_QA_METADATA_TOKEN:/g)].length,2);
 for (const consumer of ['admin-ui','pos-ui']) {
 assert.match(jobs[consumer],/id: provenance_metadata[\s\S]*?UI_QA_METADATA_TOKEN: \$\{\{ github.token \}\}[\s\S]*?run: node pos-ui\/e2e\/ui-evidence\/provenance-proof.mjs/);
 assert.match(jobs[consumer],/UI_QA_PROOF_SHA256: \$\{\{ steps.provenance_metadata.outputs.proof_sha256 \}\}/);
 assert.match(jobs[consumer],/UI_QA_PROOF_PATH: \$\{\{ steps.provenance_metadata.outputs.proof_path \}\}/);
 }
 assert.match(workflow,/^permissions:\n  contents: read\n/m);assert.ok(!workflow.includes('pull_request_target'));
});

test('RC.1 archive smoke is optional and rejects local environments',()=>{
 const rc=jobs['rc1-archive-smoke'];
 assert.match(workflow,/rc1_archive_smoke:[^]*?type: boolean\n        default: false/);
 assert.match(rc,/if: \$\{\{ github\.event_name == 'workflow_dispatch' && inputs\.rc1_archive_smoke \}\}/);
 assert.match(rc,/runs-on: ubuntu-latest/);
 assert.ok(rc.includes('persist-credentials: false'));
 assert.ok(rc.includes('PHARMACY_CI_CANDIDATE_SHA: ${{ inputs.rc1_candidate_sha }}'));
 assert.ok(rc.includes('PHARMACY_CI_ARCHIVE_SHA256: ${{ inputs.rc1_archive_sha256 }}'));
 assert.doesNotMatch(rc,/secrets\.|permissions:|environment:/);
 const script=fileURLToPath(new URL('../../systems/enterprise-admin/scripts/recovery/local-release-compose-ci.sh',import.meta.url));
 assert.equal(spawnSync('bash',['-n',script]).status,0);
 for(const env of [{}, {GITHUB_ACTIONS:'true', GITHUB_EVENT_NAME:'workflow_dispatch', RUNNER_OS:'Linux', RUNNER_ENVIRONMENT:'self-hosted', GITHUB_REPOSITORY:'skydreamer0/startup'}]){
  const r=spawnSync('bash',[script],{env:{PATH:process.env.PATH,...env},encoding:'utf8'});
  assert.equal(r.status,2);
  assert.match(r.stderr,/Requires a manually selected GitHub-hosted Ubuntu CI job/);
 }
});

test('both browser consumers read proof and include its source in identity checks',()=>{
 const root=new URL('../../',import.meta.url);
 for(const [file,call] of [['systems/enterprise-admin/pos-ui/e2e/ui-evidence/run.mjs','readProvenanceProof'],['systems/enterprise-admin/pos-ui/e2e/admin-margin-warning/run.mjs','readProvenanceProof']]){
  const source=readFileSync(new URL(file,root),'utf8');assert.ok(source.includes(call));assert.ok(!source.includes('resolveProvenance'));assert.ok(source.includes('provenance-proof.mjs'));
 }
 const admin=readFileSync(new URL('systems/enterprise-admin/pos-ui/e2e/admin-margin-warning/run.mjs',root),'utf8');
 assert.ok(admin.includes("'systems/enterprise-admin/pos-ui/e2e/ui-evidence/provenance-proof.mjs'"));
});

test('shared resolver import graph has only metadata producer and synthetic controls',()=>{
 const root=fileURLToPath(new URL('../../',import.meta.url));const found=[];
 const allowed=new Set(['systems/enterprise-admin/pos-ui/e2e/ui-evidence/provenance-proof.mjs','systems/enterprise-admin/pos-ui/e2e/ui-evidence/provenance.test.mjs','systems/enterprise-admin/pos-ui/e2e/ui-evidence/provenance-diagnostics.test.mjs']);
 const visit=dir=>{for(const entry of readdirSync(dir,{withFileTypes:true})){
  if(entry.name.startsWith('.')||['node_modules','dist','coverage','test-results','playwright-report'].includes(entry.name))continue;
  const path=join(dir,entry.name);
  if(entry.isDirectory())visit(path);
  else if(entry.isFile()&&/\.(?:mjs|cjs|js|ts|tsx)$/.test(entry.name)){
   const text=readFileSync(path,'utf8');
   if(/(?:from\s*|import\s*\(|require\s*\()\s*['"][^'"]*\/provenance\.mjs['"]/.test(text)){const name=relative(root,path);assert.ok(allowed.has(name),`Unmigrated shared resolver caller: ${name}`);found.push(name);}
  }
 }};visit(join(root,'systems'));assert.deepEqual(found.sort(),[...allowed].sort());
});


test('the four native Chinese browser workers use the verified font action', () => {
  const workers = Object.entries(jobs)
    .filter(([, source]) => source.includes('uses: ./.github/actions/install-ubuntu-cjk'))
    .map(([id]) => id);
  assert.deepEqual(workers, ['admin-ui', 'pos-sku-acceptance', 'pos-dialog-acceptance', 'receiving-drafts']);
  assert.doesNotMatch(workflow, /apt-get .*fonts-noto-cjk/);
});

test('font setup checks cached and downloaded bytes before requesting installation', t => {
  const install = fileURLToPath(new URL('../../.github/actions/install-ubuntu-cjk/install.sh', import.meta.url));
  const digest = createHash('sha256').update('official fixture').digest('hex');
  for (const [name, cached, first, fallback, expectedCalls, installed] of [
    ['valid cache', 'official fixture', '', '', 0, true],
    ['cold cache', '', 'official fixture', '', 1, true],
    ['damaged cache and incomplete first mirror', 'partial', 'partial', 'official fixture', 2, true],
    ['both mirrors unavailable', '', '', '', 2, false],
  ]) {
    const dir = mkdtempSync(join(tmpdir(), 'cjk-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const bin = join(dir, 'bin');
    const cache = join(dir, 'ubuntu-cjk');
    mkdirSync(bin);
    mkdirSync(cache);
    if (cached) writeFileSync(join(cache, 'fixture.deb'), cached);
    const stub = (command, body) => writeFileSync(join(bin, command), '#!/bin/sh\n' + body, { mode: 0o755 });
    stub('curl', `echo call >> "$RUNNER_TEMP/downloads"
      while [ "$1" != "--output" ]; do shift; done
      case "$3" in https://azure.archive.ubuntu.com/*) bytes="$FIRST";; https://archive.ubuntu.com/*) bytes="$FALLBACK";; *) exit 2;; esac
      [ -n "$bytes" ] && printf %s "$bytes" > "$2"`);
    stub('sudo', `[ "$1" = dpkg ] && [ "$2" = --install ] && cat "$3" > "$RUNNER_TEMP/installed"`);
    stub('dpkg-query', 'exit 0');
    stub('fc-match', 'exit 0');
    stub('fc-list', 'echo "Noto Sans CJK TC"');
    const run = spawnSync('bash', [install], { encoding: 'utf8',
      env: { ...process.env, PATH: bin + ':' + process.env.PATH, RUNNER_TEMP: dir,
        PACKAGE_FILENAME: 'fixture.deb', PACKAGE_SHA256: digest, FIRST: first, FALLBACK: fallback },
    });
    assert.equal(run.status, installed ? 0 : 1, name + ': ' + run.stderr);
    const outputs = readdirSync(dir);
    const calls = outputs.includes('downloads') ? readFileSync(join(dir, 'downloads'), 'utf8').trim().split('\n').length : 0;
    assert.equal(calls, expectedCalls, name);
    assert.equal(outputs.includes('installed'), installed, name);
    if (installed) assert.equal(readFileSync(join(dir, 'installed'), 'utf8'), 'official fixture', name);
  }
});
