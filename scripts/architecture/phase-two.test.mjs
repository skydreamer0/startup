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
  ['proposed record collides with reservation ADR', d=>{d.decisionFiles.push('adr_030_unrelated.md');}],
  ['missing candidate record', d=>{d.draftRecords=d.draftRecords.filter(([id])=>id!=='036');}],
  ['mismatched candidate record', d=>{d.draftRecords.push(['031','adr_032_scoped_receipt_jobs.md']);}],
  ['stack based on the wrong commit', d=>{d.assembly.sources[4].base=d.assembly.baseline;}],
  ['earlier ten-PR subject reused', d=>{d.work.snapshot=d.work.prior;}],
  ['one omitted operation', d=>{d.work.packages[2].checks.pop();}],
  ['lost integration dependency', d=>{
    const reservation = d.work.packages.find(row => row.id === 'AR-11');
    assert.deepEqual(reservation.integration, ['AR-13','AR-14']);
    reservation.integration.pop();
  }],
  ['invented integration dependency', d=>{
    const cost = d.work.packages.find(row => row.id === 'AR-10');
    assert.deepEqual(cost.integration, []);
    cost.integration.push('AR-13');
  }],
  ['owner replaced by an empty string', d=>{d.work.packages[4].owner='';}],
  ['conflated closed ticket and complete scope', d=>{d.work.packages[2].baseline='MASTER_COMPLETE';}],
  ['orphan overlay', d=>{d.assembly.steps.find(s=>s.overlay).parent=d.assembly.baseline;}],
  ['empty delta counted as new work', d=>{d.assembly.steps.find(s=>!s.changed).changed=1;}],
  ['unapproved operating policy enabled', d=>{d.plan.decisions[0].status='APPROVED';}],
  ['test plan promoted to actual results', d=>{d.work.drafts[0].evidence.result='PASS';}],
  ['review copied from the parent', d=>{d.work.drafts.at(-1).evidence.review.sha=d.assembly.sources.at(-1).base;}],
  ['changed active release', d=>{d.work.delivery.live=d.work.delivery.candidate;}],
  ['misleading active prefix', d=>{d.work.delivery.livePrefix='432ffcd';}],
  ['wrong owner on a reviewed PR', d=>{d.work.drafts[0].owner=d.work.drafts[1].owner;}],
  ['wrong lane with matching evidence id', d=>{
    const row=d.work.drafts[0]; row.lane='C'; row.evidence.id=row.evidence.id.replace('-D-','-C-');
  }],
  ['valid task from the wrong draft', d=>{
    const [a,b]=d.work.drafts; a.evidence.taskId=b.evidence.taskId; a.evidence.checkIds=b.evidence.checkIds;
  }],
  ['partial list of targeted checks', d=>{d.work.drafts.at(-1).evidence.checkIds.pop();}],
  ['omitted out-of-order test', d=>{const e=d.work.drafts[2].evidence; e.command=e.command.replace(' --index-order','');}],
  ['wrong original-audit directory', d=>{d.work.drafts[7].commandDirectory='systems/enterprise-admin/backend';}],
  ['omitted additional checks', d=>{d.work.drafts[1].additionalChecks='';}],
  ['mixed writer cutover', d=>{d.work.sharedWriters=true;}],
]) test('rejects '+name, () => {
  const data = readPhaseTwo();
  mutate(data);
  assert.throws(()=>checkPhaseTwo(data));
});
