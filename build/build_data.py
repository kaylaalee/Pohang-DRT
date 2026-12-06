"""raw_routes.py(도로 경로) + 시간표 → data/stops.csv, data/villages.csv, data/paths.json, data/trips.csv, data/trip_info.csv"""
import csv, json, math, os, statistics
from raw_routes import ROUTES, SKIP_LEGS

OUT = os.path.join(os.path.dirname(__file__), "..", "data")
os.makedirs(OUT, exist_ok=True)

def hav(a, b):
    R = 6371000.0
    lon1, lat1, lon2, lat2 = map(math.radians, (a[0], a[1], b[0], b[1]))
    x = (lon2 - lon1) * math.cos((lat1 + lat2) / 2); y = lat2 - lat1
    return R * math.hypot(x, y)

# ---------------------------------------------------------------- 정류장(시뮬레이션 노드)
# 좌표는 OSRM이 도로 위로 맞춘 점. kind: hub=환승거점, stop=정류 지점
STOPS = {
 "GG": ("기계환승센터", 129.210955, 36.069734, "hub", "700번(시내 좌석) 환승"),
 "IA": ("입암(죽장정류장)", 129.095875, 36.159943, "hub", "면사무소·희망버스 출발지"),
 "SG": ("석계", 129.134714, 36.218316, "stop", "770 석계 방향 종점"),
 "GS": ("가사", 129.172038, 36.205753, "stop", "770 가사 방향 종점"),
 "GAM": ("감곡", 129.125719, 36.146204, "stop", "마을 안쪽"),
 "JD": ("지동", 129.083229, 36.128997, "stop", "리 중심에서 약 500m 떨어진 도로 위 점"),
 "DM": ("두마", 129.02449, 36.169008, "stop", ""),
 "BG": ("봉계", 129.044141, 36.193138, "stop", ""),
 "WP": ("월평", 129.063665, 36.209045, "stop", ""),
 "HN": ("현내", 129.06635, 36.181615, "stop", ""),
 "SO": ("상옥", 129.215055, 36.249697, "stop", "상옥2리 마을회관 부근"),
 "HO": ("하옥", 129.23782, 36.267155, "stop", "하옥계곡 부근(추정)"),
 "HS": ("하사", 129.072896, 36.259493, "stop", "리 중심에서 약 500m 떨어진 도로 위 점"),
 "SS": ("상사", 129.115531, 36.24976, "stop", "리 중심에서 약 500m 떨어진 도로 위 점"),
 "HD": ("합덕", 129.099933, 36.207809, "stop", "입암-석계 도로 위 합덕 부근(추정)"),
 "GA": ("골안", 129.0928, 36.18628, "stop", "구글 지도 정류장 'Goran' 위치"),
 "BH": ("방흥", 129.09486, 36.176668, "stop", "방흥리 정류장"),
 "GR": ("고란(추정)", 129.080297, 36.19609, "stop", "위치 자료 없음: 골안-월평 도로 중간으로 가정"),
 "CG": ("침곡(입구)", 129.10802, 36.1649, "stop", "770 경유 도로 위 점(추정), 리 중심은 동쪽 약 3km"),
 "MH": ("매현", 129.12415, 36.18082, "stop", "770 경유 도로 위 점"),
 "CH": ("청하", 129.338506, 36.19951, "hub", "청하면 행정복지센터 부근. 580번 경유(죽장면 밖)"),
 "MA": ("명안", 129.286162, 36.185451, "stop", "청하면 명안리. 580번 경유(죽장면 밖)"),
}

# 리 중심 좌표(구글 지도) + 권역 구분
VILLAGES = [
 ("입암리", 36.160188, 129.095751, "거점"),
 ("감곡리", 36.146507, 129.127369, "기계 연계 후보"),
 ("침곡리", 36.167576, 129.140778, "기계 연계 후보"),
 ("매현리", 36.182652, 129.127577, "기계 연계 후보"),
 ("정자리", 36.132282, 129.104270, "770 본선"),
 ("지동리", 36.128138, 129.077525, "770 본선"),
 ("일광리", 36.154610, 129.071962, "770 본선"),
 ("현내리", 36.181625, 129.066333, "입암 순환"),
 ("두마리", 36.168976, 129.024631, "입암 순환"),
 ("봉계리", 36.193124, 129.044105, "입암 순환"),
 ("월평리", 36.208975, 129.063577, "입암 순환"),
 ("합덕리", 36.211036, 129.098385, "입암 순환"),
 ("석계리", 36.221337, 129.135281, "입암 순환"),
 ("가사리", 36.204781, 129.172513, "입암 순환"),
 ("상사리", 36.245638, 129.113751, "입암 순환"),
 ("하사리", 36.262805, 129.076521, "입암 순환"),
 ("상옥리", 36.239283, 129.224977, "제외(청하 생활권)"),
 ("하옥리", 36.267289, 129.238068, "제외(청하 생활권)"),
]

# ---------------------------------------------------------------- 구간(leg) 라이브러리
LEGS = {}  # (a,b) -> list of coords
for rid, r in ROUTES.items():
    coords, wp, nodes = r["coords"], r["wp"], r["nodes"]
    idx = [0]
    for k in range(1, len(wp)):
        if (rid, k - 1) in SKIP_LEGS:
            break
        start = idx[-1] + 1
        j = next(i for i in range(start, len(coords)) if coords[i] == wp[k])
        idx.append(j)
    for k in range(len(idx) - 1):
        a, b = nodes[k], nodes[k + 1]
        LEGS.setdefault((a, b), coords[idx[k]:idx[k + 1] + 1])

def leg(a, b):
    if (a, b) in LEGS: return LEGS[(a, b)]
    if (b, a) in LEGS: return LEGS[(b, a)][::-1]
    raise KeyError(f"구간 없음: {a}->{b}")

def build_path(nodes):
    pts = []
    for a, b in zip(nodes, nodes[1:]):
        seg = leg(a, b)
        pts += seg if not pts else seg[1:]
    cum = [0.0]
    for p, q in zip(pts, pts[1:]):
        cum.append(cum[-1] + hav(p, q))
    return pts, cum

# ---------------------------------------------------------------- 시간표
# stops: (정류장ID, 도착, 출발)  출발 생략 = 도착과 같음
# 출처: 기계지선 시간표(2026-01-01 시행), 죽장 희망버스 시간표
T = []
def trip(tid, line, label, day, path, stops, note=""):
    T.append(dict(tid=tid, line=line, label=label, day=day, path=path, stops=stops, note=note))

# 770번 (포항 시내 ↔ 기계 ↔ 죽장)
trip("770-1", "770", "770 06:30 기계발", "평일", ["GG","IA","SG","IA","GS","IA","GG"],
     [("GG","06:30"),("IA","07:00"),("SG","07:15"),("GS","07:45"),("IA","08:00"),("GG","08:30")], "기계 06:30 출발 → … → 포항 09:00 도착")
trip("770-2", "770", "770 09:40 포항발", "평일", ["GG","IA","GG"],
     [("GG","10:10"),("IA","10:40"),("GG","11:05")], "포항 09:40 출발, 포항 11:35 도착")
trip("770-3", "770", "770 12:10 포항발", "평일", ["GG","IA","GS","IA","GG"],
     [("GG","12:40"),("IA","13:10"),("GS","13:25"),("IA","13:40"),("GG","14:05")], "포항 12:10 출발, 포항 14:35 도착")
trip("770-4", "770", "770 15:40 포항발", "평일", ["GG","IA","SG","IA","GG"],
     [("GG","16:10"),("IA","16:40"),("SG","17:00"),("IA","17:15"),("GG","17:40")], "포항 15:40 출발, 포항 18:10 도착")
trip("770-5", "770", "770 20:00 포항발", "평일", ["GG","IA","GG"],
     [("GG","20:30"),("IA","20:55"),("GG","21:20")], "포항 20:00 출발, 기계 21:20 도착(막차)")

# 마을버스 (기계 ↔ 죽장)
trip("마을-1", "마을버스", "마을 06:40 기계발", "평일", ["GG","IA","DM","BG","WP","IA","GG"],
     [("GG","06:40"),("IA","07:20"),("DM","07:40"),("BG","08:00"),("WP","08:20"),("IA","08:30"),("GG","09:10")])
trip("마을-2", "마을버스", "마을 07:00 기계발", "평일", ["GG","IA","GG"],
     [("GG","07:00"),("IA","07:30"),("GG","08:00")])
trip("마을-3", "마을버스", "마을 12:00 기계발", "평일", ["GG","GAM","JD","IA","BG","DM","BG","WP","IA","GG"],
     [("GG","12:00"),("IA","12:50"),("BG","13:10"),("DM","13:30"),("WP","13:45"),("IA","14:00"),("GG","14:30")],
     "지동·감곡 경유. 마을 구간 순서는 상행표 기준(봉계→두마→월평)")
trip("마을-4", "마을버스", "마을 15:00 기계발", "평일", ["GG","GAM","JD","IA","GG"],
     [("GG","15:00"),("IA","15:50"),("GG","16:40")], "지동·감곡 경유(가는 길), 돌아오는 길은 본선으로 가정")
trip("마을-5", "마을버스", "마을 18:00 기계발", "평일", ["GG","IA","GG"],
     [("GG","18:00"),("IA","18:50"),("GG","19:10")])

# 희망버스 ① 두마·봉계·현내
for t0, d, b, h in [("07:00","07:20","07:40","07:49"),("14:00","14:20","14:40","14:49")]:
    trip(f"희망1-{t0}", "희망①", f"희망① {t0}", "평일", ["IA","DM","BG","HN","IA"],
         [("IA",t0),("DM",d),("BG",b),("HN",h)])
trip("희망1-18:00", "희망①", "희망① 18:00", "평일", ["IA","BG","DM","HN","IA"],
     [("IA","18:00"),("BG","18:15"),("DM","18:35"),("HN","18:44")])
for t0, d, b, h in [("09:00","09:20","09:40","09:49"),("11:00","11:20","11:40","11:49")]:
    trip(f"희망1-{t0}", "희망①", f"희망① {t0} (장날)", "장날", ["IA","DM","BG","HN","IA"],
         [("IA",t0),("DM",d),("BG",b),("HN",h)], "장날 운행. 정류장별 시각은 07:00 편 간격으로 가정")

# 희망버스 ② 골안·고란·월평·방흥
trip("희망2-07:20", "희망②", "희망② 07:20", "평일", ["IA","WP","IA"],
     [("IA","07:20"),("GR","07:30"),("WP","07:38"),("GA","07:42"),("BH","07:44")])
trip("희망2-13:20", "희망②", "희망② 13:20", "평일", ["IA","WP","IA"],
     [("IA","13:20"),("GA","13:25"),("GR","13:31"),("WP","13:37"),("BH","13:43")])
trip("희망2-17:20", "희망②", "희망② 17:20", "평일", ["IA","WP","IA"],
     [("IA","17:20"),("WP","17:35")], "골안·고란·방흥은 CALL(전화 호출) 운행")

# 희망버스 ③ 하옥·상옥·가사·침곡
trip("희망3-07:00", "희망③", "희망③ 07:00", "평일", ["IA","GS","SO","HO","SO","GS","IA"],
     [("IA","07:00"),("HO","07:40"),("SO","07:57"),("GS","08:10"),("CG","08:25")])
trip("희망3-12:00", "희망③", "희망③ 12:00", "평일", ["IA","GS","SO","HO","SO","GS","IA"],
     [("IA","12:00"),("HO","13:00"),("SO","13:17"),("GS","13:30"),("CG","13:45")])
trip("희망3-17:30", "희망③", "희망③ 17:30", "평일", ["IA","GS","SO","HO","SO","GS","IA"],
     [("IA","17:30"),("HO","18:30")], "하옥까지만 시각 표기")
trip("희망3-08:40", "희망③", "희망③ 08:40 (장날)", "장날", ["IA","GS","IA"],
     [("IA","08:40"),("GS","08:50"),("CG","09:05")], "장날 운행")
trip("희망3-11:00", "희망③", "희망③ 11:00 (장날)", "장날", ["IA","GS","IA"],
     [("IA","11:00"),("GS","11:10"),("CG","11:25")], "장날 운행")

# 희망버스 ④ 상사·하사·합덕·석계
trip("희망4-06:20", "희망④", "희망④ 06:20", "평일", ["IA","SS","HS","HD","IA"],
     [("IA","06:20"),("SS","06:40"),("HS","06:48"),("HD","07:02","07:04")], "합덕2 07:02, 합덕1 07:04")
trip("희망4-11:00", "희망④", "희망④ 11:00 (월평 경유)", "평일", ["IA","WP","HD","SG","IA"],
     [("IA","11:00"),("HD","11:20","11:22"),("SG","11:32")], "월평 경유")
trip("희망4-14:00", "희망④", "희망④ 14:00", "평일", ["IA","HS","SS","HD","SG","IA"],
     [("IA","14:00"),("HS","14:39"),("SS","14:50"),("HD","15:04","15:06"),("SG","15:15")])
trip("희망4-17:30", "희망④", "희망④ 17:30", "평일", ["IA","HS","SS","IA"],
     [("IA","17:30"),("HS","18:09"),("SS","18:17")])
trip("희망4-08:17", "희망④", "희망④ 08:17 (장날)", "장날", ["IA","HD","SG","IA"],
     [("IA","08:17"),("HD","08:27","08:29"),("SG","08:39")], "장날 운행")

# 희망버스 ⑤ 감곡
trip("희망5-08:00", "희망⑤", "희망⑤ 08:00", "평일", ["IA","GAM","IA"],
     [("IA","08:00"),("GAM","08:20")])

# 580번 (포항 ↔ 흥해 ↔ 청하 ↔ 하옥·명안). 지도에는 청하~하옥·명안 구간만 그린다
trip("580-1", "580", "580 06:50 흥해발", "평일", ["CH","HO","MA","CH"],
     [("CH","07:10"),("HO","08:00"),("MA","08:40"),("CH","08:50")], "흥해 06:50 출발 → … → 포항(오거리) 09:40 도착")
trip("580-2", "580", "580 11:00 포항발", "평일", ["CH","HO","MA","CH"],
     [("CH","11:30"),("HO","12:50"),("MA","13:30"),("CH","14:00")], "포항(오거리) 11:00 출발. 청하 이후 승객 있으면 흥해 운행, 양덕차고지 도착")
trip("580-3", "580", "580 16:20 청하발", "평일", ["CH","MA","CH"],
     [("CH","16:20"),("MA","16:40"),("CH","17:00")], "앞 편: 흥해 15:25(칠포·월포 경유) → 청하 16:05")
trip("580-4", "580", "580 17:00 청하발", "평일", ["CH","HO","CH"],
     [("CH","17:00"),("HO","17:40"),("CH","18:20")], "청하 이후 승객 있으면 흥해 운행, 양덕차고지 도착")
# 580 20:00 포항발(흥해 20:30, 청하 21:10)은 지도 범위(청하~하옥) 안을 다니지 않아서 넣지 않음

# ---------------------------------------------------------------- 계산
def tmin(s): h, m = s.split(":"); return int(h) * 60 + int(m)
def tstr(x): x = int(round(x)); return f"{x//60:02d}:{x%60:02d}"

paths, rows, info, speeds = {}, [], [], []

def locate(pts, cum, sid, i0):
    lon, lat = STOPS[sid][1], STOPS[sid][2]
    best = None
    for i in range(i0, len(pts)):
        d = hav(pts[i], (lon, lat))
        if best is None:
            if d < 400: best = (i, d)
        elif d < best[1]: best = (i, d)
        else: break
    if best is None:
        raise ValueError(f"{sid} 를 경로에서 못 찾음")
    return best[0]

built = []
for t in T:
    pid = "-".join(t["path"])
    if pid not in paths:
        pts, cum = build_path(t["path"])
        paths[pid] = dict(nodes=t["path"], coords=[[round(x, 6), round(y, 6)] for x, y in pts],
                          cum_m=[round(c, 1) for c in cum], length_m=round(cum[-1], 1))
    pts, cum = paths[pid]["coords"], paths[pid]["cum_m"]
    i = 0; seq = []
    for s in t["stops"]:
        sid, arr = s[0], tmin(s[1]); dep = tmin(s[2]) if len(s) > 2 else arr
        i = locate(pts, cum, sid, i)
        seq.append([sid, cum[i], arr, dep, "시간표"])
    for a, b in zip(seq, seq[1:]):
        if b[2] > a[3] and b[1] > a[1]:
            speeds.append((b[1] - a[1]) / 1000 / ((b[2] - a[3]) / 60))
    built.append((t, pid, seq))

V = statistics.median(speeds)  # km/h, 시간표 구간 중앙값 속도
for t, pid, seq in built:
    L = paths[pid]["length_m"]
    last = seq[-1]
    if L - last[1] > 50:  # 시간표에 끝 시각이 없으면(희망버스 귀환) 평균 속도로 추정
        arr = last[3] + (L - last[1]) / 1000 / V * 60
        seq.append([t["path"][-1], L, arr, arr, "추정"])
    for k, (sid, d, arr, dep, src) in enumerate(seq):
        rows.append(dict(trip_id=t["tid"], seq=k, stop_id=sid, stop_name=STOPS[sid][0], dist_m=round(d, 1),
                         arr=tstr(arr), dep=tstr(dep), source=src))
    info.append(dict(trip_id=t["tid"], line=t["line"], label=t["label"], day_type=t["day"], path_id=pid,
                     start=tstr(seq[0][3]), end=tstr(seq[-1][2]), note=t["note"]))

# ---------------------------------------------------------------- 저장
with open(os.path.join(OUT, "stops.csv"), "w", newline="", encoding="utf-8-sig") as f:
    w = csv.writer(f); w.writerow(["stop_id", "name", "lon", "lat", "kind", "note"])
    for k, (n, lon, lat, kind, note) in STOPS.items(): w.writerow([k, n, lon, lat, kind, note])
with open(os.path.join(OUT, "villages.csv"), "w", newline="", encoding="utf-8-sig") as f:
    w = csv.writer(f); w.writerow(["name", "lat", "lon", "zone"])
    for v in VILLAGES: w.writerow(v)
with open(os.path.join(OUT, "paths.json"), "w", encoding="utf-8") as f:
    json.dump(paths, f, ensure_ascii=False)
for name, data in [("trips.csv", rows), ("trip_info.csv", info)]:
    with open(os.path.join(OUT, name), "w", newline="", encoding="utf-8-sig") as f:
        w = csv.DictWriter(f, fieldnames=list(data[0].keys())); w.writeheader(); w.writerows(data)

with open(os.path.join(OUT, "legs.json"), "w", encoding="utf-8") as f:
    json.dump({f"{a}|{c}": [[round(x, 6), round(y, 6)] for x, y in pts] for (a, c), pts in LEGS.items()}, f)

print(f"운행 {len(info)}개, 경로 {len(paths)}개, 정류 기록 {len(rows)}개")
print(f"시간표 구간 속도: 중앙값 {V:.1f} km/h, 최소 {min(speeds):.1f}, 최대 {max(speeds):.1f}")
fast = [(t['tid'], a[0], b[0], round((b[1]-a[1])/1000/((b[2]-a[3])/60),1)) for t, pid, seq in built
        for a, b in zip(seq, seq[1:]) if b[2] > a[3] and (b[1]-a[1])/1000/((b[2]-a[3])/60) > 60]
print("60km/h 넘는 구간(시간표-도로 불일치):", fast)
