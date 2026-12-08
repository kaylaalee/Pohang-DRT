"""발표용: 지금 있는 버스만으로 '마을 → 포항 시내 → 볼일 → 마을' 하루를 계산하는 엔진

핵심 아이디어 (Connection Scan 알고리즘)
  1) 시간표를 '정류장 A를 몇 시에 떠나 정류장 B에 몇 시에 도착'하는 연결(connection) 목록으로 펼친다
  2) 연결을 출발 시각 순서로 한 번 훑으면서, 각 정류장에 가장 빨리 도착하는 시각을 갱신한다
  3) 목적지에서 거꾸로 따라가면 어떤 버스를 어디서 갈아탔는지 나온다
개발용 코드(app.py, drt.py)와는 따로 둔다. 데이터(data/)만 같이 쓴다.
"""
import json
import math
import sys
from pathlib import Path

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from sim import load  # noqa: E402

INF = 10 ** 9
GIGYE_TO_CITY_770 = 30                          # 770번: 기계 → 포항 시내 30분
BUS700 = dict(first=5 * 60 + 50, last=22 * 60 + 30, every=30, ride=40)  # 700번 가정

# 마을 → 버스를 탈 수 있는 지점들: [(정류장, 걸어가는 분)]
# 감곡은 마을 안 정류장(마을버스·희망⑤) 말고도, 770번·마을버스가 서는 국도변 '감곡입구'까지 약 2km 걸어갈 수 있다
VILLAGES = {"감곡": [("GAM", 0), ("GAMI", 30)], "침곡": [("CG", 0)], "매현": [("MH", 0)], "지동": [("JD", 0)],
            "현내": [("HN", 0)], "두마": [("DM", 0)], "봉계": [("BG", 0)], "월평": [("WP", 0)], "합덕": [("HD", 0)],
            "석계": [("SG", 0)], "가사": [("GS", 0)], "상사": [("SS", 0)], "하사": [("HS", 0)],
            "방흥": [("BH", 0)], "골안": [("GA", 0)]}
# 시간표에는 없지만 노선(TAGO 정류소 목록)에 있는 정류장. 위치는 기계-입암 도로에서 감곡리와 가장 가까운 점(추정)
EXTRA = {"GAMI": ("감곡입구", 129.12516, 36.12663)}
NAMES = {"CITY": "포항 시내", "IA": "입암", "GG": "기계환승센터", "CG": "침곡 입구", "GR": "고란", "JD": "지동(삼거리)",
         "GAMI": "감곡입구"}
LINE = {"770": "770번", "마을버스": "마을버스"}


def _xy(lon, lat):
    return np.array([lon * 111320 * math.cos(math.radians(36.17)), lat * 110540])


def _extra_stops(trip_id, info, stops, path, pts):
    """시간표에 시각이 없지만 버스가 지나가는 정류장에 시각을 보간해 넣는다.
    770번·마을버스: TAGO 노선 정류소 목록에 지나가는 마을(방흥·골안·합덕·감곡입구·지동삼거리 등)이 모두 있다.
    희망버스: TAGO에 없으므로 시간표에 적힌 정류장만 쓴다."""
    if trip_id.startswith("희망"):
        # 희망버스는 올려준 시간표에 적힌 정류장만. 희망② 17:20편의 골안·고란·방흥은 시간표에 'CALL'로 적혀 있다
        # 희망④ 11:00편은 시간표에 '(월평 경유)'라고만 적혀 있어 월평 시각을 거리로 추정
        allow = {"희망2-17:20": ["GA", "GR", "BH"], "희망4-11:00": ["WP"]}.get(trip_id, [])
    else:
        allow = [s for s in stops.index if s not in ("CH", "MA")]
    P = np.array([_xy(*c) for c in path["coords"]])
    cum = np.array(path["cum_m"])
    a, b = P[:-1], P[1:]
    ab = b - a
    L2 = (ab ** 2).sum(1)
    L2[L2 == 0] = 1e-9
    out = []
    for s in allow:
        if s in ("IA", "GG"):
            continue
        q = _xy(stops.lon[s], stops.lat[s])
        t = np.clip(((q - a) * ab).sum(1) / L2, 0, 1)
        d = np.hypot(*((a + ab * t[:, None]) - q).T)
        dist = cum[:-1] + t * (cum[1:] - cum[:-1])
        near = d < 400   # 지동삼거리는 지동 정류장 점에서 약 370m
        i = 0
        while i < len(near):            # 경로가 정류장 근처를 지나가는 구간마다 한 번씩
            if near[i]:
                j = i
                while j + 1 < len(near) and near[j + 1]:
                    j += 1
                k = i + int(np.argmin(d[i:j + 1]))
                D = float(dist[k])
                for (d0, _, dp0, s0), (d1, a1, _, s1) in zip(pts, pts[1:]):
                    if d0 + 50 < D < d1 - 50 and s not in (s0, s1):
                        tm = dp0 + (a1 - dp0) * (D - d0) / (d1 - d0)
                        out.append((D, tm, tm, s))
                        break
                i = j + 1
            else:
                i += 1
    return out


def build_connections():
    """시간표 → 연결 목록. 각 연결: dict(trip, line, day, frm, dep, to, arr)"""
    db = load()
    trips, paths = db["trips"], db["paths"]
    stops = pd.concat([db["stops"].set_index("stop_id"),
                       pd.DataFrame({k: dict(name=v[0], lon=v[1], lat=v[2]) for k, v in EXTRA.items()}).T])
    info = db["info"].set_index("trip_id")
    conns = []
    for tid, g in trips.groupby("trip_id"):
        if tid.startswith("580"):       # 상옥·하옥(청하 생활권)은 제외
            continue
        g = g.sort_values("seq")
        line = info.line[tid]
        name = LINE.get(line, line)
        pts = [(r.dist_m, r.arr_min, r.dep_min, r.stop_id) for r in g.itertuples()]
        pts = sorted(pts + _extra_stops(tid, info, stops, paths[info.path_id[tid]], pts))
        for (_, _, dp0, s0), (_, a1, _, s1) in zip(pts, pts[1:]):
            if s0 != s1:
                conns.append(dict(trip=tid, line=name, day=info.day_type[tid], frm=s0, dep=round(dp0), to=s1, arr=round(a1)))
        if tid.startswith("770"):       # 770번은 기계 ↔ 포항 시내 구간까지 이어진다
            if tid != "770-5":          # 770-5는 기계까지만
                conns.append(dict(trip=tid, line=name, day="평일", frm="GG", dep=round(pts[-1][1]), to="CITY",
                                  arr=round(pts[-1][1]) + GIGYE_TO_CITY_770))
            if tid != "770-1":          # 770-1은 기계 출발
                conns.append(dict(trip=tid, line=name, day="평일", frm="CITY", dep=round(pts[0][2]) - GIGYE_TO_CITY_770,
                                  to="GG", arr=round(pts[0][2])))
    t, n = BUS700["first"], 0
    while t <= BUS700["last"]:          # 700번 (가정): 기계 ↔ 시내 양방향
        conns.append(dict(trip=f"700-a{n}", line="700번", day="평일", frm="GG", dep=t, to="CITY", arr=t + BUS700["ride"]))
        conns.append(dict(trip=f"700-b{n}", line="700번", day="평일", frm="CITY", dep=t, to="GG", arr=t + BUS700["ride"]))
        t += BUS700["every"]
        n += 1
    conns.sort(key=lambda c: (c["dep"], c["arr"]))
    names = {s: stops.name[s] for s in stops.index} | NAMES
    db["stops_all"] = stops
    return conns, names, db


def _scan(conns, frm, start, to, jang):
    ea, on, par = {frm: start}, {}, {}
    for c in conns:
        if c["dep"] < start or (c["day"] != "평일" and not (jang and c["day"] == "장날")):
            continue
        if c["trip"] in on or ea.get(c["frm"], INF) <= c["dep"]:
            on.setdefault(c["trip"], (c["frm"], c["dep"]))
            better = c["arr"] < ea.get(c["to"], INF)
            tie = c["to"] == to and c["arr"] == ea.get(to) and on[c["trip"]][1] < par[to]["bt"]  # 같으면 덜 갈아타는 쪽
            if better or tie:
                ea[c["to"]] = c["arr"]
                par[c["to"]] = dict(line=c["line"], bs=on[c["trip"]][0], bt=on[c["trip"]][1], at=c["arr"])
    if to not in ea:
        return None
    legs, s = [], to
    while s != frm:
        p = par[s]
        legs.insert(0, dict(line=p["line"], frm=p["bs"], dep=p["bt"], to=s, arr=p["at"]))
        s = p["bs"]
    return dict(arr=ea[to], legs=legs)


def journey(conns, frm, start, to, jang=False):
    """가장 빨리 도착하는 경로. 도착 시각이 같으면 가장 늦게 출발하는 편(기다림을 출발지에서 하도록)"""
    best = _scan(conns, frm, start, to, jang)
    if not best:
        return None
    deps = sorted({c["dep"] for c in conns if c["frm"] == frm and c["dep"] > best["legs"][0]["dep"]}, reverse=True)
    for d in deps:
        r = _scan(conns, frm, d, to, jang)
        if r and r["arr"] == best["arr"]:
            return r
    return best


def day_plan(conns, village, t0, stay=60, jang=False):
    """마을에서 t0에 나설 준비 → 시내 → 볼일 stay분 → 마을로 귀가. 탈 수 있는 정류장이 여럿이면 가장 빠른 쪽"""
    best_go = None
    for stop, walk in VILLAGES[village]:
        g = journey(conns, stop, t0 + walk, "CITY", jang)
        if g and (best_go is None or g["arr"] < best_go["arr"]):
            best_go = dict(g, walk=walk, stop=stop)
    if not best_go:
        return dict(village=village, ok=False, go=None, back=None, free=None, home=None)
    free = best_go["arr"] + stay
    best_back = None
    for stop, walk in VILLAGES[village]:
        b = journey(conns, "CITY", free, stop, jang)
        if b and (best_back is None or b["arr"] + walk < best_back["arr"] + best_back["walk"]):
            best_back = dict(b, walk=walk, stop=stop)
    home = best_back["arr"] + best_back["walk"] if best_back else None
    # 마을까지는 못 가도 면소재지(입암)까지는 올 수 있는지
    to_ia = None if best_back else journey(conns, "CITY", free, "IA", jang)
    return dict(village=village, ok=True, go=best_go, back=best_back, free=free, home=home,
                ia=to_ia["arr"] if to_ia else None)


def segments(p, t0, end=24 * 60):
    """간트 막대용 구간 목록: (시작, 끝, 종류, 설명)"""
    out = []

    def add(a, b, k, lab):
        if b > a:
            out.append((a, b, k, lab))
    if not p["ok"]:
        return out
    cur = t0
    w = p["go"]["walk"]
    first_dep = p["go"]["legs"][0]["dep"]
    if w:
        add(first_dep - w, first_dep, "걷기", "정류장까지 걷기")
        add(t0, first_dep - w, "집에서 대기", "집에서 대기")
        cur = first_dep
    for i, g in enumerate(p["go"]["legs"]):
        add(cur, g["dep"], "환승 대기" if i else "집에서 대기", "집에서 대기" if not i else "환승 대기")
        add(g["dep"], g["arr"], "버스", g["line"])
        cur = g["arr"]
    add(cur, p["free"], "시내 볼일", "시내 볼일")
    cur = p["free"]
    if p["back"]:
        for i, g in enumerate(p["back"]["legs"]):
            add(cur, g["dep"], "환승 대기", "시내에서 대기" if not i else "환승 대기")
            add(g["dep"], g["arr"], "버스", g["line"])
            cur = g["arr"]
        add(cur, cur + p["back"]["walk"], "걷기", "집까지 걷기")
    else:
        add(cur, end, "귀가 불가", "그날 버스로 귀가 불가")
    return out
