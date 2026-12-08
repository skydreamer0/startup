"""Isolated synthetic-box tests only. Never an OCR engine run."""
from hashlib import sha256
from pathlib import Path
import sys
import unittest

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from review_v2.table import parse_rows
from review_v2.prepare import make_proposal, read_json


def obs(text,col,y,confidence=1,h=.02,w=.04):
    return {"text":text,"confidence":confidence,"bbox":{"x":.04+col*.16,"y":y,"height":h,"width":w}}


headers=[obs(v,i,.1) for i,v in enumerate(("藥碼","品名","批號","效期","數量","單位"))]
first=[obs(v,i,.3) for i,v in enumerate(("A","合成藥","O0I1-5S","116/04","０１.０","盒"))]
second=[obs(v,i,.5) for i,v in enumerate(("B","合成藥乙","00I1-5S","2028/03/04","3","瓶"))]


class Review(unittest.TestCase):
    def test_rows_do_not_share_predictions_or_normalize(self):
        rows=parse_rows(list(reversed(headers+first+second)))
        self.assertEqual(2,len(rows))
        self.assertEqual(["O0I1-5S","00I1-5S"],[r["fields"]["lot"][0]["literal"] for r in rows])
        self.assertEqual("０１.０",rows[0]["fields"]["quantity"][0]["literal"])
        self.assertEqual("116/04",rows[0]["fields"]["expiry"][0]["literal"])
        self.assertEqual(first[0]["bbox"],rows[0]["fields"]["productCode"][0]["bbox"])

    def test_conflict_low_confidence_missing_and_unknown_column(self):
        conflict=obs("00I1-5S",2,.302,.05)
        row,=parse_rows(headers+[item for i,item in enumerate(first) if i!=5]+[conflict])
        self.assertEqual([1,.05],[o["confidence"] for o in row["fields"]["lot"]])
        self.assertEqual([],row["fields"]["unit"])
        row,=parse_rows(headers+first[:2]+[obs("??",2,.3,w=.27)])
        self.assertEqual([],row["fields"]["lot"])

    def test_ambiguous_header_and_bridged_rows_abstain(self):
        for input_ in (headers[:-1]+first,headers+headers+first,first,
                       headers+first+second+[obs("blur",2,.308,h=.2)]):
            self.assertEqual([],parse_rows(input_))

    def test_order_follows_actual_headers_not_fixed_column_names(self):
        hdr=headers[:];hdr[2]=obs("單位",2,.1);hdr[5]=obs("批號",5,.1)
        row,=parse_rows(hdr+first)
        self.assertEqual("盒",row["fields"]["lot"][0]["literal"]) # no semantic override

    def test_bounds_bad_box_and_no_lone_footer(self):
        self.assertEqual([],parse_rows(headers+[obs("合計",1,.6)]))
        for invalid in ([obs("bad",0,.999)], [obs("a",0,.5,float("nan"))], [obs("x",1,.5)]*121):
            with self.assertRaises(ValueError):parse_rows(invalid)

    def test_original_binding_inventory_and_strict_envelope(self):
        img=(Path(__file__).parent.parent/"vision"/"synthetic-conflicting.png").read_bytes()
        ref={"schema":"receipt-original-binding/v1","revision":1,"assetId":"287b45ca-fd83-410f-8aa8-f5a2555707ac",
             "draftId":"61915506-6ad3-48bd-b976-adf50f8259c0","sha256":sha256(img).hexdigest()}
        inv=b'{"fixture":true}'; ident={"engine":"rapidocr","engineVersion":"0.0-fixture","modelManifestSha256":sha256(inv).hexdigest()}
        res={"sourceSha256":ref["sha256"],"engineIdentity":ident,"coordinates":"oriented-top-left-normalized","boxes":headers+first+second}
        def run(raw=img,manifest=inv,result=res,pins=(ident,)):
            return make_proposal(ref,raw,manifest,result,approved_identities=pins)
        self.assertEqual(2,len(run()["rows"]))
        for case in ({"pins":()},{"raw":img+b"!"},{"manifest":inv+b" "},{"result":dict(res,sourceSha256="f"*64)},
                     {"result":dict(res,coordinates="working-pixels")},{"result":dict(res,approved=True)},
                     {"result":dict(res,engineIdentity=dict(ident,engineVersion="new"))}):
            with self.assertRaises(ValueError):run(**case)
        with self.assertRaises(ValueError):read_json(b'{"x":1,"x":2}')
