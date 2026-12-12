"""Literal single-page table candidates, not goods matching or a quantity inference.

Input: OCR boxes mapped back to the ORIGINAL oriented image. The parser takes
no oracle, template geometry, IDs, page crop or gold rows. If headers/columns
or rows cannot be separated, no nearest-neighbour guess is made.
"""
import math

LABELS = {
    "productCode": ("品號", "藥碼", "商品代碼", "健保碼", "CODE"),
    "productName": ("品名", "藥名", "商品名稱", "NAME"),
    "lot": ("批號", "LOT"), "expiry": ("效期", "有效期限", "EXP", "EXPIRY"),
    "quantity": ("數量", "單據數量", "QTY"), "unit": ("單位", "UNIT"),
}
HEADER = {label: field for field, labels in LABELS.items() for label in labels}


def finite(v):
    return type(v) in (int, float) and math.isfinite(v) and 0 <= v <= 1


def bounds(obs):
    if type(obs) is not dict or set(obs) != {"text", "confidence", "bbox"}:
        raise ValueError("invalid observation")
    text, c, b = obs["text"], obs["confidence"], obs["bbox"]
    if (not isinstance(text, str) or not 0 < len(text) <= 384 or not text.strip()
            or any(ord(ch) < 32 for ch in text) or not finite(c)
            or type(b) is not dict or set(b) != {"x", "y", "width", "height"}
            or not all(finite(v) for v in b.values())):
        raise ValueError("invalid text, confidence or geometry")
    x, y, w, h = (b[k] for k in ("x", "y", "width", "height"))
    if w <= 0 or h <= 0 or x+w > 1.000001 or y+h > 1.000001:
        raise ValueError("outside original")
    return x, y, x+w, y+h


def parse_rows(boxes):
    """Return rows in top-to-bottom reading order. Empty list means abstain."""
    if not isinstance(boxes, list) or len(boxes) > 120:
        raise ValueError("one-page observation bound exceeded")
    entries = [(bounds(obs), obs) for obs in boxes]
    headers = {}
    for rect, obs in entries:
        name = HEADER.get(obs["text"].strip().upper())
        if name is not None:
            if name in headers:
                return []  # repeated heading, ambiguous page structure
            headers[name] = rect
    if len(headers) != len(LABELS):
        return []
    if min(r[3] for r in headers.values()) <= max(r[1] for r in headers.values()):
        return []  # labels do not share a header band
    columns = sorted(headers, key=lambda k: headers[k][0])
    spans = [headers[f] for f in columns]
    # Midpoints between adjacent label *edges* form conservative lanes.
    if any(a[2] >= b[0] for a, b in zip(spans, spans[1:])):
        return []
    edges = [0.] + [(a[2]+b[0])/2 for a,b in zip(spans, spans[1:])] + [1.000001]
    bottom = max(r[3] for r in headers.values())
    data = [(r,o) for r,o in entries if r[1] >= bottom]
    bands = []
    # Connected vertical components avoid pairwise "nearest row" assignment.
    for (l,t,r,b),obs in sorted(data, key=lambda item: (item[0][1],item[0][0])):
        if not bands or t >= bands[-1][1]:
            bands.append([[], b])
        segment = bands[-1]
        segment[0].append(((l,t,r,b),obs))
        segment[1] = max(segment[1],b)
    rows = []
    for group,_end in bands:
        # If one tall box bridges two lines, pairwise common intersection fails.
        top = max(rect[1] for rect,_ in group)
        end = min(rect[3] for rect,_ in group)
        tallest = max(rect[3]-rect[1] for rect,_ in group)
        if end-top < .45*tallest:
            continue
        fields = {f:[] for f in LABELS}
        for (l,_,r,_b),obs in group:
            within = [i for i in range(len(columns)) if l >= edges[i] and r <= edges[i+1]]
            # Left-justified tables can have a short header but long literals.
            # Use a strict left-edge alignment only if it crosses no next heading.
            anchored = [i for i,head in enumerate(spans)
                        if abs(l-head[0]) <= min(.01,(head[2]-head[0])/3)
                        and (i+1 == len(spans) or r < spans[i+1][0]-.001)]
            choices = set(within) | set(anchored)
            if len(choices) == 1:
                fields[columns[choices.pop()]].append({"literal":obs["text"],"page":1,
                                                     "confidence":obs["confidence"],"bbox":dict(obs["bbox"])})
        # No unsupported lone label, footer, or unattached quantity as a product.
        if not (fields["productCode"] or fields["productName"]) or sum(map(bool,fields.values())) < 2:
            continue
        x,y = (min(rect[k] for rect,_ in group) for k in (0,1))
        r,b = (max(rect[k] for rect,_ in group) for k in (2,3))
        rows.append({"bbox":{"x":x,"y":y,"width":r-x,"height":b-y},"fields":fields})
    return rows
