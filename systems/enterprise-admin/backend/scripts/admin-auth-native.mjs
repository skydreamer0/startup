import { rawTables } from './native-table-coverage.mjs';
// Invoked only by the parent's exact-head/owned-PG/native-Chrome guarded runner.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { buildAuthFixture, seedAuthFixture, cleanupAuthFixture, authCredential, authPeriod, redactAuthSnapshot, assertAuthMutationScope, assertAuthAuditMatchesResponses } from './admin-auth-fixture.mjs';
import { createAuthRouteHandler, createAuthBudget, createAuthContextScope, closeAuthContextScope } from './admin-auth-transport.mjs';
import { createReaderPacer } from './admin-readers-native.mjs';
import { safeTraceFailure } from './admin-trace-native.mjs';
const viewports=[{width:1366,height:768},{width:1024,height:768},{width:390,height:844}];
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return{promise,resolve};};
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function assertAuthNativeAcceptance(result) {
    assert.equal(result.status,'passed');assert.equal(result.failure,null);assert.equal(result.fixtureCleaned,true);assert.equal(result.mutationScopeVerified,true);
    assert.equal(result.httpQuiescenceVerified,true);assert.equal(result.contextCleanup.length,viewports.length);for(const row of result.contextCleanup){assert.equal(row.closing,true);assert.ok(row.closeStartedAt<=row.preCloseSettledAt&&row.preCloseSettledAt<=row.closedAt&&row.closedAt<=row.callbacksSettledAt);}
    assert.equal(result.databaseGrantLookup,true);assert.equal(result.forbidden.length,0);assert.equal(result.transportFailure,false);assert.equal(result.diagnosticFailures.length,0);
    assert.deepEqual(result.coldEntries.map(row=>row.viewport),viewports);
    for(const row of result.coldEntries){assert.equal(row.loginStatus,200);assert.equal(row.profileStatus,200);assert.equal(row.reportStatus,200);assert.equal(row.actualForm,true);assert.equal(row.credentialStorageEmptyInitially,true);for(const [key,endpoint]of[['loginRequestId','/auth/login'],['profileRequestId','/auth/me'],['reportRequestId','/reports/cashflow']])assert.ok(result.responses.some(proof=>proof.contextId===row.contextId&&proof.requestId===row[key]&&proof.endpoint===endpoint&&proof.actor==='allowed'&&proof.status===200));}
    for(const key of ['wrongPasswordDenied','suspendedDenied','allowedRead','logoutProtected','deniedRead403','allowedAgain','heldActualRefresh200','lateRefreshSuppressed','pendingAuthCleared'])assert.equal(result.lifecycle[key],true,key);
    assert.equal(result.budget.deadlineMs,180000);assert.ok(result.budget.elapsedMs<180000);assert.equal(result.budget.maxApiRequests,160);assert.ok(result.budget.apiRequests<=160);assert.equal(result.budget.maxAnalyticsRequests,60);assert.ok(result.budget.analyticsRequests<=60);
    assert.equal(result.mutations.businessTablesUnchanged,rawTables.length - 2);assert.equal(result.mutations.auditResponsesMatched,true);
    assert.ok(result.responses.some(row=>row.endpoint==='/auth/login'&&row.actor==='allowed'&&row.status===401));
    assert.ok(result.responses.some(row=>row.endpoint==='/auth/login'&&row.actor==='suspended'&&row.status===401));
    assert.ok(result.responses.some(row=>row.endpoint==='/reports/cashflow'&&row.actor==='denied'&&row.status===403));
    const hold=result.lifecycle.refreshHoldProof;assert.ok(hold.responseReadyAt<=hold.logoutObservedAt&&hold.logoutObservedAt<=hold.releasedAt);assert.equal(hold.storageEmptyAfterRelease,true);assert.ok(['finished','failed'].includes(hold.browserSettlement));assert.ok(hold.browserSettledAt>=hold.responseReadyAt);assert.ok(result.responses.some(row=>row.contextId===hold.contextId&&row.requestId===hold.requestId&&row.endpoint==='/auth/refresh'&&row.status===200&&row.actor==='allowed'));assert.ok(result.responses.some(row=>row.contextId===hold.contextId&&row.requestId===hold.logoutRequestId&&row.endpoint==='/auth/logout'&&row.status===200&&row.actor==='allowed'));
    assert.equal(result.actualGrantReportsAllowed,true);assert.equal(result.actualGrantReportsDenied,true);
}
export async function runAdminAuthNative({db,browser,adminOrigin,output,nonce,expect,capture,hashPassword}) {
    const origin=new URL(adminOrigin);assert.equal(origin.protocol,'http:');assert.equal(origin.hostname,'127.0.0.1');assert.ok(origin.port);
    let f;const contexts=[],requestScopes=[],pending=[],network=[],responses=[],forbidden=[],coldEntries=[],lifecycle={},tokenActors=new Map();
    const state={nextRequestId:0,transportFailure:false,faultOnce:false,holdRefresh:null,httpQuiescenceUnproven:false};
    const budget=createAuthBudget(),pace=createReaderPacer({check:budget.check});let stage='auth fixture',failure=null,failureDetail=null,before,after,mutations,fixtureCleaned=false,databaseGrantLookup=false,expired=false;
    let contextId=0,actualGrantReportsAllowed=false,actualGrantReportsDenied=false;const diagnosticFailures=[];
    const write=(name,value)=>fs.writeFileSync(path.join(output,name),JSON.stringify(value,null,2)+'\n',{flag:'wx'});
    function diagnosticWrite(name,value){try{write(name,value);return true;}catch(error){diagnosticFailures.push({file:name,detail:safeTraceFailure(error)});failure??='Admin auth evidence write failed';failureDetail??=safeTraceFailure(error);return false;}}
    const timer=setTimeout(()=>{expired=true;state.holdRefresh?.release.resolve();for(const scope of requestScopes)scope.closing=true;},180000);
    async function snapshot(){const tables=await db.$queryRaw`SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename<>'_prisma_migrations' ORDER BY tablename`;const result={};for(const{tablename}of tables){assert.match(tablename,/^[a-z_]+$/);result[tablename]=(await db.$queryRawUnsafe(`SELECT COALESCE(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text),'[]'::jsonb) AS rows FROM public."${tablename}" t`))[0].rows;}assert.deepEqual(Object.keys(result).sort(),rawTables);return result;}
    async function contextFor(viewport){budget.check();const context=await browser.newContext({viewport});contexts.push(context);const id=++contextId,scope=createAuthContextScope(id);requestScopes.push(scope);await context.route('**/*',createAuthRouteHandler({origin:adminOrigin,fixture:f,tokenActors,state,budget,pace,network,responses,forbidden,pending,contextId:id,scope}));return{context,page:await context.newPage(),id,viewport,scope};}
    async function responseAfter(id,beforeId,endpoint,actor,status){await expect.poll(()=>{budget.check();assert.equal(state.transportFailure,false,'Auth transport proof failed');return responses.find(row=>row.contextId===id&&row.requestId>beforeId&&row.endpoint===endpoint&&row.actor===actor&&row.status===status)??null;},{timeout:25000}).not.toBeNull();return responses.find(row=>row.contextId===id&&row.requestId>beforeId&&row.endpoint===endpoint&&row.actor===actor&&row.status===status);}
    async function loginForm(subject){await expect(subject.page).toHaveURL(adminOrigin+'/login',{timeout:25000});await expect(subject.page.getByRole('button',{name:'Sign In',exact:true})).toBeEnabled();await expect(subject.page.getByLabel('Email',{exact:true})).toBeVisible();await expect(subject.page.getByLabel('Password',{exact:true})).toBeVisible();}
    async function safeCapture(subject,name){await capture(subject.page,`admin-auth-${name}-${subject.viewport.width}.png`,subject.viewport);}
    async function captureLoginFocus(subject,name){
        const button=subject.page.getByRole('button',{name:'Sign In',exact:true});await subject.page.getByLabel('Password',{exact:true}).focus();await subject.page.keyboard.press('Tab');
        let geometry;const samples=[];let stable=null,primaryError;
        try{await expect.poll(async()=>{budget.check();geometry=await button.evaluate(el=>{const r=el.getBoundingClientRect(),s=getComputedStyle(el),hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);return{x:r.x,y:r.y,width:r.width,height:r.height,outline:parseFloat(s.outlineWidth),offset:parseFloat(s.outlineOffset),color:s.outlineColor,fontSize:s.fontSize,lineHeight:s.lineHeight,paddingTop:s.paddingTop,paddingBottom:s.paddingBottom,borderTopWidth:s.borderTopWidth,borderBottomWidth:s.borderBottomWidth,boxSizing:s.boxSizing,focused:document.activeElement===el,centerHit:hit===el||el.contains(hit),viewport:innerWidth,viewportHeight:innerHeight,pageWidth:document.documentElement.scrollWidth};});samples.push(geometry);const ring=geometry.outline+Math.max(0,geometry.offset);const good=geometry.focused&&geometry.centerHit&&geometry.width>=44&&geometry.height>=44&&geometry.outline>=2&&geometry.color!=='rgba(0, 0, 0, 0)'&&geometry.x-ring>=0&&geometry.y-ring>=0&&geometry.x+geometry.width+ring<=geometry.viewport&&geometry.y+geometry.height+ring<=geometry.viewportHeight&&geometry.pageWidth<=geometry.viewport;const identical=stable&&JSON.stringify(stable)===JSON.stringify(geometry);stable=geometry;return good&&!!identical;},{timeout:3200,intervals:[50]}).toBe(true);}catch(error){primaryError=error;throw error;}finally{
            // Preserve actual observations even when the unchanged geometry gate fails.
            try{write(`admin-auth-${name}-${subject.viewport.width}-geometry.json`,{samples,geometry:geometry??null});}catch(error){if(!primaryError)throw error;}
        }
        await safeCapture(subject,name);
    }
    async function submit(subject,actor,{wrong=false,status=200}={}){await loginForm(subject);const c=authCredential(f,actor),beforeId=state.nextRequestId;await subject.page.getByLabel('Email',{exact:true}).fill(c.email);await subject.page.getByLabel('Password',{exact:true}).fill(wrong?'synthetic-deliberately-wrong':c.password);await subject.page.getByRole('button',{name:'Sign In',exact:true}).click();const login=await responseAfter(subject.id,beforeId,'/auth/login',actor,status);if(status!==200){await expect(subject.page.getByRole('alert')).toContainText('Invalid credentials');await loginForm(subject);return{login};}const profile=await responseAfter(subject.id,beforeId,'/auth/me',actor,200);await expect(subject.page).toHaveURL(adminOrigin+'/dashboard',{timeout:25000});await expect(subject.page.getByRole('button',{name:subject.viewport.width<=800?'開啟後台導覽':'登出',exact:true})).toBeVisible();return{login,profile};}
    async function report(subject,actor,status=200) {
        const beforeId=state.nextRequestId;
        const href='a[href="/reports/cashflow"]';
        if(subject.viewport.width<=800)await subject.page.getByRole('button',{name:'開啟後台導覽',exact:true}).click();
        if(status===403) {
            // This actor has read:analytics on the same Pro fixture tenant. A visible
            // analytics link proves plan + current user's grants have reached the DOM.
            await expect(subject.page.locator('a[href="/crm/analytics"]:visible')).toBeVisible({timeout:25000});
            await expect(subject.page.locator(href)).toHaveCount(0);
            await subject.page.goto(adminOrigin+'/reports/cashflow');
        } else {
            const link=subject.page.locator(href+':visible');
            // Login/profile readiness does not include the tenant plan query that gates this link.
            await expect(link).toBeVisible({timeout:25000});
            await link.click();
        }
        await expect(subject.page).toHaveURL(adminOrigin+'/reports/cashflow',{timeout:25000});
        if(status===403) {
            const proof=await responseAfter(subject.id,beforeId,'/reports/cashflow',actor,403);
            await expect(subject.page.getByText('存取被拒絕',{exact:false}).first()).toBeVisible();
            await expect(subject.page.locator('.cashflow-report-page .reader-summary-grid')).toHaveCount(0);
            return proof;
        }
        const root=subject.page.locator('.admin-reader-page').filter({has:subject.page.getByRole('heading',{name:'Cash Flow Statement（估算）',exact:true})});
        await expect(root).toHaveCount(1,{timeout:25000});
        await root.locator('input[type="month"]').fill(authPeriod);
        await expect(root.locator('input[type="month"]')).toHaveValue(authPeriod);
        const matchingReport=()=>responses.find(row=>row.contextId===subject.id&&row.requestId>beforeId&&row.endpoint==='/reports/cashflow'&&row.actor===actor&&row.status===200&&row.period===authPeriod);
        await expect.poll(()=>matchingReport()??null,{timeout:25000}).not.toBeNull();
        const proof=matchingReport();
        assert.equal(proof.operatingOutflows,43);
        return proof;
    }
    async function logout(subject,actor){const beforeId=state.nextRequestId;if(subject.viewport.width<=800)await subject.page.getByRole('button',{name:'開啟後台導覽',exact:true}).click();await subject.page.getByRole('button',{name:'登出',exact:true}).click();await loginForm(subject);const proof=await responseAfter(subject.id,beforeId,'/auth/logout',actor,200);assert.equal(await subject.page.evaluate(()=>localStorage.getItem('accessToken')===null&&localStorage.getItem('refreshToken')===null),true);return proof;}
    async function boundedCaptureFailure(subject,name){try{if(!subject.page.isClosed())await safeCapture(subject,name);}catch{/* Original failure retains priority. */}}
    try{
        f=await buildAuthFixture(nonce,hashPassword);budget.check();
        await seedAuthFixture(db,f,value=>{stage=value;});databaseGrantLookup=true;before=await snapshot();write('admin-auth-before.json',redactAuthSnapshot(before));
        for(let index=0;index<viewports.length;index++){
            const subject=await contextFor(viewports[index]);stage=`auth cold entry ${subject.viewport.width}`;
            let subjectFailure;
            try{
                await subject.page.goto(adminOrigin+'/login');await loginForm(subject);const credentialStorageEmptyInitially=await subject.page.evaluate(()=>localStorage.getItem('accessToken')===null&&localStorage.getItem('refreshToken')===null);assert.equal(credentialStorageEmptyInitially,true);stage=`auth cold focus ${subject.viewport.width}`;await captureLoginFocus(subject,'cold-login');
                if(index===0){stage='auth wrong password';await submit(subject,'allowed',{wrong:true,status:401});assert.equal((await db.user.findUnique({where:{id:f.ids.allowed}})).failedLoginAttempts,1);await safeCapture(subject,'wrong-password');lifecycle.wrongPasswordDenied=true;stage='auth suspended';await submit(subject,'suspended',{status:401});await safeCapture(subject,'suspended');lifecycle.suspendedDenied=true;}
                stage=`auth real allowed login ${subject.viewport.width}`;const signed=await submit(subject,'allowed');assert.ok(signed.profile.permissions.includes('read:reports'));actualGrantReportsAllowed=true;const proof=await report(subject,'allowed');await safeCapture(subject,'authenticated');
                coldEntries.push({viewport:subject.viewport,contextId:subject.id,actualForm:true,credentialStorageEmptyInitially,loginStatus:signed.login.status,profileStatus:signed.profile.status,reportStatus:proof.status,loginRequestId:signed.login.requestId,profileRequestId:signed.profile.requestId,reportRequestId:proof.requestId});
                if(index===0){
                    lifecycle.allowedRead=true;stage='auth logout and protected return';await logout(subject,'allowed');await subject.page.goto(adminOrigin+'/reports/cashflow');await loginForm(subject);await safeCapture(subject,'logged-out');lifecycle.logoutProtected=true;
                    stage='auth denied actor';const denied=await submit(subject,'denied');assert.equal(denied.profile.permissions.includes('read:reports'),false);actualGrantReportsDenied=true;await report(subject,'denied',403);await safeCapture(subject,'denied');lifecycle.deniedRead403=true;await logout(subject,'denied');
                    stage='auth allowed actor return';await submit(subject,'allowed');await report(subject,'allowed');await safeCapture(subject,'recovered');lifecycle.allowedAgain=true;
                    stage='auth held actual refresh';const hold={ready:deferred(),release:deferred()};
                    const settled=(kind,request)=>{if(request===hold.browserRequest){hold.browserSettlement=kind;hold.browserSettledAt=performance.now();}};
                    const finished=request=>settled('finished',request),failed=request=>settled('failed',request);subject.page.on('requestfinished',finished);subject.page.on('requestfailed',failed);
                    state.holdRefresh=hold;state.faultOnce=true;
                    const root=subject.page.locator('.admin-reader-page');await root.getByRole('button',{name:'Refresh',exact:true}).click();
                    const ready=await Promise.race([hold.ready.promise,new Promise((_,reject)=>{const timeout=setTimeout(()=>reject(new Error('Actual refresh readiness timed out')),25000);hold.ready.promise.finally(()=>clearTimeout(timeout));})]);assert.equal(ready.actor,'allowed');assert.equal(ready.status,200);lifecycle.heldActualRefresh200=true;
                    const logoutProof=await logout(subject,'allowed');hold.logoutObservedAt=performance.now();hold.release.resolve();await expect.poll(()=>hold.releaseObserved===true,{timeout:25000}).toBe(true);state.holdRefresh=null;
                    await expect.poll(()=>!!hold.browserSettlement&&state.transportFailure===false,{timeout:25000}).toBe(true);subject.page.off('requestfinished',finished);subject.page.off('requestfailed',failed);await loginForm(subject);
                    assert.equal(await subject.page.evaluate(()=>localStorage.getItem('accessToken')===null&&localStorage.getItem('refreshToken')===null),true);lifecycle.pendingAuthCleared=true;lifecycle.refreshHoldProof={...ready,logoutRequestId:logoutProof.requestId,responseReadyAt:hold.responseReadyAt,logoutObservedAt:hold.logoutObservedAt,releasedAt:hold.releasedAt,browserSettlement:hold.browserSettlement,browserSettledAt:hold.browserSettledAt,storageEmptyAfterRelease:true};
                    await subject.page.goto(adminOrigin+'/reports/cashflow');await loginForm(subject);await safeCapture(subject,'late-refresh-suppressed');lifecycle.lateRefreshSuppressed=true;
                }
            }catch(error){subjectFailure=error;await boundedCaptureFailure(subject,'failed');throw error;}finally{
                state.holdRefresh?.release.resolve();
                try{await closeAuthContextScope(subject.scope,()=>subject.context.close());}catch(error){state.httpQuiescenceUnproven=true;if(!subjectFailure)throw error;}
            }
            assert.equal(state.transportFailure,false,'Auth context transport proof failed');
        }
        assert.ok((await Promise.all(pending)).every(Boolean),'Auth callback proof failed');assert.equal(state.transportFailure,false);assert.equal(forbidden.length,0);
    }catch(error){failure=`Admin auth acceptance failed at ${stage}`;failureDetail=safeTraceFailure(error);}
    finally{
        state.holdRefresh?.release.resolve();clearTimeout(timer);for(const scope of requestScopes)scope.closing=true;
        for(let index=0;index<contexts.length;index++){
            try{await closeAuthContextScope(requestScopes[index],()=>contexts[index].close());}catch(error){failure??='Admin auth context drain failed';failureDetail??=safeTraceFailure(error);state.httpQuiescenceUnproven=true;}
        }
        await Promise.all(pending); // Includes failed-path callbacks before any snapshot or deletion.
        if(state.transportFailure)failure??='Admin auth transport proof failed';
        if(expired)failure??='Admin auth whole-flow deadline exceeded';
        if(before&&!state.httpQuiescenceUnproven){try{after=await snapshot();mutations=assertAuthMutationScope(before,after,f);if(!failure)Object.assign(mutations,assertAuthAuditMatchesResponses(mutations,responses,f));diagnosticWrite('admin-auth-after.json',redactAuthSnapshot(after));diagnosticWrite('admin-auth-mutations.json',mutations);}catch(error){failure??='Admin auth mutation scope failed';failureDetail??=safeTraceFailure(error);}}
        if(f?.ownershipProven&&state.httpQuiescenceUnproven){failure??='Admin auth HTTP completion unproven';diagnosticWrite('admin-auth-cleanup.json',{status:'blocked',reason:'HTTP completion unproven; no fixture row deletion attempted'});}
        else if(f?.ownershipProven){try{const remaining=await cleanupAuthFixture(db,f);fixtureCleaned=true;diagnosticWrite('admin-auth-cleanup.json',{status:'passed',remaining});}catch(error){failure??='Admin auth owned cleanup failed';failureDetail??=safeTraceFailure(error);diagnosticWrite('admin-auth-cleanup.json',{status:'failed'});}}else diagnosticWrite('admin-auth-cleanup.json',{status:'not-required',reason:'no absent-ID ownership acquired'});
    }
    const result={nonce,status:failure?'failed':'passed',failure,failureDetail,stage,fixtureCleaned,mutationScopeVerified:!!mutations,diagnosticFailures,databaseGrantLookup,actualGrantReportsAllowed,actualGrantReportsDenied,lifecycle,coldEntries,network,responses,forbidden,transportFailure:state.transportFailure,httpQuiescenceVerified:!state.httpQuiescenceUnproven&&pending.length===network.filter(row=>row.api&&row.allowed).length&&network.filter(row=>row.api&&row.allowed).every(row=>Number.isFinite(row.settledAt)),contextCleanup:requestScopes.map(scope=>({contextId:scope.contextId,closing:scope.closing,callbacks:scope.pending.length,closeStartedAt:scope.closeStartedAt,preCloseSettledAt:scope.preCloseSettledAt,callbacksSettledAt:scope.callbacksSettledAt,closedAt:scope.closedAt})),mutations:mutations??null,budget:budget.receipt(),beforeRedactedSha256:before?hash(redactAuthSnapshot(before)):null,afterRedactedSha256:after?hash(redactAuthSnapshot(after)):null,scope:'Real Admin email/password form -> production Argon2/JWT/RBAC -> owned PG. One full lifecycle plus three independent cold contexts. No POS PIN policy, physical devices, native zoom or operational release.'};
    if(!failure){try{assertAuthNativeAcceptance(result);}catch(error){result.status='failed';result.failure='Auth acceptance contract failed';result.failureDetail=safeTraceFailure(error);}}
    write('admin-auth-native.json',result);assertAuthNativeAcceptance(result);return result;
}
