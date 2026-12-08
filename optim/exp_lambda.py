"""실험: 배차 목적함수에 차량 운행시간 가중치 λ를 넣으면?

  고르는 기준 = 승객 총 이동시간 증가 + λ × 차량 운행시간 증가
  λ = 0  : 지금 (승객 시간만)
  λ = 1  : 차 1분 = 승객 1분
  λ 클수록: 차를 아끼려고 합승을 더 많이 시킴

base 수요 · 차량 3대/5대 · 10일 평균
결과: results/tables/exp_lambda.csv, results/figures/exp_lambda.png
"""
import numpy as np
import pandas as pd

import dispatch as D
import simulate as S
from common import OUT, FIG

LAMBDAS = [0, 0.5, 1, 2, 4]
FLEETS = [3, 5]


def main():
    net = D.Network()
    trip, conns, db = S.bus_conns()
    dem = pd.read_csv(OUT / "demand_assign.csv", encoding="utf-8-sig", dtype={"node": str})
    bsd = S.nearest_bus_stop(conns, db)
    bs = {r.node: (r.bus_stop, r.bus_walk_m) for r in bsd.itertuples()}
    days = []
    for day in range(S.DAYS):
        rng = np.random.default_rng(1000 + day)        # simulate.py base와 같은 날들
        outs = S.make_outings(rng, "base", dem, bs)
        bus = {o["oid"]: S.bus_trip(trip, conns, o) for o in outs}
        days.append((outs, bus))
    rows = []
    for lam in LAMBDAS:
        D.LAMBDA = lam
        for nv in FLEETS:
            for day, (outs, bus) in enumerate(days):
                drt, stats = S.drt_day(net, outs, nv, bus)
                df = S.summarize(outs, bus, drt)
                m = S.day_metrics(df, stats, nv)
                m["pax_km_per_veh_km"] = stats["occ"]
                m["veh_km_per_leg"] = stats["km"] / max(m["drt_legs"], 1)
                rows.append(dict(lam=lam, fleet=nv, day=day, **m))
            r = pd.DataFrame(rows)
            r = r[(r.lam == lam) & (r.fleet == nv)].mean(numeric_only=True)
            print(f"λ={lam:<3} {nv}대: 외출 {S.fmt(r.sys_out_min)} · 성공 {r.sys_success:.0%} · DRT {r.drt_legs:.0f}회 "
                  f"· 평균 탑승 {r.avg_occ:.2f}명 · 대당 {r.veh_km:.0f}km · 1회당 {r.veh_km_per_leg:.1f}km "
                  f"· 1회 비용 {r.cost_per_trip_av:,.0f}원")
    D.LAMBDA = 0
    res = pd.DataFrame(rows).groupby(["lam", "fleet"]).mean(numeric_only=True).drop(columns="day").reset_index()
    res.round(4).to_csv(OUT / "exp_lambda.csv", index=False, encoding="utf-8-sig")
    plot(res)


def plot(res):
    import matplotlib.pyplot as plt
    from common import set_korean_font
    set_korean_font()
    NAVY, ORANGE = "#17242B", "#E8743B"
    fig, axes = plt.subplots(1, 3, figsize=(16, 4.8), dpi=200)
    for nv, ls in zip(FLEETS, ["-", "--"]):
        r = res[res.fleet == nv]
        axes[0].plot(r.lam, r.avg_occ, ls, marker="o", color=NAVY, lw=2.2, label=f"{nv}대")
        axes[1].plot(r.lam, r.veh_km_per_leg, ls, marker="o", color=NAVY, lw=2.2, label=f"{nv}대")
        axes[2].plot(r.lam, r.sys_out_min / 60, ls, marker="o", color=ORANGE, lw=2.2, label=f"{nv}대")
    axes[0].set_title("평균 탑승 인원 (명, 빈차 포함)", fontsize=14)
    axes[1].set_title("DRT 1회당 차량 운행거리 (km)", fontsize=14)
    axes[2].set_title("주민 평균 외출 시간 (시간)", fontsize=14)
    for a in axes:
        a.set_xlabel("λ (차량 운행시간 가중치)", fontsize=12)
        a.set_xticks(sorted(res.lam.unique()))
        a.legend(frameon=False, fontsize=11)
        a.spines[["top", "right"]].set_visible(False)
    fig.tight_layout()
    fig.savefig(FIG / "exp_lambda.png")
    plt.close(fig)
    print("그림: results/figures/exp_lambda.png")


if __name__ == "__main__":
    main()
