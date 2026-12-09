"""Bind portable Mac runtime identity to a reproducible, owner-verified installed byte tree."""
import hashlib,json,os,re,stat,sys,tempfile
from pathlib import Path

E='systems/enterprise-admin/'
ROOTS=('native-tools','scripts/ocr-evaluation/vision',*(E+x for x in ('scripts/recovery','backend/node_modules','backend/dist','backend/prisma','backend/package.json','backend/package-lock.json','pnpm-lock.yaml','admin-ui/dist','pos-ui/dist')))
def check(ok):
    if not ok:raise ValueError('UNTRUSTED_RELEASE')
def hx(file):
    h=hashlib.sha256()
    with file.open('rb') as f:
        for b in iter(lambda:f.read(1<<20),b''):h.update(b)
    return h.hexdigest()
def digest(root):
    root=root.resolve();h=hashlib.sha256();entries=0
    def add(row):
        nonlocal entries
        h.update((json.dumps(row,ensure_ascii=True,separators=(',',':'))+'\n').encode());entries+=1
    def walk(p):
        s=p.lstat(); rel=p.relative_to(root).as_posix()
        check(s.st_uid==os.getuid())
        # Prisma creates ONLY these empty, private directories on first initialization;
        # they are not program bytes. Never ignore an entry/file/link underneath them.
        if rel in (E+'backend/node_modules/.cache',E+'backend/node_modules/.cache/jiti'):
            check(stat.S_ISDIR(s.st_mode) and not s.st_mode&0o022)
            children=list(p.iterdir())
            if rel.endswith('/jiti'):check(not children)
            else:
                check(all(x.name=='jiti' for x in children))
                for child in children:walk(child)
            return
        if stat.S_ISLNK(s.st_mode):
            target=os.readlink(p); check(not os.path.isabs(target) and p.exists() and any(p.resolve().is_relative_to(root/x) for x in ROOTS));add([rel,'link',target]);return
        check(not s.st_mode&0o022)
        if stat.S_ISDIR(s.st_mode):
            add([rel,'dir'])
            for child in sorted(p.iterdir(),key=lambda c:c.name):walk(child)
        else:
            check(stat.S_ISREG(s.st_mode));add([rel,'file',bool(s.st_mode&0o111),hx(p)])
    for folder in ROOTS:
        path=root/folder
        check(path==path.resolve())
        walk(path)
    return h.hexdigest(),entries

# Published 1e84f2b ZIP: c953eb21807e29de2eb89c41be1cfe4a1ae7791c6dc53d7dc0f9faf3ec286803.
# This is an explicit legacy allowlist, not an arbitrary manifest supplied by an older installation.
LEGACY=('1e84f2b519f1313e06d20e484324f30db66b2905','3148506c3bf519f8565f8cb2a4df6808fe80b6dc179ad1ad27dbfee85c59c7fe','15666023ad729faa63bbbf9779d2e9d44d9f277054131c10e52a9643cbaf8d99')
def verify(kit,cfg):
    fmt=cfg.get('format')
    if fmt=='native-pharmacy/v2':
        d=cfg.get('portableTree','');check(isinstance(d,str) and re.fullmatch('[0-9a-f]{64}',d))
    else:
        check(fmt=='native-pharmacy/v1' and (cfg.get('sourceSha'),hx(kit/'native-kit.json'))==LEGACY[:2]);d=LEGACY[2]
    actual,count=digest(kit);check(actual==d);return actual
def seal(kit):
    p=kit/'native-kit.json';c=json.loads(p.read_text())
    check(c['format']=='native-pharmacy/preseal' and re.fullmatch('[0-9a-f]{40}',c['sourceSha']))
    check((kit/(E+'scripts/recovery/PharmacyHost.app/Contents/MacOS/PharmacyTrial')).is_file())
    d,num=digest(kit);c.update(format='native-pharmacy/v2',portableTree=d)
    with tempfile.NamedTemporaryFile(dir=kit,delete=False,mode='w') as f:
        json.dump(c,f,sort_keys=True);f.flush();os.fsync(f.fileno());name=f.name
    os.replace(name,p);print(json.dumps({'source':c['sourceSha'],'manifest':hx(p),'filesAndDirs':num,'portableTree':d}))
if __name__=='__main__':
    if len(sys.argv)!=2:raise SystemExit('Usage: native_seal.py ABSOLUTE_KIT')
    seal(Path(sys.argv[1]).resolve())
