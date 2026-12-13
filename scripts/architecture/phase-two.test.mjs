import assert from 'node:assert/strict';
import test from 'node:test';
import { readPhaseTwo, checkPhaseTwo } from './verify-phase-two.mjs';

test('the twelve-source capture matches the dated register, without granting acceptance', () => {
  const data = readPhaseTwo();
  const report = checkPhaseTwo(data);
  assert.equal(report.drafts,12);
  assert.equal(report.packages,24);
  assert.equal(report.checks,106);
  assert.equal(report.acceptedOnBaseline,2);
  assert.equal(report.activation,'BLOCKED');
  assert.equal(report.overlays,3);
  assert(report.empty>0);
});

for (const [name, mutate] of [
  ['stack based on the wrong commit', d=>{d.assembly.sources[4].base=d.assembly.baseline;}],
  ['earlier ten-PR subject reused', d=>{d.work.snapshot=d.work.prior;}],
  ['one omitted operation', d=>{d.work.packages[2].checks.pop();}],
  ['lost integration dependency', d=>{d.work.packages[10].integration.length=0;}],
  ['owner replaced by an empty string', d=>{d.work.packages[4].owner='';}],
  ['conflated closed ticket and complete scope', d=>{d.work.packages[2].baseline='MASTER_COMPLETE';}],
  ['orphan overlay', d=>{d.assembly.steps.find(s=>s.overlay).parent=d.assembly.baseline;}],
  ['empty delta counted as new work', d=>{d.assembly.steps.find(s=>!s.changed).changed=1;}],
  ['unapproved operating policy enabled', d=>{d.plan.decisions[0].status='APPROVED';}],
  ['test plan promoted to actual results', d=>{d.work.drafts[0].evidence.result='PASS';}],
  ['review copied from the parent', d=>{d.work.drafts.at(-1).evidence.review.sha=d.assembly.sources.at(-1).base;}],
  ['mixed writer cutover', d=>{d.work.sharedWriters=true;}],
]) test('rejects '+name, () => {
  const data = readPhaseTwo();
  mutate(data);
  assert.throws(()=>checkPhaseTwo(data));
});
