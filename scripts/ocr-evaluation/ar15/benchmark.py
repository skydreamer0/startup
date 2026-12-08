#!/usr/bin/env python3
"""Local synthetic corpus runner. No web inputs, stores, UI commands, model download or write API."""
import argparse, hashlib, json, math, multiprocessing as mp, os, platform, subprocess, time
from pathlib import Path
import sys
import queue
import threading
from engines import BASE, create, digest, identity
from scoring import summarize
def dumps(obj):return (json.dumps(obj,sort_keys=True,ensure_ascii=False,indent=2,allow_nan=False)+'\n').encode()
def pct(v):
    return sorted(v)[math.ceil(len(v)*.95)-1] if v else None

def worker(pipe,engine,assets,exe):
    # Same worker handles all warm requests. No oracle, image name, corpus manifest or filesystem input passed.
    try:
        for var in ('OPENBLAS_NUM_THREADS','OMP_NUM_THREADS','MKL_NUM_THREADS','NUMEXPR_NUM_THREADS','OMP_THREAD_LIMIT'):
            os.environ[var]='2'
        read=create(engine,assets,exe)
        while True:
            raw=pipe.recv()
            if raw is None:return
            try:
                boxes=read(raw); pipe.send(('COMPLETE',boxes))
            except Exception as ex:pipe.send(('FAILED',f'{type(ex).__name__}: {ex}'[:500]))
    except (EOFError,BrokenPipeError):pass
    except Exception as ex:pipe.send(('FAILED',f'{type(ex).__name__}: {ex}'[:500]))
    finally:pipe.close()

def transfer(pipe, data, completed):
    # Both directions must be covered by the parent's deadline: a cold worker may
    # still be stalled in model initialization while a page exceeds pipe capacity.
    try:
        pipe.send(data)
        completed.put(pipe.recv())
    except (EOFError, BrokenPipeError, OSError, ValueError):
        completed.put(('FAILED','worker channel closed'))


def deliver(pipe, data):
    q=queue.Queue(maxsize=1)
    t=threading.Thread(target=transfer,args=(pipe,data,q),daemon=True)
    t.start()
    return q,t


def stop(proc,pipe,force=False):
    import psutil
    if not force:
        try:pipe.send(None)
        except (BrokenPipeError,EOFError,OSError):pass
    proc.join(0 if force else .2)
    if proc.is_alive():
        try:
            for c in psutil.Process(proc.pid).children(recursive=True):
                try:c.kill()
                except psutil.NoSuchProcess:pass
        except psutil.NoSuchProcess:pass
        proc.kill();proc.join(2)
    pipe.close()
    if proc.is_alive():raise RuntimeError('worker cleanup failed')

def run(args):
    import psutil
    if args.mode=='smoke' and not 1<=args.limit<=80:raise ValueError('smoke is calibration only')
    if args.mode!='smoke' and args.limit is not None:raise ValueError('full split cannot be capped')
    c=args.corpus; manifest_bytes=(c/'manifest.json').read_bytes()
    index=json.loads((BASE/'corpus-index.json').read_bytes())
    if digest(manifest_bytes)!=index['manifestSha256']:raise ValueError('different corpus, not comparable')
    manifest=json.loads(manifest_bytes)
    if len(manifest['pages'])!=200:raise ValueError('incomplete corpus')
    pages=[p for p in manifest['pages'] if p['split']==('holdout' if args.mode=='holdout' else 'calibration')]
    if args.mode=='smoke':pages=pages[:args.limit]
    exe=args.executable.resolve() if args.executable else None
    ids,inventory=identity(args.engine,args.assets.resolve(),exe)
    if args.out.exists():raise ValueError('evidence directory already exists')
    args.out.mkdir(parents=True)
    (args.out/'inventory.json').write_bytes(inventory)
    ctx=mp.get_context('spawn');proc=pipe=None;rows=[]
    try:
        for p in pages:
            raw=(c/'images'/p['file']).read_bytes()
            if digest(raw)!=p['sha256'] or index['pages'][p['file']]['image']!=p['sha256']:
                raise ValueError('image bytes differ from frozen source')
            if digest((c/'oracle'/p['file'].replace('.png','.json')).read_bytes())!=index['pages'][p['file']]['oracle']:
                raise ValueError('oracle bytes differ from frozen source')
            native=args.engine in ('tesseract','apple-vision')
            fresh=proc is None
            start_ns=time.monotonic_ns(); start=start_ns/1e9; peak=0; free=None; cpu0={};cpu1={}
            if fresh:
                pipe,child=ctx.Pipe();proc=ctx.Process(target=worker,args=(child,args.engine,args.assets.resolve(),exe))
                proc.start();child.close()
            completed,io_thread=deliver(pipe,raw); answer=('FAILED','worker exited')
            while True:
                try:
                    parent=psutil.Process(proc.pid)
                    plist=[parent]+parent.children(recursive=True);taken=0
                    for x in plist:
                        try:
                            m=x.memory_info();taken+=max(m.rss,getattr(m,'peak_wset',0));v=x.cpu_times()
                            if x.pid not in cpu0:cpu0[x.pid]=0 if fresh or x!=parent else v.user+v.system
                            cpu1[x.pid]=v.user+v.system
                        except psutil.NoSuchProcess:pass
                    peak=max(peak,taken);a=psutil.virtual_memory().available;free=a if free is None else min(free,a)
                except psutil.NoSuchProcess:pass
                if time.monotonic()-start>=20:answer=('TIMEOUT','20 s page deadline');break
                try:
                    answer=completed.get(timeout=.02);break
                except queue.Empty:pass
                if not proc.is_alive() and not io_thread.is_alive():break
            status,payload=answer
            elapsed=time.monotonic()-start
            envelope={'sourceSha256':p['sha256'],'engineIdentity':ids,'coordinates':'oriented-top-left-normalized',
                      'boxes':payload if status=='COMPLETE' else []}
            if status=='COMPLETE':(args.out/p['file'].replace('.png','.boxes.json')).write_bytes(dumps(envelope))
            rows.append({'file':p['file'],'sha256':p['sha256'],'status':status,'error':None if status=='COMPLETE' else payload,
                         'observations':envelope['boxes'],'startMonoNs':start_ns,'endMonoNs':time.monotonic_ns(),'elapsedSeconds':elapsed,'cold':fresh or native,
                         'sampledPeakRssBytes':peak,'sampledMinSystemAvailableBytes':free,
                         'sampledCpuSeconds':sum(cpu1[k]-cpu0[k] for k in cpu1)})
            if native or status!='COMPLETE':stop(proc,pipe,force=status!='COMPLETE');proc=pipe=None
            io_thread.join(2)
            if io_thread.is_alive():raise RuntimeError('pipe cleanup failed')
    finally:
        if proc is not None:stop(proc,pipe)
    host={'system':platform.system(),'release':platform.release(),'machine':platform.machine(),'ramBytes':psutil.virtual_memory().total}
    receipt={'schema':'ar15-engine-run/v1','provenance':'real_engine_on_synthetic_images','engineIdentity':ids,
             'host':host,'mode':args.mode,'corpusSha256':digest(manifest_bytes),'python':platform.python_version(),
             'executableSha256':digest(Path(sys.executable).read_bytes()),'dependencyVersions':{},
             'timeoutSeconds':20,'maxJobs':1,'requestedThreads':2,
             'scriptSha256':{p.name:digest(p.read_bytes()) for p in [Path(__file__),BASE/'engines.py',BASE/'scoring.py',BASE.parent/'evaluator.py']},
             'gitHead':subprocess.check_output(['git','-C',str(BASE),'rev-parse','HEAD'],text=True).strip(),
             'dirtyWorktree':bool(subprocess.check_output(['git','-C',str(BASE),'status','--porcelain','--untracked-files=no'],text=True).strip()),
             'physicalWindows8GB':'NOT_RUN','offlineColdStart':'NOT_ATTESTED','posConcurrent':'NOT_RUN',
             'engineSelected':False,'automaticPosting':False,'measurements':rows}
    from importlib.metadata import distributions
    receipt['dependencyVersions']={d.metadata['Name']:d.version for d in distributions() if d.metadata.get('Name')}
    (args.out/'receipt.json').write_bytes(dumps(receipt))
    return not any(r['status']!='COMPLETE' for r in rows)

def score(args):
    from review_v2.table import parse_rows
    from review_v2 import table
    d=json.loads((args.run/'receipt.json').read_bytes()); m=(args.corpus/'manifest.json').read_bytes()
    idx=json.loads((BASE/'corpus-index.json').read_bytes());inventory=(args.run/'inventory.json').read_bytes()
    if digest(m)!=d['corpusSha256'] or digest(m)!=idx['manifestSha256'] or digest(inventory)!=d['engineIdentity']['modelManifestSha256']:
        raise ValueError('corpus or model binding mismatch')
    if d['provenance']!='real_engine_on_synthetic_images' or d['schema']!='ar15-engine-run/v1':
        raise ValueError('real engine receipt required; never use mocks')
    pages=[p for p in json.loads(m)['pages'] if p['split']==('holdout' if d['mode']=='holdout' else 'calibration')]
    if d['mode']=='smoke':pages=pages[:len(d['measurements'])]
    for p,r in zip(pages,d['measurements']):
        if digest((args.corpus/'oracle'/p['file'].replace('.png','.json')).read_bytes())!=idx['pages'][p['file']]['oracle']:
            raise ValueError('oracle digest mismatch')
        if r['status']=='COMPLETE':
            e=json.loads((args.run/p['file'].replace('.png','.boxes.json')).read_bytes())
            if e!={'sourceSha256':r['sha256'],'engineIdentity':d['engineIdentity'],'coordinates':'oriented-top-left-normalized','boxes':r['observations']}:
                raise ValueError('observation binding mismatch')
    s=summarize(pages,args.corpus/'oracle',d['measurements'],parse_rows)
    ms=d['measurements']; phases={}
    for phase in ('cold','warm'):
        sample=[r['elapsedSeconds'] for r in ms if r['status']=='COMPLETE' and r['cold']==(phase=='cold')]
        attempted=[r for r in ms if r['cold']==(phase=='cold')]
        phases[phase]={'attempts':len(attempted),'completed':len(sample),'failed':sum(r['status']=='FAILED' for r in attempted),
                       'timedOut':sum(r['status']=='TIMEOUT' for r in attempted),'completedOnlyP95seconds':pct(sample)}
    s.update({'engineIdentity':d['engineIdentity'],'sample':d['mode'],'timings':phases,
            'workersSampledPeakBytes':max((r['sampledPeakRssBytes'] for r in ms),default=None),
            'evidenceScope':'synthetic images, not a target-host or store qualification',
            'decision':'NO-GO','receiptSha256':digest((args.run/'receipt.json').read_bytes()),
            'parserSha256':digest(Path(table.__file__).read_bytes()),'scorerSha256':digest((BASE/'scoring.py').read_bytes())})
    (args.run/'scores.json').write_bytes(dumps(s))
    return True
if __name__=='__main__':
    p=argparse.ArgumentParser(description=__doc__);sp=p.add_subparsers(dest='command',required=True)
    r=sp.add_parser('run');r.add_argument('--assets',type=Path,required=True);r.add_argument('--out',type=Path,required=True)
    r.add_argument('--corpus',type=Path,required=True);r.add_argument('--engine',choices=['rapidocr','paddleocr','tesseract','apple-vision'],required=True)
    r.add_argument('--executable',type=Path);r.add_argument('--mode',choices=['smoke','calibration','holdout'],required=True)
    r.add_argument('--limit',type=int);s=sp.add_parser('score');s.add_argument('--run',type=Path,required=True);s.add_argument('--corpus',type=Path,required=True)
    a=p.parse_args()
    if a.command=='run' and a.mode=='smoke' and a.limit is None:a.limit=1
    sys.exit(0 if (run(a) if a.command=='run' else score(a)) else 1)
