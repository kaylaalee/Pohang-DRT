"""공용 도구: 경로, 도로망 불러오기, 좌표 변환, 가장 가까운 노드 찾기.

osmnx 없이 networkx만으로 돌아가게 만들었다 (anaconda base에서도 실행 가능).
"""
from pathlib import Path
import math

import networkx as nx
import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data" / "bus"
DATA_NEW = ROOT / "data" / "params"
DATA_OSM = ROOT / "data" / "osm"
OUT = ROOT / "results" / "tables"
FIG = ROOT / "results" / "figures"
OUT.mkdir(parents=True, exist_ok=True)
FIG.mkdir(parents=True, exist_ok=True)

# 죽장면 근처 기준점 (평면 근사용)
LAT0, LON0 = 36.17, 129.10
MX = 111320 * math.cos(math.radians(LAT0))  # 경도 1도 = m
MY = 110540                                 # 위도 1도 = m

WALK_MPS = 0.8  # 고령자 보행 속도 (m/s) ≈ 분당 48m


def xy(lon, lat):
    """위경도 → 기준점 기준 평면 좌표(m)."""
    return (np.asarray(lon) - LON0) * MX, (np.asarray(lat) - LAT0) * MY


def _parse_linestring(wkt):
    inner = wkt[wkt.index("(") + 1: wkt.rindex(")")]
    return [tuple(map(float, p.split())) for p in inner.split(",")]


def _cum_m(pts):
    x, y = xy([p[0] for p in pts], [p[1] for p in pts])
    seg = np.hypot(np.diff(x), np.diff(y))
    return np.concatenate([[0], np.cumsum(seg)])


def load_roads(step=50, cache=True):
    """도로망을 무방향 그래프로 불러온다.

    osmnx 그래프는 교차로에만 노드가 있어서 마을 앞 긴 도로에는 노드가 없다.
    그래서 모든 도로를 step(m) 간격으로 잘게 나눠 중간 점도 노드로 만든다.
    고속도로(motorway)는 걷거나 세울 수 없으므로 뺀다.
    간선 속성: length(m), time(초, 차량 주행).
    """
    pkl = OUT / f"roads_dense_{step}.gpickle"
    if cache and pkl.exists():
        import pickle
        return pickle.loads(pkl.read_bytes())
    G = nx.read_graphml(DATA_OSM / "roads.graphml")
    U = nx.Graph()
    pos = {n: (float(d["x"]), float(d["y"])) for n, d in G.nodes(data=True)}
    for n, (lon, lat) in pos.items():
        U.add_node(n, lon=lon, lat=lat)
    seen = set()
    for u, v, k, d in G.edges(keys=True, data=True):
        hw = d.get("highway", "")
        if "motorway" in hw:
            continue
        key = (min(u, v), max(u, v), d.get("osmid"))
        if key in seen:
            continue
        seen.add(key)
        L = float(d.get("length", 0))
        T = float(d.get("travel_time", L / 13.9))
        pts = _parse_linestring(d["geometry"]) if "geometry" in d else [pos[u], pos[v]]
        cum = _cum_m(pts)
        total = cum[-1] if cum[-1] > 0 else 1.0
        nseg = max(1, int(np.ceil(L / step)))
        chain = [u]
        for i in range(1, nseg):
            s = total * i / nseg
            j = min(np.searchsorted(cum, s) - 1, len(pts) - 2)
            j = max(j, 0)
            f = (s - cum[j]) / max(cum[j + 1] - cum[j], 1e-9)
            lon = pts[j][0] + f * (pts[j + 1][0] - pts[j][0])
            lat = pts[j][1] + f * (pts[j + 1][1] - pts[j][1])
            nid = f"{u}_{v}_{k}_{i}"
            U.add_node(nid, lon=lon, lat=lat)
            chain.append(nid)
        chain.append(v)
        for a, b in zip(chain[:-1], chain[1:]):
            U.add_edge(a, b, length=L / nseg, time=T / nseg, highway=hw)
    big = max(nx.connected_components(U), key=len)
    U = U.subgraph(big).copy()
    if cache:
        import pickle
        pkl.write_bytes(pickle.dumps(U))
    return U


def node_table(U):
    df = pd.DataFrame([(n, d["lon"], d["lat"]) for n, d in U.nodes(data=True)],
                      columns=["node", "lon", "lat"])
    df["x"], df["y"] = xy(df.lon, df.lat)
    return df


def nearest_node(nodes, lon, lat):
    """nodes(node_table) 중 (lon,lat)에 가장 가까운 노드와 직선거리(m)."""
    x, y = xy(lon, lat)
    d = np.hypot(nodes.x.values - x, nodes.y.values - y)
    i = int(d.argmin())
    return nodes.node.iloc[i], float(d[i])


def set_korean_font():
    import matplotlib
    from matplotlib import font_manager
    for name in ["AppleGothic", "Apple SD Gothic Neo", "Noto Sans CJK KR", "Malgun Gothic", "NanumGothic"]:
        if any(name == f.name for f in font_manager.fontManager.ttflist):
            matplotlib.rcParams["font.family"] = name
            break
    matplotlib.rcParams["axes.unicode_minus"] = False
