"""OpenStreetMap에서 죽장면~기계 도로망, 건물, 경로당·마을회관 후보를 받아 data_osm/ 에 저장한다.

내 컴퓨터에서 한 번만 실행:
    pip install osmnx
    python build/fetch_osm.py

결과 (data_osm/)
    roads.graphml        차로 다닐 수 있는 도로 그래프 (osmnx로 다시 읽기: ox.load_graphml)
    roads_edges.geojson  도로 선 (지도 확인용)
    buildings.csv        건물 중심 좌표 (수요를 집 위치에 뿌릴 때 사용)
    poi.csv              경로당·마을회관·보건소·학교 등 정류장 후보
"""
from pathlib import Path

import osmnx as ox
import pandas as pd

OUT = Path(__file__).resolve().parent.parent / "data_osm"
OUT.mkdir(exist_ok=True)

# 죽장면 전체 + 기계환승센터까지 들어가는 사각형 (서, 남, 동, 북)
BBOX = (128.98, 36.04, 129.26, 36.33)
ox.settings.use_cache = True
ox.settings.timeout = 300


def main():
    print("1/3 도로망 받는 중…")
    G = ox.graph_from_bbox(bbox=BBOX, network_type="drive", simplify=True)
    G = ox.add_edge_speeds(G)          # 도로 등급별 기본 속도
    G = ox.add_edge_travel_times(G)    # 구간 이동시간(초)
    ox.save_graphml(G, OUT / "roads.graphml")
    edges = ox.graph_to_gdfs(G, nodes=False)[["highway", "name", "length", "speed_kph", "travel_time", "geometry"]]
    edges["highway"] = edges["highway"].astype(str)
    edges["name"] = edges["name"].astype(str)
    edges.to_file(OUT / "roads_edges.geojson", driver="GeoJSON")
    print(f"   도로 노드 {G.number_of_nodes()}개, 구간 {G.number_of_edges()}개")

    print("2/3 건물 받는 중…")
    b = ox.features_from_bbox(bbox=BBOX, tags={"building": True})
    b = b[b.geometry.notna()].copy()
    c = b.geometry.to_crs(5186).centroid.to_crs(4326)
    bd = pd.DataFrame({"lon": c.x.round(6), "lat": c.y.round(6),
                       "building": b["building"].astype(str).values,
                       "name": b.get("name", pd.Series(index=b.index, dtype=str)).astype(str).values})
    bd.to_csv(OUT / "buildings.csv", index=False, encoding="utf-8-sig")
    print(f"   건물 {len(bd)}개 (시골은 OSM에 건물이 빠진 곳이 많아요. 적으면 도로명주소 건물 DB로 보완)")

    print("3/3 경로당·마을회관 등 받는 중…")
    tags = {"amenity": ["community_centre", "social_facility", "townhall", "clinic", "doctors",
                        "pharmacy", "school", "bus_station", "place_of_worship"],
            "office": "government", "highway": "bus_stop"}
    p = ox.features_from_bbox(bbox=BBOX, tags=tags)
    p = p[p.geometry.notna()].copy()
    c = p.geometry.to_crs(5186).centroid.to_crs(4326)
    kind = (p.get("amenity", pd.Series(index=p.index, dtype=str)).fillna("")
            .astype(str) + "|" + p.get("highway", pd.Series(index=p.index, dtype=str)).fillna("").astype(str))
    poi = pd.DataFrame({"lon": c.x.round(6), "lat": c.y.round(6), "kind": kind.values,
                        "name": p.get("name", pd.Series(index=p.index, dtype=str)).astype(str).values})
    # 이름에 경로당·마을회관이 들어간 건물도 후보로 추가
    named = bd[bd["name"].str.contains("경로당|마을회관|노인회관|복지회관", na=False)]
    poi = pd.concat([poi, named.assign(kind="building(name)")[["lon", "lat", "kind", "name"]]], ignore_index=True)
    poi.to_csv(OUT / "poi.csv", index=False, encoding="utf-8-sig")
    print(f"   후보 지점 {len(poi)}개 → data_osm/poi.csv")
    print("완료! data_osm 폴더를 그대로 GitHub에 올리거나 채팅에 올려주면 돼요.")


if __name__ == "__main__":
    main()
