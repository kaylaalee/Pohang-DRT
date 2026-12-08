"""0단계: 수요 지점 만들기.

리별 인구(통계연보)를 각 리 중심 주변 도로 노드에 나눠 뿌린다.
- 리 중심: data/villages.csv (방흥리는 data/stops.csv 방흥 정류장)
- 도로는 50m 간격으로 잘게 나눈 점(노드)을 쓴다
- 각 노드는 가장 가까운 리 중심에 배정 (반경 1.2km 안만, 상옥·하옥 쪽 노드는 제외)
- 리 안에서는 중심에서 가까울수록 많이: 가중치 = exp(-거리/500m)
- OSM 건물이 있는 노드는 건물 1채당 가중치 +1 (실제 집이 있는 곳을 조금 더 반영)

결과: results/tables/demand_points.csv  (node, lon, lat, ri, pop, elderly)
"""
import numpy as np
import pandas as pd

from common import DATA, DATA_NEW, DATA_OSM, OUT, load_roads, node_table, nearest_node, xy

RADIUS = 1200   # m, 리 중심에서 이 거리 안의 도로 노드만 수요 지점 후보
DECAY = 500     # m, 거리 감쇠

# 통계연보 리 → 좌표를 가져올 마을 이름
ANCHOR = {
    "입암1리": "입암리", "입암2리": "입암리", "일광리": "일광리",
    "지동리": "지동리", "정자리": "정자리", "감곡리": "감곡리", "침곡리": "침곡리",
    "매현1리": "매현리", "매현2리": "매현리", "가사리": "가사리", "상사리": "상사리",
    "하사리": "하사리", "석계리": "석계리", "합덕1리": "합덕리", "합덕2리": "합덕리",
    "월평리": "월평리", "방흥리": "방흥리", "현내리": "현내리", "봉계리": "봉계리",
    "두마리": "두마리",
}


def main():
    ri = pd.read_csv(DATA_NEW / "ri_population.csv")
    ri = ri[ri.model_village.notna()].copy()
    elder = 0.577  # demand_params.json 고령인구 비율
    vil = pd.read_csv(DATA / "villages.csv", encoding="utf-8-sig")
    stops = pd.read_csv(DATA / "stops.csv", encoding="utf-8-sig")
    coords = {r.name: (r.lon, r.lat) for r in vil.itertuples()}
    bh = stops[stops.stop_id == "BH"].iloc[0]
    coords["방흥리"] = (bh.lon, bh.lat)

    # 같은 좌표를 쓰는 리는 인구를 합쳐서 한 마을로 처리
    ri["anchor"] = ri.ri.map(ANCHOR)
    grp = ri.groupby("anchor").agg(pop=("population", "sum"),
                                   ris=("ri", lambda s: "·".join(s))).reset_index()
    grp["lon"] = grp.anchor.map(lambda a: coords[a][0])
    grp["lat"] = grp.anchor.map(lambda a: coords[a][1])
    grp["x"], grp["y"] = xy(grp.lon, grp.lat)

    U = load_roads()
    nodes = node_table(U)

    # 각 노드 → 가장 가까운 마을 중심 (상옥·하옥은 경쟁자로만 넣어서 그쪽 노드가 빠지게)
    comp = vil[vil.zone.str.startswith("제외")]
    ax = np.concatenate([grp.x.values, xy(comp.lon, comp.lat)[0]])
    ay = np.concatenate([grp.y.values, xy(comp.lon, comp.lat)[1]])
    names = np.concatenate([grp.anchor.values, ["(제외)"] * len(comp)])
    D = np.hypot(nodes.x.values[:, None] - ax[None, :], nodes.y.values[:, None] - ay[None, :])
    k = D.argmin(1)
    nodes["anchor"] = names[k]
    nodes["dist"] = D[np.arange(len(nodes)), k]
    cand = nodes[(nodes.dist <= RADIUS) & (nodes.anchor != "(제외)")].copy()
    cand["w"] = np.exp(-cand.dist / DECAY)

    # 건물 보정
    bd = pd.read_csv(DATA_OSM / "buildings.csv", encoding="utf-8-sig")
    for b in bd.itertuples():
        n, d = nearest_node(cand, b.lon, b.lat)
        if d < 300:
            cand.loc[cand.node == n, "w"] += 1.0

    rows = []
    for g in grp.itertuples():
        c = cand[cand.anchor == g.anchor]
        if len(c) == 0:  # 주변에 도로 노드가 없으면 중심에서 가장 가까운 노드 하나
            n, _ = nearest_node(nodes, g.lon, g.lat)
            c = nodes[nodes.node == n].assign(w=1.0)
        share = c.w / c.w.sum()
        for r, s in zip(c.itertuples(), share):
            rows.append(dict(node=r.node, lon=r.lon, lat=r.lat, village=g.anchor,
                             ris=g.ris, pop=g.pop * s, elderly=g.pop * s * elder))
    out = pd.DataFrame(rows)
    out.to_csv(OUT / "demand_points.csv", index=False, encoding="utf-8-sig")

    summ = out.groupby("village").agg(points=("node", "size"), pop=("pop", "sum")).round(0)
    print(summ.to_string())
    print(f"수요 지점 {len(out)}개, 인구 합 {out['pop'].sum():.0f}명 → results/tables/demand_points.csv")


if __name__ == "__main__":
    main()
