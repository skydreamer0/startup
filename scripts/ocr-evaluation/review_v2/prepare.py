"""Prepare an unsigned, local v2 file; imported engine observations only.
No OCR execution, backend, network, writes or implicit trust in a supplied pin.
"""
import argparse
from hashlib import sha256
import json
from pathlib import Path
import re
import sys

# Reuse v1's original READY-binding file checks; do not expand its package allowlist.
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from vision.prepare_review import binding, load_small
from review_v2.table import parse_rows


def pairs(values):
    result = {}
    for key, value in values:
        if key in result:
            raise ValueError("duplicate property")
        result[key] = value
    return result


def read_json(raw):
    def invalid(_):
        raise ValueError("non-finite constant")
    return json.loads(raw.decode("utf-8"), object_pairs_hook=pairs, parse_constant=invalid)


def make_proposal(ref, raw_png, inventory_bytes, observations, *, approved_identities=()):
    if not 0 < len(raw_png) <= 8*1024*1024 or not 0 < len(inventory_bytes) <= 512*1024:
        raise ValueError("input too large")
    ref = binding(ref, raw_png)
    if type(observations) is not dict or set(observations) != {"sourceSha256","engineIdentity","coordinates","boxes"}:
        raise ValueError("invalid observation envelope")
    identity = observations["engineIdentity"]
    if (type(identity) is not dict or set(identity) != {"engine","engineVersion","modelManifestSha256"}
        or identity["engine"] not in ("rapidocr","paddleocr","tesseract","apple-vision")
        or not isinstance(identity["engineVersion"], str)
        or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._+-]{0,79}", identity["engineVersion"])
        or identity["modelManifestSha256"] != sha256(inventory_bytes).hexdigest()
        or identity not in approved_identities):
        raise ValueError("inventory is unapproved or changed")
    if observations["sourceSha256"] != ref["sha256"] or observations["coordinates"] != "oriented-top-left-normalized":
        raise ValueError("source or coordinate mismatch")
    return {"schema":"receipt-ocr-review/v2","binding":ref,"engineIdentity":dict(identity),
            "reviewRequired":True,"coordinates":observations["coordinates"],"rows":parse_rows(observations["boxes"])}


def main():
    p = argparse.ArgumentParser(description=__doc__)
    for k in ("png","binding","inventory","observations"):
        p.add_argument("--"+k, required=True, type=Path)
    p.add_argument("--expected-engine", required=True)
    p.add_argument("--expected-version", required=True)
    p.add_argument("--pinned-inventory-sha256", required=True, help="from independently reviewed lock, NOT originating envelope")
    a=p.parse_args()
    id_={"engine":a.expected_engine,"engineVersion":a.expected_version,"modelManifestSha256":a.pinned_inventory_sha256}
    output=make_proposal(read_json(load_small(a.binding,4096)),load_small(a.png,8*1024*1024),
                         load_small(a.inventory,512*1024),read_json(load_small(a.observations,256*1024)),approved_identities=(id_,))
    raw=json.dumps(output,ensure_ascii=False,separators=(",",":")).encode("utf8")
    if len(raw)>256*1024: raise ValueError("proposal too large")
    sys.stdout.buffer.write(raw)


if __name__=="__main__":
    try: main()
    except (OSError,ValueError,TypeError,KeyError,AttributeError):
        sys.exit("Invalid, unapproved or mismatched local OCR inputs; no proposal produced.")
