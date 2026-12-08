"""Blind local raw boxes → parser → geometry join → shared six-field scorer. No product mutation."""
import hashlib
import json
from pathlib import Path
import sys
BASE = Path(__file__).resolve().parents[1]
sys.path.insert(0,str(BASE))
from evaluator import score_rows, rate
ALIAS={'productCode':'nhi_code','productName':'product_name','lot':'lot','expiry':'expiry','quantity':'quantity','unit':'unit'}
CRITICAL={'lot','expiry','quantity'}
TARGET={'lot':.98,'expiry':.98,'quantity':.98,'unit':.95,'product_name':.95,'nhi_code':.95}

def match(oracle, detected, prefix):
    """Score association from provenance geometry, never from decoded text or row order."""
    pred=[]; mismatch=[]; counts={}; proposals=[]
    for i,r in enumerate(detected):
        b=r['bbox']; y0,y1=b['y'],b['y']+b['height']
        candidates=[g for g in oracle if y0>=g['source']['y0'] and y1<=g['source']['y1']]
        rid=candidates[0]['row_id'] if len(candidates)==1 else None
        counts[rid]=counts.get(rid,0)+1
        proposals.append((rid,r))
    tp=0
    for i,(rid,r) in enumerate(proposals):
        good=rid is not None and counts[rid]==1
        g=next((g for g in oracle if good and g['row_id']==rid),None)
        rid=rid if good else f'{prefix}-unmatched-{i}'
        tp+=good; fields={}
        for name,obs in r['fields'].items():
            k=ALIAS[name]
            for o in obs:
                bb=o['bbox']
                # An unmatchable proposed row carrying a critical field is unsafe,
                # including duplicates or a candidate crossing a row boundary.
                if k in CRITICAL and (not g or bb['y']<g['source']['y0'] or
                        bb['y']+bb['height']>g['source']['y1']):
                    mismatch.append({'row':rid,'field':k,'error':'unattributable_or_cross_row','bbox':bb})
                if g:
                    cx=bb['x']+bb['width']/2
                    if not g['source']['columns'][k][0]<=cx<=g['source']['columns'][k][1]:
                        mismatch.append({'row':rid,'field':k,'error':'cross_column','bbox':bb})
            vals=list(dict.fromkeys(o['literal'] for o in obs))
            fields[k]={'state':'missing' if not vals else 'candidate' if len(obs)==1 else 'ambiguous',
                       'values':vals,'review_required':True}
            # Duplicate identical text in distinct boxes is not an exact literal proposal.
        pred.append({'row_id':rid,'fields':fields})
    return pred,mismatch,tp

def summarize(pages, oracle_root, run, parse_rows):
    gold=[]; pred=[]; geometry=[]; tp=0; forced=0; failures=[]
    expected=[p['file'] for p in pages]; actual=[r['file'] for r in run]
    if expected!=actual or len(set(expected))!=len(expected):raise ValueError('incomplete, reordered or repeated page evidence')
    for page,r in zip(pages,run):
        if r['sha256']!=page['sha256']:raise ValueError('image hash mismatch')
        src=json.loads((oracle_root/page['file'].replace('.png','.json')).read_text(encoding='utf-8'))
        if src['imageSha256']!=r['sha256']:raise ValueError('oracle binding mismatch')
        gs=src['rows']; gold.extend(gs)
        if r['status']!='COMPLETE':
            failures.append(page['file']);continue  # same gold denominator
        try:rows=parse_rows(r['observations'])
        except ValueError:failures.append(page['file']);continue
        out,errors,n=match(gs,rows,page['file']);pred.extend(out);geometry+=errors;tp+=n
    m=score_rows(gold,pred)
    for f in m['field_metrics'].values():forced+=f['collapsed_ambiguous']+f['hallucinated_on_absent_or_unreadable']
    pr,rc=rate(tp,len(pred)),rate(tp,len(gold))
    ok=lambda v,t: v['value'] is not None and v['value']>=t
    thresholds=(not failures and not geometry and forced==0 and ok(pr,.99) and ok(rc,.99) and
        ok(m['quantity_unit_literal_joint_exact'],.97) and ok(m['all_six_literals_known_and_exact_rows'],.90) and
        all(ok(m['field_metrics'][k]['literal_exact_on_known'],v) for k,v in TARGET.items()))
    return {'score':m,'row_precision':pr,'row_recall':rc,'cross_row_or_column':geometry,
            'forced_unresolved':forced,'failed_pages':failures,'quality_thresholds_met_on_this_sample':thresholds}
