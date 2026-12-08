"""1단계: 가상 정류장 위치 최적화 (p-median).

문제: 정류장 N개를 어디에 두면 주민(고령자) 도보 거리 합이 가장 작을까?
  minimize   Σ_i Σ_j w_i · d_ij · x_ij
  s.t.       Σ_j x_ij = 1          (모든 수요 지점은 정류장 하나에 배정)
             x_ij ≤ y_j            (열린 정류장에만 배정)
             Σ_j y_j = N           (정류장 N개)
  w_i: 수요 지점 고령 인구, d_ij: 도로 따라 걷는 거리(m)

풀이: 그리디로 시작 → 교환(Teitz-Bart) 개선. 선택한 N은 MILP(scipy HiGHS)로 정확해와 비교.
비교 기준: 지금 있는 버스정류장(OSM) 위치를 그대로 쓸 때.

결과
  results/tables/pmedian_curve.csv   N별 평균 도보거리, 300m·500m 안 주민 비율
  results/tables/virtual_stops.csv   최종 선택 정류장 (N_FINAL개)
  results/tables/demand_assign.csv   수요 지점 → 배정 정류장, 도보거리
  results/figures/stops_curve.png, results/figures/stops_map.png
"""
import time

import networkx as nx
import numpy as np
import pandas as pd

from common import DATA, DATA_OSM, OUT, FIG, WALK_MPS, load_roads, node_table, nearest_node, xy

CUTOFF = 3000            # m, 이보다 먼 정류장은 걸어갈 수 없다고 본다
N_LIST = [10, 15, 20, 25, 30, 35, 40, 45, 50, 60, 70, 80]
N_FINAL = None           # None이면 아래 규칙으로 자동 선택
RULE_COVER300 = 0.80     # 고령자 80% 이상이 300m 안에 정류장 → 그중 가장 작은 N


def walk_matrix(U, demand_nodes, cand_nodes):
    idx = {n: i for i, n in enumerate(demand_nodes)}
    D = np.full((len(demand_nodes), len(cand_nodes)), np.inf, dtype=np.float32)
    for j, c in enumerate(cand_nodes):
        dist = nx.single_source_dijkstra_path_length(U, c, cutoff=CUTOFF, weight="length")
        for n, d in dist.items():
            i = idx.get(n)
            if i is not None:
                D[i, j] = d
    return D


def evaluate(D, w, open_idx):
    d = np.minimum(D[:, open_idx].min(1), CUTOFF)  # 3km 넘으면 3km로 계산
    W = w.sum()
    return dict(avg=float((w * d).sum() / W),
                cover300=float(w[d <= 300].sum() / W),
                cover500=float(w[d <= 500].sum() / W),
                p90=float(np.quantile(np.repeat(d, np.maximum(1, (w * 10).round().astype(int))), 0.9)))


def pmedian_heuristic(D, w, N):
    big = np.where(np.isinf(D), 1e6, D)
    cost = w[:, None] * big
    chosen = []
    cur = np.full(len(w), 1e6)
    for _ in range(N):  # 그리디
        gain = (w[:, None] * np.minimum(cur[:, None], big)).sum(0)
        gain[chosen] = np.inf
        j = int(gain.argmin())
        chosen.append(j)
        cur = np.minimum(cur, big[:, j])
    # 교환 개선
    def obj(S):
        return float((w * big[:, S].min(1)).sum())
    best = obj(chosen)
    improved = True
    while improved:
        improved = False
        for k in range(N):
            S = chosen.copy()
            others = np.delete(np.array(S), k)
            base = big[:, others].min(1)
            vals = (w[:, None] * np.minimum(base[:, None], big)).sum(0)
            vals[S] = np.inf
            j = int(vals.argmin())
            if vals[j] < best - 1e-6:
                chosen[k] = j
                best = float(vals[j])
                improved = True
    return chosen, best


def pmedian_exact(D, w, N, limit=300, maxd=2000):
    """정확해 확인용 MILP (scipy HiGHS). 2km 넘는 배정은 변수에서 뺀다."""
    from scipy.optimize import milp, LinearConstraint, Bounds
    from scipy.sparse import coo_matrix, vstack
    I, J = D.shape
    ii, jj = np.where(D <= maxd)
    P = len(ii)
    # 변수 순서: y_0..y_{J-1}, x_0..x_{P-1}
    c = np.concatenate([np.zeros(J), w[ii] * D[ii, jj]])
    A1 = coo_matrix((np.ones(P), (ii, J + np.arange(P))), shape=(I, J + P))          # Σ_j x_ij = 1
    A2 = coo_matrix((np.concatenate([np.ones(P), -np.ones(P)]),
                     (np.concatenate([np.arange(P)] * 2), np.concatenate([J + np.arange(P), jj]))),
                    shape=(P, J + P))                                                   # x_ij - y_j <= 0
    A3 = coo_matrix((np.ones(J), (np.zeros(J), np.arange(J))), shape=(1, J + P))      # Σ y = N
    cons = [LinearConstraint(A1.tocsr(), 1, 1), LinearConstraint(A2.tocsr(), -np.inf, 0),
            LinearConstraint(A3.tocsr(), N, N)]
    integ = np.concatenate([np.ones(J), np.zeros(P)])
    res = milp(c, constraints=cons, integrality=integ, bounds=Bounds(0, 1),
               options=dict(time_limit=limit, disp=False))
    if res.x is None:
        return None, np.inf, res.message
    S = [j for j in range(J) if res.x[j] > 0.5]
    return S, float(res.fun), "Optimal" if res.status == 0 else res.message


def existing_stops(nodes_all, area_nodes):
    """OSM 버스정류장 + 기존 stops.csv 중 모델 지역 안(수요 지점 근처) 것만, 도로 노드에 붙인다."""
    poi = pd.read_csv(DATA_OSM / "poi.csv", encoding="utf-8-sig")
    bs = poi[poi.kind.str.contains("bus_stop")][["lon", "lat", "name"]]
    st = pd.read_csv(DATA / "stops.csv", encoding="utf-8-sig")
    st = st[st.stop_id.isin(["IA", "SG", "GS", "GAM", "JD", "DM", "BG", "WP", "HN", "HS", "SS", "HD",
                             "GA", "BH", "CG", "MH"])][["lon", "lat", "name"]]
    allst = pd.concat([bs, st])
    area = nodes_all[nodes_all.node.isin(area_nodes)]
    out = []
    for r in allst.itertuples():
        n, d = nearest_node(area, r.lon, r.lat)
        if d <= 150:
            out.append(n)
    return sorted(set(out))


def main():
    t0 = time.time()
    U = load_roads()
    nodes = node_table(U)
    dem = pd.read_csv(OUT / "demand_points.csv", encoding="utf-8-sig", dtype={"node": str})
    dem = dem.groupby("node", as_index=False).agg(
        lon=("lon", "first"), lat=("lat", "first"), village=("village", "first"),
        pop=("pop", "sum"), elderly=("elderly", "sum"))
    w = dem.elderly.values
    dnodes = dem.node.tolist()
    cands = dnodes  # 후보 = 수요 지점이 있는 도로 위 모든 점 (50m 간격)
    print(f"수요 {len(dnodes)}점, 후보 {len(cands)}점 · 거리 계산 중…")
    D = walk_matrix(U, dnodes, cands)
    print(f"  거리행렬 완료 {time.time()-t0:.0f}s")

    # 현재 버스정류장 기준
    ex = existing_stops(nodes, set(cands))
    ex_idx = [cands.index(n) for n in ex]
    base = evaluate(D, w, ex_idx)
    print(f"현재 버스정류장 {len(ex)}개: 평균 {base['avg']:.0f}m, 300m 안 {base['cover300']:.0%}")

    rows, sols = [], {}
    for N in N_LIST:
        S, obj = pmedian_heuristic(D, w, N)
        sols[N] = S
        ev = evaluate(D, w, S)
        rows.append(dict(N=N, **ev))
        print(f"N={N:3d}: 평균 {ev['avg']:.0f}m, 300m 안 {ev['cover300']:.0%}, 500m 안 {ev['cover500']:.0%}")
    curve = pd.DataFrame(rows)
    curve["avg_walk_min"] = curve.avg / WALK_MPS / 60
    curve.loc[len(curve)] = dict(N=len(ex), **base, avg_walk_min=base["avg"] / WALK_MPS / 60)
    curve["kind"] = ["optimized"] * len(N_LIST) + ["current_bus_stops"]
    curve.round(4).to_csv(OUT / "pmedian_curve.csv", index=False, encoding="utf-8-sig")

    nf = N_FINAL or next((r["N"] for r in rows if r["cover300"] >= RULE_COVER300), N_LIST[-1])
    S = sols[nf]
    # 정확해 비교
    Se, obj_e, status = pmedian_exact(D, w, nf)
    obj_h = float((w * np.minimum(D[:, S].min(1), 1e6)).sum())
    print(f"N={nf} 정확해({status}) 목적값 {obj_e:.0f} vs 휴리스틱 {obj_h:.0f} → 차이 {(obj_h/obj_e-1):.2%}")
    if Se is not None and obj_e < obj_h - 1e-6:
        S = Se
        ev = evaluate(D, w, S)  # 곡선 표의 N_FINAL 값을 정확해 값으로 교체
        for k, v in ev.items():
            curve.loc[(curve.N == nf) & (curve.kind == "optimized"), k] = v
        curve["avg_walk_min"] = curve.avg / WALK_MPS / 60
        curve.round(4).to_csv(OUT / "pmedian_curve.csv", index=False, encoding="utf-8-sig")

    # 최종 정류장 표
    dsel = D[:, S]
    a = dsel.argmin(1)
    dem["stop_idx"] = a
    dem["walk_m"] = dsel[np.arange(len(dem)), a]
    vs = []
    for k, j in enumerate(S):
        n = cands[j]
        nd = U.nodes[n]
        m = dem[dem.stop_idx == k]
        vill = m.groupby("village").elderly.sum().idxmax() if len(m) else ""
        vs.append(dict(stop_id=f"V{k+1:02d}", node=n, lon=nd["lon"], lat=nd["lat"], village=vill,
                       pop=m["pop"].sum(), elderly=m.elderly.sum(),
                       avg_walk_m=(m.walk_m * m.elderly).sum() / max(m.elderly.sum(), 1e-9)))
    vs = pd.DataFrame(vs).sort_values(["village", "lat"]).reset_index(drop=True)
    # 마을 이름 + 번호로 id 다시 붙이기
    vs["stop_id"] = [f"V{i+1:02d}" for i in range(len(vs))]
    vs["name"] = vs.groupby("village").cumcount().add(1).astype(str).radd(vs.village.str.replace("리", "") + "-")
    vs.round(6).to_csv(OUT / "virtual_stops.csv", index=False, encoding="utf-8-sig")
    node2id = dict(zip(vs.node, vs.stop_id))
    dem["stop_id"] = [node2id[cands[S[k]]] for k in a]
    dem.drop(columns="stop_idx").round(6).to_csv(OUT / "demand_assign.csv", index=False, encoding="utf-8-sig")
    print(f"최종 N={nf}: results/tables/virtual_stops.csv · {time.time()-t0:.0f}s")
    plot(curve, nf, base, len(ex), dem, vs, nodes, U, ex)


def plot(curve, nf, base, nex, dem, vs, nodes, U, ex):
    import matplotlib.pyplot as plt
    from common import set_korean_font
    set_korean_font()
    NAVY, ORANGE, GRAY = "#17242B", "#E8743B", "#9AA3A8"

    opt = curve[curve.kind == "optimized"]
    fig, ax1 = plt.subplots(figsize=(9, 5.2), dpi=200)
    ax1.plot(opt.N, opt.avg, "-o", color=NAVY, lw=2.5, label="평균 도보거리 (m)")
    ax1.set_xlabel("가상 정류장 수 (개)", fontsize=13)
    ax1.set_ylabel("평균 도보거리 (m)", fontsize=13, color=NAVY)
    ax2 = ax1.twinx()
    ax2.plot(opt.N, opt.cover300 * 100, "-s", color=ORANGE, lw=2.5, label="300m 안 고령자 비율 (%)")
    ax2.set_ylabel("300m 안에 정류장이 있는 고령자 (%)", fontsize=13, color=ORANGE)
    ax2.set_ylim(0, 100)
    ax1.axvline(nf, color=GRAY, ls="--")
    ax1.annotate(f"선택 N={nf}", (nf, ax1.get_ylim()[1]), xytext=(6, -18), textcoords="offset points", fontsize=12)
    ax1.scatter([nex], [base["avg"]], color=GRAY, s=80, zorder=5)
    ax2.scatter([nex], [base["cover300"] * 100], color=GRAY, marker="s", s=70, zorder=5)
    ax1.annotate(f"현재 버스정류장 {nex}개\n평균 {base['avg']:.0f}m · 300m 안 {base['cover300']:.0%}", (nex, base["avg"]),
                 xytext=(8, 8), textcoords="offset points", fontsize=11, color="#555")
    for a in (ax1, ax2):
        a.spines["top"].set_visible(False)
    fig.tight_layout()
    fig.savefig(FIG / "stops_curve.png")
    plt.close(fig)

    fig, ax = plt.subplots(figsize=(9, 9), dpi=200)
    lon0, lon1 = dem.lon.min() - 0.01, dem.lon.max() + 0.01
    lat0, lat1 = dem.lat.min() - 0.01, dem.lat.max() + 0.01
    for u, v, d in U.edges(data=True):
        a, b = U.nodes[u], U.nodes[v]
        if lon0 < a["lon"] < lon1 and lat0 < a["lat"] < lat1:
            ax.plot([a["lon"], b["lon"]], [a["lat"], b["lat"]], color="#D5D8DA", lw=0.7, zorder=1)
    ax.scatter(dem.lon, dem.lat, s=4 + dem.elderly * 25, color="#5B7083", alpha=0.45, lw=0, zorder=2,
               label="고령 인구 (점 크기 = 인원)")
    exn = nodes[nodes.node.isin(ex)]
    ax.scatter(exn.lon, exn.lat, s=25, marker="s", facecolor="white", edgecolor=GRAY, zorder=3, label="현재 버스정류장")
    ax.scatter(vs.lon, vs.lat, s=110, color=ORANGE, edgecolor="white", lw=1.2, zorder=4, label=f"가상 정류장 {len(vs)}개")
    vil = pd.read_csv(DATA / "villages.csv", encoding="utf-8-sig")
    for r in vil.itertuples():
        if lon0 < r.lon < lon1 and lat0 < r.lat < lat1:
            ax.text(r.lon, r.lat + 0.003, r.name, fontsize=11, ha="center", color="#333", zorder=5)
    ax.set_xlim(lon0, lon1)
    ax.set_ylim(lat0, lat1)
    ax.set_aspect(1 / np.cos(np.radians(36.17)))
    ax.set_xticks([]); ax.set_yticks([])
    ax.legend(loc="lower left", fontsize=11, frameon=False)
    fig.tight_layout()
    fig.savefig(FIG / "stops_map.png")
    plt.close(fig)
    print("그림: results/figures/stops_curve.png, results/figures/stops_map.png")


if __name__ == "__main__":
    main()
