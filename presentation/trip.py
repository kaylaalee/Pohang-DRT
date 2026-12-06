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

# 마을 → 버스를 타는 지점
VILLAGES = {"감곡": "GAM", "침곡": "CG", "매현": "MH", "지동": "JD", "현내": "HN", "두마": "DM",
            "봉계": "BG", "월평": "WP", "합덕": "HD", "석계": "SG", "가사": "GS", "상사": "SS",
            "하사": "HS", "방흥": "BH", "골안": "GA"}
NAMES = {"CITY": "포항 시내", "IA": "입암", "GG": "기계환승센터", "CG": "침곡 입구", "GR": "고란"}
LINE = {"770": "770번", "마을버스": "마을버스"}


def _xy(lon, lat):
    return np.array([lon * 111320 * math.cos(math.radians(36.17)), lat * 110540])


def _extra_stops(trip_id, info, stops, path, pts):
    """시간표에 시각이 없지만 버스가 지나가는 정류장(감곡·지동, 770의 침곡·매현·합덕)에 시각을 보간해 넣는다"""
    nodes = set(info.path_id[trip_id].split("-"))
    allow = [s for s in stops.index if s in nodes or (trip_id.startswith("770") and s in ("CG", "MH", "HD"))]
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
        near = d < 250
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
    trips, stops, paths = db["trips"], db["stops"].set_index("stop_id"), db["paths"]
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
    """마을에서 t0에 나설 준비 → 시내 → 볼일 stay분 → 마을로 귀가"""
    stop = VILLAGES[village]
    go = journey(conns, stop, t0, "CITY", jang)
    if not go:
        return dict(village=village, ok=False, go=None, back=None, free=None, home=None)
    free = go["arr"] + stay
    back = journey(conns, "CITY", free, stop, jang)
    return dict(village=village, ok=True, go=go, back=back, free=free, home=back["arr"] if back else None)


def segments(p, t0, end=24 * 60):
    """간트 막대용 구간 목록: (시작, 끝, 종류, 설명)"""
    out = []

    def add(a, b, k, lab):
        if b > a:
            out.append((a, b, k, lab))
    if not p["ok"]:
        return out
    cur = t0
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
    else:
        add(cur, end, "귀가 불가", "그날 버스로 귀가 불가")
    return out
