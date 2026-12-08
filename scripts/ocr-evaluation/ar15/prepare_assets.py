#!/usr/bin/env python3
"""Optional acquisition step only; download public pinned assets before disconnecting. No images accepted here."""
import argparse, hashlib, json, urllib.request
from pathlib import Path
BASE=Path(__file__).resolve().parent
HF={'rec':'682f20538d8c086cb2128e5cfac775e6c4904e85','det':'0d63e78e2b680928f6b1747d76a08db6e645efb7'}
def fetch(url,out,expected):
    if out.exists():
        if hashlib.sha256(out.read_bytes()).hexdigest()==expected:return
        raise ValueError('existing asset digest changed; not overwriting: '+out.name)
    with urllib.request.urlopen(url,timeout=60) as r:data=r.read(40*1024*1024+1)
    if len(data)>40*1024*1024 or hashlib.sha256(data).hexdigest()!=expected:raise ValueError('upstream asset digest differs: '+out.name)
    out.parent.mkdir(parents=True,exist_ok=True)
    with out.open('xb') as f:f.write(data)
if __name__=='__main__':
    p=argparse.ArgumentParser(description=__doc__);p.add_argument('assets',type=Path)
    p.add_argument('which',choices=['font','rapidocr','paddleocr','tesseract']);a=p.parse_args()
    if a.which=='font':
        u='https://raw.githubusercontent.com/notofonts/noto-cjk/f8d157532fbfaeda587e826d4cd5b21a49186f7c/Sans/'
        fetch(u+'OTF/TraditionalChinese/NotoSansCJKtc-Regular.otf',a.assets/'NotoSansCJKtc-Regular.otf','dce08bd4fd91aa8aa76ed8fea4b694c2dfb8550f67871e326843212ddbeb88b4')
        fetch(u+'LICENSE',a.assets/'OFL.txt','6a73f9541c2de74158c0e7cf6b0a58ef774f5a780bf191f2d7ec9cc53efe2bf2')
    else:
        files=json.loads((BASE/'inventories'/(a.which+'.json')).read_text())['files']
        for rel,expected in files.items():
            f=Path(rel)
            if a.which=='rapidocr':
                role='det' if '_det_' in f.name else 'rec'
                u='https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.10.0/onnx/PP-OCRv5/'+role+'/'+f.name
            elif a.which=='paddleocr':
                role=f.parent.name;u='https://huggingface.co/PaddlePaddle/PP-OCRv5_mobile_'+role+'/resolve/'+HF[role]+'/'+f.name
            else:u='https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/87416418657359cb625c412a48b6e1d6d41c29bd/'+f.name
            fetch(u,a.assets/f,expected)
