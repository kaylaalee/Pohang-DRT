"""시간표 기반 버스 위치 계산 (화면과 분리된 '엔진' 부분)

핵심 아이디어
  1) 운행(trip)마다 '경로 위 몇 m 지점에 몇 시에 있는지' 기록이 있다 (data/trips.csv)
  2) 지금 시각 t가 두 기록 사이면, 시간 비율만큼 거리를 보간한다 → 경로 위 거리 d
  3) 경로 좌표의 누적거리(cum_m)에서 d 위치의 경도·위도를 다시 보간한다
"""
import json
from pathlib import Path

import numpy as np
import pandas as pd

DATA = Path(__file__).parent / "data"


def hm_to_min(s: str) -> int:
    h, m = s.split(":")
    return int(h) * 60 + int(m)


def min_to_hm(x: float) -> str:
    x = int(round(x))
    return f"{x // 60:02d}:{x % 60:02d}"


def load():
    """데이터 파일 5개를 읽어서 dict로 돌려준다."""
    stops = pd.read_csv(DATA / "stops.csv")
    villages = pd.read_csv(DATA / "villages.csv")
    info = pd.read_csv(DATA / "trip_info.csv")
    trips = pd.read_csv(DATA / "trips.csv")
    trips["arr_min"] = trips["arr"].map(hm_to_min)
    trips["dep_min"] = trips["dep"].map(hm_to_min)
    info["start_min"] = info["start"].map(hm_to_min)
    info["end_min"] = info["end"].map(hm_to_min)
    with open(DATA / "paths.json", encoding="utf-8") as f:
        paths = json.load(f)
    for p in paths.values():  # 보간을 빠르게 하려고 numpy 배열로 바꿔 둔다
        p["xy"] = np.array(p["coords"])
        p["cum"] = np.array(p["cum_m"])
    return dict(stops=stops, villages=villages, info=info, trips=trips, paths=paths)


def point_on_path(path: dict, d: float):
    """경로 시작점에서 d 미터 떨어진 곳의 (경도, 위도)"""
    lon = np.interp(d, path["cum"], path["xy"][:, 0])
    lat = np.interp(d, path["cum"], path["xy"][:, 1])
    return float(lon), float(lat)


def bus_positions(db: dict, t: float, day_types=("평일",), lines=None, offsets=None) -> pd.DataFrame:
    """시각 t(자정 이후 분)에 운행 중인 모든 버스의 위치와 상태
    offsets: lane_offsets() 결과. 주면 버스도 자기 노선 차선 위에 그린다"""
    info, trips, paths = db["info"], db["trips"], db["paths"]
    active = info[(info.start_min <= t) & (info.end_min >= t) & info.day_type.isin(day_types)]
    if lines is not None:
        active = active[active.line.isin(lines)]

    out = []
    for _, tr in active.iterrows():
        seq = trips[trips.trip_id == tr.trip_id].sort_values("seq").reset_index(drop=True)
        path = paths[tr.path_id]
        status, d, prev_name, next_name, next_time = "", 0.0, "", "", ""
        for k in range(len(seq)):
            s = seq.loc[k]
            if s.arr_min <= t <= s.dep_min:  # 정류장에 서 있는 중
                status, d = "정차", s.dist_m
                prev_name = s.stop_name
                if k + 1 < len(seq):
                    next_name, next_time = seq.loc[k + 1, "stop_name"], seq.loc[k + 1, "arr"]
                break
            if k + 1 < len(seq):
                n = seq.loc[k + 1]
                if s.dep_min < t < n.arr_min:  # 두 정류장 사이를 달리는 중
                    r = (t - s.dep_min) / (n.arr_min - s.dep_min)
                    status, d = "운행", s.dist_m + r * (n.dist_m - s.dist_m)
                    prev_name, next_name, next_time = s.stop_name, n.stop_name, n.arr
                    if n.source == "추정":
                        next_time += " (추정)"
                    break
        if offsets is not None and (tr.line, tr.path_id) in offsets:
            path = dict(path, xy=offsets[(tr.line, tr.path_id)])
        lon, lat = point_on_path(path, d)
        out.append(dict(trip_id=tr.trip_id, line=tr.line, label=tr.label, status=status,
                        prev=prev_name, next=next_name, next_time=next_time,
                        lon=lon, lat=lat, note=tr.note if isinstance(tr.note, str) else ""))
    return pd.DataFrame(out)


def departures(db: dict, stop_id: str, t: float, day_types=("평일",), n=5) -> pd.DataFrame:
    """정류장(stop_id)에서 시각 t 이후 출발하는 버스 n개"""
    trips, info = db["trips"], db["info"]
    m = trips.merge(info[["trip_id", "line", "label", "day_type"]], on="trip_id")
    m = m[(m.stop_id == stop_id) & (m.dep_min >= t) & m.day_type.isin(day_types)]
    # 그 정류장이 운행의 마지막 기록이면(종점 도착) 출발이 아니므로 뺀다
    last_seq = trips.groupby("trip_id").seq.max()
    m = m[m.seq < m.trip_id.map(last_seq)]
    return m.sort_values("dep_min").head(n)[["dep", "line", "label"]]


# ---------------------------------------------------------------- 나란히 그리기 (노선도 스타일)
LAT0, LON0 = 36.15, 129.10  # 미터 좌표로 바꿀 때 기준점
MX = 111320 * np.cos(np.radians(LAT0))  # 경도 1도 = 몇 m
MY = 110540                              # 위도 1도 = 몇 m


def _to_m(xy):
    return np.c_[(xy[:, 0] - LON0) * MX, (xy[:, 1] - LAT0) * MY]


def _to_ll(m):
    return np.c_[m[:, 0] / MX + LON0, m[:, 1] / MY + LAT0]


def _dist_to_segments(pts, a, b):
    """점들(pts)에서 선분들(a→b)까지의 최소 거리 (m)"""
    ab = b - a
    L2 = np.maximum((ab ** 2).sum(1), 1e-9)
    ap = pts[:, None, :] - a[None, :, :]
    t = np.clip((ap * ab[None]).sum(2) / L2[None], 0, 1)
    proj = a[None] + t[..., None] * ab[None]
    return np.sqrt(((pts[:, None, :] - proj) ** 2).sum(2)).min(1)


def lane_offsets(db: dict, lines: list, spacing_m=260, near_m=130) -> dict:
    """같은 도로를 쓰는 노선들을 옆으로 나란히 밀어낸 좌표를 만든다.

    각 꼭짓점마다 '근처(near_m 이내)를 지나는 노선 목록'을 구하고,
    정해진 노선 순서대로 차선 번호를 매겨 도로에 수직 방향으로 spacing_m씩 민다.
    결과: {(노선, 경로ID): 밀어낸 [경도, 위도] 배열}  (경로 누적거리 cum은 그대로 쓴다)
    """
    info, paths = db["info"], db["paths"]
    order = {l: i for i, l in enumerate(lines)}
    per_line = {l: info[info.line == l].path_id.unique() for l in lines}
    segs = {}
    for l, pids in per_line.items():  # 노선별 모든 선분(미터 좌표)
        m = [_to_m(paths[p]["xy"]) for p in pids]
        segs[l] = (np.vstack([x[:-1] for x in m]), np.vstack([x[1:] for x in m]))

    out = {}
    for l, pids in per_line.items():
        for p in pids:
            m = _to_m(paths[p]["xy"])
            near = {k: _dist_to_segments(m, *segs[k]) < near_m for k in lines if k != l}
            # 도로 방향의 수직 벡터. 진행 방향과 상관없이 항상 같은 쪽을 가리키게 맞춘다
            tang = np.gradient(m, axis=0)
            tang /= np.maximum(np.linalg.norm(tang, axis=1, keepdims=True), 1e-9)
            nrm = np.c_[-tang[:, 1], tang[:, 0]]
            flip = (nrm[:, 0] < 0) | ((np.abs(nrm[:, 0]) < 1e-6) & (nrm[:, 1] < 0))
            nrm[flip] *= -1
            off = np.zeros(len(m))
            for i in range(len(m)):
                here = sorted([l] + [k for k in near if near[k][i]], key=order.get)
                off[i] = (here.index(l) - (len(here) - 1) / 2) * spacing_m
            off = np.convolve(np.pad(off, 2, mode="edge"), np.ones(5) / 5, mode="valid")  # 차선 바뀔 때 부드럽게
            out[(l, p)] = _to_ll(m + nrm * off[:, None])
    return out
