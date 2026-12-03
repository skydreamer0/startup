import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const { JSDOM } = createRequire(new URL('../../package.json', import.meta.url))('jsdom');
import { withFontReader, observePageFonts, observeFonts, assertFontSnapshot, assertFontObservation, captureWithFonts } from './fonts.mjs';
import { readInstalledFontSources } from './font-sources.mjs';
const readFontSnapshot = (page, selector, sourceReader = readInstalledFontSources) =>
  withFontReader(page, selector, sourceReader, read => read());
const realFonts = [{familyName:'Noto Sans CJK TC',postScriptName:'NotoSansCJKtc-Regular',isCustomFont:false,glyphCount:6}];
const realSources = readInstalledFontSources(realFonts, '登記批次進貨');
const good = () => ({ selector: '#receipt-title', text: '登記批次進貨', family: 'Outfit, sans-serif', width: 140, height: 30, visible: true, fonts: structuredClone(realFonts), fontSources: structuredClone(realSources) });
function timing() { let now = 0; return { clock: () => now, sleep: async ms => { now += ms; }, advance: ms => { now += ms; } }; }
function pageAdapter(values, {queryNode=7, sendError=null, detachError=null, onAttach=()=>{}, onSend=()=>{}, onDetach=()=>{}}={}) {
 let i=0, detached=0; const calls=[];
 const page = { viewportSize:()=>({width:1440,height:900}),screenshot:async options=>{calls.push(['screenshot',options]);return Buffer.from('synthetic PNG adapter');},
  evaluate:async fn=>{calls.push(['readiness',String(fn)]);},
  locator:selector=>({evaluate:async fn=>{calls.push(['target',selector,String(fn)]);const {selector:s,fonts,...target}=good();return target;}}),
  context:()=>({newCDPSession:async()=>{onAttach();return {send:async(method,args)=>{calls.push([method,args]);onSend(method);if(sendError)throw sendError;if(method==='DOM.getDocument')return{root:{nodeId:1}};if(method==='DOM.querySelector')return{nodeId:queryNode};if(method==='CSS.getPlatformFontsForNode')return{fonts:values[Math.min(i++,values.length-1)]};return{};},detach:async()=>{detached++;onDetach();if(detachError)throw detachError;}};}})};
 return {page,calls,get detached(){return detached;}};
}
test('actual CDP reader returns target and actual platform-font response then detaches',async()=>{const p=pageAdapter([good().fonts]);assert.deepEqual(await readFontSnapshot(p.page,'#receipt-title'),good());assert.equal(p.detached,1);assert.deepEqual(p.calls.find(x=>x[0]==='CSS.getPlatformFontsForNode')[1],{nodeId:7});});
test('one CDP setup serves distinct live node, glyph and source reads for stability', async () => {
  const p = pageAdapter([good().fonts]);
  const timingOptions = timing();
  let scans = 0;
  const sourceReader = (fonts, text) => {
    scans++;
    return readInstalledFontSources(fonts, text);
  };
  const proof = await withFontReader(p.page, '#receipt-title', sourceReader, read => observeFonts(read, timingOptions));
  assertFontObservation(proof, proof.final.fonts);
  assert.equal(p.calls.filter(([name]) => name === 'DOM.enable').length, 0);
  assert.equal(p.calls.filter(([name]) => name === 'CSS.enable').length, 1);
  for (const method of ['DOM.getDocument', 'DOM.querySelector', 'CSS.getPlatformFontsForNode']) assert.equal(p.calls.filter(([name]) => name === method).length, 2);
  assert.deepEqual(p.calls.filter(([name]) => name === 'DOM.getDocument').map(([, args]) => args), [{ depth: 0 }, { depth: 0 }]);
  assert.ok(p.calls.findIndex(([name]) => name === 'DOM.getDocument') < p.calls.findIndex(([name]) => name === 'CSS.enable'));
  assert.equal(scans, 2);
  assert.equal(p.detached, 1);
});
test('slow redundant DOM activation cannot consume the capture budget', async () => {
  const t = timing();
  const p = pageAdapter([good().fonts], { onSend: method => {
    if (method === 'DOM.enable') t.advance(2364);
  } });
  const proof = await observePageFonts(p.page, '#receipt-title', () => structuredClone(realSources), t);
  assertFontObservation(proof, proof.final.fonts);
  assert.equal(proof.elapsedMs, 50);
  assert.equal(p.detached, 1);
});
test('CDP setup and disposal consume the original capture budget', async () => {
  for (const slowStep of ['attach', 'setup', 'detach']) {
    const t = timing();
    const p = pageAdapter([good().fonts], {
      onAttach: () => { if (slowStep === 'attach') t.advance(2010); },
      onSend: method => {
        if (method === 'CSS.enable' && slowStep === 'setup') t.advance(1900);
        if (method === 'CSS.getPlatformFontsForNode') t.advance(30);
      },
      onDetach: () => { if (slowStep === 'detach') t.advance(1900); },
    });
    const result = await observePageFonts(p.page, '#receipt-title', () => structuredClone(realSources), t);
    assert.equal(result.ok, false);
    assert.equal(result.reason, { attach: 'late-attach', setup: 'late-read', detach: 'late-detach' }[slowStep]);
    assert.equal(result.elapsedMs, 2010);
    assert.equal(result.phases.attachMs, slowStep === 'attach' ? 2010 : 0);
    assert.equal(result.phases.cssEnableMs, { attach: undefined, setup: 1900, detach: 0 }[slowStep]);
    assert.equal(result.phases.detachMs, slowStep === 'detach' ? 1900 : 0);
    assert.equal(result.phases.samplingMs, { attach: 0, setup: 2010, detach: 110 }[slowStep]);
    assert.equal(p.detached, 1);
    if (slowStep === 'attach') {
      assert.equal(result.samples.length, 0);
      assert.equal(p.calls.some(([name]) => name === 'CSS.getPlatformFontsForNode'), false);
    }
  }
});
test('missing actual target rejects and detaches',async()=>{const p=pageAdapter([good().fonts],{queryNode:0});await assert.rejects(readFontSnapshot(p.page,'#receipt-title'),/text node must exist/);assert.equal(p.detached,1);});
test('unknown selector fails before any CDP call',async()=>{const p=pageAdapter([good().fonts]);await assert.rejects(readFontSnapshot(p.page,'body'),assert.AssertionError);assert.equal(p.calls.length,0);});
test('CDP primary error wins over detach error',async()=>{const primary=new Error('synthetic CDP failure'),p=pageAdapter([good().fonts],{sendError:primary,detachError:new Error('secondary detach')});await assert.rejects(readFontSnapshot(p.page,'#receipt-title'),e=>e===primary);assert.equal(p.detached,1);});
test('detach-only failure cannot be accepted',async()=>{const p=pageAdapter([good().fonts],{detachError:new Error('detach failed')});await assert.rejects(readFontSnapshot(p.page,'#receipt-title'),/detach failed/);});
test('empty initial glyph cache waits for two actual matching valid observations',async()=>{const t=timing();let n=0;const p=await observeFonts(async()=>({...good(),fonts:n++===0?[]:good().fonts}),t);assert.equal(n,3);assert.equal(p.samples.length,3);assertFontObservation(p,p.final.fonts);});
for (const [name,mutate] of Object.entries({ 'wrong family':v=>v.fonts[0].familyName='Noto Serif CJK JP','custom font':v=>v.fonts[0].isCustomFont=true,'zero glyph':v=>v.fonts[0].glyphCount=0,'hidden text':v=>v.visible=false,'wrong text':v=>v.text='different','zero box':v=>v.width=0 })) test('CJK evidence gate still rejects '+name,async()=>{const t=timing(),v=good();mutate(v);assert.throws(()=>assertFontSnapshot(v));const p=await observeFonts(async()=>v,{...t,timeoutMs:100,intervalMs:50});assert.equal(p.ok,false);assert.equal(p.reason,'deadline');});
test('invalid intervening sample resets stability',async()=>{const t=timing();let n=0;const p=await observeFonts(async()=>({...good(),fonts:n++===1?[]:good().fonts}),t);assert.equal(n,4);assert.equal(p.ok,true);});
test('late read is diagnostic and never accepted even with valid glyphs',async()=>{const t=timing();let n=0;const p=await observeFonts(async()=>{n++;t.advance(2001);return good();},t);assert.equal(n,1);assert.equal(p.ok,false);assert.equal(p.reason,'late-read');assert.equal(p.samples.length,0);});
test('receipt rejects missing, forged, stale or single observation',async()=>{const t=timing(),p=await observeFonts(async()=>good(),t);for(const mutate of [v=>v.ok=false,v=>v.samples.pop(),v=>v.elapsedMs=2000,v=>v.samples[0].fonts=[],v=>v.final.fonts=[]]){const v=structuredClone(p);mutate(v);assert.throws(()=>assertFontObservation(v,p.final.fonts));}});
test('actual capture callback waits readiness, records two glyph observations and writes exclusively',async()=>{const root=fs.mkdtempSync(path.join(os.tmpdir(),'batch-font-'));try{const p=pageAdapter([[],good().fonts]);await captureWithFonts(p.page,root,'loading',{caseId:'batch-1440',nonce:'synthetic'},'#receipt-title');const receipt=JSON.parse(fs.readFileSync(path.join(root,'loading.json')));assertFontObservation(receipt.fontObservation,receipt.fonts);assert.match(p.calls[0][1],/document.fonts.ready/);assert.match(p.calls[0][1],/requestAnimationFrame/);assert.equal(p.calls.at(-1)[0],'screenshot');const before=fs.readFileSync(path.join(root,'loading.png'));await assert.rejects(captureWithFonts(p.page,root,'loading',{},'#receipt-title'),{code:'EEXIST'});assert.deepEqual(fs.readFileSync(path.join(root,'loading.png')),before);}finally{fs.rmSync(root,{recursive:true,force:true});}});
test('actual wrong-font callback preserves arrays in immutable failure evidence and no success PNG',async()=>{const root=fs.mkdtempSync(path.join(os.tmpdir(),'batch-font-fail-'));try{const values=[{familyName:'Noto Serif CJK JP',isCustomFont:false,glyphCount:6}],p=pageAdapter([values]);await assert.rejects(captureWithFonts(p.page,root,'reader',{caseId:'batch-reader',nonce:'synthetic'},'#receipt-title'),/did not converge/);const failure=JSON.parse(fs.readFileSync(path.join(root,'reader-font-failure.json')));assert.equal(failure.observation.ok,false);assert.ok(failure.observation.samples.length>1);assert.deepEqual(failure.observation.samples.at(-1).fonts,values);assert.equal(fs.existsSync(path.join(root,'reader.png')),false);await assert.rejects(captureWithFonts(p.page,root,'reader',{},'#receipt-title'),/did not converge/);assert.equal(JSON.parse(fs.readFileSync(path.join(root,'reader-font-failure.json'))).nonce,'synthetic');}finally{fs.rmSync(root,{recursive:true,force:true});}});

test('actual DOM target reader records visible Chinese text and rejects changed heading',async()=>{const dom=new JSDOM('<h2 id="receipt-title" style="font-family: sans-serif;visibility:visible;opacity:1">登記批次進貨</h2>'),node=dom.window.document.querySelector('h2'),prior=globalThis.getComputedStyle;node.getBoundingClientRect=()=>({width:140,height:30});globalThis.getComputedStyle=dom.window.getComputedStyle.bind(dom.window);try{const p=pageAdapter([good().fonts]);p.page.locator=selector=>({evaluate:async fn=>fn(dom.window.document.querySelector(selector))});const value=await readFontSnapshot(p.page,'#receipt-title');assertFontSnapshot(value);assert.equal(value.family,'sans-serif');node.textContent='已變更名稱';assert.throws(()=>assertFontSnapshot({...value,text:node.textContent}));assert.throws(()=>assertFontSnapshot({...value,visible:false}));}finally{globalThis.getComputedStyle=prior;dom.window.close();}});

for(const [name,mutate] of Object.entries({'missing source':v=>delete v.fontSources,'incomplete glyph count':v=>v.fonts[0].glyphCount=5,'missing actual PostScript':v=>delete v.fonts[0].postScriptName,'Latin charset':v=>v.fontSources[0].charset='20-7e'}))test('new provenance rejects '+name,()=>{const value=good();mutate(value);assert.throws(()=>assertFontSnapshot(value));});
test('actual callback accepts observed WenQuanYi only with matching source evidence',async()=>{const value=good(),face={familyName:'WenQuanYi Zen Hei',postScriptName:'WenQuanYiZenHei',isCustomFont:false,glyphCount:6},source={...value.fontSources[0],familyName:face.familyName,postScriptName:face.postScriptName,families:[face.familyName],postScriptNames:[face.postScriptName]};const p=pageAdapter([[face]]),snapshot=await readFontSnapshot(p.page,'#receipt-title',()=>[source]);assertFontSnapshot(snapshot);const t=timing(),proof=await observeFonts(async()=>snapshot,t);assertFontObservation(proof,proof.final.fonts);});
