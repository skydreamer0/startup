import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { digest, planDir, readJson, root, validateEvidence } from './verify-plan.mjs';

const directory = join(root, planDir, 'reconciliation');
const phase = join(directory, 'phase2');
const sha = /^[0-9a-f]{40}$/;
const hash = /^[0-9a-f]{64}$/;
const ancestry = new Map([[309,308], [310,308], [313,307], [314,305], [316,311]]);
const expectedAssembly = 'b5ba1fe362ca8f99b3f5c70c1572c2ec3f5f029590fa3dfb3c31760d0c0259cf';
const priorAssembly = '4094d2eef077e49def2b51ef09b5f1cf1c9eb982';
const empty = digest('');

export function readPhaseTwo() {
  const bytes = readFileSync(join(phase, 'assembly.json'));
  assert.equal(digest(bytes), expectedAssembly, 'review changes to the source and conflict record');
  return {
    assembly: JSON.parse(bytes),
    plan: readJson(join(root, planDir, 'manifest.json')),
    status: readJson(join(directory, 'status.json')),
    earlier: readJson(join(directory, 'integration.json')),
    candidates: readJson(join(directory, 'candidates.json')),
    work: readJson(join(phase, 'scope.json')),
  };
}

function verifyAssembly({ assembly: a, earlier, status }) {
  assert.equal(earlier.assembly.verifiedCommit, priorAssembly);
  assert.equal(earlier.assembly.sources.length, 10);
  assert.equal(a.baseline, status.base);
  assert.equal(a.baseline, earlier.assembly.baseline);
  assert.equal(a.seed, '66fd632ab0967d9e70abe0568ead394ed3f80994');
  assert.equal(a.initial, '2987fe19aab8744638a71b1a6d741d219bf3ef3f');
  assert.deepEqual(a.sources.map(s => s.pr), Array.from({length:12}, (_,i) => 305+i));
  const byNumber = new Map(a.sources.map(row => [row.pr, row.head]));
  assert.equal(new Set(byNumber.values()).size, 12);
  for (const source of a.sources) {
    assert(sha.test(source.head) && sha.test(source.tree));
    assert.equal(source.basePR, ancestry.get(source.pr) ?? null);
    assert.equal(source.base, byNumber.get(source.basePR) ?? a.baseline, 'wrong stack base');
  }
  // The seed includes #311. Other PRs can advance multiple times. Only the
  // actual first-parent delta describes what a merge added to this checkout.
  const last = new Map([[311,byNumber.get(311)], [316,a.seed]]);
  const seen = new Set([a.seed]);
  let prior = a.seed;
  const count = { merges:0, overlays:0, empty:0, conflictPaths:0 };
  for (const step of a.steps) {
    assert.equal(step.parent, prior, 'discontinuous first parent');
    assert(sha.test(step.sha) && !seen.has(step.sha) && sha.test(step.tree));
    assert(hash.test(step.deltaSha256) && Number.isSafeInteger(step.changed) && step.changed >= 0);
    assert.equal(step.changed === 0, step.deltaSha256 === empty, 'empty merge mismatch');
    if (step.changed === 0) count.empty++;
    seen.add(step.sha);
    prior = step.sha;
    if (step.overlay) {
      assert.deepEqual([step.incoming,step.pr], [undefined,undefined]);
      assert.equal(step.overlay.length, step.changed);
      assert(step.overlay.every(name => name.startsWith('systems/enterprise-admin/')));
      count.overlays++;
    } else {
      assert(byNumber.has(step.pr) && sha.test(step.incoming) && !seen.has(step.incoming));
      assert(step.basesRecorded.length && step.basesRecorded.every(base => sha.test(base)));
      assert(Array.isArray(step.conflicts) && new Set(step.conflicts).size === step.conflicts.length);
      count.conflictPaths += step.conflicts.length;
      last.set(step.pr, step.incoming);
      count.merges++;
    }
  }
  assert(seen.has(a.initial));
  assert.equal(a.subject.sha, prior);
  assert.equal(a.subject.tree, a.steps.at(-1).tree);
  assert(!seen.has(priorAssembly) && !byNumber.has(303));
  assert.deepEqual(last, byNumber, 'stale head in combined candidate');
  return count;
}

export function checkPhaseTwo(data) {
  const { assembly, status, plan, candidates, work } = data;
  const counts = verifyAssembly(data);
  assert.equal(work.snapshot, assembly.subject.sha);
  assert.equal(work.prior, priorAssembly);
  assert.equal(work.delivery.candidate, '432ffcd17ef33ceb9087aa574707fee14cbf1fff');
  assert.deepEqual(work.delivery.excluded, ['#303','WB-0067']);
  assert.deepEqual(plan.decisions.map(item => item.status), Array(9).fill('UNAPPROVED'));
  assert.equal(work.activation, 'BLOCKED');
  assert.equal(work.sharedWriters, false);
  assert.deepEqual(work.packages.map(row => row.id), plan.tasks.map(row => row.id));
  assert.equal(work.packages.length, 24);
  const checks = new Map();
  for (const [i, row] of work.packages.entries()) {
    const task = plan.tasks[i], before = status.entries[i];
    assert.equal(row.issue, task.issue);
    assert.equal(row.issueState, before.issueState);
    assert.equal(row.owner, before.owner);
    assert.equal(row.baseline, before.implementation);
    assert.deepEqual(row.requires, task.dependsOn);
    assert.deepEqual(row.integration, task.integrationDependsOn);
    assert.deepEqual(row.decisions, task.decisionGates);
    assert.deepEqual(row.checks, task.requiredChecks.map(c => c.id));
    assert(row.target.trim() && row.gap.trim());
    for (const id of row.checks) {
      assert(!checks.has(id));
      checks.set(id, row.id);
    }
  }
  assert.equal(checks.size, 106);
  assert.deepEqual(work.drafts.map(row => row.pr), assembly.sources.map(s => s.pr));
  for (const [i, row] of work.drafts.entries()) {
    const source = assembly.sources[i], e = row.evidence;
    const previous = candidates.find(p => p.pr === row.pr);
    assert.equal(row.previous, previous?.evidence.id ?? null);
    assert.deepEqual(validateEvidence(e), []);
    assert.deepEqual(e.subject, {sha:source.head, tree:source.tree, dirty:false});
    assert.equal(e.id, 'PTR-' + row.lane + '-P2-' + source.head.slice(0,12));
    assert.equal(e.result, 'NOT_RUN', 'this immutable capture is a plan for new runs');
    assert.equal(e.exitCode, null);
    assert.deepEqual(e.artifacts, []);
    assert.equal(e.review.result, 'NOT_RUN');
    assert.equal(e.review.sha, source.head);
    assert(e.executor !== e.review.reviewer);
    assert(e.checkIds.every(id => checks.get(id) === e.taskId));
    assert.equal(new Set(e.checkIds).size, e.checkIds.length);
    assert(row.owner && row.change && row.test && e.limitations.length);
  }
  assert.equal(work.packages[2].issueState, 'CLOSED');
  assert.equal(work.packages[2].baseline, 'PARTIAL_MERGED');
  return { subject:assembly.subject, ...counts, packages:work.packages.length, checks:checks.size,
    drafts:work.drafts.length, acceptedOnBaseline:status.entries.filter(p=>p.verification==='MASTER_COMPLETE').length,
    activation:work.activation };
}

/** Optional full-history mode. Read local Git objects only, without checking
 * out any candidate or contacting a remote. A missing object fails this run. */
export function verifyAssemblyObjects(a) {
  const git = (...args) => execFileSync('git', ['--no-replace-objects', ...args], { cwd:root, encoding:'utf8',
    env:{ ...process.env, GIT_NO_LAZY_FETCH:'1', GIT_OPTIONAL_LOCKS:'0' } });
  const ancestor = (older, newer) => git('merge-base','--is-ancestor',older,newer);
  for (const s of a.sources) {
    assert.equal(git('rev-parse', s.head+'^{tree}').trim(), s.tree);
    ancestor(s.base, s.head);
    ancestor(s.head, a.subject.sha);
  }
  ancestor(a.sources.find(s=>s.pr===311).head, a.seed);
  const raw = git('log','--first-parent','--diff-merges=first-parent','--no-renames','--no-color',
    '--no-decorate','--name-status','--format=@@%H %T %P',a.seed+'..'+a.subject.sha);
  const rows = raw.split(/^@@/m).filter(Boolean).reverse();
  assert.equal(rows.length, a.steps.length);
  const previous = new Map([[316, a.seed]]);
  for (const [index, row] of rows.entries()) {
    const step = a.steps[index];
    const [header, ...body] = row.trimEnd().split('\n');
    assert.deepEqual(header.split(' '), [step.sha,step.tree,step.parent,...(step.incoming?[step.incoming]:[])]);
    const changes = body.filter(Boolean);
    assert.equal(changes.length, step.changed);
    assert.equal(digest(changes.map(s => s+'\n').join('')), step.deltaSha256);
    if (step.overlay) {
      assert.deepEqual(changes.map(s => s.split('\t')[1]), step.overlay);
    } else {
      const bases = git('merge-base','--all',step.parent,step.incoming).trim().split('\n');
      assert(step.basesRecorded.every(base => bases.includes(base)), 'invalid recorded merge base');
      if (previous.has(step.pr)) ancestor(previous.get(step.pr),step.incoming);
      previous.set(step.pr,step.incoming);
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const flags = process.argv.slice(2);
  assert(flags.length===0 || (flags.length===1 && flags[0]==='--git'), 'expected only --git');
  const data = readPhaseTwo();
  const report = checkPhaseTwo(data);
  if (flags.length) verifyAssemblyObjects(data.assembly);
  console.log(JSON.stringify({...report, gitObjectsChecked:flags.length===1}));
}
