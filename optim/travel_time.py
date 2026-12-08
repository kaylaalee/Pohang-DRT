"""2단계: 이동시간 계산.

가상 정류장 50개 + 거점 2곳(입암, 기계환승센터) 사이를 차로 몇 분에 가는지 미리 다 계산해 둔다.
배차할 때마다 길찾기를 하지 않고 이 표만 꺼내 쓴다.

속도 (발표 슬라이드 '차량과 운행 조건'): 마을길 30 · 입암 본선 50 · 국도 60 km/h
  국도   = OSM primary / trunk
  본선   = OSM secondary / tertiary
  마을길 = 그 밖 (residential, unclassified …)

시내 구간은 버스 시간표로 잇는다.
  770번: data/bus 시간표 (입암·기계 ↔ 시내)
  700번: 실제 시간표 (data/bus/bus700.csv). 기계 → 시외버스터미널 45분

결과 (results/tables/)
  dispatch_points.csv   배차에 쓰는 지점 52개 (id, 이름, 좌표, 도로 노드)
  travel_time_min.csv   지점 간 차량 이동시간 (분)
  travel_dist_km.csv    지점 간 거리 (km)
  drive_paths.json      지점 간 실제 도로 경로 좌표 (지도 그리기용)
  bus_links.csv         거점 ↔ 시내 버스 편 (방향, 거점, 노선, 출발, 도착: 자정 기준 분)
"""
import json
import sys

import networkx as nx
import numpy as np
import pandas as pd

from common import ROOT, DATA, DATA_NEW, OUT, load_roads, node_table, nearest_node

SPEED = {"국도": 60, "본선": 50, "마을길": 30}  # km/h


def road_class(hw):
    if "primary" in hw or "trunk" in hw:
        return "국도"
    if "secondary" in hw or "tertiary" in hw:
        return "본선"
    return "마을길"


def points_table(nodes):
    vs = pd.read_csv(OUT / "virtual_stops.csv", encoding="utf-8-sig", dtype={"node": str})
    st = pd.read_csv(DATA / "stops.csv", encoding="utf-8-sig").set_index("stop_id")
    rows = [dict(id=r.stop_id, name=r.name, kind="stop", village=r.village, lon=r.lon, lat=r.lat, node=r.node)
            for r in vs.itertuples()]
    for hid, nm in [("IA", "입암 (죽장정류장)"), ("GG", "기계환승센터")]:
        n, _ = nearest_node(nodes, st.lon[hid], st.lat[hid])
        rows.append(dict(id=hid, name=nm, kind="hub", village="", lon=st.lon[hid], lat=st.lat[hid], node=n))
    return pd.DataFrame(rows)


def bus_links():
    """거점(IA, GG) ↔ 시내(CITY) 버스 편. 770은 기존 시간표, 700은 33분 간격."""
    sys.path.insert(0, str(ROOT / "presentation"))
    import trip  # 발표용 시뮬레이터의 시간표 해석을 그대로 쓴다
    conns, _, _ = trip.build_connections()
    rows = []
    by_trip = {}
    for c in conns:
        if c["line"] == "770번" and c["day"] == "평일":
            by_trip.setdefault(c["trip"], []).append(c)
    for tid, cs in by_trip.items():
        cs.sort(key=lambda c: c["dep"])
        seq = [(cs[0]["frm"], None, cs[0]["dep"])] + [(c["to"], c["arr"], c["dep"]) for c in cs]
        stops = [cs[0]["frm"]] + [c["to"] for c in cs]
        arrs = [None] + [c["arr"] for c in cs]
        deps = [c["dep"] for c in cs] + [None]
        city = [i for i, s in enumerate(stops) if s == "CITY"]
        if city and city[-1] > 0:  # 시내행: 마지막 시내 도착 전, 시내를 떠난 뒤 마지막으로 거치는 거점에서 승차
            k = city[-1]
            start = max([i for i in city if i < k], default=-1)
            for hub in ("IA", "GG"):
                idx = [i for i in range(start + 1, k) if stops[i] == hub]
                if idx:
                    rows.append(dict(dir="out", hub=hub, line="770", trip=tid, dep=deps[idx[-1]], arr=arrs[k]))
        if city and city[0] == 0:  # 시내발: 시내 출발 후 처음 닿는 거점에서 하차
            for hub in ("IA", "GG"):
                idx = [i for i in range(1, len(stops)) if stops[i] == hub]
                if idx:
                    rows.append(dict(dir="in", hub=hub, line="770", trip=tid, dep=deps[0], arr=arrs[idx[0]]))
    rows += bus700_links()
    return pd.DataFrame(rows).sort_values(["dir", "hub", "dep"]).reset_index(drop=True)


def bus700_links():
    """700번 실제 시간표 (data/bus/bus700.csv). '시내' = 시외버스터미널.
    기계 출발 → 시내 +45분 / 양덕 출발 → 시내 +35분 → 기계 +80분 (시간표의 구간별 소요)."""
    p = json.load(open(DATA_NEW / "ops_params.json", encoding="utf-8"))["bus700"]
    t7 = pd.read_csv(DATA / "bus700.csv", encoding="utf-8-sig")
    t7["m"] = t7.dep.map(lambda s: int(s[:2]) * 60 + int(s[3:]))
    rows = []
    for r in t7.itertuples():
        if r._1 == "기계":
            rows.append(dict(dir="out", hub="GG", line="700", trip=f"700-g{r.no}", dep=r.m, arr=r.m + p["gigye_to_city_min"]))
        else:
            rows.append(dict(dir="in", hub="GG", line="700", trip=f"700-y{r.no}",
                             dep=r.m + p["yangdeok_to_city_min"],
                             arr=r.m + p["yangdeok_to_city_min"] + p["city_to_gigye_min"]))
    return rows


def main():
    U = load_roads()
    for u, v, d in U.edges(data=True):
        d["min"] = d["length"] / 1000 / SPEED[road_class(d["highway"])] * 60
    nodes = node_table(U)
    pts = points_table(nodes)
    ids, ns = pts.id.tolist(), pts.node.tolist()
    T = pd.DataFrame(0.0, index=ids, columns=ids)
    K = pd.DataFrame(0.0, index=ids, columns=ids)
    paths = {}
    for a, na in zip(ids, ns):
        dist, path = nx.single_source_dijkstra(U, na, weight="min")
        for b, nb in zip(ids, ns):
            p = path[nb]
            T.loc[a, b] = dist[nb]
            K.loc[a, b] = sum(U[x][y]["length"] for x, y in zip(p[:-1], p[1:])) / 1000
            if a != b:
                pp = p[::4] + ([p[-1]] if (len(p) - 1) % 4 else [])
                paths[f"{a}|{b}"] = [[round(U.nodes[x]["lon"], 4), round(U.nodes[x]["lat"], 4)] for x in pp]
    pts.to_csv(OUT / "dispatch_points.csv", index=False, encoding="utf-8-sig")
    T.round(2).to_csv(OUT / "travel_time_min.csv", encoding="utf-8-sig")
    K.round(3).to_csv(OUT / "travel_dist_km.csv", encoding="utf-8-sig")
    json.dump(paths, open(OUT / "drive_paths.json", "w"), separators=(",", ":"))
    bl = bus_links()
    bl.to_csv(OUT / "bus_links.csv", index=False, encoding="utf-8-sig")

    print(f"지점 {len(ids)}개 · 이동시간 표 {len(ids)}×{len(ids)} → results/tables/travel_time_min.csv")
    to_gg, to_ia = T["GG"].drop(["GG", "IA"]), T["IA"].drop(["GG", "IA"])
    print(f"  정류장→기계 평균 {to_gg.mean():.0f}분 (최대 {to_gg.max():.0f}), 정류장→입암 평균 {to_ia.mean():.0f}분 (최대 {to_ia.max():.0f})")
    print(f"  입암→기계 {T.loc['IA', 'GG']:.0f}분")
    print(f"버스 편 {len(bl)}개 → results/tables/bus_links.csv")
    print(bl.groupby(["dir", "hub", "line"]).size().to_string())


if __name__ == "__main__":
    main()
