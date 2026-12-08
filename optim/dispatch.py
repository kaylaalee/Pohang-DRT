"""3단계: 배차 알고리즘 (합승 + 삽입 휴리스틱).

호출 1건이 들어오면
  1) 이동 방법 후보를 만든다. 시내행이면 '입암 → 770번'과 '기계 → 700/770번' 둘 다,
     희망 시각 안에 도착하는 버스 중 늦은 편부터 2개씩.
  2) 운행 중인 차마다, 지금 경로의 모든 자리에 이 승객의 '타는 곳'과 '내리는 곳'을 끼워 넣어 본다.
  3) 조건을 어기는 경우는 버린다.
       - 1인당 우회 ≤ 15분 (차 안에 있는 시간 ≤ 바로 갈 때 + 15분)  ← 이미 탄 승객 포함
       - 희망 시각 안 도착 (시내행은 버스 출발 5분 전까지 거점 도착)
       - 정원 5명 이내
  4) 남은 것 중 '전체 승객 총 이동시간'이 가장 적게 늘어나는 배차안을 고른다.
     실제로는 "승객 시간 + LAMBDA × 차량 운행시간"이 가장 적게 늘어나는 안 (기본 LAMBDA = 1, exp_lambda.py 실험)
       총 이동시간 = 모든 승객의 '볼일과 집 사이에 길에서 보내는 시간'의 합
         가는 길: 희망 도착 시각(볼일 시작) - 집 앞 탑승   (DRT·환승 대기·버스·시내 대기 포함)
         오는 길: 집 앞 하차 - 볼일 끝난 시각            (시내 대기·버스·거점 대기·DRT 포함)
  5) 그 배차안을 관제센터에 올린다 (승인되면 확정).

시간은 모두 '자정부터 몇 분' (예: 13:40 = 820).
"""
import json
import math
from dataclasses import dataclass, field

import numpy as np
import pandas as pd

from common import OUT, DATA_NEW

_P = json.load(open(DATA_NEW / "ops_params.json", encoding="utf-8"))["vehicle"]
CAP = _P["capacity"]                     # 5명 (중형 승합)
BOARD = _P["boarding_min"]               # 정차마다 1분
TRANSFER = _P["transfer_buffer_min"]     # 버스 갈아타기 여유 5분
MAX_DETOUR = _P["max_detour_min"]        # 15분
import os
MAX_HUB_WAIT = int(os.environ.get("HUB_WAIT", 30))   # 버스에서 내려 거점에서 DRT 기다리는 최대 시간
LAMBDA = float(os.environ.get("LAMBDA", 1))        # 목적함수의 차량 운행시간 가중치 (1: 차 1분 = 승객 1분, 0이면 승객 시간만)
PICK_EARLY = int(os.environ.get("PICK_EARLY", 0))    # 시내행: 바로 갈 때보다 최대 몇 분 더 일찍 태울 수 있나 (우회 15분 외 추가, 거점에서 기다림)
BUS_CHOICES = 2                          # 시내행 버스 후보: 희망 시각 안 도착하는 편 중 늦은 쪽부터 몇 개
INF = 10 ** 9


def hm(m):
    m = int(round(m))
    return f"{m // 60:02d}:{m % 60:02d}"


class Network:
    """이동시간 표 + 버스 편 (2단계 결과)."""

    def __init__(self):
        self.T = pd.read_csv(OUT / "travel_time_min.csv", index_col=0, encoding="utf-8-sig")
        self.pts = pd.read_csv(OUT / "dispatch_points.csv", encoding="utf-8-sig").set_index("id")
        self.bus = pd.read_csv(OUT / "bus_links.csv", encoding="utf-8-sig", dtype={"line": str})
        self._t = self.T.to_dict()
        self._k = pd.read_csv(OUT / "travel_dist_km.csv", index_col=0, encoding="utf-8-sig").to_dict()

    def km(self, a, b):
        return 0.0 if a == b else self._k[b][a]

    def tt(self, a, b):
        return 0.0 if a == b else self._t[b][a]

    def name(self, pid):
        return {"CITY": "포항 시내"}.get(pid, self.pts.name.get(pid, pid))

    def out_buses(self, hub, arrive_by, n=BUS_CHOICES):
        b = self.bus[(self.bus.dir == "out") & (self.bus.hub == hub) & (self.bus.arr <= arrive_by)]
        return b.sort_values("dep", ascending=False).head(n).to_dict("records")

    def in_bus(self, hub, ready):
        b = self.bus[(self.bus.dir == "in") & (self.bus.hub == hub) & (self.bus.dep >= ready)]
        return None if b.empty else b.sort_values("arr").iloc[0].to_dict()


@dataclass
class Request:
    rid: str
    t_call: float
    kind: str      # "go": 마을 → 목적지 / "back": 목적지 → 마을
    home: str      # 가상 정류장 id (V01…)
    dest: str      # "CITY" | "IA" | "GG"
    time: float    # go: 이 시각까지 도착 희망 / back: 이 시각부터 출발 가능
    name: str = ""


@dataclass
class Leg:
    """승객 한 명의 이동 방법 하나 (DRT 구간 + 필요하면 버스)."""
    req: Request
    frm: str
    to: str
    E: float           # 탑승 가능 가장 이른 시각
    L: float           # 탑승 가장 늦은 시각
    L_drop: float      # 하차 가장 늦은 시각
    direct: float      # 바로 갈 때 차 안 시간
    hub: str = ""
    bus: dict = None   # 버스 편 (시내행·귀가)

    def label(self, net):
        if self.bus is None:
            return f"DRT 직행 → {net.name(self.to)}" if self.req.kind == "go" else f"{net.name(self.frm)} → DRT"
        line = self.bus["line"] + "번"
        if self.req.kind == "go":
            return f"{net.name(self.hub).split(' ')[0]} → {line} {hm(self.bus['dep'])}"
        return f"{line} → {net.name(self.hub).split(' ')[0]} {hm(self.bus['arr'])}"


@dataclass
class Stop:
    leg: Leg
    kind: str          # "P" 탑승 / "D" 하차

    @property
    def point(self):
        return self.leg.frm if self.kind == "P" else self.leg.to

    @property
    def E(self):
        return self.leg.E if self.kind == "P" else -INF

    @property
    def L(self):
        return self.leg.L if self.kind == "P" else self.leg.L_drop


@dataclass
class Vehicle:
    vid: str
    loc: str
    t: float                                  # loc에서 움직일 수 있는 시각
    route: list = field(default_factory=list)  # 앞으로 들를 Stop 목록
    times: list = field(default_factory=list)  # 각 Stop 도착(서비스 시작) 시각
    onboard: dict = field(default_factory=dict)  # rid -> (탑승 시각, Leg)
    locked: int = 0                           # 이미 출발해서 바꿀 수 없는 앞쪽 정차 수
    log: list = field(default_factory=list)   # 끝난 정차 기록
    km: float = 0.0                           # 달린 거리
    busy: float = 0.0                         # 운행(이동+승하차) 시간
    occ_km: float = 0.0                       # 승객 수 × km (평균 탑승 인원 계산용)


def make_legs(net, r: Request, now, n_bus=BUS_CHOICES):
    """호출 → 이동 방법 후보들."""
    legs = []
    if r.kind == "go":
        if r.dest == "CITY":
            for hub in ("IA", "GG"):
                for b in net.out_buses(hub, r.time, n_bus):
                    d = net.tt(r.home, hub)
                    Ld = b["dep"] - TRANSFER
                    legs.append(Leg(r, r.home, hub, max(now, Ld - d - MAX_DETOUR - PICK_EARLY), Ld - d, Ld, d, hub, b))
        else:
            d = net.tt(r.home, r.dest)
            legs.append(Leg(r, r.home, r.dest, max(now, r.time - d - MAX_DETOUR - PICK_EARLY), r.time - d, r.time, d, r.dest))
    else:
        if r.dest == "CITY":
            for hub in ("IA", "GG"):
                b = net.in_bus(hub, r.time)
                if b:
                    d = net.tt(hub, r.home)
                    legs.append(Leg(r, hub, r.home, b["arr"], b["arr"] + MAX_HUB_WAIT, INF, d, hub, b))
        else:
            d = net.tt(r.dest, r.home)
            legs.append(Leg(r, r.dest, r.home, r.time, r.time + MAX_HUB_WAIT, INF, d, r.dest))
    return [l for l in legs if l.L >= now]


def pax_cost(leg, t_pick, t_drop):
    """승객 1명의 총 이동시간 (분): 볼일과 집 사이에 길에서 보내는 시간."""
    r = leg.req
    if r.kind == "go":
        return r.time - t_pick
    return t_drop - r.time


def schedule(net, v: Vehicle, route):
    """경로 → (각 정차 시각, 총 이동시간) 또는 None(조건 위반).

    먼저 가능한 한 빨리(ASAP) 돌려 보고, 시내행 승객은 가능한 한 늦게 태우도록(ALAP) 뒤로 민다.
    집에서 덜 기다리고 거점에서도 덜 기다리게 하려는 것. 귀가 승객은 늦추지 않는다.
    """
    t, loc, load = v.t, v.loc, len(v.onboard)
    B = []
    for s in route:
        t += net.tt(loc, s.point)
        b = max(t, s.E)
        if b > s.L + 1e-6:
            return None
        load += 1 if s.kind == "P" else -1
        if load > CAP:
            return None
        B.append(b)
        t, loc = b + BOARD, s.point
    # 뒤로 밀기 (ALAP)
    Lp = [s.L if s.leg.req.kind == "go" else B[i] for i, s in enumerate(route)]
    LB = B[:]
    for i in range(len(route) - 1, -1, -1):
        nxt = INF if i == len(route) - 1 else LB[i + 1] - BOARD - net.tt(route[i].point, route[i + 1].point)
        LB[i] = max(B[i], min(Lp[i], nxt))
    if v.locked:  # 이미 출발한 정차는 시각을 못 바꾼다
        LB[:v.locked] = B[:v.locked]
        for i in range(v.locked, len(route)):
            LB[i] = max(LB[i], LB[i - 1] + BOARD + net.tt(route[i - 1].point, route[i].point))
    for cand in (LB, B):
        cost = _check(v, route, cand)
        if cost is not None:
            return cand, cost
    return None


def _check(v, route, times):
    pick = {rid: tp for rid, (tp, _) in v.onboard.items()}
    legs = {rid: leg for rid, (_, leg) in v.onboard.items()}
    cost = 0.0
    for s, t in zip(route, times):
        rid = s.leg.req.rid
        if s.kind == "P":
            pick[rid] = t
            legs[rid] = s.leg
        else:
            if t > s.leg.L_drop + 1e-6:
                return None
            if t - pick[rid] > s.leg.direct + MAX_DETOUR + 1e-6:
                return None
            cost += pax_cost(s.leg, pick[rid], t)
    return cost


def route_drive(net, v, route):
    """차가 이 경로를 도는 데 쓰는 운행 시간 (이동 + 승하차, 기다림 제외)."""
    t, loc = 0.0, v.loc
    for s in route:
        t += net.tt(loc, s.point) + BOARD
        loc = s.point
    return t


def route_cost(net, v):
    if not v.route:
        return 0.0
    r = schedule(net, v, v.route)
    return r[1] if r else INF


@dataclass
class Plan:
    """배차안 (관제센터에 올라가는 것)."""
    req: Request
    vehicle: Vehicle
    leg: Leg
    route: list
    times: list
    delta: float        # 전체 승객 총 이동시간 증가분
    own: float          # 이 승객 이동시간
    pick: float
    drop: float
    score: float = 0.0  # 고르는 기준 = delta + LAMBDA × 차량 운행시간 증가분
    veh: float = 0.0    # 차량 운행시간 증가분 (분)

    @property
    def others(self):
        return self.delta - self.own


def propose(net, req: Request, vehicles, now, n_bus=BUS_CHOICES):
    """모든 차 × 모든 이동 방법 × 모든 삽입 위치를 평가 → 배차안 목록 (좋은 순)."""
    plans = []
    for v in vehicles:
        base = route_cost(net, v)
        base_drive = route_drive(net, v, v.route)
        n = len(v.route)
        for leg in make_legs(net, req, now, n_bus):
            P, D = Stop(leg, "P"), Stop(leg, "D")
            for i in range(v.locked, n + 1):
                for j in range(i, n + 1):
                    route = v.route[:i] + [P] + v.route[i:j] + [D] + v.route[j:]
                    res = schedule(net, v, route)
                    if res is None:
                        continue
                    times, cost = res
                    tp, td = times[i], times[j + 1]
                    own = pax_cost(leg, tp, td)
                    veh = route_drive(net, v, route) - base_drive
                    score = (cost - base) + LAMBDA * veh
                    plans.append(Plan(req, v, leg, route, times, cost - base, own, tp, td, score, veh))
    plans.sort(key=lambda p: (p.score, p.drop))
    return plans


def best_per_option(plans):
    """차 × 거점별 가장 좋은 안만 (관제 화면·슬라이드 표용)."""
    seen, out = set(), []
    for p in plans:
        k = (p.vehicle.vid, p.leg.hub, p.leg.bus["trip"] if p.leg.bus else "")
        if k not in seen:
            seen.add(k)
            out.append(p)
    return out


def commit(plan: Plan):
    v = plan.vehicle
    v.route, v.times = plan.route, plan.times


def advance(net, v: Vehicle, now):
    """now까지 차를 움직인다: 지난 정차는 처리하고, 이미 다음 정차로 출발했으면 그 정차는 잠근다."""
    while v.route and v.times[0] <= now:
        s, t = v.route.pop(0), v.times.pop(0)
        d = net.km(v.loc, s.point)
        v.km += d
        v.occ_km += d * len(v.onboard)
        v.busy += net.tt(v.loc, s.point) + BOARD
        rid = s.leg.req.rid
        if s.kind == "P":
            v.onboard[rid] = (t, s.leg)
        else:
            tp, _ = v.onboard.pop(rid)
            v.log.append(dict(rid=rid, vid=v.vid, leg=s.leg, pick=tp, drop=t, cost=pax_cost(s.leg, tp, t)))
        v.loc, v.t = s.point, t + BOARD
        v.locked = max(0, v.locked - 1)
    if v.route:
        depart = v.times[0] - net.tt(v.loc, v.route[0].point)
        v.locked = 1 if now >= depart else 0
        v.t = max(v.t, min(now, depart)) if not v.locked else v.t
    else:
        v.t, v.locked = max(v.t, now), 0


# ---------------------------------------------------------------- 슬라이드용 예시
def _stop_of(net, village):
    s = net.pts[(net.pts.kind == "stop") & (net.pts.village == village)]
    return s.index[0]


def demo():
    """11:00에 차 3대가 입암에 있고 예약 4건이 배차된 상태 → 11:30 김순자 할머니(석계) 호출."""
    net = Network()
    now = 11 * 60
    fleet = [Vehicle(f"DRT-{k}", "IA", now) for k in (1, 2, 3)]
    pre = [
        Request("R1", now, "go", _stop_of(net, "가사리"), "CITY", 13 * 60 + 30, "가사 주민"),
        Request("R2", now, "back", _stop_of(net, "하사리"), "CITY", 11 * 60 + 20, "하사 주민 (귀가)"),
        Request("R3", now, "go", _stop_of(net, "합덕리"), "CITY", 14 * 60, "합덕 주민"),
        Request("R4", now, "go", _stop_of(net, "매현리"), "CITY", 13 * 60 + 45, "매현 주민"),
    ]
    for r in pre:
        ps = propose(net, r, fleet, now)
        commit(ps[0])
    now = 11 * 60 + 30
    for v in fleet:
        advance(net, v, now)
    kim = Request("K", now, "go", _stop_of(net, "석계리"), "CITY", 13 * 60 + 50, "김순자 (석계, 14:00 진료)")
    plans = propose(net, kim, fleet, now)
    opts = best_per_option(plans)

    rows = []
    for k, p in enumerate(opts):
        rows.append({"순위": k + 1, "차량": p.vehicle.vid, "경로": p.leg.label(net),
                     "탑승": hm(p.pick), "시내 도착": hm(p.leg.bus["arr"]),
                     "김순자 이동시간(분)": round(p.own), "다른 승객 증가(분)": round(p.others),
                     "승객 총 이동시간 증가(분)": round(p.delta), "차량 운행시간 증가(분)": round(p.veh),
                     f"점수(승객+{LAMBDA:g}×차량)": round(p.score), "선택": "✔" if k == 0 else ""})
    for v in fleet:
        if all(p.vehicle is not v for p in opts):
            rows.append({"순위": "-", "차량": v.vid, "경로": "조건 위반 (제시간에 못 태움)", "탑승": "", "시내 도착": "",
                         "김순자 이동시간(분)": "", "다른 승객 증가(분)": "", "승객 총 이동시간 증가(분)": "",
                         "차량 운행시간 증가(분)": "", f"점수(승객+{LAMBDA:g}×차량)": "", "선택": ""})
    tab = pd.DataFrame(rows)
    tab.to_csv(OUT / "dispatch_example.csv", index=False, encoding="utf-8-sig")

    best = opts[0]
    print("=== 예약 4건 배차 후 11:30 상태 ===")
    for v in fleet:
        print(f"{v.vid}: " + " → ".join(f"{hm(t)} {net.name(s.point)}({s.kind}{s.leg.req.rid})" for s, t in zip(v.route, v.times)))
    print("\n=== 김순자 호출 배차 후보 (차 × 경로별 최선) ===")
    print(tab.to_string(index=False))
    print(f"\n배차안 → 관제센터: {best.vehicle.vid}, {best.leg.label(net)}, 탑승 {hm(best.pick)}, "
          f"시내 {hm(best.leg.bus['arr'])} 도착, 우회 {best.drop - best.pick - best.leg.direct:.0f}분")
    plot_demo(net, fleet, best)
    return fleet, best, tab


def plot_demo(net, fleet, best):
    """선택된 배차안 지도: 고른 차 경로는 진하게, 정차마다 시각, 다른 차는 옅게."""
    import matplotlib.pyplot as plt
    from common import FIG, set_korean_font
    set_korean_font()
    NAVY, ORANGE, GRAY = "#17242B", "#E8743B", "#B8BEC2"
    paths = json.load(open(OUT / "drive_paths.json"))
    pts = net.pts

    def draw(seq, **kw):
        for a, b in zip(seq[:-1], seq[1:]):
            if a != b:
                c = np.array(paths[f"{a}|{b}"])
                ax.plot(c[:, 0], c[:, 1], **kw)

    fig, ax = plt.subplots(figsize=(10, 9.5), dpi=200)
    ax.scatter(pts.lon, pts.lat, s=16, color="#D5D9DC", zorder=1)
    for v in fleet:
        if v is not best.vehicle:
            draw([v.loc] + [s.point for s in v.route], color=GRAY, lw=1.6, ls="--", zorder=2)
    draw([best.vehicle.loc] + [s.point for s in best.route], color=NAVY, lw=3.2, zorder=3)
    for h in ("IA", "GG"):
        ax.scatter([pts.lon[h]], [pts.lat[h]], marker="D", s=130, color="white", edgecolor=NAVY, lw=2, zorder=4)
    # 고른 차 정차 표시 (같은 곳 연속 정차는 한 줄로)
    groups = []
    for st, t in zip(best.route, best.times):
        if groups and groups[-1]["pt"] == st.point and groups[-1]["kind"] == st.kind:
            groups[-1]["who"].append(st.leg.req)
            groups[-1]["t1"] = t
        else:
            groups.append(dict(pt=st.point, kind=st.kind, who=[st.leg.req], t0=t, t1=t))
    for g in groups:
        kim = any(r.rid == best.req.rid for r in g["who"])
        names = "·".join("김순자" if r.rid == best.req.rid else r.name.split(" ")[0] for r in g["who"])
        tt = hm(g["t0"]) if g["t0"] == g["t1"] else f"{hm(g['t0'])}~{hm(g['t1'])[3:]}"
        col = ORANGE if kim else NAVY
        ax.scatter([pts.lon[g["pt"]]], [pts.lat[g["pt"]]], s=240 if kim else 110, color=col,
                   edgecolor="white", lw=1.8, zorder=5)
        ax.annotate(f"{tt} {names} {'승차' if g['kind'] == 'P' else '하차'}", (pts.lon[g["pt"]], pts.lat[g["pt"]]),
                    xytext=(-14, 12) if g["pt"] == "GG" else (12, 4), ha="right" if g["pt"] == "GG" else "left",
                    textcoords="offset points", fontsize=13, color=col, weight="bold", zorder=6)
    # 거점 이름 (정차 라벨과 안 겹치게)
    ax.annotate("입암", (pts.lon["IA"], pts.lat["IA"]), xytext=(-40, -6), textcoords="offset points", fontsize=13)
    gg_txt = f"기계환승센터\n→ 700번 {hm(best.leg.bus['dep'])} → 시내 {hm(best.leg.bus['arr'])}"
    ax.annotate(gg_txt, (pts.lon["GG"], pts.lat["GG"]), xytext=(-14, -48), ha="right", textcoords="offset points",
                fontsize=13, color=NAVY)
    ax.plot([], [], color=NAVY, lw=3.2, label=f"{best.vehicle.vid} 배차안 (김순자 합승)")
    ax.plot([], [], color=GRAY, lw=1.6, ls="--", label="다른 차량 운행 계획")
    ax.legend(loc="upper left", fontsize=13, frameon=False)
    ax.set_aspect(1 / math.cos(math.radians(36.17)))
    ax.set_xticks([]); ax.set_yticks([])
    for sp in ax.spines.values():
        sp.set_visible(False)
    fig.tight_layout()
    fig.savefig(FIG / "dispatch_example.png")
    plt.close(fig)
    print("그림: results/figures/dispatch_example.png")


if __name__ == "__main__":
    demo()
