import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import { file, stamped, verify, manifestFile } from './verify-decision-workbench.mjs';

const page = readFileSync(file, 'utf8');
const data = page.match(/<script id="policy-data" type="application\/json">([\s\S]+?)<\/script>/)[1];
const logic = page.match(/<script>\n([\s\S]+?)<\/script>/)[1];
// Execute the exact, fixed offline calculation functions, no API or DOM harness.
const prefix = logic.slice(0, logic.indexOf('// The page owns only'));
const { simulate, readDraft, makeDraft, emptyDraft, decisionFragment } = new Script(
  prefix + '\n;({simulate,readDraft,makeDraft,emptyDraft,decisionFragment})',
).runInNewContext({ document: { getElementById: () => ({ textContent: data }) } }, { timeout: 2000 });

test('all discussion links use the fixed decision destinations only', () => {
  for (const { id } of JSON.parse(data).decisions) {
    assert.equal(decisionFragment(id), '#' + id);
  }
  for (const id of ['D00', 'D10', 'draft', 'D01 ', '', null, 1]) {
    assert.throws(() => decisionFragment(id), /Unsupported decision ID/);
  }
});

test('source snapshot, all gates, selected AC text and discussion-only settings', () => {
  new Script(logic);
  // Even an unreferenced byte change must invalidate this fixed discussion snapshot.
  const original = readFileSync(manifestFile, 'utf8');
  assert.throws(() => verify(page, original + '\n'), /manifest bytes/);
  assert.equal(verify(page).decisions, 9);
  assert.equal(verify(page).affectedPackages, 17);
  assert.equal(verify(page).referencedChecks, 43);
  assert.throws(() => verify(page.replace('9 項均未核准', '已核准')));
  const mutate = fn => {
    const m = JSON.parse(data);
    fn(m);
    assert.throws(() => verify(stamped(page.replace(data, JSON.stringify(m)))));
  };
  mutate(m => { m.phase2['316'] = m.master; });
  mutate(m => { m.decisions[4].candidates = []; });
  mutate(m => { m.decisions[1].status = 'APPROVED'; });
  mutate(m => { m.decisions[1].approvalSource = 'local'; });
  mutate(m => { m.decisions[6].testProfile = 'ACTIVE'; });
  mutate(m => { m.decisions[5].checks[0] = 'AR-23-UNKNOWN'; });
  mutate(m => { m.decisions[5].checks[0] = 'AR-03-AC03'; });
  mutate(m => { m.tasks[1].checks = {}; });
  mutate(m => { m.tasks.pop(); });
  mutate(m => { m.decisions[8].plans[2][6] = ''; });
  mutate(m => { m.refs['307'] = m.refs['308']; });
});

test('all 54 fixed previews have explicit outputs and no implicit answer', () => {
  for (const d of JSON.parse(data).decisions) {
    for (let p = 0; p < 3; p++) for (let s = 0; s < 2; s++) {
      const output = simulate(d.id, p, s);
      assert.equal(output.steps.length, 3);
      assert(output.steps.flat().every(Boolean) && output.note);
      assert(output.shares.every(([name, n, label]) => name && Number.isSafeInteger(n) && n >= 0 && label));
      assert.doesNotMatch(JSON.stringify(output), /NaN|undefined|Infinity/);
      assert.equal(emptyDraft()[d.id], null);
    }
  }
  assert.throws(() => simulate('D00', 0, 0));
  assert.throws(() => simulate('D01', -1, 0));
  assert.throws(() => simulate('D01', 1, 2));
});

test('amounts tie, cost unknown stays unknown, stock is conserved and downtime is explicit', () => {
  const steps = (id, p, s) => Array.from(simulate(id, p, s).steps, v => v[1]);
  assert.deepEqual(steps('D01', 0, 0), ['9.6667 元', '9.6667 元', '9.6666 元']);
  for (const p of [0, 1, 2]) for (const s of [0, 1]) {
    const units = steps('D01', p, s).map(v => Number(v.replace(' 元', '').replace('.', '')));
    assert.equal(units.reduce((a, b) => a + b), (29 - s) * [10000, 100, 1][p]);
    assert.equal(simulate('D05', p, s).shares.reduce((acc, v) => acc + v[1], 0), 3);
    assert.equal(simulate('D04', p, s).shares.reduce((acc, v) => acc + v[1], 0), p === 2 ? 48 : 24);
  }
  assert.equal(steps('D02', 0, 1)[2], '待負責人說明');
  assert.equal(steps('D02', 1, 1)[2], '暫停登記');
  assert.equal(steps('D03', 0, 1)[2], '待核對');
  assert.equal(steps('D03', 1, 1)[2], '72 元');
  assert.equal(steps('D03', 2, 1)[2], '70.4 元');
  assert.equal(steps('D04', 0, 0)[2], '24 件');
  assert.equal(steps('D05', 2, 1)[2], '0 件');
  assert.equal(steps('D06', 1, 0)[1], '不可見');
  assert.equal(steps('D07', 1, 1)[2], '查回原命令');
  assert.deepEqual(steps('D08', 1, 1), ['09:00', '72 分鐘', '144 筆']);
  assert.deepEqual(steps('D08', 2, 1), ['10:05', '7 分鐘', '14 筆']);
  assert.equal(steps('D09', 0, 0)[2], '在門檻內');
  assert.equal(steps('D09', 0, 1)[2], '超過門檻');
});

test('draft exchange accepts only this exact version and option codes, never activation', () => {
  const data = makeDraft({ ...emptyDraft(), D01: 'B', D05: 'A', D07: 'C' });
  const text = JSON.stringify(data);
  assert.equal(JSON.stringify(readDraft(text)), JSON.stringify(data.preferences));
  const invalid = [
    null, [], { ...data, profile: 'LIVE' }, { ...data, policyStatus: 'APPROVED' },
    { ...data, approvalSource: 'person' }, { ...data, version: 'newer' }, { ...data, subject: 'older' },
    { ...data, preferences: null }, { ...data, preferences: { D01: 'A' } },
    ...[{}, 'D', 2, 'AB', true, ['A']].map(D01 => ({ ...data, preferences: { ...data.preferences, D01 } })),
    { ...data, preferences: { ...data.preferences, extra: 'A' } },
  ];
  for (const value of invalid) assert.throws(() => readDraft(JSON.stringify(value)));
  assert.throws(() => readDraft(text.replace('"D01":"B"', '"D01":"A","D01":"B"')));
  assert.throws(() => readDraft(''));
});
