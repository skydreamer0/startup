#!/usr/bin/env python3
"""Prepare offline native operator kit in a verified source extraction, never at a live site."""
import argparse, hashlib, json, os, re, subprocess, sys
from pathlib import Path
def H(path):
    h=hashlib.sha256()
    with path.open('rb') as f:
        for chunk in iter(lambda:f.read(1<<20),b''):h.update(chunk)
    return h.hexdigest()
def prepare(kit,sha,node,npm,pnpm):
    assert re.fullmatch('[a-f0-9]{40}',sha) and kit.name=='pharmacy-rc1-'+sha and kit.resolve()==kit and not (kit/'native-kit.json').exists()
    os.umask(0o077); root=kit/'systems/enterprise-admin'; back=root/'backend';env={'HOME':str(Path.home()),'PATH':str(node.parent)+':/usr/local/bin:/usr/bin:/bin','LANG':'C','CI':'1','CHECKPOINT_DISABLE':'1','PRISMA_HIDE_UPDATE_MESSAGE':'1'}
    assert subprocess.check_output([node,'--version'],env=env,text=True).startswith('v22.')
    # Private, fixed source tree; no remote restore and no operator/production configuration.
    def run(a,cwd,e={}):subprocess.run(a,cwd=cwd,env=env|e,check=True,timeout=180,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    run([npm,'ci','--offline','--no-fund','--no-audit'],back)
    run([node,'node_modules/prisma/build/index.js','generate'],back)
    run([npm,'run','build'],back)
    run([pnpm,'install','--frozen-lockfile','--offline'],root)
    run([pnpm,'--dir','admin-ui','build'],root);run([pnpm,'--dir','pos-ui','build'],root,{'VITE_BASE':'/pos/'})
    # Checkpoint the built entries, all web assets, API JS and migration sources.
    files=[root/'scripts/recovery'/f for f in ['native-host.py','native-serve.mjs','native-spa.mjs','native-private-https.mjs','rc1-clean-writer.sql','first-store-admin.cjs','enroll-store-operator.cjs','provision-first-location.sql']]
    files+=[back/'prisma'/'schema.prisma',back/'node_modules/prisma/build/index.js', back/'package-lock.json', root/'pnpm-lock.yaml']
    for base in [root/'admin-ui/dist',root/'pos-ui/dist',back/'dist',back/'prisma/migrations',back/'prisma/roles']:
        files.extend(p for p in sorted(base.rglob('*')) if p.is_file() and (base!=back/'dist' or p.suffix=='.js'))
    m={'format':'native-pharmacy/preseal','sourceSha':sha,'entryHashes':{str(p.relative_to(kit)):H(p) for p in files}}
    with (kit/'native-kit.json').open('x') as f:json.dump(m,f,sort_keys=True)
if __name__=='__main__':
    a=argparse.ArgumentParser()
    for n in ['kit','sha','node','npm','pnpm']:a.add_argument('--'+n,required=True)
    x=a.parse_args();prepare(Path(x.kit),x.sha,Path(x.node),Path(x.npm),Path(x.pnpm));print('NATIVE_KIT_PREPARED')
