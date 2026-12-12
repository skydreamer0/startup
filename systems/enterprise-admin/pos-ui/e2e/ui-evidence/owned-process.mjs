import { spawn } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const ownedKinds = new Map([['Xvfb', 'xvfb'], ['chrome', 'chrome'], ['chromium', 'chromium'],
  ['chrome_crashpad', 'chrome-helper'], ['node', 'node'], ['xvfb-run', 'xvfb-wrapper']]);
// Linux CI only: a new session/group belongs solely to this child tree. Never
// search by program name or signal the wrapper's/user's existing process group.
async function liveGroup(group) {
  const members = [];
  for (const name of await readdir('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = await readFile(`/proc/${name}/stat`, 'utf8');
      const end = stat.lastIndexOf(')');
      const fields = stat.slice(end + 2).split(' ');
      if (Number(fields[2]) === group && !['Z', 'X'].includes(fields[0])) {
        members.push({ pid: name, started: fields[19], kind: ownedKinds.get(stat.slice(stat.indexOf('(') + 1, end)) ?? 'other' });
      }
    } catch (error) { if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error; }
  }
  return members;
}
const signal = (group, name) => {
  try { process.kill(-group, name); return true; } catch (error) { if (error.code !== 'ESRCH') throw error; return false; }
};
async function settle(group, recoverySignals, closeRemainders, awaitingXvfb) {
  let members = await liveGroup(group);
  if (awaitingXvfb && members.length === 1 && members[0].kind === 'xvfb') {
    // xvfb-run requests its server's termination before returning, but the
    // selected X server may not yet have exited. Observe only this owned group.
    // Never continue to recovery signals on a changed or ambiguous identity.
    const expected = members[0];
    if (!/^\d+$/.test(expected.started ?? '')) throw new Error('Owned Xvfb start time is missing');
    for (let remaining = 4; remaining > 0; remaining--) {
      await delay(25);
      members = await liveGroup(group);
      if (!members.length) return;
      if (members.length !== 1 || members[0].kind !== 'xvfb' || members[0].pid !== expected.pid
        || members[0].started !== expected.started) throw new Error('Owned Xvfb group identity changed; cleanup refused');
    }
  }
  if (!members.length) return;
  // Record only predefined process classes, never raw names, IDs or environment.
  for (const {kind} of members) closeRemainders[kind] = (closeRemainders[kind] ?? 0) + 1;
  if (signal(group, 'SIGTERM')) recoverySignals.push({ source: 'settle', signal: 'SIGTERM' });
  for (let i = 0; i < 40; i++) { if (!(await liveGroup(group)).length) return; await delay(50); }
  if (signal(group, 'SIGKILL')) recoverySignals.push({ source: 'settle', signal: 'SIGKILL' });
  for (let i = 0; i < 40; i++) { if (!(await liveGroup(group)).length) return; await delay(50); }
  throw new Error('Owned process group did not become quiescent; no upload may be published');
}
export function processOwner() {
  if (process.platform !== 'linux') throw new Error('This runner requires Linux process-group supervision');
  let cancelled = null;
  let cancelChild = null;
  const onSignal = name => { cancelled ??= name; cancelChild?.(); };
  const handlers = Object.fromEntries(['SIGTERM', 'SIGINT'].map(name => [name, () => onSignal(name)]));
  for (const [name, handler] of Object.entries(handlers)) process.on(name, handler);
  return {
    get cancelled() { return cancelled; },
    async run(command, args, options) {
      if (cancelled) return { exitCode: null, signal: cancelled, error: null, quiescent: true,
        signalCount: 0, recoverySignals: [], cancelled };
      const { observeXvfbExit, ...spawnOptions } = options;
      const child = spawn(command, args, { ...spawnOptions, detached: true });
      let error = null;
      let escalation;
      const recoverySignals = [];
      child.once('error', problem => { error = problem.message; });
      cancelChild = () => {
        if (!child.pid) return;
        if (signal(child.pid, 'SIGTERM')) recoverySignals.push({ source: 'cancel', signal: 'SIGTERM' });
        escalation ??= setTimeout(() => {
          if (signal(child.pid, 'SIGKILL')) recoverySignals.push({ source: 'cancel', signal: 'SIGKILL' });
        }, 2000);
      };
      if (cancelled) cancelChild();
      const result = await new Promise(resolve => child.once('close', (exitCode, signal) => resolve({ exitCode, signal })));
      if (escalation) clearTimeout(escalation);
      cancelChild = null;
      const closeRemainders = {};
      if (child.pid) await settle(child.pid, recoverySignals, closeRemainders,
        observeXvfbExit === true && command === 'xvfb-run' && cancelled === null && result.exitCode === 0 && result.signal === null && error === null);
      return { ...result, error, quiescent: true, signalCount: recoverySignals.length, closeRemainders,
        recoverySignals, cancelled };
    },
    dispose() { for (const [name, handler] of Object.entries(handlers)) process.off(name, handler); },
  };
}
