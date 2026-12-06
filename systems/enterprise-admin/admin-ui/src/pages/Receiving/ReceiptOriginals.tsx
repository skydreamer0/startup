import {useLayoutEffect, useRef, useState} from 'react';
import api from '../../api/client';
import {saveBlob} from '../../api/requestLifecycle';
import {useAuth} from '../../hooks/authContext';

type Row={id:string;byteLength:number;mediaType:string;readyAt:string};
const hex=(input:ArrayBuffer)=>Array.from(new Uint8Array(input),v=>v.toString(16).padStart(2,'0')).join('');
const digest=async (input:ArrayBuffer)=>hex(await crypto.subtle.digest('SHA-256',input));
const v4=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
type Props={tenant:string;owner:string;draft:string;revision:number;onDenied:()=>void;readOnly?:boolean};

export default function ReceiptOriginals({readOnly=false,...props}:Props){
  const {hasPermission}=useAuth();
  const read=hasPermission('read:receipt_originals');
  const write=!readOnly&&hasPermission('upload:receipt_originals');
  if(!write&&!read)return null;
  // Changing attachment scope or capabilities discards rows/files and cancels the old request.
  return <OriginalsPanel key={JSON.stringify([props.tenant,props.owner,props.draft,props.revision,readOnly,read,write])}
    {...props} readOnly={readOnly} read={read} write={write} />;
}

function OriginalsPanel({tenant,owner,draft,revision,onDenied,readOnly,read,write}:Props & {read:boolean;write:boolean}){
  const [file,setFile]=useState<File|null>(null),[rows,setRows]=useState<Row[]|null>(null);
  const [busy,setBusy]=useState(false),[notice,setNotice]=useState('');
  const current=useRef<AbortController|null>(null);
  useLayoutEffect(()=>()=>{current.current?.abort();},[]);
  const base='/receiving-drafts/'+encodeURIComponent(draft)+'/history/'+revision+'/originals';
  async function act(fn:(signal:AbortSignal)=>Promise<void>){
    if(current.current)return;
    const ac=new AbortController();current.current=ac;setBusy(true);setNotice('');
    try{await fn(ac.signal);}catch(e){
      if(ac.signal.aborted)return;
      const status=(e as {response?:{status:number}})?.response?.status;
      if(status===401||status===403){setFile(null);setRows(null);onDenied();return;}
      setNotice(status===413||status===415||status===422?'格式或大小不支援，請改選 8 MiB 以下的標準 PNG；不影響人工收貨。':
        status===409?'這個附件識別碼已有不同內容，未覆寫原圖。':
        status===404?'此版本或附件已不可用。':'未確認結果，請先查詢已保存原圖；同頁重試會沿用原識別碼。');
    }finally{if(current.current===ac)current.current=null;if(!ac.signal.aborted)setBusy(false);}
  }
  async function upload(signal:AbortSignal){
    if(!write)return;
    if(!file||file.size===0||file.size>8*1024*1024){setNotice('請選擇 8 MiB 以下的 PNG 原圖。');return;}
    if(!window.isSecureContext||!crypto.subtle){setNotice('上傳需 HTTPS 或本機安全連線；可繼續人工收貨。');return;}
    const sha=await digest(await file.arrayBuffer());if(signal.aborted)return;
    // Only opaque identifiers persist within this browser tab. No original bytes,
    // names, raw hashes or ownership claims are stored in browser storage.
    const slot='receipt-original:'+await digest(new TextEncoder().encode(JSON.stringify([tenant,owner,draft,revision,sha])).buffer);
    if(signal.aborted)return;
    let id=sessionStorage.getItem(slot);
    if(!id||!v4.test(id)){id=crypto.randomUUID();sessionStorage.setItem(slot,id);}
    const {data}=await api.put(base+'/'+id,file,{headers:{'Content-Type':'image/png','X-Original-SHA256':sha},signal});
    if(signal.aborted)return;
    if(data?.data?.id!==id||data.data.state!=='READY'||data.data.sha256!==sha||data.data.byteLength!==file.size)throw new Error('Unconfirmed original');
    setNotice('原圖已保存至草稿 v'+revision+'，尚未入庫或過帳。');setRows(null);
  }
  async function list(signal:AbortSignal){setRows(null);const {data}=await api.get(base,{signal});if(!signal.aborted)setRows(data.data);}

  async function download(row:Row,signal:AbortSignal){
    const {data}=await api.get<Blob>(base+'/'+encodeURIComponent(row.id),{responseType:'blob',signal});
    if(!signal.aborted)saveBlob(data,row.mediaType==='image/png'?'receipt-original.png':'receipt-original.jpg');
  }
  return <section aria-label={readOnly?'歷史版本收貨原圖':'這個版本的收貨原圖'}>
    <h2>{readOnly?'歷史原圖':'收貨原圖'} · v{revision}</h2>
    {write&&<><p>支援標準 PNG，最多 8 MiB。不會自動辨識或過帳，也可以不附圖，繼續人工收貨。</p>
      <label>選擇 PNG 原圖<input type="file" accept="image/png" disabled={busy} onChange={e=>{setFile(e.target.files?.[0]??null);setNotice('');}} /></label>
      <button type="button" disabled={busy||!file} onClick={()=>void act(upload)}>保存原圖</button></>}
    {read&&<button type="button" disabled={busy} onClick={()=>void act(list)}>查詢已保存原圖</button>}
    {read&&rows!==null&&(rows.length===0?<p>此版本沒有已保存原圖。</p>:<ul>{rows.map(row=><li key={row.id}>
      <button type="button" disabled={busy} onClick={()=>void act(signal=>download(row,signal))}>下載原圖 · {new Date(row.readyAt).toLocaleString()} · {row.byteLength} bytes</button></li>)}</ul>)}
    {notice&&<p role="status">{notice}</p>}
  </section>;
}
