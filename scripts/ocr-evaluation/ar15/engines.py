"""Lab only. Classify OOV/partial results without normalizing or selecting literals."""
import csv
import hashlib
import io
import json
from pathlib import Path
from importlib.metadata import version
import os
import platform
import subprocess

BASE=Path(__file__).resolve().parent
def digest(raw):return hashlib.sha256(raw).hexdigest()
def package_pins(spec,root):
    files=spec['files']
    for rel,expected in files.items():
        p=(root/rel).resolve()
        if not p.is_relative_to(root.resolve()) or not p.is_file() or digest(p.read_bytes())!=expected:
            raise ValueError('missing or mismatched asset: '+rel)
    for name,v in spec['packages'].items():
        if version(name)!=v:raise ValueError('unmatched package '+name)
    if spec['engine']=='paddleocr':
        actual={str(p.relative_to(root)) for p in (root/'paddle-v5').rglob('*') if p.is_file()}
        if set(files)!=actual:raise ValueError('extra/unpinned Paddle pipeline assets')

def identity(eng,root,exe=None):
    if eng=='apple-vision':
        if platform.system()!='Darwin' or not exe:raise ValueError('Apple Vision requires local macOS helper')
        m={'engine':eng,'engineVersion':'revision-3','osBuild':subprocess.check_output(['sw_vers','-buildVersion'],text=True).strip(),
           'languages':['zh-Hant','en-US'],'helperSha256':digest(exe.read_bytes()),
           'sourceSha256':digest((BASE.parent/'vision/VisionOCR.swift').read_bytes()),'framework':'system; private weights not exposed'}
        raw=(json.dumps(m,sort_keys=True,indent=2)+'\n').encode()
    else:
        raw=(BASE/'inventories'/(eng+'.json')).read_bytes(); m=json.loads(raw);package_pins(m,root)
        if eng=='tesseract':
            if not exe or subprocess.check_output([str(exe),'--version'],text=True).splitlines()[0]!='tesseract 5.5.0':
                raise ValueError('Tesseract 5.5.0 exactly is required')
            m=dict(m,executableSha256=digest(exe.read_bytes()))
            raw=(json.dumps(m,sort_keys=True,indent=2)+'\n').encode()
    return {'engine':eng,'engineVersion':m['engineVersion'],'modelManifestSha256':digest(raw)},raw

def bbox(text,confidence,left,top,right,bottom,w,h):
    x,y=left/w,top/h
    if not (0<=x<right/w<=1 and 0<=y<bottom/h<=1 and 0<=confidence<=1):
        raise ValueError('invalid OCR geometry/confidence')
    return {'text':text,'confidence':float(confidence),'bbox':{'x':float(x),'y':float(y),
            'width':float((right-left)/w),'height':float((bottom-top)/h)}}

def create(eng,root,exe):
    from PIL import Image
    if eng=='rapidocr':
        from rapidocr import RapidOCR,OCRVersion,ModelType
        det,rec=(str(root/'rapid-v5'/f'ch_PP-OCRv5_{t}_mobile.onnx') for t in ('det','rec'))
        reader=RapidOCR(params={'Det.ocr_version':OCRVersion.PPOCRV5,'Rec.ocr_version':OCRVersion.PPOCRV5,
            'Det.model_type':ModelType.MOBILE,'Rec.model_type':ModelType.MOBILE,
            'Det.model_path':det,'Rec.model_path':rec,'Global.use_cls':False,
            'Global.log_level':'error','Global.text_score':.5,'EngineConfig.onnxruntime.intra_op_num_threads':2,
            'EngineConfig.onnxruntime.inter_op_num_threads':1})
    elif eng=='paddleocr':
        os.environ['PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK']='True'
        from paddleocr import PaddleOCR
        reader=PaddleOCR(text_detection_model_dir=str(root/'paddle-v5/det'),text_recognition_model_dir=str(root/'paddle-v5/rec'),
            text_detection_model_name='PP-OCRv5_mobile_det',text_recognition_model_name='PP-OCRv5_mobile_rec',
            device='cpu',cpu_threads=2,enable_mkldnn=False,use_doc_orientation_classify=False,
            use_doc_unwarping=False,use_textline_orientation=False,text_det_limit_side_len=736,text_det_limit_type='min',
            text_det_thresh=.3,text_det_box_thresh=.5,text_det_unclip_ratio=1.6,text_rec_score_thresh=.5)
    def recognize(raw):
        with Image.open(io.BytesIO(raw)) as im:
            if im.format!='PNG' or im.width*im.height>32000000:raise ValueError('expected bounded generated PNG')
            w,h=im.size
        if eng=='apple-vision':
            out=json.loads(subprocess.run([str(exe)],input=raw,capture_output=True,check=True,timeout=20).stdout)
            if (out.get('schema'),out.get('engine'),out.get('engine_revision'),out.get('source_sha256'),out.get('languages'))!=(1,eng,3,digest(raw),['zh-Hant','en-US']):
                raise ValueError('native Vision evidence mismatch')
            return out['observations']
        if eng=='tesseract':
            out=subprocess.run([str(exe),'stdin','stdout','--tessdata-dir',str(root/'tessdata'),'-l','chi_tra+eng','--psm','6','-c','tessedit_create_tsv=1'],
                     input=raw,capture_output=True,check=True,timeout=20).stdout.decode('utf-8')
            parsed=csv.DictReader(io.StringIO(out),delimiter='\t',quoting=csv.QUOTE_NONE)
            if parsed.fieldnames!=['level','page_num','block_num','par_num','line_num','word_num','left','top','width','height','conf','text']:
                raise ValueError('invalid/missing Tesseract TSV; not an empty successful recognition')
            rows=[]
            for r in parsed:
                if r['level']!='5' or not r['text'].strip():continue
                x,y,dx,dy=(int(r[k]) for k in ('left','top','width','height'))
                rows.append(bbox(r['text'],float(r['conf'])/100,x,y,x+dx,y+dy,w,h))
            return rows
        if eng=='rapidocr':
            out=reader(raw)
            texts,scores,polys=out.txts,out.scores,out.boxes
            if texts is None:return []
        else:
            import cv2,numpy as np
            # In-memory synthetic bytes, no files or URL passed to any engine.
            items=list(reader.predict(cv2.imdecode(np.frombuffer(raw,dtype=np.uint8),cv2.IMREAD_COLOR)))
            if len(items)!=1:raise ValueError('expected one OCR page')
            out=items[0];texts,scores,polys=(out[k] for k in ('rec_texts','rec_scores','rec_polys'))
        if not len(texts)==len(scores)==len(polys):raise ValueError('OCR array mismatch')
        return [bbox(t,float(c),min(v[0] for v in b),min(v[1] for v in b),
               max(v[0] for v in b),max(v[1] for v in b),w,h) for t,c,b in zip(texts,scores,polys)]
    return recognize
