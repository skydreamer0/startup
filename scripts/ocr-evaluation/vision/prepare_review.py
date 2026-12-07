"""Wrap the existing offline Mac Vision reader. Proposals only: no server or DB client."""
import argparse
import hashlib
import json
import math
from pathlib import Path
import re
import subprocess
import sys
from uuid import UUID

FIELDS = ("productCode", "productName", "lot", "expiry", "quantity", "unit")
LABELS = {
    "productCode": r"(?:品號|藥碼|CODE)",
    "productName": r"(?:品名|藥名|NAME)",
    "lot": r"(?:批號|LOT)",
    "expiry": r"(?:效期|EXP|EXPIRY)",
    "quantity": r"(?:數量|QTY)",
    "unit": r"(?:單位|UNIT)",
}
def need(ok):
    if not ok:
        raise ValueError("invalid evidence or identity")

def load_small(p, limit):
    with p.open("rb") as f:
        data = f.read(limit+1)
    need(0 < len(data) <= limit)
    return data

def binding(record, raw):
    need(type(record) is dict and set(record)=={"schema","draftId","revision","assetId","sha256"})
    need(record["schema"]=="receipt-original-binding/v1" and type(record["revision"]) is int and 0 < record["revision"] <= 1000000)
    for name in ["draftId","assetId"]:
        value=record[name]
        need(isinstance(value,str) and str(UUID(value))==value)
    need(UUID(record["assetId"]).version==4)
    need(record["sha256"] == hashlib.sha256(raw).hexdigest())
    need(raw.startswith(b"\x89PNG\r\n\x1a\n"))
    return record

def propose(ref, vision):
    need(vision.get("schema")==1 and vision.get("engine")=="apple-vision" and vision.get("engine_revision")==3
         and vision.get("source_sha256")==ref["sha256"] and vision.get("languages")==["zh-Hant","en-US"])
    observations=vision["observations"]
    need(isinstance(observations,list) and len(observations)<=120)
    fields={k:[] for k in FIELDS}
    for obs in observations:
        text=obs["text"]; c=obs["confidence"]; box=obs["bbox"]
        need(isinstance(text,str) and 0<len(text)<=512 and not any(ord(ch)<32 for ch in text))
        need(type(c) in (int,float) and math.isfinite(c) and 0<=c<=1)
        need(set(box)=={"x","y","width","height"} and all(type(v) in (int,float) and math.isfinite(v) and 0<=v<=1 for v in box.values())
             and box["width"]>0 and box["height"]>0 and box["x"]+box["width"]<=1.000001 and box["y"]+box["height"]<=1.000001)
        for field,expr in LABELS.items():
            # No fuzzy match or corrections; preserve leading zeros, case and units.
            m=re.fullmatch(expr+r"(?:\s*[:：]\s*|\s+)(.{1,192})",text,re.IGNORECASE)
            if m:
                fields[field].append({"literal":m[1],"confidence":c,"page":1,"bbox":box})
                break
    return {"schema":"receipt-ocr-review/v1","binding":ref,"engine":"apple-vision","engineRevision":3,
            "reviewRequired":True,"coordinates":"oriented-top-left-normalized","fields":fields}

def main():
    parser=argparse.ArgumentParser()
    parser.add_argument("--engine",type=Path,required=True,help="Trusted locally compiled VisionOCR, not from a document")
    parser.add_argument("--binding",type=Path,required=True)
    parser.add_argument("--png",type=Path,required=True)
    args=parser.parse_args()
    raw=load_small(args.png,8*1024*1024)
    ref=binding(json.loads(load_small(args.binding,4096)),raw)
    # No shell, no path/command accepted from the scanned image or manifest.
    run=subprocess.run([str(args.engine.resolve(strict=True))],input=raw,capture_output=True,timeout=20,check=True)
    need(len(run.stdout)<=524288)
    print(json.dumps(propose(ref,json.loads(run.stdout)),ensure_ascii=False))
if __name__=="__main__":
    try: main()
    except (OSError,ValueError,TypeError,KeyError,AttributeError,subprocess.SubprocessError):
        sys.exit("Offline OCR unavailable or mismatched original; no proposal was produced.")
