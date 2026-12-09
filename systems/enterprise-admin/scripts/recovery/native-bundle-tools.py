#!/usr/bin/env python3
"""Package preselected, offline Node22 / PostgreSQL15 arm64; never copy their parent/state."""
import argparse,os,shutil,subprocess as sp,json,hashlib
from pathlib import Path
def main():
    a=argparse.ArgumentParser()
    for k in ['kit','node','node-license','pg-prefix','pg-license']:a.add_argument('--'+k,required=True,type=Path)
    o=a.parse_args(); kit=o.kit.resolve();dest=kit/'native-tools';dest.mkdir(mode=0o700)
    try:
        assert (kit/'native-kit.json').is_file()
        assert sp.check_output([o.node,'--version'],text=True).startswith('v22.')
        assert sp.check_output([o.pg_prefix/'bin/postgres','--version'],text=True).split()[-1].startswith('15.')
        (dest/'node/bin').mkdir(parents=True);shutil.copy2(o.node,dest/'node/bin/node');shutil.copy2(o.node_license,dest/'node/LICENSE')
        base=dest/'postgres';base.mkdir()
        # Tool distribution only. Never the parent folder, pgdata, logs or credentials.
        for s in ['bin','lib','share']:shutil.copytree(o.pg_prefix/s,base/s,symlinks=True)
        shutil.copy2(o.pg_license,base/'COPYRIGHT')
        prefix=str(o.pg_prefix.resolve())+'/'
        for p in list((base/'bin').glob('*'))+list((base/'lib').rglob('*')):
            if p.is_symlink():
                assert p.resolve().is_relative_to(base);continue
            if not p.is_file():continue
            with p.open('rb') as f:header=f.read(4)
            if header not in (b'\xcf\xfa\xed\xfe',b'\xca\xfe\xba\xbe'):continue
            cmd=lambda *v:sp.check_output(v,text=True).strip().splitlines()[1:]
            ids=cmd('/usr/bin/otool','-D',p); flags=[]
            for i in ids:
                if i.startswith(prefix):flags+=['-id','@rpath/'+Path(i).name]
            for row in cmd('/usr/bin/otool','-L',p):
                lib=row.strip().split(' (')[0]
                if lib in ids:continue
                if lib.startswith(prefix):
                    target=base/lib[len(prefix):];assert target.is_file()
                    flags+=['-change',lib,'@loader_path/'+os.path.relpath(target,p.parent)]
                else:assert lib.startswith(('/usr/lib/','/System/Library/','@'))
            if flags:
                sp.run(['/usr/bin/install_name_tool',*flags,p],check=True,stderr=sp.DEVNULL)
                sp.run(['/usr/bin/codesign','--force','--sign','-',p],check=True,stderr=sp.DEVNULL)
        run=sp.check_output
        assert Path(run([base/'bin/pg_config','--sharedir'],text=True).strip()).is_relative_to(base)
        hashes={}
        for p in sorted(dest.rglob('*')):
            if p.is_symlink():assert p.resolve().is_relative_to(dest)
            elif p.is_file():hashes[str(p.relative_to(kit))]=hashlib.sha256(p.read_bytes()).hexdigest()
        (dest/'tool-manifest.json').write_text(json.dumps(hashes,sort_keys=True))
        print('NATIVE_RUNTIME_BUNDLED')
    except BaseException:
        # Delete only the newly-created owned output on incomplete assembly.
        shutil.rmtree(dest);raise
if __name__=='__main__':main()
