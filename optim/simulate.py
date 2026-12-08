"""4단계: 하루 시뮬레이션 — 지금 버스만 vs 자율주행 DRT (차량 1~5대).

하루 흐름 (평일, 06~23시)
  1) 수요 만들기: 외출 N건 (low 82 / base 109 / high 140 왕복, 포아송)
       - 누가: 수요 지점(고령 인구 비례) → 가까운 가상 정류장, 걷는 거리
       - 어디로: 시내 45% · 입암 42% · 기계 13%
       - 몇 시까지: 볼일 시작 시각 (10~11시가 가장 많음)
       - 얼마나: 볼일 30/60/90/120분
  2) 같은 사람들을 두 방식으로 보낸다
       지금 버스만: 가장 가까운 버스정류장까지 걷고, 볼일 시각에 맞는 가장 늦은 버스 → 끝나고 가장 빠른 버스
       DRT:        호출 → dispatch.py 배차 (관제 승인은 즉시로 가정) → 차가 실제로 움직이며 다음 호출을 받음
         - 가는 길 호출: 절반은 전날 예약(06시에 접수), 절반은 볼일 1~2시간 전 호출
         - 오는 길 호출: 볼일 끝나는 시각에 호출. 안 되면 30분씩 늦춰 3번 더 시도
         - 빈 차는 입암으로 돌아가 대기
  3) 지표: 외출 시간, 가는·오는 길 시간, 목적지 대기, 못 감·못 돌아옴 비율, 차량 운행거리·탑승 인원, 1인당 비용
     차량: 중형 승합 자율주행 개조, 정원 5명 (ops_params.json vehicle). 비용 = 운영비 2억/년 + 개조 차값 4억 ÷ 8년

결과
  results/tables/sim_summary.csv     시나리오 × 차량 대수별 평균 (하루 10번 돌린 평균)
  results/tables/sim_trips_base.csv  base 수요 · 추천 대수 · 1일차 외출별 상세 (관제 화면용)
  results/figures/sim_fleet.png      차량 대수별 성과
  results/figures/sim_compare.png    지금 버스 vs DRT (base · 추천 대수)
"""
import heapq
import json
import sys

import networkx as nx
import numpy as np
import pandas as pd

import dispatch as D
from common import ROOT, DATA, DATA_NEW, OUT, FIG, WALK_MPS, load_roads, node_table, nearest_node

import os
DAYS = int(os.environ.get("SIM_DAYS", 10))
FLEETS = [int(x) for x in os.environ.get("SIM_FLEETS", "1,2,3,4,5").split(",")]
SCEN = os.environ.get("SIM_SCEN", "low,base,high").split(",")
WALK_MPM = WALK_MPS * 60                      # 분당 48m
DAY_START, DAY_END = 6 * 60, 23 * 60
DEST = {"CITY": 0.45, "IA": 0.42, "GG": 0.13}
# 볼일 시작 시각 분포 (시 → 비중): 10~11시 최다, 주간 위주 (교통연구원 교통약자 통행특성 + 가정)
HOUR_W = {8: 0.08, 9: 0.14, 10: 0.20, 11: 0.17, 12: 0.08, 13: 0.10, 14: 0.10, 15: 0.07, 16: 0.04, 17: 0.02}
PREBOOK = 0.5                                 # 전날 예약 비율
RETRY_BACK = [30, 60, 90]                     # 귀가 호출 실패 시 늦춰서 다시
SERVICE_TARGET = 0.95                         # 추천 대수: 외출 성공률 95% 이상인 가장 적은 대수
MIN_GAIN = 20                                 # DRT가 버스보다 이만큼(분) 이상 빠를 때만 DRT 호출
REPOSITION = os.environ.get("SIM_REPOS", "1") == "1"                            # 빈 차는 입암으로 돌아가 대기

_dp = json.load(open(DATA_NEW / "demand_params.json", encoding="utf-8"))
_op = json.load(open(DATA_NEW / "ops_params.json", encoding="utf-8"))
STAY = (_dp["stay_minutes"]["options"], _dp["stay_minutes"]["weights"])
MEAN_OUT = {k: _dp["daily_outings_estimate"][k] for k in SCEN}


# ------------------------------------------------------------------ 버스 (지금)
def bus_conns():
    """발표용 시뮬레이터 시간표 + 700번 실제 시간표."""
    sys.path.insert(0, str(ROOT / "presentation"))
    import trip
    conns, names, db = trip.build_connections()
    conns = [c for c in conns if c["line"] != "700번"]
    bl = pd.read_csv(OUT / "bus_links.csv", encoding="utf-8-sig", dtype={"line": str})
    for r in bl[bl.line == "700"].itertuples():
        frm, to = ("GG", "CITY") if r.dir == "out" else ("CITY", "GG")
        conns.append(dict(trip=r.trip, line="700번", day="평일", frm=frm, dep=int(r.dep), to=to, arr=int(r.arr)))
    conns.sort(key=lambda c: (c["dep"], c["arr"]))
    return trip, conns, db


def nearest_bus_stop(conns, db):
    """수요 지점마다 걸어서 가장 가까운 기존 버스정류장 (도로 따라)."""
    f = OUT / "demand_busstop.csv"
    if f.exists():
        return pd.read_csv(f, encoding="utf-8-sig", dtype={"node": str})
    U = load_roads()
    nodes = node_table(U)
    used = {c["frm"] for c in conns} | {c["to"] for c in conns}
    st = db["stops_all"]
    st = st[st.index.isin(used) & ~st.index.isin(["CITY", "GG", "CH", "MA"])]
    dem = pd.read_csv(OUT / "demand_assign.csv", encoding="utf-8-sig", dtype={"node": str})
    best = {n: (np.inf, None) for n in dem.node}
    for sid, r in st.iterrows():
        n0, d0 = nearest_node(nodes, float(r.lon), float(r.lat))
        dist = nx.single_source_dijkstra_path_length(U, n0, cutoff=6000, weight="length")
        for n in best:
            if n in dist and dist[n] + d0 < best[n][0]:
                best[n] = (dist[n] + d0, sid)
    out = pd.DataFrame([(n, s, d) for n, (d, s) in best.items()], columns=["node", "bus_stop", "bus_walk_m"])
    out.to_csv(f, index=False, encoding="utf-8-sig")
    return out


def bus_trip(trip, conns, o):
    """지금 버스만으로 외출 1건. 실패하면 이유를 남긴다."""
    s, w = o["bus_stop"], o["bus_walk_m"] / WALK_MPM
    A, R, dest = o["A"], o["R"], o["dest"]
    if s == dest:
        go_arr, leave = A, A - w
    else:
        deps = sorted({c["dep"] for c in conns if c["frm"] == s and A - 420 <= c["dep"] <= A and c["day"] == "평일"},
                      reverse=True)
        leave = go_arr = None
        for d in deps:
            j = trip.journey(conns, s, d, dest)
            if j and j["arr"] <= A:
                leave, go_arr = j["legs"][0]["dep"] - w, j["arr"]
                break
        if leave is None:
            return dict(ok_go=False, ok_back=False)
    if s == dest:
        home, back_dep = R + w, R
    else:
        j = trip.journey(conns, dest, R, s)
        if not j or j["arr"] > 24 * 60:
            return dict(ok_go=True, ok_back=False, leave=leave, go_arr=go_arr)
        home, back_dep = j["arr"] + w, j["legs"][0]["dep"]
    return dict(ok_go=True, ok_back=True, leave=leave, go_arr=go_arr, back_dep=back_dep, home=home)


# ------------------------------------------------------------------ 수요
def make_outings(rng, scen, dem, bs):
    n = rng.poisson(MEAN_OUT[scen])
    w = dem.elderly.values / dem.elderly.sum()
    idx = rng.choice(len(dem), size=n, p=w)
    hours = np.array(list(HOUR_W))
    hw = np.array(list(HOUR_W.values())); hw = hw / hw.sum()
    out = []
    for k, i in enumerate(idx):
        r = dem.iloc[i]
        A = int(rng.choice(hours, p=hw) * 60 + rng.integers(0, 60))
        S = int(rng.choice(STAY[0], p=STAY[1]))
        dest = rng.choice(list(DEST), p=list(DEST.values()))
        call = DAY_START if rng.random() < PREBOOK else max(DAY_START, A - int(rng.integers(60, 121)))
        out.append(dict(oid=f"O{k:03d}", node=r.node, village=r.village, stop=r.stop_id, walk_m=r.walk_m,
                        bus_stop=bs[r.node][0], bus_walk_m=bs[r.node][1],
                        dest=dest, A=A, S=S, R=A + S, call=call))
    return out


# ------------------------------------------------------------------ DRT 하루
def drt_est(net, o):
    """DRT로 가면 대략 얼마나 걸리나 (다른 승객 없이 바로 갈 때). 가는 길: 볼일 시각 - 탑승, 오는 길: 하차 - 볼일 끝."""
    w = o["walk_m"] / WALK_MPM
    g = D.make_legs(net, D.Request("x", DAY_START, "go", o["stop"], o["dest"], o["A"]), DAY_START, 4)
    b = D.make_legs(net, D.Request("x", DAY_START, "back", o["stop"], o["dest"], o["R"]), DAY_START)
    go = min((o["A"] - l.L for l in g), default=None)
    back = min((l.E + l.direct - o["R"] for l in b), default=None)
    return (None if go is None else go + w), (None if back is None else back + w)


def drt_day(net, outings, n_veh, bus):
    """버스 + DRT 함께. 버스로 충분한 구간은 버스, DRT가 MIN_GAIN분 이상 빠르거나 버스가 없으면 DRT 호출.
    DRT가 못 받으면 버스로 (버스도 없으면 실패)."""
    fleet = [D.Vehicle(f"DRT-{k}", "IA", DAY_START) for k in range(1, n_veh + 1)]
    ev, seq = [], 0
    res = {o["oid"]: dict() for o in outings}
    for o in outings:
        b = bus[o["oid"]]
        eg, eb = drt_est(net, o)
        bus_go = (o["A"] - b["leave"]) if b.get("ok_go") else None
        bus_back = (b["home"] - o["R"]) if b.get("ok_back") else None
        want_go = eg is not None and (bus_go is None or bus_go > eg + MIN_GAIN)
        want_back = eb is not None and (bus_back is None or bus_back > eb + MIN_GAIN)
        res[o["oid"]].update(want_go=want_go, want_back=want_back)
        if want_go:
            heapq.heappush(ev, (o["call"], seq, "go", o, 0)); seq += 1
        elif b.get("ok_go") and want_back:
            heapq.heappush(ev, (o["R"], seq, "back", o, 0)); seq += 1

    def step(now):
        for v in fleet:
            D.advance(net, v, now)
            if REPOSITION and not v.route and v.loc != "IA" and v.t <= now:   # 빈 차는 입암으로
                v.km += net.km(v.loc, "IA"); v.busy += net.tt(v.loc, "IA")
                v.t = now + net.tt(v.loc, "IA"); v.loc = "IA"

    while ev:
        now, _, kind, o, tries = heapq.heappop(ev)
        step(now)
        r0 = res[o["oid"]]
        if kind == "go":
            r = D.Request(o["oid"] + "g", now, "go", o["stop"], o["dest"], o["A"])
            plans = D.propose(net, r, fleet, now) or D.propose(net, r, fleet, now, n_bus=4)
            if plans:
                D.commit(plans[0])
                r0.update(drt_go=True, vid=plans[0].vehicle.vid, go_leg=plans[0].leg.label(net))
            else:
                r0["drt_go_rejected"] = True
            if (plans or bus[o["oid"]].get("ok_go")) and r0["want_back"]:
                heapq.heappush(ev, (o["R"], seq, "back", o, 0)); seq += 1
        else:
            ready = o["R"] + (RETRY_BACK[tries - 1] if tries else 0)
            r = D.Request(o["oid"] + "b", now, "back", o["stop"], o["dest"], ready)
            plans = D.propose(net, r, fleet, now)
            if plans:
                D.commit(plans[0])
                r0.update(drt_back=True, back_leg=plans[0].leg.label(net), back_ready=ready)
            elif tries < len(RETRY_BACK) and not bus[o["oid"]].get("ok_back"):
                heapq.heappush(ev, (o["R"] + RETRY_BACK[tries], seq, "back", o, tries + 1)); seq += 1
            else:
                r0["drt_back_rejected"] = True
    step(24 * 60 + 600)
    for v in fleet:
        for e in v.log:
            oid, way = e["rid"][:-1], e["rid"][-1]
            leg = e["leg"]
            if way == "g":
                res[oid].update(pick=e["pick"], go_drop=e["drop"],
                                go_arr=leg.bus["arr"] if leg.bus else e["drop"],
                                go_hub_wait=(leg.bus["dep"] - e["drop"]) if leg.bus else 0)
            else:
                res[oid].update(back_pick=e["pick"], drop=e["drop"],
                                back_dep=leg.bus["dep"] if leg.bus else e["pick"])
    stats = dict(km=sum(v.km for v in fleet), busy=sum(v.busy for v in fleet),
                 occ=sum(v.occ_km for v in fleet) / max(sum(v.km for v in fleet), 1e-9))
    return res, stats


# ------------------------------------------------------------------ 지표
def summarize(outings, bus, drt):
    """외출별 결과. drt가 있으면 '버스 + DRT' 조합 결과(구간마다 실제로 탄 수단)."""
    rows = []
    for o in outings:
        w = o["walk_m"] / WALK_MPM
        b = bus[o["oid"]]
        row = dict(oid=o["oid"], village=o["village"], dest=o["dest"], A=o["A"], S=o["S"], R=o["R"])
        row.update({f"bus_{k}": v for k, v in b.items()})
        if b.get("ok_back"):
            row["bus_out_min"] = b["home"] - b["leave"]
            row["bus_wait_min"] = (o["A"] - b["go_arr"]) + (b["back_dep"] - o["R"])
        if drt is not None:
            d = drt[o["oid"]]
            # 가는 길
            if d.get("drt_go") and "pick" in d:
                leave, go_arr, gw, gm = d["pick"] - w, d["go_arr"], d.get("go_hub_wait", 0), "DRT"
            elif b.get("ok_go"):
                leave, go_arr, gw, gm = b["leave"], b["go_arr"], 0, "버스"
            else:
                rows.append(dict(row, sys_ok_go=False, sys_ok_back=False)); continue
            # 오는 길
            if d.get("drt_back") and "drop" in d:
                home, bdep, bm = d["drop"] + w, d["back_dep"], "DRT"
            elif b.get("ok_back"):
                home, bdep, bm = b["home"], b["back_dep"], "버스"
            else:
                rows.append(dict(row, sys_ok_go=True, sys_ok_back=False, go_mode=gm)); continue
            row.update(sys_ok_go=True, sys_ok_back=True, go_mode=gm, back_mode=bm, sys_leave=leave, sys_home=home,
                       sys_out_min=home - leave, sys_wait_min=(o["A"] - go_arr) + gw + (bdep - o["R"]),
                       drt_vid=d.get("vid"), drt_go=d.get("go_leg"), drt_back=d.get("back_leg"),
                       drt_go_rejected=d.get("drt_go_rejected", False), drt_back_rejected=d.get("drt_back_rejected", False))
        rows.append(row)
    return pd.DataFrame(rows)


def day_metrics(df, stats=None, n_veh=0):
    m = dict(outings=len(df))
    okg = df.bus_ok_go.astype(bool)
    okb = df.bus_ok_back.fillna(False).astype(bool)
    m["bus_success"] = okb.mean()
    m["bus_fail_go"] = 1 - okg.mean()
    m["bus_fail_back"] = (okg & ~okb).sum() / max(okg.sum(), 1)
    m["bus_out_min"] = df.bus_out_min.mean()
    m["bus_wait_min"] = df.bus_wait_min.mean()
    if stats is not None:
        sg = df.sys_ok_go.fillna(False).astype(bool)
        sb = df.sys_ok_back.fillna(False).astype(bool)
        m["sys_success"] = sb.mean()
        m["sys_fail_go"] = 1 - sg.mean()
        m["sys_fail_back"] = (sg & ~sb).sum() / max(sg.sum(), 1)
        m["sys_out_min"] = df.sys_out_min.mean()
        m["sys_wait_min"] = df.sys_wait_min.mean()
        both = sb & okb   # 두 방식 모두 성공한 외출끼리 비교
        m["both_bus_out_min"] = df.bus_out_min[both].mean()
        m["both_sys_out_min"] = df.sys_out_min[both].mean()
        legs = (df.go_mode == "DRT").sum() + (df.back_mode == "DRT").sum()
        m["drt_legs"] = legs
        m["drt_share_outings"] = ((df.go_mode == "DRT") | (df.back_mode == "DRT")).mean()
        m["drt_rejected"] = df.drt_go_rejected.fillna(False).sum() + df.drt_back_rejected.fillna(False).sum()
        m.update(veh_km=stats["km"] / n_veh, veh_busy_h=stats["busy"] / 60 / n_veh, avg_occ=stats["occ"])
        c, vh = _op["cost"], _op["vehicle"]
        yrs = vh.get("depreciation_years", 8)
        capex = c["av_retrofit_car_krw"] if vh.get("cost_basis") == "retrofit" else np.mean(c["av_shuttle_purchase_krw"])
        av_year = c["av_shuttle_opex_per_year_krw"] + capex / yrs                    # 운영비 + 차값 감가
        shuttle_year = c["av_shuttle_opex_per_year_krw"] + np.mean(c["av_shuttle_purchase_krw"]) / yrs
        m["cost_per_trip_av"] = n_veh * av_year / 365 / max(legs, 1)
        m["cost_per_trip_shuttle"] = n_veh * shuttle_year / 365 / max(legs, 1)
        m["cost_per_trip_manned"] = n_veh * c["drt_manned_daily_cost_krw"] / max(legs, 1)
    return m


def main():
    net = D.Network()
    trip, conns, db = bus_conns()
    dem = pd.read_csv(OUT / "demand_assign.csv", encoding="utf-8-sig", dtype={"node": str})
    bsd = nearest_bus_stop(conns, db)
    bs = {r.node: (r.bus_stop, r.bus_walk_m) for r in bsd.itertuples()}
    print(f"가장 가까운 버스정류장까지 평균 {np.average(bsd.set_index('node').loc[dem.node].bus_walk_m, weights=dem.elderly):.0f}m"
          f" vs 가상 정류장 {np.average(dem.walk_m, weights=dem.elderly):.0f}m")

    rows, detail = [], None
    for scen in SCEN:
        for day in range(DAYS):
            rng = np.random.default_rng(1000 * ["low", "base", "high"].index(scen) + day)
            outs = make_outings(rng, scen, dem, bs)
            bus = {o["oid"]: bus_trip(trip, conns, o) for o in outs}
            base_df = summarize(outs, bus, None)
            rows.append(dict(scen=scen, day=day, fleet=0, **day_metrics(base_df)))
            for nv in FLEETS:
                drt, stats = drt_day(net, outs, nv, bus)
                df = summarize(outs, bus, drt)
                rows.append(dict(scen=scen, day=day, fleet=nv, **day_metrics(df, stats, nv)))
                if scen == "base" and day == 0:
                    df["fleet"] = nv
                    detail = df if detail is None else pd.concat([detail, df])
        print(f"{scen} 완료")
    allm = pd.DataFrame(rows)
    summ = allm.groupby(["scen", "fleet"]).mean(numeric_only=True).drop(columns="day").reset_index()
    summ.round(4).to_csv(OUT / "sim_summary.csv", index=False, encoding="utf-8-sig")

    base = summ[summ.scen == "base"]
    ok = base[(base.fleet > 0) & (base.sys_success >= SERVICE_TARGET)]
    rec = int(ok.fleet.min()) if len(ok) else int(base.fleet.max())
    detail[detail.fleet == rec].round(1).to_csv(OUT / "sim_trips_base.csv", index=False, encoding="utf-8-sig")
    show(summ, rec)
    plot(summ, rec)
    return summ, rec


def fmt(m):
    if pd.isna(m):
        return "-"
    m = int(round(m))
    return f"{m // 60}시간 {m % 60:02d}분"


def show(summ, rec):
    for scen in SCEN:
        s = summ[summ.scen == scen].set_index("fleet")
        b = s.loc[0]
        print(f"\n=== 수요 {scen}: 하루 외출 약 {b.outings:.0f}건 ===")
        print(f"지금 버스: 외출 {fmt(b.bus_out_min)}, 길 위 대기 {fmt(b.bus_wait_min)}, 성공 {b.bus_success:.0%} "
              f"못 감 {b.bus_fail_go:.0%}, 갔는데 못 돌아옴 {b.bus_fail_back:.0%}")
        for nv in FLEETS:
            r = s.loc[nv]
            print(f"버스+DRT {nv}대: 외출 {fmt(r.sys_out_min)}, 대기 {fmt(r.sys_wait_min)}, 성공 {r.sys_success:.0%} "
                  f"(못 감 {r.sys_fail_go:.0%}, 못 돌아옴 {r.sys_fail_back:.0%}), "
                  f"DRT 이용 {r.drt_share_outings:.0%}·{r.drt_legs:.0f}회·거절 {r.drt_rejected:.0f}, "
                  f"대당 {r.veh_km:.0f}km·{r.veh_busy_h:.1f}h, 평균 탑승 {r.avg_occ:.1f}명, "
                  f"1회 비용 자율 {r.cost_per_trip_av:,.0f}원 / 유인 {r.cost_per_trip_manned:,.0f}원")
    print(f"\n추천 대수 (base, 성공률 {SERVICE_TARGET:.0%} 이상 최소): {rec}대")


def plot(summ, rec):
    import matplotlib.pyplot as plt
    from common import set_korean_font
    set_korean_font()
    NAVY, ORANGE, GRAY, BLUE = "#17242B", "#E8743B", "#9AA3A8", "#4C7DB8"
    fig, axes = plt.subplots(1, 3, figsize=(16, 5), dpi=200)
    for scen, ls in zip(SCEN, [":", "-", "--"]):
        s = summ[(summ.scen == scen) & (summ.fleet > 0)]
        b = summ[(summ.scen == scen) & (summ.fleet == 0)].iloc[0]
        axes[0].plot(s.fleet, s.sys_success * 100, ls, marker="o", color=NAVY, lw=2.2, label=f"버스+DRT · 수요 {scen}")
        axes[1].plot(s.fleet, s.sys_out_min / 60, ls, marker="o", color=NAVY, lw=2.2)
        axes[2].plot(s.fleet, s.cost_per_trip_av / 1000, ls, marker="o", color=NAVY, lw=2.2)
        if scen == "base":
            ok = b.bus_success * 100
            axes[0].axhline(ok, color=ORANGE, lw=2, label=f"지금 버스 ({ok:.0f}%)")
            axes[1].axhline(b.bus_out_min / 60, color=ORANGE, lw=2, label="지금 버스")
    axes[0].set_title("외출 성공률 (가고 당일 돌아옴, %)", fontsize=14)
    axes[1].set_title("평균 외출 시간 (시간)", fontsize=14)
    axes[2].set_title("1회 이용당 비용 (천 원, 자율주행 개조 승합)", fontsize=14)
    axes[0].set_ylim(60, 100)
    axes[0].legend(fontsize=11, frameon=False, loc="lower right")
    axes[1].legend(fontsize=11, frameon=False)
    for a in axes:
        a.set_xlabel("DRT 차량 대수", fontsize=12)
        a.set_xticks([1, 2, 3, 4, 5])
        a.axvline(rec, color=GRAY, ls="--", lw=1)
        a.spines[["top", "right"]].set_visible(False)
    fig.tight_layout()
    fig.savefig(FIG / "sim_fleet.png")
    plt.close(fig)

    s = summ[(summ.scen == "base")].set_index("fleet")
    b, r = s.loc[0], s.loc[rec]
    items = [("평균 외출 시간", b.bus_out_min / 60, r.sys_out_min / 60, "시간"),
             ("길 위 대기 시간", b.bus_wait_min / 60, r.sys_wait_min / 60, "시간"),
             ("당일 못 돌아오는 비율", b.bus_fail_back * 100, r.sys_fail_back * 100, "%"),
             ("아예 못 가는 비율", b.bus_fail_go * 100, r.sys_fail_go * 100, "%")]
    fig, axes = plt.subplots(1, 4, figsize=(16, 4.6), dpi=200)
    for a, (t, x, y, u) in zip(axes, items):
        a.bar([0, 1], [x, y], color=[GRAY, NAVY], width=0.6)
        for i, v in enumerate([x, y]):
            lab = fmt(v * 60) if u == "시간" else f"{v:.0f}%"
            a.text(i, v, lab, ha="center", va="bottom", fontsize=13, weight="bold")
        a.set_xticks([0, 1]); a.set_xticklabels(["지금 버스", f"버스+DRT {rec}대"], fontsize=12)
        a.set_title(t, fontsize=14); a.set_yticks([])
        a.spines[["top", "right", "left"]].set_visible(False)
        a.set_ylim(0, max(x, y, 1) * 1.25)
    fig.tight_layout()
    fig.savefig(FIG / "sim_compare.png")
    plt.close(fig)
    print("그림: results/figures/sim_fleet.png, results/figures/sim_compare.png")


if __name__ == "__main__":
    main()
