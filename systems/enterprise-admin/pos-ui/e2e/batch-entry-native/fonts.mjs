import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { capture, writeJson } from '../recovery-native/evidence.mjs';
import { assertFontSources, readInstalledFontSources } from './font-sources.mjs';
const targets = { '#receipt-title': '登記批次進貨', '.batch-list-page .page-title': '批號效期管理' };
// Set up one debugging session per capture. Each sample still resolves the live
// node and records new CDP glyphs and independently scanned system font bytes.
export async function withFontReader(page, selector, sourceReader, observe, { clock = () => performance.now(), phases = {} } = {}) {
  assert.ok(Object.hasOwn(targets, selector));
  const attaching = clock();
  const session = await page.context().newCDPSession(page);
  phases.attachMs = clock() - attaching;
  let primary = null, cssEnabled = false;
  try {
    const sampling = clock();
    const result = await observe(async () => {
      const target = await page.locator(selector).evaluate(node => {
        const rect = node.getBoundingClientRect(), css = getComputedStyle(node);
        return {
          text: node.textContent?.trim(), family: css.fontFamily, width: rect.width, height: rect.height,
          visible: css.display !== 'none' && css.visibility === 'visible' && Number(css.opacity) > 0,
        };
      });
      // getDocument implicitly enables DOM. Reuse the first live lookup as
      // initialization rather than making a separate DOM.enable round trip.
      const { root } = await session.send('DOM.getDocument', { depth: 0 });
      if (!cssEnabled) {
        const enabling = clock();
        await session.send('CSS.enable');
        phases.cssEnableMs = clock() - enabling;
        cssEnabled = true;
      }
      const { nodeId } = await session.send('DOM.querySelector', { nodeId: root.nodeId, selector });
      assert.ok(nodeId > 0, 'Actual capture text node must exist');
      const { fonts } = await session.send('CSS.getPlatformFontsForNode', { nodeId });
      let fontSources = null;
      try { fontSources = sourceReader(fonts, target.text); } catch { /* Keep the CDP diagnostic when source proof fails. */ }
      return { selector, ...target, fonts, fontSources };
    });
    phases.samplingMs = clock() - sampling;
    return result;
  } catch (error) { primary = error; throw error; }
  finally {
    const detaching = clock();
    try { await session.detach(); } catch (error) { if (!primary) throw error; }
    finally { phases.detachMs = clock() - detaching; }
  }
}
export function assertFontSnapshot(value) {
  assert.ok(Object.hasOwn(targets, value.selector)); assert.equal(value.text, targets[value.selector]);
  assert.equal(value.visible, true); assert.ok(value.width > 0 && value.height > 0);
  assertFontSources(value.fonts, value.text, value.fontSources);
}
export async function observeFonts(read, { timeoutMs = 2000, intervalMs = 50, clock = () => performance.now(), sleep = delay, started = clock() } = {}) {
  const samples = []; let previous = null;
  while (clock() - started < timeoutMs) {
    const value = await read(), elapsedMs = clock() - started;
    if (elapsedMs >= timeoutMs) return { ok: false, reason: 'late-read', samples, lateRead: value, elapsedMs };
    samples.push({ elapsedMs, ...value }); let valid = true;
    try { assertFontSnapshot(value); } catch { valid = false; }
    const signature = JSON.stringify(value);
    if (valid && previous === signature) return { ok: true, samples, final: value, elapsedMs };
    previous = valid ? signature : null;
    await sleep(Math.min(intervalMs, Math.max(0, timeoutMs - (clock() - started))));
  }
  return { ok: false, reason: 'deadline', samples, elapsedMs: clock() - started };
}
export async function observePageFonts(page, selector, sourceReader, timing = {}) {
  const { clock = () => performance.now(), timeoutMs = 2000 } = timing;
  const started = clock(), phases = {};
  const observation = await withFontReader(page, selector, sourceReader, read =>
    observeFonts(read, { ...timing, clock, timeoutMs, started }), { clock, phases });
  const elapsedMs = clock() - started;
  if (observation.ok && elapsedMs >= timeoutMs) {
    return { ok: false, reason: 'late-detach', samples: observation.samples, elapsedMs, phases };
  }
  if (!observation.ok && observation.reason === 'deadline' && phases.attachMs >= timeoutMs) {
    return { ...observation, reason: 'late-attach', elapsedMs, phases };
  }
  return { ...observation, elapsedMs, phases };
}
export function assertFontObservation(proof, fonts) {
  assert.equal(proof.ok, true); assert.ok(proof.samples.length >= 2); assert.ok(proof.elapsedMs >= 0 && proof.elapsedMs < 2000);
  const pair = proof.samples.slice(-2); pair.forEach(value => { assertFontSnapshot(value); assert.ok(value.elapsedMs >= 0 && value.elapsedMs <= proof.elapsedMs); });
  const strip = ({ elapsedMs, ...value }) => value;
  assert.deepEqual(strip(pair[0]), strip(pair[1])); assert.deepEqual(proof.final, strip(pair[1])); assert.deepEqual(fonts, proof.final.fonts);
}
export async function captureWithFonts(page, directory, stage, metadata, selector, sourceReader = readInstalledFontSources) {
  // Font loading and paint readiness are separate from React's visible element.
  // No CSS injection or fallback replacement; actual installed faces require identity/hash/charset proof.
  await page.evaluate(async () => { await document.fonts.ready; await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))); });
  const observation = await observePageFonts(page, selector, sourceReader);
  if (!observation.ok) {
    const error = new Error('Installed CJK glyph and source proof did not converge');
    try { writeJson(directory, `${stage}-font-failure.json`, { ...metadata, stage, selector, observation }); } catch { /* Preserve the primary failed glyph criterion. */ }
    throw error;
  }
  await capture(page, directory, stage, { ...metadata, fonts: observation.final.fonts, fontObservation: observation });
}
