"""자율주행 DRT 엔진: 도로 경로 찾기, 환승 거점 고르기(입암 vs 기계), 차량 일정·위치 계산

화면(app.py)과 분리돼 있어서, 규칙(30분 기준, 속도, 대수)을 바꾸려면 이 파일 위쪽 설정값만 고치면 된다.
"""
import heapq
import json
import math
from pathlib import Path

import numpy as np

DATA = Path(__file__).parent / "data"

# ---------------------------------------------------------------- 설정값 (문서 Approach 3번과 같음)
SWITCH_TO_GIGYE_MIN = 30      # 기계로 가야 이만큼(분) 이상 빨라질 때만 기계까지 운행
TRANSFER_BUFFER_MIN = 5       # DRT에서 내려 버스 타기까지 여유
BOARDING_MIN = 1              # 타고 내리는 데 걸리는 시간
NIGHT = (22 * 60, 6 * 60)     # 심야(22:00~06:00)에는 1대만 운행
VEHICLES = [                  # 차량 3대. 모두 입암 차고지에서 대기
    dict(id="DRT-1", role="면 안", night=True),
    dict(id="DRT-2", role="면 안", night=False),
    dict(id="DRT-3", role="기계 연계", night=False),
]
# 700번 가정: 기계 출발 05:50~22:30, 30분 간격, 기계 → 포항 시내 40분
BUS700 = dict(first=5 * 60 + 50, last=22 * 60 + 30, every=30, ride=40)
# 770번은 기계 도착 30분 뒤 포항 시내 도착 (시간표 기준). 막차(기계 21:20 도착)는 기계에서 끝남
GIGYE_TO_CITY_770 = 30

# 도로 등급별 최고 속도(km/h): 국도 60, 본선 50, 마을길 30
ROAD_SPEED = {"국도": 60, "본선": 50, "마을길": 30}
ROAD_CLASS = {
    frozenset(["GG", "IA"]): "국도", frozenset(["GG", "GAM"]): "국도",
    frozenset(["IA", "SG"]): "본선", frozenset(["IA", "GS"]): "본선", frozenset(["IA", "HD"]): "본선",
    frozenset(["HD", "SG"]): "본선", frozenset(["IA", "GAM"]): "본선", frozenset(["GAM", "JD"]): "본선",
    frozenset(["JD", "IA"]): "본선", frozenset(["WP", "IA"]): "본선", frozenset(["GS", "SO"]): "본선",
    frozenset(["SO", "HO"]): "본선",
}  # 나머지는 마을길

# 출발지로 고를 수 있는 곳 → 도로 위 지점 ID
ORIGINS = {
    "감곡리": "GAM", "침곡리": "CG", "매현리": "MH", "지동리": "JD", "현내리": "HN", "두마리": "DM",
    "봉계리": "BG", "월평리": "WP", "합덕리": "HD", "석계리": "SG", "가사리": "GS", "상사리": "SS",
    "하사리": "HS", "방흥(정류장)": "BH", "골안(정류장)": "GA",
}
DESTS = {"포항 시내": "CITY", "기계환승센터": "GG", "입암 (면사무소·보건지소)": "IA"}
# 큰 구간 중간에 있는 지점: (구간 시작, 구간 끝)
ANCHOR = {"CG": ("IA", "GS"), "MH": ("IA", "GS"), "GA": ("IA", "WP"), "BH": ("IA", "WP"), "GR": ("IA", "WP")}


def hav(a, b):
    lon1, lat1, lon2, lat2 = map(math.radians, (a[0], a[1], b[0], b[1]))
    return 6371000 * math.hypot((lon2 - lon1) * math.cos((lat1 + lat2) / 2), lat2 - lat1)


# ---------------------------------------------------------------- 도로 그래프
class Road:
    def __init__(self, stops_df):
        raw = json.load(open(DATA / "legs.json", encoding="utf-8"))
        self.legs = {}
        for k, pts in raw.items():
            a, b = k.split("|")
            self.legs.setdefault((a, b), pts)
            self.legs.setdefault((b, a), pts[::-1])
        self.pos = {r.stop_id: (r.lon, r.lat) for r in stops_df.itertuples()}
        self.adj = {}
        for (a, b), pts in self.legs.items():
            self.adj.setdefault(a, []).append((b, self._len(pts)))

    @staticmethod
    def _len(pts):
        return sum(hav(p, q) for p, q in zip(pts, pts[1:]))

    def _dijkstra(self, a, b):
        dist, prev, pq = {a: 0}, {}, [(0, a)]
        while pq:
            d, u = heapq.heappop(pq)
            if u == b:
                break
            if d > dist.get(u, 1e18):
                continue
            for v, w in self.adj.get(u, []):
                if d + w < dist.get(v, 1e18):
                    dist[v], prev[v] = d + w, u
                    heapq.heappush(pq, (d + w, v))
        nodes = [b]
        while nodes[-1] != a:
            nodes.append(prev[nodes[-1]])
        return nodes[::-1]

    def _cut(self, a, b, x):
        """구간 a→b를 따라가다가 지점 x에 가장 가까운 곳까지의 좌표"""
        pts = self.legs[(a, b)]
        i = min(range(len(pts)), key=lambda k: hav(pts[k], self.pos[x]))
        return pts[: i + 1]

    def path(self, a, b):
        """a에서 b까지 도로 좌표와 구간별 (거리 m, 속도 km/h)"""
        if a == b:
            return [list(self.pos[a])], []
        if a in ANCHOR:  # 중간 지점에서 출발: 양쪽 끝 중 가까운 쪽으로 나가서 이어 간다
            s, e = ANCHOR[a]
            best = None
            leg = self.legs[(s, e)]
            i = min(range(len(leg)), key=lambda k: hav(leg[k], self.pos[a]))
            for end, head in ((s, leg[: i + 1][::-1]), (e, leg[i:])):  # a → s 쪽, a → e 쪽
                tail, segs = self.path(end, b)
                first = self._seg(head, s, e)
                cand = (head + tail[1:], [first] + segs)
                tot = sum(d for d, _ in cand[1])
                if best is None or tot < best[0]:
                    best = (tot, cand)
            return best[1]
        if b in ANCHOR:  # 중간 지점으로 도착 = 반대로 출발한 경로를 뒤집기
            pts, segs = self.path(b, a)
            return pts[::-1], segs[::-1]
        nodes = self._dijkstra(a, b)
        pts, segs = [], []
        for u, v in zip(nodes, nodes[1:]):
            leg = self.legs[(u, v)]
            pts += leg if not pts else leg[1:]
            segs.append(self._seg(leg, u, v))
        return pts, segs

    def _seg(self, pts, u, v):
        cls = ROAD_CLASS.get(frozenset([u, v]), "마을길")
        return (self._len(pts), ROAD_SPEED[cls])

    def minutes(self, segs):
        return sum(d / 1000 / v * 60 for d, v in segs)


# ---------------------------------------------------------------- 버스 시간표에서 환승 후보 뽑기
def bus_options(db, hub, dest):
    """환승 거점(hub)에서 목적지(dest)로 가는 버스 목록: [(출발분, 도착분, 이름, trip_id, 시작거리, 끝거리)]"""
    trips, info = db["trips"], db["info"]
    out = []
    if hub == "GG" and dest == "CITY":
        t = BUS700["first"]
        while t <= BUS700["last"]:
            out.append((t, t + BUS700["ride"], "700번 (가정)", None, None, None))
            t += BUS700["every"]
        return out
    if hub == "IA" and dest in ("CITY", "GG"):
        weekday = info[info.day_type == "평일"]
        for tid in weekday.trip_id:
            if not (tid.startswith("770") or tid.startswith("마을")):
                continue
            seq = trips[trips.trip_id == tid].sort_values("seq")
            rows = list(seq.itertuples())
            for i, r in enumerate(rows):
                if r.stop_id != "IA" or i == len(rows) - 1:
                    continue
                g = next((x for x in rows[i + 1:] if x.stop_id == "GG"), None)
                if g is None:
                    continue
                if dest == "GG":
                    out.append((r.dep_min, g.arr_min, info.set_index("trip_id").label[tid], tid, r.dist_m, g.dist_m))
                elif tid.startswith("770") and tid != "770-5":
                    out.append((r.dep_min, g.arr_min + GIGYE_TO_CITY_770, info.set_index("trip_id").label[tid],
                                tid, r.dist_m, g.dist_m))
    return sorted(out)


def _pick(opts, earliest_dep, T):
    """출발 가능한 버스 중: 희망 시각 T까지 도착하는 가장 늦은 편, 없으면 가장 빨리 도착하는 편"""
    ok = [o for o in opts if o[0] >= earliest_dep]
    if not ok:
        return None
    on_time = [o for o in ok if o[1] <= T]
    return max(on_time, key=lambda o: o[0]) if on_time else min(ok, key=lambda o: o[1])


def plan_trip(db, road, origin, dest, T, now):
    """호출 하나에 대한 경로 계획. 두 경로(입암 환승 / 기계 환승)를 모두 계산하고 30분 규칙으로 고른다."""
    depot = "IA"
    approach_pts, approach_segs = road.path(depot, origin)
    approach = road.minutes(approach_segs)
    ready = now + approach + BOARDING_MIN  # 지금 출발하면 손님을 태울 수 있는 가장 이른 시각

    cands = {}
    for hub in ("IA", "GG"):
        ride_pts, ride_segs = road.path(origin, hub)
        ride = road.minutes(ride_segs)
        if dest == hub:  # 환승 없이 DRT만으로 도착
            pickup = max(ready, T - ride)
            cands[hub] = dict(hub=hub, bus=None, pickup=pickup, drop=pickup + ride, arrive=pickup + ride,
                              ride=ride, ride_pts=ride_pts, ride_segs=ride_segs)
            continue
        if dest == "IA":  # 입암이 목적지인데 기계를 거칠 이유는 없음
            continue
        b = _pick(bus_options(db, hub, dest), ready + ride + TRANSFER_BUFFER_MIN, T)
        if b is None:
            continue
        pickup = b[0] - TRANSFER_BUFFER_MIN - ride
        cands[hub] = dict(hub=hub, bus=b, pickup=pickup, drop=pickup + ride, arrive=b[1], ride=ride,
                          ride_pts=ride_pts, ride_segs=ride_segs)

    if not cands:
        return None
    A, B = cands.get("IA"), cands.get("GG")
    if A and (A["arrive"] <= T or not B or A["arrive"] - B["arrive"] < SWITCH_TO_GIGYE_MIN):
        pick, why = A, ("입암 경로로 희망 시각에 도착해요." if A["arrive"] <= T else
                        "기계 경로가 30분 이상 빠르지 않아서 기본값인 입암 경로로 가요.")
    else:
        pick = B
        why = ("입암 경로로는 갈 수 없는 시간이라 기계 경로로 가요." if not A else
               f"기계 경로가 {A['arrive'] - B['arrive']:.0f}분 빨라서(30분 이상) 기계까지 가요.")
    plan = dict(pick, origin=origin, dest=dest, T=T, requested=now, approach=approach,
                approach_pts=approach_pts, leave_depot=pick["pickup"] - approach - BOARDING_MIN,
                why=why, compare={k: v["arrive"] for k, v in cands.items()})
    return plan


# ---------------------------------------------------------------- 차량
def active_fleet(t):
    night = t % 1440 >= NIGHT[0] or t % 1440 < NIGHT[1]
    return [v for v in VEHICLES if v["night"] or not night]


def choose_vehicle(plan, busy, gigye_busy):
    """빈 차를 고른다. 기계 연계는 동시에 1대까지만."""
    fleet = active_fleet(plan["leave_depot"])
    free = [v for v in fleet if v["id"] not in busy]
    if plan["hub"] == "GG":
        if gigye_busy:
            return None
        free.sort(key=lambda v: v["role"] != "기계 연계")  # 기계 연계 차를 먼저
    else:
        free.sort(key=lambda v: v["role"] == "기계 연계")  # 면 안 차를 먼저
    return free[0]["id"] if free else None


def schedule(plan, road):
    """배차가 확정된 차량의 시간표: [(시작분, 끝분, 상태, 좌표목록)]"""
    hub = plan["hub"]
    back_pts, back_segs = road.path(hub, "IA")
    back = road.minutes(back_segs)
    t0 = plan["leave_depot"]
    s = []
    s.append((plan["requested"], t0, "대기(출발 전)", [plan["approach_pts"][0]]))
    s.append((t0, t0 + plan["approach"], "손님에게 가는 중", plan["approach_pts"]))
    s.append((t0 + plan["approach"], plan["pickup"], "탑승 중", [plan["approach_pts"][-1]]))
    s.append((plan["pickup"], plan["drop"], "손님 태우고 운행 중", plan["ride_pts"]))
    s.append((plan["drop"], plan["drop"] + BOARDING_MIN, "하차 중", [plan["ride_pts"][-1]]))
    s.append((plan["drop"] + BOARDING_MIN, plan["drop"] + BOARDING_MIN + back, "차고지로 복귀 중", back_pts))
    return s


def at_time(pts, frac):
    """좌표 목록을 따라 frac(0~1)만큼 간 위치"""
    if len(pts) == 1:
        return pts[0]
    d = np.cumsum([0] + [hav(p, q) for p, q in zip(pts, pts[1:])])
    x = frac * d[-1]
    a = np.array(pts)
    return [float(np.interp(x, d, a[:, 0])), float(np.interp(x, d, a[:, 1]))]


def vehicle_state(sched, t):
    """시각 t에 차량의 (상태, 위치, 탑승 인원). 일정이 끝났으면 None"""
    for a, b, status, pts in sched:
        if a <= t < b or (a == b == t):
            frac = 0 if b == a else (t - a) / (b - a)
            pax = 1 if status in ("손님 태우고 운행 중", "하차 중") else 0
            return status, at_time(pts, frac), pax
    return None


def path_slice(path, d0, d1):
    """버스 경로에서 거리 d0~d1 구간 좌표"""
    cum, xy = path["cum"], path["xy"]
    ds = np.concatenate([[d0], cum[(cum > d0) & (cum < d1)], [d1]])
    return np.c_[np.interp(ds, cum, xy[:, 0]), np.interp(ds, cum, xy[:, 1])].tolist()
