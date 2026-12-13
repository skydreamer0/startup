// Offline consistency check, not a policy loader. Run with --stamp only after
// manually reconciling the fixed cases and referenced source/acceptance text.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { digest, planDir, root } from './verify-plan.mjs';

export const file = join(root, planDir, 'reconciliation/decision-workbench.html');
const marker = /const subject = '([0-9a-f]{64})';/g;
const unique = values => Array.isArray(values) && values.length === new Set(values).size;
const nonempty = text => typeof text === 'string' && text.trim().length > 0;
function sourceData(html) {
  const parts = [...html.matchAll(/<script id="policy-data" type="application\/json">([\s\S]+?)<\/script>/g)];
  assert.equal(parts.length, 1, 'expected exactly one data block');
  return JSON.parse(parts[0][1]);
}
export function stamped(html) {
  assert.equal([...html.matchAll(marker)].length, 1);
  const subject = digest(html.replace(marker, "const subject = '__DESK_SUBJECT__';"));
  return html.replace(marker, "const subject = '" + subject + "';");
}
export const manifestFile = join(root, planDir, 'manifest.json');
export function verify(html, manifest = readFileSync(manifestFile, 'utf8')) {
  assert.equal(html === stamped(html), true, 'workbench version no longer matches this content');
  assert(html.includes("default-src 'none'") && html.includes("connect-src 'none'"));
  assert.doesNotMatch(html, /<(?:iframe|object|embed|form|link|img)\b|<script\b[^>]*\bsrc=|\b(?:fetch|XMLHttpRequest|localStorage|sessionStorage|indexedDB|WebSocket|innerHTML|sendBeacon)\b/i);
  const model = sourceData(html);
  assert.equal(digest(manifest), model.manifest, 'manifest bytes do not match the decision snapshot');
  const { decisions, tasks } = JSON.parse(manifest);
  assert.equal(model.version, 'pharmacy.decisions/2');
  assert.equal(model.master, '535e64b2703ff50d46bb77bc79241201bcb41ab6');
  assert.equal(model.ledger, 'e9f15843321ebef6e28ec01fe4f3e4d0183dee10');
  assert.equal(model.manifest, '1bcec793da0674ebca2b1574653c225176b813f3b164d02a2950276328512f1f');
  assert.equal(tasks.length, 24);
  assert.equal(tasks.flatMap(t => t.requiredChecks).length, 106);
  assert.equal(decisions.length, 9);
  assert.deepEqual(model.decisions.map(d => d.id), decisions.map(d => d.id));
  const old = JSON.parse(readFileSync(join(root, planDir, 'reconciliation/candidates.json'), 'utf8'));
  assert.deepEqual(Object.keys(model.refs), ['306', '307', '308', '312']);
  for (const [pr, sha] of Object.entries(model.refs)) {
    assert.equal(sha, old.find(c => c.pr === Number(pr)).evidence.subject.sha);
  }

  // These are explicitly reviewed inputs, not mutable branch tips or a
  // combined acceptance receipt. Keep the earlier sources above intact.
  assert.deepEqual(model.phase2, {
    "305": "3f60e8e376ed55fddc2e5789cc24db59321f412d",
    "306": "9eba02fd5142889fd52225a7136b95b11f290849",
    "307": "8be06fbcad1e75fae2f5f5356a6fa3202679a8e2",
    "308": "8abfa056aac28f3ad1fbe5bafb5fea0735bd9a13",
    "309": "7ece38502ea0e593ff7557ee8ae181777e581785",
    "310": "43f40b39eb0a8096046d3dff8494970e1bac2fc0",
    "311": "255d0f44513902006011727807edd4d5d63fda16",
    "312": "003eed1c90663d102673888925618a6fa2c78626",
    "313": "575c356157d18581f1a1f8af5aaf94a9cb688925",
    "314": "582c930ecc56988f8810abf09a969e35aacb16f1",
    "316": "29df9e365769f31faf705305926a3647040840b9"
  });
  assert.deepEqual(model.decisions.map(d => d.candidates), [[316],[316],[306,314,316],[310,316],[305,308,309,310,311,314],[307,312,313],[308,310,316],[312,313],[307,314]]);
  const used = new Set();
  for (const [i, d] of model.decisions.entries()) {
    assert.deepEqual(Object.fromEntries(Object.keys(decisions[i]).map(k => [k, d[k]])), decisions[i]);
    assert.equal(d.status, 'UNAPPROVED');
    assert.equal(d.approvalSource, null);
    assert.equal(d.testProfile, 'TEST_ONLY');
    assert.equal(d.scope, 'activation-only');
    for (const k of ['group', 'title', 'short', 'current', 'source', 'ask', 'unit', 'rule', 'case']) assert(nonempty(d[k]));
    assert(unique(d.scenarios) && d.scenarios.length === 2 && d.scenarios.every(nonempty));
    assert(unique(d.plans.map(p => p[0])) && d.plans.length === 3);
    for (const plan of d.plans) assert(Array.isArray(plan) && plan.length === 7 && plan.every(nonempty));
    assert(unique(d.checks) && d.checks.length > 0);
    for (const check of d.checks) {
      assert(tasks.some(t => t.decisionGates.includes(d.id) && t.requiredChecks.some(c => c.id === check)),
        d.id + ' is not a gate for ' + check);
      used.add(check);
    }
  }
  const related = tasks.filter(t => t.decisionGates.length);
  assert.deepEqual(model.tasks.map(t => t.id), related.map(t => t.id));
  for (const [i, t] of related.entries()) {
    const row = model.tasks[i];
    assert.equal(row.issue, t.issue);
    assert(nonempty(row.title));
    assert.deepEqual(row.decisions, t.decisionGates);
    assert.deepEqual(row.checks,
      Object.fromEntries(t.requiredChecks.filter(c => used.has(c.id)).map(c => [c.id, c.description])));
  }
  return { decisions: decisions.length, affectedPackages: related.length, referencedChecks: used.size, sha256: digest(html) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const current = readFileSync(file, 'utf8');
  const refresh = process.argv[2] === '--stamp';
  const html = refresh ? stamped(current) : current;
  const result = verify(html);
  if (refresh && current !== html) writeFileSync(file, html, 'utf8');
  console.log(JSON.stringify(result));
}
