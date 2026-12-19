#!/usr/bin/env python3
"""Single-user Mac native host controller. Does not install daemons or contact stores."""
import argparse, select, struct, fcntl, hashlib, json, os, plistlib, re, secrets, shutil, signal, socket, stat, subprocess as sp, sys, tempfile, time, urllib.parse, urllib.request, uuid
from pathlib import Path

sys.dont_write_bytecode=True
import native_seal

os.umask(0o077)
class BackupMismatch(ValueError):
    """Keep the existing refusal code. Only a signed, same-install receipt can name another build."""
    def __init__(self,source=None):
        super().__init__('BACKUP_WRONG_INSTALL')
        self.source=source

def require(ok, code):
    if not ok: raise ValueError(code)
def atomic(p, val):
    with tempfile.NamedTemporaryFile(dir=p.parent,delete=False,mode='w') as f:
        json.dump(val,f); f.flush(); os.fsync(f.fileno()); name=f.name
    os.replace(name,p)
    # Persist the rename before reporting success; an I/O error *after* replacement
    # is not a justified claim that the previous version stayed active.
    try:
        d=os.open(p.parent,os.O_RDONLY)
        try:os.fsync(d)
        finally:os.close(d)
    except OSError as e:raise ValueError('STATE_SYNC_UNCONFIRMED') from e
def load(p):
    v=p.lstat();require(stat.S_ISREG(v.st_mode) and v.st_uid==os.getuid() and not v.st_mode&0o077 and v.st_nlink==1 and v.st_size<32768,'UNSAFE_FILE')
    return json.loads(p.read_text())
def private_dir(p):
    v=p.lstat();require(p==p.resolve() and stat.S_ISDIR(v.st_mode) and v.st_uid==os.getuid() and not v.st_mode&0o077,'UNSAFE_DIRECTORY')
def sha(p):
    h=hashlib.sha256()
    with p.open('rb') as f:
        for chunk in iter(lambda:f.read(1<<20),b''): h.update(chunk)
    return h.hexdigest()
def run(args,env,**kw):
    return sp.run([str(x) for x in args],env=env,input=kw.get('input'),stdout=sp.PIPE,stderr=sp.PIPE,cwd=kw.get('cwd'),timeout=kw.get('timeout',60),check=True,text=True).stdout.strip()
def ident():return str(uuid.uuid4())
class Host:
    def __init__(self,a):
        self.a=a; self.state=Path(a.state); self.kit=Path(a.kit).resolve(); self.node=Path(a.node).resolve(); self.pg=Path(a.pg_bin).resolve()
        self.rec=self.kit/'systems/enterprise-admin/scripts/recovery';self.back=self.kit/'systems/enterprise-admin/backend'
        require(self.state.is_absolute() and self.state==self.state.resolve() and self.state!=Path.home() and os.getuid()!=0,'INVALID_ROOT')
        for p in [self.pg,self.node,self.kit]:require(p.exists(),'MISSING_RUNTIME')
        self.man=self.kit/'native-kit.json';self.dat=self.state/'postgres';self.meta=self.state/'host.json'
        self.config=json.loads(self.man.read_text());self.source=self.config['sourceSha']
        require(re.fullmatch(r'[a-f0-9]{40}',self.source) and self.config['format'] in ('native-pharmacy/v1','native-pharmacy/v2'),'WRONG_KIT')
        self.env={'PATH':str(self.node.parent)+':/usr/bin:/bin','HOME':str(Path.home()),'LANG':'C','LC_ALL':'C','CHECKPOINT_DISABLE':'1','PRISMA_HIDE_UPDATE_MESSAGE':'1'}
        # A short private socket dir bound to the owned state avoids macOS sun_path limits.
        self.sock=Path('/private/tmp')/('phr-'+str(os.getuid())+'-'+hashlib.sha256(str(self.state).encode()).hexdigest()[:18])
    def verify(self):
        self.require_bundle_tools()
        native_seal.verify(self.kit,self.config)
        require(not any(os.path.lexists(self.back/name) for name in ('.env','.env.vault','.env.local')), 'UNPLANNED_ENV')
        for rel,digest in self.config['entryHashes'].items():
            file=self.kit/rel
            require(file.is_file() and file.resolve().is_relative_to(self.kit) and sha(file)==digest,'KIT_MISMATCH')
        require(run([self.node,'--version'],self.env).startswith('v22.') and run([self.pg/'postgres','--version'],self.env).split()[-1].startswith('15.'),'RUNTIME_VERSION')
    def require_bundle_tools(self):
        require(self.node==self.kit/'native-tools/node/bin/node' and self.pg==self.kit/'native-tools/postgres/bin','BUNDLED_TOOLS_REQUIRED')
    def checked(self):
        private_dir(self.state)
        require(os.path.lexists(self.meta),'INSTALL_INCOMPLETE_OR_UNKNOWN')
        m=load(self.meta)
        require(m.get('version')==1 and m['source']==self.source and m['manifest']==sha(self.man) and m['state']==str(self.state) and m['kit']==str(self.kit) and m['node']==str(self.node) and m['pg']==str(self.pg),'INSTALL_IDENTITY')
        require(not (self.state/'RECOVERY-HOLD').exists(),'RECOVERY_HOLD')
        return m
    def pgargs(self,db='pharmacy'):return ['-h',self.sock,'-p','5432','-U','pharmacy_owner','-d',db]
    def pgenv(self,m):return self.env|{'PGPASSWORD':m['owner']}
    def sql(self,m,sql,db='pharmacy'):
        return run([self.pg/'psql','-XqAt','-v','ON_ERROR_STOP=1',*self.pgargs(db),'-c',sql],self.pgenv(m))
    def dsn(self,m,owner=False):
        name='pharmacy_owner' if owner else 'pharmacy_runtime'
        return 'postgresql://'+name+':'+m['owner' if owner else 'runtime']+'@localhost/pharmacy?host='+urllib.parse.quote(str(self.sock),safe='')
    def pgsystem(self):
        line=run([self.pg/'pg_controldata','-D',self.dat],self.env)
        value=re.search(r'^Database system identifier:\s+(\d+)$',line,re.M);require(value,'PG_IDENTITY');return value[1]
    def pgowned(self,m):
        require(self.pgsystem()==m['system'] and
                self.sql(m,"SELECT current_setting('data_directory')||'|'||current_setting('listen_addresses')||'|'||system_identifier::text FROM pg_control_system()",'postgres')==str(self.dat)+'||'+m['system'],'PG_IDENTITY')
    def socketdir(self):
        try:self.sock.mkdir(0o700)
        except FileExistsError:pass
        private_dir(self.sock)
    def pgstart(self,m):
        self.socketdir()
        if (self.dat/'postmaster.pid').exists():
            self.pgowned(m);return
        require(self.pgsystem()==m['system'],'PG_IDENTITY')
        run([self.pg/'pg_ctl','-D',self.dat,'-l',self.state/'pg.log','-w','-t','15','start'],self.env)
        self.pgowned(m)
    def pgstop(self,m):
        if not (self.dat/'postmaster.pid').exists():return
        self.pgowned(m);run([self.pg/'pg_ctl','-D',self.dat,'-w','-t','20','-m','fast','stop'],self.env)
    def install(self):
        self.verify()
        if os.path.lexists(self.state):
            private_dir(self.state)
            require(os.path.lexists(self.meta),'INSTALL_INCOMPLETE_OR_UNKNOWN')
            raise ValueError('NEW_INSTALL_ONLY')
        require(self.state.parent.is_dir() and not os.path.lexists(self.sock),'NEW_INSTALL_ONLY')
        require(isinstance(self.a.port,int) and 1024<=self.a.port<=65535,'INVALID_PORT')
        self.state.mkdir(mode=0o700);self.socketdir()
        for s in ['originals','backups','maintenance']: (self.state/s).mkdir(mode=0o700)
        m={'version':1,'source':self.source,'manifest':sha(self.man),'kit':str(self.kit),'state':str(self.state),'pg':str(self.pg),'node':str(self.node),'owner':secrets.token_hex(32),'runtime':secrets.token_hex(32),'access':secrets.token_hex(32),'refresh':secrets.token_hex(32),'control':secrets.token_hex(32),'install':ident()}
        # initdb receives its bootstrap secret on stdin, not through arguments or a log.
        run([self.pg/'initdb','-D',self.dat,'-U','pharmacy_owner','--auth-local=scram-sha-256','--auth-host=reject','--pwfile=/dev/stdin','--no-locale','-E','UTF8'],self.env,input=m['owner']+'\n')
        with (self.dat/'postgresql.conf').open('a') as f:
            f.write("\nlisten_addresses = ''\nunix_socket_permissions = 0700\nunix_socket_directories = '"+str(self.sock)+"'\n")
        m['system']=self.pgsystem()
        m['port']=self.a.port
        try:
            self.pgstart(m)
            run([self.pg/'createdb','-h',self.sock,'-p','5432','-U','pharmacy_owner','-T','template0','pharmacy'],self.pgenv(m))
            run([self.node,self.back/'node_modules/prisma/build/index.js','migrate','deploy','--schema',self.back/'prisma/schema.prisma'],self.env|{'DATABASE_URL':self.dsn(m,True)},cwd=self.back,timeout=120)
            for file in ['local-compose-login.sql','runtime-grants.sql']:
                run([self.pg/'psql','-Xq','-v','ON_ERROR_STOP=1',*self.pgargs(),'-v','runtime_role=pharmacy_runtime','-f',self.back/'prisma/roles'/file],self.pgenv(m)|{'PHARMACY_RUNTIME_PASSWORD':m['runtime']})
            for src in [self.rec/'rc1-clean-writer.sql',self.back/'prisma/roles/activate-inventory-ledger.sql']:shutil.copy(src,self.state/'maintenance'/src.name)
            run([self.pg/'psql','-Xq','-v','ON_ERROR_STOP=1',*self.pgargs(),'-v','runtime_role=pharmacy_runtime','-f',self.state/'maintenance/rc1-clean-writer.sql'],self.pgenv(m))
            require(self.sql(m,'SELECT generation FROM inventory_writer_cutover')=='2','WRITER_UNVERIFIED')
            self.provision(m)
            atomic(self.state/'desired.json',{'enabled':False})
            atomic(self.meta,m)
        finally:self.pgstop(m)
        return {'status':'INSTALLED_STOPPED'}
    def provision(self,m):
        # Only explicitly synthetic RC installations; no store identity or permission is inferred.
        reader,tenant,location=ident(),ident(),ident(); password=secrets.token_urlsafe(32)
        def call(script,args,body):
            return json.loads(run([self.node,self.rec/script,*args],self.env|{'DATABASE_URL':self.dsn(m,True)},cwd=self.back,input=json.dumps(body)))
        r=call('first-store-admin.cjs',[],{'tenantId':tenant,'adminId':reader,'storeName':'RC2 合成試用','adminName':'試用設定','adminEmail':'operator@example.test','password':password})
        require(r['status']=='CREATED','FIRST_ACCOUNT')
        run([self.pg/'psql','-Xq',*self.pgargs(),'-v','ON_ERROR_STOP=1','-v','tenant_id='+tenant,'-v','store_id='+tenant,'-v','location_id='+location,'-v','location_code=QA','-v','location_name=試用庫位','-f',self.rec/'provision-first-location.sql'],self.pgenv(m))
        accounts={'operator@example.test':password}
        roles=[('CASHIER','cashier@example.test','試用收銀'),
               ('SUPERVISOR','supervisor@example.test','試用主管')]
        for profile,email,label in roles:
            user=ident()
            pwd=secrets.token_urlsafe(32)
            enrollment={'tenantId':tenant,'storeId':tenant,'readerId':reader,
                        'userId':user,'operationId':ident(),'profile':profile,
                        'email':email,'fullName':label,'password':pwd,
                        'reason':'Explicit local synthetic trial',
                        'confirmation':f'ENROLL:{tenant}:{user}:{profile}'}
            result=call('enroll-store-operator.cjs',['ENROLL'],enrollment)
            require(result['status']=='ENROLLED','TRIAL_ENROLLMENT')
            accounts[email]=pwd
            if profile=='SUPERVISOR':
                run([self.pg/'psql','-Xq',*self.pgargs(),'-v','ON_ERROR_STOP=1',
                     '-v','tenant_id='+tenant,'-v','store_id='+tenant,
                     '-v','actor_id='+user,'-v','operation_id='+ident(),
                     '-v','expected_office=NONE','-v','new_office=OWNER',
                     '-v','reason=Explicit synthetic trial policy owner',
                     '-f',self.rec/'appoint-store-policy-officer.sql'],self.pgenv(m))
        atomic(self.state/'trial-accounts.json',accounts)
    def call(self,m,cmd):
        path=self.sock/'host.sock'
        if not path.exists(): return None
        private_dir(self.sock); st=path.lstat()
        require(stat.S_ISSOCK(st.st_mode) and st.st_uid==os.getuid() and not st.st_mode&0o077,'UNSAFE_CONTROL')
        try:
            with socket.socket(socket.AF_UNIX,socket.SOCK_STREAM) as c:
                c.settimeout(7);c.connect(str(path));c.sendall((json.dumps([m['control'],cmd])+'\n').encode())
                with c.makefile('rb') as file:r=json.loads(file.readline(2048))
        except (FileNotFoundError,ConnectionRefusedError):return None
        require(r.get('install')==m['install'],'FOREIGN_CONTROL');return r
    def start(self,m):
        require(not self.recovery_blocked(),'CLEANUP_UNCONFIRMED')
        r=self.call(m,'status')
        if r:return self.add_diagnostic(r)
        self.verify(); self.socketdir(); atomic(self.state/'desired.json',{'enabled':True,'intent':ident(),'remaining':1})
        try:
            registered=(self.state/'login.json').exists()
            if registered:
                self.check_login(m);require(load(self.state/'login.json').get('phase','registered')=='registered','LOGIN_STATE_UNKNOWN');run(['/bin/launchctl','kickstart','gui/'+str(os.getuid())+'/'+self.label(m)],self.env)
            else:
                self.spawn_service()
        except Exception:
            atomic(self.state/'desired.json',{'enabled':False});raise
        # A Background launchd job still has to verify the sealed bundle, start
        # guarded PostgreSQL and bring up the loopback Node API after kickstart.
        # Allow up to a minute here without spawning a second owner or extending
        # the existing direct-start path.
        deadline=time.monotonic()+60 if registered else None
        attempts=120
        while (time.monotonic()<deadline if registered else attempts>0):
            r=self.call(m,'status')
            if r:return self.add_diagnostic(r)
            attempts-=1
            time.sleep(.1 if deadline is None else min(.1,max(0,deadline-time.monotonic())))
        atomic(self.state/'desired.json',{'enabled':False})
        raise ValueError('START_UNCONFIRMED')
    def args(self):return ['--state',str(self.state),'--kit',str(self.kit),'--node',str(self.node),'--pg-bin',str(self.pg)]
    def spawn_service(self):
        sp.Popen([sys.executable,str(Path(__file__).resolve()),'serve',*self.args()],start_new_session=True,stdin=sp.DEVNULL,stdout=sp.DEVNULL,stderr=sp.DEVNULL,env=self.env)
    def note(self,kind,intent):
        atomic(self.state/'recovery.json',{'status':kind,'intent':intent})
    def recovery_blocked(self):
        path=self.state/'recovery.json'
        return path.exists() and load(path).get('status')=='CLEANUP_UNCONFIRMED'
    def guard_open(self,lock):
        # Same open-file description as the supervisor: even SIGKILL cannot free the
        # generation lock until the guard has closed or refused the old generation.
        owner,peer=socket.socketpair();alive,child=os.pipe()
        try:
            g=sp.Popen([sys.executable,str(Path(__file__).resolve()),'guard',*self.args()],
                    env=self.env|{'PH_GUARD_FDS':','.join(str(i) for i in (lock.fileno(),peer.fileno(),alive))},
                    pass_fds=(lock.fileno(),peer.fileno(),alive),start_new_session=True,
                    stdin=sp.DEVNULL,stdout=sp.DEVNULL,stderr=sp.DEVNULL)
            peer.close();os.close(alive);owner.settimeout(25)
            require(owner.recv(1)==b'G','GUARD_NOT_READY');return g,owner,child
        except Exception:
            owner.close();os.close(child);raise
    def guard(self,m):
        fds=os.environ.get('PH_GUARD_FDS','')
        require(re.fullmatch(r'\d+,\d+,\d+',fds),'INHERITED_OWNER_REQUIRED')
        lock,control,life=map(int,fds.split(','))
        require(min(lock,control,life)>=3 and len({lock,control,life})==3 and
                os.path.samestat(os.fstat(lock),(self.state/'supervisor.lock').lstat()) and
                stat.S_ISFIFO(os.fstat(life).st_mode),'GUARD_IDENTITY')
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        initial=load(self.state/'desired.json');intent=initial.get('intent');armed=False;socket_id=None
        require(initial.get('enabled') and not self.recovery_blocked(),'MANUALLY_STOPPED')
        with socket.socket(fileno=control) as c:
            require(c.family==socket.AF_UNIX,'GUARD_IDENTITY')
            # The guard itself waits for pg_ctl: even a supervisor killed before
            # postmaster.pid exists cannot leave an unobserved in-flight start.
            try:self.pgstart(m)
            except (sp.SubprocessError,OSError,ValueError):
                self.note('CLEANUP_UNCONFIRMED',intent);raise
            try:c.sendall(b'G');notify=True
            except (BrokenPipeError,ConnectionResetError):notify=False
            while notify:
                # EOF proves that the exact parent relinquished its private control FD.
                try:x=c.recv(1)
                except ConnectionResetError:x=b''
                if x==b'D':return {'status':'GUARD_DISARMED'}
                if x==b'A':
                    pair=b''
                    while len(pair)<16:
                        try:v=c.recv(16-len(pair))
                        except ConnectionResetError:v=b''
                        if not v:break
                        pair+=v
                    if len(pair)!=16:break  # parent died before ready was committed
                    socket_id=struct.unpack('!QQ',pair);armed=True;continue
                if not x:break
                raise ValueError('GUARD_IDENTITY')
        # The separately inherited write fd belongs to this generation of native Node.
        # No PID re-use guesses or signals to unknown services. PostgreSQL is stopped
        # only after verifying its system ID, real private socket and data directory.
        try:
            self.pgstop(m)
            ctrl=self.sock/'host.sock'
            if socket_id and ctrl.exists():
                st=ctrl.lstat()
                require(stat.S_ISSOCK(st.st_mode) and st.st_uid==os.getuid() and
                        (st.st_dev,st.st_ino)==socket_id,'CONTROL_GENERATION_UNKNOWN')
                ctrl.unlink()
            require(select.select([life],[],[],10)[0] and os.read(life,1)==b'','NODE_EXIT_UNKNOWN')
            if not armed or not intent:
                self.note('RESTART_MANUALLY',intent);return {'status':'OWNED_STOPPED'}
            # NEVER wait on an operator holding the admission lock while it waits on
            # the generation lock. A concurrent Stop/maintenance command takes priority.
            with (self.state/'operator.lock').open('a') as op:
                for _ in range(20):
                    try:fcntl.flock(op,fcntl.LOCK_EX|fcntl.LOCK_NB);break
                    except BlockingIOError:
                        if not load(self.state/'desired.json').get('enabled'):return {'status':'INTENT_CHANGED'}
                        time.sleep(.05)
                else:
                    self.note('RESTART_MANUALLY',intent);return {'status':'OPERATOR_IN_PROGRESS'}
                m=self.checked();d=load(self.state/'desired.json')
                if not d.get('enabled') or d.get('intent')!=intent:return {'status':'INTENT_CHANGED'}
                if d.get('remaining')!=1:
                    atomic(self.state/'desired.json',d|{'enabled':False});self.note('RECOVERY_LIMIT',intent)
                    return {'status':'RECOVERY_LIMIT'}
                atomic(self.state/'desired.json',d|{'remaining':0});self.note('RESTART_ATTEMPTED',intent)
                if (self.state/'login.json').exists():
                    self.check_login(m);require(load(self.state/'login.json').get('phase')=='registered','LOGIN_STATE_UNKNOWN')
                    return {'status':'LOGIN_AGENT_OWNS_RESTART'}
                os.close(lock)  # publish a fresh service only after original PG and Node exited
                self.spawn_service();return {'status':'RESTART_ATTEMPTED'}
        except (OSError,ValueError,sp.SubprocessError):
            self.note('CLEANUP_UNCONFIRMED',intent);raise
    def add_diagnostic(self,result):
        d=load(self.state/'desired.json');p=self.state/'recovery.json'
        if p.exists():
            n=load(p)
            if n.get('status')=='CLEANUP_UNCONFIRMED' or (n.get('intent') and d.get('intent')==n.get('intent')):
                result['recovery']=n['status']
                if n['status']=='CLEANUP_UNCONFIRMED':
                    result['status']='OFFLINE_UNCONFIRMED';result.pop('origin',None)
        return result
    def serve(self,m):
        with (self.state/'supervisor.lock').open('a') as lock:
            fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
            m=self.checked()
            if self.recovery_blocked():return {'status':'CLEANUP_UNCONFIRMED'}
            if not load(self.state/'desired.json')['enabled']:return {'status':'MANUALLY_STOPPED'}
            self.verify();guard,watch,nodeLife=self.guard_open(lock);stopping=[False];armed=False;pgStopped=False
            origin='http://127.0.0.1:'+str(m['port']);proc=None;life_owner=None;lan=None
            try:
                require(load(self.state/'desired.json').get('enabled'),'MANUALLY_STOPPED')
                # Explicit production env, same-origin and restricted role. No inherited database or restore override.
                env=self.env|{'DATABASE_URL':self.dsn(m),'NODE_ENV':'production','URL':origin,'FRONTEND_URL':origin,'CORS_ORIGIN':origin,'JWT_ACCESS_SECRET':m['access'],'JWT_REFRESH_SECRET':m['refresh'],'PHARMACY_RECEIPT_ORIGINAL_ROOT':str(self.state/'originals'),'PHARMACY_POS_DURABLE_RECOVERY':'1'}
                rd,wr=os.pipe();life,life_owner=os.pipe();lan,child=socket.socketpair()
                try:
                    proc=sp.Popen([self.node,self.rec/'native-serve.mjs'],cwd=self.back,env=env|{'PH_NATIVE_LAN_FD':str(child.fileno()),'PH_NATIVE_BOUND_FD':str(wr),'PH_NATIVE_OWNER_FD':str(life)},pass_fds=(wr,life,nodeLife,child.fileno()),stdin=sp.DEVNULL,stdout=sp.DEVNULL,stderr=sp.DEVNULL)
                finally:child.close();os.close(wr);os.close(life);os.close(nodeLife);nodeLife=None
                try:require(select.select([rd],[],[],12)[0] and os.read(rd,80).strip()==('NATIVE_BOUND '+str(proc.pid)+' '+str(m['port'])).encode(),'LISTEN_NOT_OWNED')
                finally:os.close(rd)
                def ready():
                    if proc.poll() is not None:return False
                    try:
                        with urllib.request.urlopen(origin+'/ready',timeout=1) as r:return r.status==200
                    except OSError:return False
                for _ in range(60):
                    if proc.poll() is not None:raise ValueError('API_EXIT')
                    if ready():break
                    time.sleep(.1)
                require(ready(),'API_NOT_READY')
                path=self.sock/'host.sock'
                if path.exists():
                    require(stat.S_ISSOCK(path.lstat().st_mode) and path.lstat().st_uid==os.getuid(),'UNSAFE_CONTROL');path.unlink()
                def end(*_):stopping[0]=True
                signal.signal(signal.SIGTERM,end);signal.signal(signal.SIGINT,end)
                with socket.socket(socket.AF_UNIX,socket.SOCK_STREAM) as s:
                    s.bind(str(path));path.chmod(0o600);s.listen(8);s.settimeout(.25)
                    cs=path.lstat();watch.sendall(b'A'+struct.pack('!QQ',cs.st_dev,cs.st_ino));armed=True
                    try:
                        while not stopping[0] and proc.poll() is None:
                            require(guard.poll() is None,'GUARD_LOST')
                            if not load(self.state/'desired.json').get('enabled'):
                                stopping[0]=True;break
                            if not (self.dat/'postmaster.pid').exists():raise ValueError('DATABASE_EXIT')
                            try:c,_=s.accept()
                            except socket.timeout:continue
                            with c:
                                try:
                                    c.settimeout(1)
                                    with c.makefile('rb') as f:key,cmd=json.loads(f.readline(8192))
                                    if not secrets.compare_digest(key,m['control']):continue
                                    if isinstance(cmd,dict) and cmd.get('cmd') in ('lan-enable','lan-renew','lan-disable','lan-status'):
                                        r={'status':'REFUSED','code':'LAN_CONTROL_UNAVAILABLE'}
                                        if lan:
                                            try:
                                                lan.settimeout(3);lan.sendall((json.dumps(cmd)+'\n').encode())
                                                with lan.makefile('rb') as lf:r=json.loads(lf.readline(2048))
                                            except (OSError,ValueError):
                                                lan.close();lan=None
                                        c.sendall((json.dumps(r|{'install':m['install']})+'\n').encode());continue
                                    if cmd not in ['status','stop']:continue
                                    if cmd=='stop':stopping[0]=True
                                    r={'install':m['install'],'status':('STOPPING' if stopping[0] else 'READY' if ready() else 'DEGRADED'),'origin':origin}
                                    c.sendall((json.dumps(r)+'\n').encode())
                                except (OSError,ValueError,TypeError):continue
                    finally:path.unlink(missing_ok=True)
                    if not stopping[0] and proc.poll() is not None:raise ValueError('UNEXPECTED_EXIT')
            finally:
                if lan:lan.close()
                if life_owner is not None:os.close(life_owner)
                if proc and proc.poll() is None:
                    proc.terminate()
                    try:proc.wait(timeout=10)
                    except sp.TimeoutExpired:proc.kill();proc.wait(5)
                try:
                    self.pgstop(m);pgStopped=True
                finally:
                    if nodeLife is not None:os.close(nodeLife)
                    # Close our shared file description before handing off an attempted
                    # recovery. Never wait for the operator lock inside this generation.
                    lock.close()
                    try:
                        if pgStopped and (stopping[0] or not armed):watch.sendall(b'D')
                    except OSError:pass
                    watch.close()
                    if pgStopped and (stopping[0] or not armed):guard.wait(timeout=5)
        return {'status':'STOPPED'}
    def stop(self,m):
        atomic(self.state/'desired.json',{'enabled':False});self.call(m,'stop')
        for _ in range(100):
            try:
                with (self.state/'supervisor.lock').open('a') as f:
                    fcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB)
                    self.pgstop(m);return self.add_diagnostic({'status':'STOPPED'})
            except BlockingIOError:time.sleep(.15)
        raise ValueError('STOP_UNCONFIRMED')
    def offline(self):
        require(not self.recovery_blocked(),'CLEANUP_UNCONFIRMED')
        require(not load(self.state/'desired.json')['enabled'] and not (self.dat/'postmaster.pid').exists() and not self.call(self.checked(),'status'),'STOP_FIRST')
    def backup_tree(self,root):
        private_dir(root)
        tree={}
        def onerror(error):raise error
        for parent,ds,fs in os.walk(root,onerror=onerror):
            for name in ds+fs:
                path=Path(parent)/name
                info=path.lstat()
                mode=stat.S_IMODE(info.st_mode)
                require(info.st_uid==os.getuid() and not mode&0o7077,'UNSAFE_BACKUP_ENTRY')
                if stat.S_ISDIR(info.st_mode):entry=['directory',mode]
                else:
                    require(stat.S_ISREG(info.st_mode) and info.st_nlink==1,'REJECT_LINK_OR_SPECIAL')
                    entry=['file',mode,sha(path)]
                tree[str(path.relative_to(root))]=entry
        return tree
    def backup(self,m):
        self.offline();dest=self.state/'backups'/ident();dest.mkdir(mode=0o700)
        for n in ['postgres','originals']:
            source=self.state/n
            tree=self.backup_tree(source)
            shutil.copytree(source,dest/n)
            require(stat.S_IMODE(source.stat().st_mode)==stat.S_IMODE((dest/n).stat().st_mode)
                    and self.backup_tree(dest/n)==tree,'COPY_MISMATCH')
        seal={'format':'native-cold/v2','createdAt':int(time.time()),'source':self.source,'install':m['install'],'system':m['system'],'tree':self.backup_tree(dest)}
        import hmac
        blob=json.dumps(seal,sort_keys=True,separators=(',',':')).encode()
        auth=hmac.digest(bytes.fromhex(m['control']),blob,'sha256').hex()
        receipt={'seal':seal,'hmac':auth}
        require(len(json.dumps(receipt).encode())<=32*1024*1024,'BACKUP_RECEIPT_TOO_LARGE')
        atomic(dest/'receipt.json',receipt)
        atomic(self.state/'last-backup.json',{'id':dest.name});return {'status':'COLD_BACKUP_VERIFIED','id':dest.name}
    def verify_backup(self,m):
        # Inspect only sealed, immutable backup bytes. Never inspect the running PG data tree.
        private_dir(self.state/'backups')
        b=load(self.state/'last-backup.json')['id'];require(str(uuid.UUID(b))==b,'BACKUP_ID')
        src=self.state/'backups'/b;private_dir(src)
        # Receipts can exceed normal small state limit; this owned directory stores fixtures only.
        p=src/'receipt.json';s=p.lstat();require(s.st_uid==os.getuid() and stat.S_ISREG(s.st_mode) and s.st_nlink==1 and not s.st_mode&0o077 and s.st_size<=32*1024*1024,'RECEIPT_INVALID')
        r=json.loads(p.read_text());seal=r['seal'];import hmac
        require(hmac.compare_digest(r['hmac'],hmac.digest(bytes.fromhex(m['control']),json.dumps(seal,sort_keys=True,separators=(',',':')).encode(),'sha256').hex()),'BACKUP_HMAC')
        source=seal['source']
        if (seal['install'],seal['system'])!=(m['install'],m['system']):
            raise BackupMismatch()
        if source!=self.source:
            # No fallback to an older backup. The signature covers the source, not the
            # current state of the backup files, which we deliberately do not use here.
            known=(all(type(s) is str and re.fullmatch('[0-9a-f]{40}',s) and s!='0'*40
                       for s in (source,self.source)) and source[:10]!=self.source[:10])
            raise BackupMismatch(source[:10] if known else None)
        legacy='format' not in seal
        require(legacy or seal['format']=='native-cold/v2','BACKUP_FORMAT')
        def compare(directory,marker,error):
            tree=self.backup_tree(directory)
            tree.pop(marker)
            if legacy:
                hashes={path:entry[2] for path,entry in tree.items() if entry[0]=='file'}
                require(hashes==seal['files'],error)
            else:require(tree==seal['tree'],error)
        compare(src,'receipt.json','BACKUP_CHANGED')
        return src,seal,legacy,compare
    def restore(self,m):
        self.offline()
        src,seal,legacy,compare=self.verify_backup(m)
        private_dir(self.state/'maintenance')
        dest=self.state/'maintenance'/('restore-hold-'+ident());dest.mkdir(mode=0o700)
        (dest/'RECOVERY-HOLD').touch(mode=0o600)
        for n in ['postgres','originals']:shutil.copytree(src/n,dest/n)
        compare(dest,'RECOVERY-HOLD','RESTORE_CHANGED')
        # Not a resumable host: no host.json or credentials; never run postgres on this directory.
        return {'status':'LEGACY_HASH_COPY_HELD' if legacy else 'VERIFIED_COPY_HELD','id':dest.name}
    def service_status(self,m):
        result=self.call(m,'status')
        if not result:
            running=load(self.state/'desired.json')['enabled'] or os.path.lexists(self.dat/'postmaster.pid')
            result={'status':'OFFLINE_UNCONFIRMED' if running else 'STOPPED'}
        return self.add_diagnostic(result)
    def health_report(self,m):
        # Single snapshot under operator.lock. A valid backup does not mean the host is ready.
        self.verify()
        report={'status':'HEALTH_REPORT','source':self.source,'backup':'NONE'}
        if os.path.lexists(self.state/'last-backup.json'):
            try:
                _,seal,legacy,_=self.verify_backup(m)
                report['backup']='LEGACY_FILES_ONLY' if legacy else 'TREE_VERIFIED'
                if not legacy and type(seal.get('createdAt')) is int:
                    report['backupAt']=seal['createdAt']
            except (OSError,ValueError,KeyError,TypeError,AttributeError,RecursionError) as exc:
                reason=str(exc)
                if isinstance(exc,BackupMismatch) and exc.source:
                    report['backupSource']=exc.source
                report['backup']=reason if reason in ('BACKUP_WRONG_INSTALL','BACKUP_HMAC','BACKUP_CHANGED',
                    'UNSAFE_BACKUP_ENTRY','REJECT_LINK_OR_SPECIAL') else 'VERIFY_FAILED'
        result=self.service_status(m)
        report['service']=result['status']
        if 'recovery' in result:report['recovery']=result['recovery']
        return report
    def settlement_check(self,m):
        # Explicit operator action only. A snapshot cannot authorize maintenance or close a shift.
        self.verify()
        require(self.service_status(m)['status']=='READY','CHECK_REQUIRES_READY')
        private_dir(self.sock)
        self.pgowned(m)
        # Run the business query with the restricted role. Never return IDs, amounts, or rows.
        # The synthetic install enrolls one fixed supervisor. Never pick the first user or
        # use owner visibility to count records. psql \gset requires exactly one row.
        query=r"""
        BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
        SELECT set_config('pharmacy.tenant',t.id,true) AS trial_tenant,
               set_config('pharmacy.store',t.id,true) AS trial_store,
               set_config('pharmacy.actor',u.id,true) AS trial_actor
          FROM public.tenants t JOIN public.users u ON u.tenant_id=t.id
          JOIN public.audit_logs a ON (a.tenant_id,a.store_id,a.resource_id)=(t.id,t.id,u.id)
          JOIN public.user_roles ur ON (ur.tenant_id,ur.user_id)=(t.id,u.id)
          JOIN public.roles r ON (r.tenant_id,r.id)=(t.id,ur.role_id)
         WHERE current_user='pharmacy_runtime' AND current_setting('transaction_read_only')='on'
           AND (SELECT count(*) FROM public.tenants)=1 AND NOT t.has_secondary_stock_scope
           AND u.email='supervisor@example.test' AND u.deleted_at IS NULL AND u.status='active'
           AND a.action='RC1_OPERATOR_ENROLLMENT' AND a.resource_type='StoreOperator'
           AND a.reason='Explicit local synthetic trial' AND a.id=a.command_id
           AND CASE WHEN a.action='RC1_OPERATOR_ENROLLMENT' THEN a.new_value::jsonb->>'profile' END='SUPERVISOR'
           AND r.name='RC1_OPERATOR_SUPERVISOR' AND r.is_system AND r.deleted_at IS NULL
           AND (SELECT count(DISTINCT (p.action,p.resource))
                  FROM public.role_permissions rp JOIN public.permissions p ON p.id=rp.permission_id
                 WHERE rp.role_id=r.id AND (p.action,p.resource) IN
                   (('manage','pos'),('manage','shifts'),('read','orders'),('read','shifts')))=4
        \gset
        -- A linked alias has no independent payment. Count its verified target
        -- once, including a target resolved as NO_PAYMENT or POST_REJECTED.
        WITH intents AS (
            SELECT command_id, actor_id, payload_hash, status, result->>'status' AS state,
                   result->>'decision' AS decision, result->>'shiftId' AS shift_id,
                   result->>'originalCommandId' AS original_id
              FROM public.checkout_commands
             WHERE (tenant_id,store_id)=(:'trial_tenant',:'trial_store') AND kind='POS_CHECKOUT_INTENT'
        ), payments AS (
            SELECT order_id, sum(amount) AS paid FROM public.order_payments
             WHERE (tenant_id,store_id)=(:'trial_tenant',:'trial_store') GROUP BY order_id
        ), sales AS (
            SELECT c.command_id, c.status AS posted, c.payload_hash AS sale_hash,
                   o.id AS actual_order, o.shift_id AS sale_shift, o.total_amount, p.paid
              FROM public.checkout_commands c LEFT JOIN public.orders o
                ON (o.tenant_id,o.store_id,o.id)=(c.tenant_id,c.store_id,c.order_id)
              LEFT JOIN payments p ON p.order_id=o.id
             WHERE (c.tenant_id,c.store_id)=(:'trial_tenant',:'trial_store') AND c.kind='POS_CHECKOUT'
        ), journal AS (
            SELECT *, state='ACKNOWLEDGED' OR (state='RECONCILED' AND decision='ORIGINAL_VERIFIED') AS confirmed
              FROM intents FULL JOIN sales USING (command_id)
        )
        SELECT json_build_object(
            'openShifts', (SELECT count(*) FROM public.shifts WHERE (tenant_id,store_id)=(:'trial_tenant',:'trial_store')
                              AND status IS DISTINCT FROM 'CLOSED'),
            'pending', (SELECT count(*) FROM journal j WHERE status IS NOT NULL AND
                           (status<>'SUCCEEDED' OR NOT coalesce(
                              confirmed OR (state='RECONCILED' AND decision IN ('PAYMENT_VERIFIED','NO_PAYMENT','POST_REJECTED'))
                              OR (state='LINKED' AND EXISTS (
                                  SELECT FROM journal x WHERE x.command_id=j.original_id AND x.actor_id=j.actor_id
                                   AND x.state NOT IN ('LINKED','IDENTIFY')
                                   AND x.shift_id=j.shift_id AND x.payload_hash=j.payload_hash)),false))),
            'paymentWithoutOrder', (SELECT count(*) FROM journal WHERE decision='PAYMENT_VERIFIED' AND actual_order IS NULL),
            'ledgerMismatch', (SELECT count(*) FROM journal WHERE
                (posted IS NOT NULL AND (posted<>'SUCCEEDED' OR actual_order IS NULL OR total_amount IS DISTINCT FROM paid
                    OR decision IN ('NO_PAYMENT','POST_REJECTED','PAYMENT_VERIFIED') OR state='LINKED'))
                OR (confirmed AND (actual_order IS NULL OR sale_hash IS DISTINCT FROM payload_hash
                    OR sale_shift IS DISTINCT FROM shift_id)))
        ) WHERE public.pharmacy_active_scope(:'trial_tenant',:'trial_store')
              AND EXISTS (SELECT FROM public.store_policy_officers
                           WHERE (tenant_id,store_id,actor_id)=(:'trial_tenant',:'trial_store',:'trial_actor'))
              AND row_security_active('public.checkout_commands') AND row_security_active('public.orders')
              AND row_security_active('public.shifts') AND row_security_active('public.order_payments');
        ROLLBACK;
        """
        env=self.env|{'PGPASSWORD':m['runtime'],'PGCONNECT_TIMEOUT':'3',
                      'PGOPTIONS':'-c default_transaction_read_only=on -c statement_timeout=3000 -c lock_timeout=500 -c search_path=pg_catalog,public,pg_temp'}
        def unique(pairs):
            data=dict(pairs)
            require(len(data)==len(pairs),'CHECK_UNAVAILABLE')
            return data
        try:
            counts=json.loads(run([self.pg/'psql','-XqAtw','-v','ON_ERROR_STOP=1','-h',self.sock,
                                   '-p','5432','-U','pharmacy_runtime','-d','pharmacy','-f','-'],env,input=query,timeout=8),object_pairs_hook=unique)
        except (OSError,ValueError,sp.SubprocessError) as exc:
            raise ValueError('CHECK_UNAVAILABLE') from exc
        require(isinstance(counts,dict) and set(counts)=={'openShifts','pending','paymentWithoutOrder','ledgerMismatch'}
                and all(type(v) is int and 0<=v<=2**53-1 for v in counts.values()),'CHECK_UNAVAILABLE')
        require(self.service_status(m)['status']=='READY','CHECK_REQUIRES_READY')
        return {'status':'SETTLEMENT_SNAPSHOT','counts':counts}
    def locked_settlement(self):
        # No create-on-read. Never accept a stale or replaced lock, host witness or service generation.
        lock=self.state/'operator.lock'
        def stamp(path):
            try:s=path.lstat()
            except FileNotFoundError:return None
            require(not stat.S_ISLNK(s.st_mode),'CHECK_UNAVAILABLE')
            return (s.st_dev,s.st_ino,s.st_ctime_ns,s.st_mtime_ns,s.st_size)
        def observation():
            return tuple(stamp(p) for p in (lock,self.meta,self.state/'desired.json',self.state/'recovery.json',
                         self.state/'postgres/postmaster.pid',self.sock/'host.sock'))
        try:
            with os.fdopen(os.open(lock,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK),'rb') as fd:
                st=os.fstat(fd.fileno())
                require(stat.S_ISREG(st.st_mode) and st.st_uid==os.getuid()
                        and st.st_nlink==1 and not st.st_mode&0o077,'CHECK_UNAVAILABLE')
                fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
                before=observation()
                require(os.path.samestat(st,lock.lstat()) and not self.recovery_blocked(),'CHECK_UNAVAILABLE')
                require(not os.path.lexists(self.state/'RECOVERY-HOLD'),'RECOVERY_HOLD')
                witness=self.checked()
                snapshot=self.settlement_check(witness)
                require(not os.path.lexists(self.state/'RECOVERY-HOLD'),'RECOVERY_HOLD')
                require(self.checked()==witness and observation()==before
                        and os.path.samestat(st,lock.lstat()),'CHECK_UNAVAILABLE')
                return snapshot
        except OSError as exc:
            raise ValueError('CHECK_UNAVAILABLE') from exc
    def label(self,m):return 'local.pharmacy.trial.'+m['install']
    def login_path(self,m):
        parent=Path.home()/'Library/LaunchAgents';st=parent.lstat()
        require(parent.resolve()==parent and stat.S_ISDIR(st.st_mode) and st.st_uid==os.getuid() and not st.st_mode&0o022,'LOGIN_AGENT_DIRECTORY')
        return parent/(self.label(m)+'.plist')
    def check_login(self,m):
        path=self.login_path(m);marker=load(self.state/'login.json')
        require(path==path.resolve() and path.is_file() and path.stat().st_uid==os.getuid() and not path.stat().st_mode&0o077 and marker.get('digest')==sha(path) and marker.get('install')==m['install'],'LOGIN_PLAN_CHANGED')
        return path
    def login(self,m,enable):
        self.offline()
        require(self.a.confirm=='PERSONAL_LOGIN_CHANGE','EXPLICIT_CONSENT_REQUIRED')
        path=self.login_path(m)
        if enable:
            require(not (self.state/'login.json').exists() and not path.exists(),'DO_NOT_REPLACE_LOGIN_AGENT')
            self.launchplan(m);src=self.state/'maintenance/login-agent.plist'
            with path.open('xb') as f:f.write(src.read_bytes())
            marker={'digest':sha(path),'install':m['install']}
            atomic(self.state/'login.json',marker|{'phase':'pending'})
            try:run(['/bin/launchctl','bootstrap','gui/'+str(os.getuid()),path],self.env)
            except (OSError,sp.SubprocessError):
                # Only discard the specifically witnessed plist after the GUI domain responds
                # and launchctl confirms this exact label does not exist. Otherwise retain evidence.
                if self.login_absent(m):
                    self.check_login(m).unlink();(self.state/'login.json').unlink()
                raise ValueError('LOGIN_BOOTSTRAP_FAILED')
            atomic(self.state/'login.json',marker|{'phase':'registered'})
            return {'status':'LOGIN_ENABLED_STOP_RETAINED'}
        path=self.check_login(m)
        if not self.login_absent(m):
            # A same-named service from a different or unreadable descriptor isn't ours
            # to boot out. launchctl's display format is not stable; fail closed.
            require(self.login_loaded_from(m,path),'LOGIN_OWNERSHIP_UNKNOWN')
            run(['/bin/launchctl','bootout','gui/'+str(os.getuid()),path],self.env)
            require(self.login_absent(m),'LOGIN_STATE_UNKNOWN')
        self.check_login(m).unlink();(self.state/'login.json').unlink()
        return {'status':'LOGIN_DISABLED'}
    def login_loaded_from(self,m,path):
        try:
            info=run(['/bin/launchctl','print','gui/'+str(os.getuid())+'/'+self.label(m)],self.env,timeout=5)
            # Only the single top-level service path. Other output can contain arguments or nested keys.
            paths=[line[len('\tpath = '):] for line in info.splitlines() if line.startswith('\tpath = ')]
            return paths==[str(path)]
        except (OSError,sp.SubprocessError):return False
    def login_absent(self,m):
        d='gui/'+str(os.getuid());k=self.label(m)
        try:
            # Invalid domain/permission/unknown status is not affirmative absence.
            a=sp.run(['/bin/launchctl','print',d],stdout=sp.DEVNULL,stderr=sp.DEVNULL,env=self.env,timeout=5)
            b=sp.run(['/bin/launchctl','print',d+'/'+k],stdout=sp.DEVNULL,stderr=sp.PIPE,env=self.env,timeout=5,text=True)
            return a.returncode==0 and b.returncode==113 and ('Could not find service "'+k+'"') in b.stderr
        except (OSError,sp.SubprocessError):return False
    def launchplan(self,m):
        # This generates a reviewable descriptor in private state only; not system boot.
        dest=self.state/'maintenance'/'login-agent.plist';label='local.pharmacy.trial.'+m['install']
        plist={'Label':label,'ProgramArguments':[sys.executable,str(self.rec/'native-host.py'),'serve',*self.args()],'RunAtLoad':True,'KeepAlive':{'SuccessfulExit':False},'ProcessType':'Background','ThrottleInterval':60,'StandardOutPath':'/dev/null','StandardErrorPath':'/dev/null'}
        f=dest.with_suffix('.new')
        with f.open('xb') as x:plistlib.dump(plist,x)
        os.replace(f,dest)
        return {'status':'LOGIN_PLAN_ONLY','active':False}
    def program(self):
        return {'source':self.source,'manifest':sha(self.man),'kit':str(self.kit),'node':str(self.node),'pg':str(self.pg)}
    def read_program(self,m):
        vals={k:m.get(k) for k in ('kit','pg','node','source','manifest')}
        require(all(isinstance(v,str) for v in vals.values()),'PROGRAM_IDENTITY')
        paths=[Path(vals[k]) for k in ('kit','pg','node')]
        require(all(p.is_absolute() and p==p.resolve() for p in paths),'PROGRAM_PATH')
        h=Host(argparse.Namespace(**(vars(self.a)|{'kit':vals['kit'],'pg_bin':vals['pg'],'node':vals['node']})))
        require(h.program()==vals,'PROGRAM_IDENTITY');h.require_bundle_tools();return h
    def update(self,backwards=False):
        require(self.a.confirm==('ROLLBACK_VERIFIED_SOURCE' if backwards else 'SWITCH_VERIFIED_SOURCE'),'EXPLICIT_UPDATE_REQUIRED')
        private_dir(self.state)
        require(not (self.state/'RECOVERY-HOLD').exists(),'RECOVERY_HOLD')
        with (self.state/'operator.lock').open('a') as op:
            fcntl.flock(op,fcntl.LOCK_EX|fcntl.LOCK_NB)
            m=load(self.meta)
            old=self.read_program(m)
            require(old.checked()==m,'INSTALL_IDENTITY')
            if backwards:
                require(old.program()==self.program() and isinstance(m.get('previousRelease'),dict),'NO_PREVIOUS_PROGRAM')
                target=self.read_program(m['previousRelease'])
            else:
                require(self.a.prior_kit and self.a.expected_manifest and os.fspath(old.kit)==self.a.prior_kit,'PREVIOUS_PROGRAM_MISMATCH')
                require(self.config['format']=='native-pharmacy/v2' and secrets.compare_digest(sha(self.man),self.a.expected_manifest),'WRONG_EXPECTED_MANIFEST')
                target=self
            require(old.kit!=target.kit and old.source!=target.source,'UPDATE_CANDIDATE')
            for h in [old,target]:
                require(not h.kit.is_relative_to(self.state) and not self.state.is_relative_to(h.kit),'PROGRAM_DATA_OVERLAP')
                # No executable in an unvalidated bundle is run during verification.
                h.verify()
            old.offline();require(not (self.state/'login.json').exists(),'DISABLE_LOGIN_FIRST')
            with (self.state/'supervisor.lock').open('a') as sup:
                fcntl.flock(sup,fcntl.LOCK_EX|fcntl.LOCK_NB)
                require(old.pgsystem()==target.pgsystem()==m['system'],'PG_IDENTITY')
                require(sha(old.kit/'native-tools/tool-manifest.json')==sha(target.kit/'native-tools/tool-manifest.json'),'REVIEW_RUNTIME_CHANGE')
                def authority(h):return {p:v for p,v in h.config['entryHashes'].items() if '/backend/' in p or p.endswith('.sql')}
                require(authority(old)==authority(target),'REVIEW_DB_AND_POLICY_CHANGE')
                old.backup(m);old.restore(m)
                new=m|target.program()
                if backwards:new.pop('previousRelease',None)
                else:new['previousRelease']=old.program()
                # The only commit point: one replacement contains the entire program identity
                # and its rollback receipt. Business state is never replaced.
                atomic(self.meta,new)
                return {'status':'PREVIOUS_PROGRAM_RESTORED_STOPPED' if backwards else 'SOURCE_SWITCHED_STOPPED','source':target.source}
    def process(self,cmd):
        if cmd=='dashboard':
            import native_dashboard
            return native_dashboard.collect(self, private_dir, load, run, time.time)
        if cmd=='diagnose':
            self.verify();return {'status':'NATIVE_TOOLS_READY'}
        if cmd=='init':return self.install()
        private_dir(self.state)
        require(os.path.lexists(self.meta),'INSTALL_INCOMPLETE_OR_UNKNOWN')
        if cmd in ('switch-source','rollback-source'):return self.update(cmd=='rollback-source')
        if cmd=='serve':return self.serve(self.checked())
        if cmd=='guard':return self.guard(self.checked())
        if cmd=='settlement-check':return self.locked_settlement()
        if cmd=='check-install':
            self.checked();return {'status':'INSTALL_VERIFIED'}
        if cmd=='lan-status':
            result=self.call(self.checked(),{'cmd':cmd})
            require(result is not None,'START_LOCAL_FIRST')
            return result
        with (self.state/'operator.lock').open('a') as lock:
            fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
            m=self.checked()  # re-read identity after acquiring the shared admission lock
            if cmd in ('lan-enable','lan-renew','lan-disable'):
                request={'cmd':cmd}
                if cmd=='lan-enable':
                    require(self.a.confirm=='ENABLE_PRIVATE_TEST_LAN','CONFIRM_PRIVATE_LAN')
                    request['profile']={'name':self.a.lan_name,'bind':self.a.lan_bind,'port':self.a.lan_port,
                                        'peers':self.a.lan_peer or [],'cert':self.a.lan_cert,'key':self.a.lan_key}
                    if self.a.lan_until is not None:request['profile']['until']=self.a.lan_until
                if cmd=='lan-renew':
                    require(self.a.confirm=='RENEW_PRIVATE_TEST_LAN','CONFIRM_PRIVATE_LAN')
                    request['profile']={'revision':self.a.lan_revision,'until':self.a.lan_until}
                require(len(json.dumps(request).encode())<7000,'INVALID_LAN_PROFILE')
                result=self.call(m,request)
                require(result is not None,'START_LOCAL_FIRST')
                return result
            if cmd=='start':return self.start(m)
            if cmd=='stop':return self.stop(m)
            if cmd=='status':return self.service_status(m)
            if cmd=='health-report':return self.health_report(m)
            if cmd in ('backup','restore-verify'):
                with (self.state/'supervisor.lock').open('a') as sup:
                    fcntl.flock(sup,fcntl.LOCK_EX|fcntl.LOCK_NB)
                    return self.backup(m) if cmd=='backup' else self.restore(m)
            if cmd=='login-plan':return self.launchplan(m)
            if cmd in ('enable-login','disable-login'):return self.login(m,cmd=='enable-login')
            if cmd=='update-check':
                self.offline();return {'status':'NO_VERIFIED_UPDATE','activeSource':self.source}
            raise ValueError('NOT_SUPPORTED')
def main():
    a=argparse.ArgumentParser();a.add_argument('action',choices=('diagnose','dashboard','health-report','settlement-check','init','start','stop','serve','guard','status','check-install','lan-status','lan-enable','lan-renew','lan-disable','backup','restore-verify','login-plan','enable-login','disable-login','update-check','switch-source','rollback-source'))
    for x in ['state','kit','node','pg-bin']:a.add_argument('--'+x,required=True)
    for key in ['prior-kit','expected-manifest','confirm','lan-name','lan-bind','lan-cert','lan-key','lan-until','lan-revision']:a.add_argument('--'+key)
    a.add_argument('--lan-port',type=int,default=8443);a.add_argument('--lan-peer',action='append');a.add_argument('--port',type=int,default=18771);opts=a.parse_args()
    try:print(json.dumps(Host(opts).process(opts.action),ensure_ascii=True));return 0
    except (ValueError,OSError,KeyError,TypeError,sp.SubprocessError) as e:
        # Never emit env, passwords, SQL, arguments, native logs or record contents.
        code=str(e) if isinstance(e,ValueError) and re.fullmatch(r'[A-Z][A-Z_]{2,42}',str(e)) else ('COMMAND_FAILED' if isinstance(e,sp.SubprocessError) else 'UNAVAILABLE')
        print(json.dumps({'status':'REFUSED','code':code}));return 1
if __name__=='__main__':sys.exit(main())
