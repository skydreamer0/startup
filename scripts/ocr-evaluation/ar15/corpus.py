#!/usr/bin/env python3
"""Deterministic synthetic whole-page fixture generator. Never reads business data."""
import argparse
import hashlib
import json
from pathlib import Path
import random
from PIL import Image, ImageDraw, ImageFont, ImageFilter, features, __version__ as PILLOW

FIELDS = ('nhi_code', 'product_name', 'lot', 'expiry', 'quantity', 'unit')
HEADER = dict(zip(FIELDS, ('藥碼','品名','批號','效期','數量','單位')))
WIDTHS = dict(zip(FIELDS, (180,345,192,218,120,115)))
# Independent saved layout families, not random pages split from one supplier.
ORDERS = ('012345','103245','201345','012354','130245','013542','210435','104235','301254','024351')
FONT_SHA = 'dce08bd4fd91aa8aa76ed8fea4b694c2dfb8550f67871e326843212ddbeb88b4'
NAMES = ('合成測品甲錠','合成測品甲錠','合成測品乙液','合成測品丙粉','合成測品丁膠囊','合成測品戊散')
UNITS = ('盒','粒','瓶','支','包')
def sha(data): return hashlib.sha256(data).hexdigest()
def dump(path, obj):
    path.write_text(json.dumps(obj, ensure_ascii=False, sort_keys=True, separators=(',',':'))+'\n', encoding='utf-8')
def field(value=None, conflict=None, unreadable=False):
    return {'state':'unreadable' if unreadable else 'absent' if value is None else 'ambiguous' if conflict else 'known',
            'values':[] if unreadable or value is None else [value,conflict] if conflict else [value]}
def page(out, font_path, layout, index):
    seed = layout*20+index+1
    rng = random.Random(seed)
    order = [FIELDS[int(j)] for j in ORDERS[layout]]
    w,h = 1300,760; x0=52+5*(layout%5); header_y=135+(layout%3)*12
    step=[51,56,57,54,60,52,55,61,53,59][layout]
    starts={}; x=x0
    for k in order: starts[k]=x; x+=WIDTHS[k]
    img=Image.new('RGB',(w,h),'white'); draw=ImageDraw.Draw(img)
    ff=lambda size:ImageFont.truetype(str(font_path),size,layout_engine=ImageFont.Layout.BASIC)
    body=ff(23 if layout%2 else 24); title=ff(32); small=ff(18)
    draw.text((x0,30),'測試進貨單・純合成樣張',font=title,fill='#181818')
    draw.text((x0,86),'僅供離線辨識評測　禁止作為營運單據',font=small,fill='#484848')
    degradation=('clear','faint','blur','shear','downsample')[index%5]
    color='#979797' if degradation=='faint' else '#242424'
    shear=(-.028 if layout%2 else .031) if degradation=='shear' else 0
    for k in order: draw.text((starts[k]+6,header_y), HEADER[k],font=body,fill='#171717')
    rows=[]
    for r in range(8):
        y=header_y+(r+1)*step; serial=(seed-1)*8+r
        values=dict(zip(FIELDS,(f'SYN{serial:06}', NAMES[serial%6]+(' 5mg',' 25mg',' 0.5mg')[serial%3],
            ('O0I1','I1B8','b8S5','S5o0')[r%4]+f'-{seed:03}{r}',
            ('2028-02-29','117/06/08','2028/07','03/04/2028','2027-02-30')[serial%5],
            ('007','１２','1.5',str(12+r))[serial%4],UNITS[serial%5])))
        truth={k:field(v) for k,v in values.items()}
        if r==7 and index%4==0: truth['lot']=field(values['lot'],values['lot'].replace('-', '/'))
        if r==6 and index%7==0: truth['quantity']=field()
        if r==5 and index%9==0: truth['expiry']=field(unreadable=True)
        for k in order:
            tx=starts[k]+6
            if truth[k]['state']=='ambiguous':
                for n,lit in enumerate(truth[k]['values']): draw.text((tx,y+n*19),lit,font=small,fill=color)
            elif truth[k]['state']=='unreadable': draw.rectangle((tx,y+7,tx+99,y+25),fill='#373737')
            elif truth[k]['values']: draw.text((tx,y),values[k],font=body,fill=color)
        if layout%3!=1: draw.line((x0,y+step-7,x,y+step-7),fill='#cccccc',width=1)
        if layout%3==0:
            for k in order: draw.line((starts[k],header_y-4,starts[k],y+step-7),fill='#dedede',width=1)
        # Source row and column regions. Shear maps display X by +shear*Y; no truth passed to extraction.
        rows.append({'row_id':f'p{seed:03}-r{r+1}', 'source':{'page':1,'y0':(y-4)/h,'y1':(y+step-6)/h,
              'columns':{k:[(starts[k]+shear*y)/w,(starts[k]+WIDTHS[k]+shear*y)/w] for k in order}},'fields':truth})
    if shear: img=img.transform(img.size,Image.Transform.AFFINE,(1,-shear,0,0,1,0),resample=Image.Resampling.BICUBIC,fillcolor='white')
    if degradation=='blur':img=img.filter(ImageFilter.GaussianBlur(.7))
    if degradation=='downsample':img=img.resize((910,532),Image.Resampling.LANCZOS)
    name=f'p{seed:03}.png'; dest=out/'images'/name;img.save(dest,format='PNG',compress_level=6)
    return {'file':name,'sha256':sha(dest.read_bytes()),'layout':f'L{layout+1:02}',
            'split':'calibration' if layout<4 else 'holdout','degradation':degradation,'rows':rows}
def generate(out, font):
    if out.exists() and any(out.iterdir()):raise ValueError('output directory must be empty')
    if sha(font.read_bytes())!=FONT_SHA:raise ValueError('font bytes differ from pinned Noto Sans CJK TC')
    (out/'images').mkdir(parents=True,exist_ok=True); (out/'oracle').mkdir()
    pages=[page(out,font,l,i) for l in range(10) for i in range(20)]
    for p in pages:dump(out/'oracle'/p['file'].replace('.png','.json'),{'imageSha256':p['sha256'],'rows':p.pop('rows')})
    dump(out/'manifest.json',{'schema':'ar15-synthetic-pages/v1','independent_layout_split':True,
         'fontSha256':FONT_SHA,'pillow':PILLOW,'freetype':features.version_module('freetype2'),'pages':pages})
if __name__=='__main__':
    p=argparse.ArgumentParser(description=__doc__);p.add_argument('--out',required=True,type=Path);p.add_argument('--font',required=True,type=Path)
    a=p.parse_args();generate(a.out,a.font)
