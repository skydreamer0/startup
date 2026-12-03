// Test helper only. A separate synthetic writer so restart is not a second class instance.
import { LocalOriginalStore } from '../local-original-store';
async function run() {
  if (!process.send || !process.env.AR14_OWNED_ROOT) throw Error('Test IPC/root required');
  const store=await LocalOriginalStore.open(process.env.AR14_OWNED_ROOT,1024);
  process.send({ready:true});
  process.once('message',async(message:{ref:{tenantId:string;storeId:string;revisionId:string};synthetic:string})=>{
    try { const digest=await store.put(message.ref,Buffer.from(message.synthetic)); process.send!({ok:true,digest}); }
    catch { process.send!({ok:false}); }
    setInterval(()=>{},60_000);
  });
}
run().catch(()=>process.exit(1));
