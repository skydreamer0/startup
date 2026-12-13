"""Create a NEW synthetic host, exercise abrupt supervisor loss and a separate-volume cold restore.
Never accepts an existing business installation. No network other than host loopback/private PG socket.
Usage: python3 -B isolated-volume-drill.py KIT PRIVATE_EMPTY_OUTPUT ALREADY_MOUNTED_PRIVATE_VOLUME
"""
import hashlib,hmac,json,os,signal,shutil,socket,stat,subprocess,sys,tempfile,time,uuid
from pathlib import Path
os.umask(0o077)
def need(ok,why):
    if not ok:raise RuntimeError(why)
def sha(p):return hashlib.sha256(p.read_bytes()).hexdigest()
def fileset(p):
    out={}
    for f in p.rglob('*'):
        st=f.lstat();need(st.st_uid==os.getuid() and not f.is_symlink() and (stat.S_ISREG(st.st_mode) or stat.S_ISDIR(st.st_mode)),'NON_FIXTURE_ENTRY')
        mode=stat.S_IMODE(st.st_mode);need(not mode&0o7077,'UNSAFE_FIXTURE_MODE')
        out[f.relative_to(p).as_posix()]=['directory',mode] if f.is_dir() else ['file',mode,sha(f)]
    return out
kit,out,volume=[Path(x).resolve() for x in sys.argv[1:]]
need(sys.platform=='darwin' and kit.is_dir() and out.is_dir() and not list(out.iterdir()) and out.stat().st_uid==os.getuid() and not out.stat().st_mode&0o077,'NEW_PRIVATE_OUTPUT_REQUIRED')
# Physical media is not needed or accepted. Refuse an arbitrary external drive or unsafe source location.
need(volume.is_mount() and volume.stat().st_dev!=out.stat().st_dev,'SEPARATE_VOLUME_REQUIRED')
provided=subprocess.check_output(['/usr/sbin/diskutil','info','-plist',str(volume)])
import plistlib
i=plistlib.loads(provided);need(i.get('VolumeName')=='PharmacySyntheticDR' and i.get('BusProtocol')=='Disk Image' and i.get('FilesystemType')=='apfs','SYNTHETIC_DISK_IMAGE_ONLY')
scope=volume/('drill-'+uuid.uuid4().hex);scope.mkdir(0o700)
f=out/'new-synthetic-site';r=kit/'systems/enterprise-admin/scripts/recovery';pg=kit/'native-tools/postgres/bin'
env={'HOME':str(Path.home()),'PATH':'/usr/bin:/bin','LANG':'C','LC_ALL':'C','CHECKPOINT_DISABLE':'1'}
kcmd=[sys.executable,str(r/'native-host.py')];pid=None;cp=None;ss=None
with socket.socket() as lease:lease.bind(('127.0.0.1',0));port=lease.getsockname()[1]
args=['--kit',kit,'--state',f,'--node',kit/'native-tools/node/bin/node','--pg-bin',pg,'--port',str(port)]
def call(c):
    p=subprocess.run(kcmd+[c]+args,text=True,capture_output=True,env=env,timeout=90);need(p.returncode==0,'CONTROLLER_'+c+':'+p.stdout[:120]);return json.loads(p.stdout)
def command(cmd,e=env):return subprocess.check_output(cmd,env=e,text=True,stderr=subprocess.PIPE,timeout=35).strip()
def sql(sock,port,q,catalog='pharmacy'):
    return command([pg/'psql','-XqAt','-v','ON_ERROR_STOP=1','-h',sock,'-p',str(port),'-U','pharmacy_owner','-d',catalog,'-c',q],env|{'PGPASSWORD':meta['owner']})
receipt={'source':json.loads((kit/'native-kit.json').read_text())['sourceSha'],'manifest':sha(kit/'native-kit.json'),'separateVolume':True,'differentPhysicalMachine':False,'reboot':False,'launchAgentRegistered':False,'activatedRecoveryHold':False}
try:
    need(call('init')['status']=='INSTALLED_STOPPED','INIT');meta=json.loads((f/'host.json').read_text());need(call('start')['status']=='READY','START')
    primary=Path('/private/tmp')/('phr-'+str(os.getuid())+'-'+hashlib.sha256(str(f).encode()).hexdigest()[:18])
    dbid=sql(primary,5432,'select system_identifier from pg_control_system()');need(dbid==meta['system'],'ORIGINAL_CLUSTER')
    code=uuid.uuid4().hex;sql(primary,5432,'create table rc2_drill_scalar(code text primary key);');sql(primary,5432,"insert into rc2_drill_scalar values ('"+code+"')")
    image=f/'originals'/'synthetic-document.bin';image.write_bytes(('only synthetic: '+code).encode())
    # Bind a kernel-reported child/parent to this exact private installation and listening port before signaling.
    listeners=command(['/usr/sbin/lsof','-nP','-a','-iTCP@127.0.0.1:'+str(port),'-sTCP:LISTEN','-t']).splitlines()
    need(len(set(listeners))==1,'WRONG_LISTENER');child=int(listeners[0]);pid=int(command(['/bin/ps','-p',str(child),'-o','ppid=']))
    owner=command(['/bin/ps','-p',str(pid),'-o','uid=,command=']);need(owner.split()[0]==str(os.getuid()) and str(r/'native-host.py') in owner and str(f) in owner and ' serve ' in owner,'WRONG_SUPERVISOR')
    original_pg=int((f/'postgres/postmaster.pid').read_text().splitlines()[0]);os.kill(pid,signal.SIGKILL);deadline=time.monotonic()+15
    # POS may become a zombie briefly; test the owned listener, not process presence alone.
    while time.monotonic()<deadline:
        with socket.socket() as probe:
            probe.settimeout(.2)
            if probe.connect_ex(('127.0.0.1',port))!=0:break
        time.sleep(.15)
    else:raise RuntimeError('API_ORPHAN')
    deadline=time.monotonic()+25
    while time.monotonic()<deadline:
        probe=subprocess.run(kcmd+['status']+args,text=True,capture_output=True,env=env,timeout=8)
        status=json.loads(probe.stdout)
        if status.get('status')=='READY' and status.get('recovery')=='RESTART_ATTEMPTED':break
        time.sleep(.2)
    else:raise RuntimeError('ONE_SHOT_RECOVERY_NOT_READY')
    new_pg=int((f/'postgres/postmaster.pid').read_text().splitlines()[0])
    need(original_pg!=new_pg and sql(primary,5432,'select code from rc2_drill_scalar')==code,'WRONG_RECOVERED_CLUSTER')
    receipt['afterSupervisorKill']={'oldHttpListenerGone':True,'boundedRestart':True,'pgProcessReplaced':True,'sameRow':True}
    need(call('stop')['status']=='STOPPED' and not (f/'postgres/postmaster.pid').exists(),'MANUAL_STOP')
    need(call('start')['status']=='READY' and sql(primary,5432,'select code from rc2_drill_scalar')==code,'SAME_STORE_RECOVERY');receipt['manualRecoverySameData']=True
    need(call('stop')['status']=='STOPPED','STOP_BEFORE_COPY')
    b=call('backup');need(b['status']=='COLD_BACKUP_VERIFIED','COLD_BACKUP')
    need(call('restore-verify')['status']=='VERIFIED_COPY_HELD','HELD_COPY')
    src=f/'backups'/b['id'];saved=scope/'detached-backup';shutil.copytree(src,saved)
    rec=json.loads((saved/'receipt.json').read_text());blob=json.dumps(rec['seal'],sort_keys=True,separators=(',',':')).encode()
    need(hmac.compare_digest(hmac.digest(bytes.fromhex(meta['control']),blob,'sha256').hex(),rec['hmac']),'HMAC_WRONG')
    tree=fileset(saved);tree.pop('receipt.json')
    if rec['seal'].get('format')=='native-cold/v2':
        need(tree==rec['seal']['tree'],'CROSS_VOLUME_TREE')
        receipt['archiveTreeVerified']=True
    else:
        need('format' not in rec['seal'] and {p:e[2] for p,e in tree.items() if e[0]=='file'}==rec['seal']['files'],'CROSS_VOLUME_HASH')
        receipt['archiveTreeVerified']=False
    need(rec['seal']['system']==dbid and rec['seal']['install']==meta['install'],'CROSS_VOLUME_BINDING')
    # The sealed archive/held copies are never started; explore only an additional disposable DB copy.
    cp=scope/'disposable-cluster';shutil.copytree(saved/'postgres',cp);need((scope/'RECOVERY-HOLD').touch(exist_ok=False) is None,'HOLD')
    ss=Path(tempfile.mkdtemp(prefix='phdr-',dir='/private/tmp')); pgport=24491
    opts="-c listen_addresses='' -c unix_socket_directories="+str(ss)+" -c port="+str(pgport)+" -c default_transaction_read_only=on -c unix_socket_permissions=0700 -c autovacuum=off"
    command([pg/'pg_ctl','-D',cp,'-l',scope/'query-only.log','-w','-t','25','-o',opts,'start'])
    vals=sql(ss,pgport,"select current_setting('data_directory')||'|'||current_setting('listen_addresses')||'|'||current_setting('default_transaction_read_only')||'|'||system_identifier from pg_control_system()")
    need(vals==str(cp)+'||on|'+dbid and sql(ss,pgport,'select code from rc2_drill_scalar')==code,'DISPOSABLE_READBACK')
    need(sha(saved/'originals'/image.name)==sha(image),'ORIGINAL_HASH')
    receipt.update(coldBackupHmac=True,archiveBytesVerified=True,originalImageVerified=True,restoredPgReadOnly=True,restoredSyntheticRow=True,restoreCheck='same computer, isolated APFS disk image; original installation HMAC key available; no lost-host key escrow proven')
finally:
    try:
        if cp is not None and (cp/'postmaster.pid').is_file():command([pg/'pg_ctl','-D',cp,'-w','-t','25','-m','fast','stop'])
        if (f/'host.json').exists():call('stop')
    finally:
        if ss is not None and ss.is_dir():ss.rmdir()
receipt['leftRunning']=bool((f/'postgres/postmaster.pid').exists() or (cp/'postmaster.pid').exists())
need(not receipt['leftRunning'],'SERVICE_STILL_RUNNING')
print(json.dumps(receipt,ensure_ascii=True,sort_keys=True))
