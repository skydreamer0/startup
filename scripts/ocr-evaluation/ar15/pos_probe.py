"""Offline reduction of isolated POS browser measurements. Never contacts POS or a store."""
import argparse, json, math, statistics
from pathlib import Path
def p95(v):return sorted(v)[math.ceil(len(v)*.95)-1]
def compare(trace,receipt_bytes):
    import hashlib
    receipt=json.loads(receipt_bytes);qualified=[]
    if (trace.get('schema')!='ar15-synthetic-pos-timings/v1' or trace.get('synthetic') is not True or
            trace.get('receiptSha256')!=hashlib.sha256(receipt_bytes).hexdigest()):
        raise ValueError('unbound trace or non-synthetic workload')
    if trace.get('host')!=receipt['host'] or not trace.get('stationId') or not trace.get('uiBuildSha'):
        raise ValueError('host, station and exact UI version required')
    for field in ('uiBuildSha','fixtureSha256','workloadSha256'):
        n=40 if field=='uiBuildSha' else 64
        v=trace.get(field)
        if not isinstance(v,str) or len(v)!=n or set(v)-set('abcdef0123456789'):raise ValueError('invalid '+field)
    # Per operation (not pooling unrelated screens). The raw timestamps must be
    # exported by the same test-harness/monotonic clock on the actual POS host.
    intervals=[(r['startMonoNs'],r['endMonoNs']) for r in receipt['measurements'] if r['status']=='COMPLETE']
    if not intervals:raise ValueError('no completed OCR jobs')
    tasks={}
    for e in trace['samples']:
        phase=e['phase'];name=e['operation'];start=e['startMonoNs'];end=e['endMonoNs']
        if phase not in ('baseline','concurrent') or not isinstance(name,str) or not name or not all(type(z) is int and z>0 for z in (start,end)) or end<=start:
            raise ValueError('invalid POS event')
        inside=any(a<=start and end<=b for a,b in intervals)
        overlaps=any(start<b and end>a for a,b in intervals)
        if (phase=='concurrent' and not inside) or (phase=='baseline' and overlaps):raise ValueError('POS/OCR intervals disagree')
        if (name,phase,start,end) in qualified:raise ValueError('duplicate POS sample')
        qualified.append((name,phase,start,end))
        tasks.setdefault(name,{'baseline':[],'concurrent':[]})[phase].append((end-start)/1e6)
    if not tasks or 'checkout' not in tasks:raise ValueError('checkout operation not measured')
    out={}
    for k,ph in tasks.items():
        if min(map(len,ph.values()))<30:raise ValueError('too few POS samples per operation/phase')
        b,c=p95(ph['baseline']),p95(ph['concurrent'])
        out[k]={'baselineN':len(ph['baseline']),'concurrentN':len(ph['concurrent']),
                'baselineP95ms':b,'concurrentP95ms':c,'deltaMs':c-b,'deltaFraction':c/b-1,
                'withinTolerance':c-b<=100 and c<=b*1.10}
    return {'operations':out,'scope':'timing evidence only; hardware, offline and safety gates separate','engineSelected':False}
if __name__=='__main__':
    p=argparse.ArgumentParser(description=__doc__);p.add_argument('trace',type=Path);p.add_argument('receipt',type=Path)
    a=p.parse_args();print(json.dumps(compare(json.loads(a.trace.read_bytes()),a.receipt.read_bytes()),indent=2))
