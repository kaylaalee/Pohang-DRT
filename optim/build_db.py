"""5-1단계: 관제센터 웹앱용 SQLite 데이터베이스 만들기.

0~4단계 결과(csv/json)와 '하루 호출 목록'을 표 7개로 정리해 docs/drt.db 하나로 묶는다.
웹앱(docs/index.html)은 이 DB를 브라우저 안의 SQLite(sql.js)로 열어서 쓰고,
운행 중 생기는 기록(배차안·승인·탑승·하차·알람)을 dispatch_log, alarms 표에 INSERT 한다.

표 (자세한 설명은 docs/schema.sql)
  stops         가상 정류장 50 + 거점 2 (입암, 기계환승센터)
  travel_time   지점 간 차량 이동시간(분)·거리(km)·도로 경로 좌표
  bus_trips     거점 ↔ 시내 버스 편 (770, 700)
  vehicles      DRT 차량
  calls         하루 외출(호출) 목록: base 수요 1일차 + 김순자 할머니
  dispatch_log  (빈 표) 웹앱이 배차·승인·탑승·하차를 기록
  alarms        (빈 표) 웹앱이 응급·고장 알람을 기록
  params        설정값 (정원, 우회 한도, λ …)

실행: python optim/build_db.py   (simulate.py 결과가 있어야 함)
"""
import json
import sqlite3

import numpy as np
import pandas as pd

import dispatch as D
import simulate as S
from common import ROOT, OUT

DOCS = ROOT / "docs"
DOCS.mkdir(exist_ok=True)
DB = DOCS / "drt.db"
N_VEH = 3
# 김순자 할머니: 14:00 진료 (13:50까지 시내 도착), 전날 저녁 전화 예약 → 06:00 예약 처리 순서 중 41번째
KIM = dict(name="김순자", village="석계리", dest="CITY", A=13 * 60 + 50, S=90, call=6 * 60, order=40)

SCHEMA = """
-- 죽장면 자율주행 DRT 관제센터 DB (SQLite)
-- 시간은 모두 '자정부터 몇 분' 정수/실수 (예: 13:40 = 820)

CREATE TABLE stops (            -- 배차에 쓰는 지점
  stop_id     TEXT PRIMARY KEY, -- V01~V50 가상 정류장, IA 입암, GG 기계환승센터
  name        TEXT,             -- 예: 석계-1
  kind        TEXT,             -- 'stop' | 'hub'
  village     TEXT,             -- 정류장이 속한 마을
  lon REAL, lat REAL,
  elderly     REAL,             -- 이 정류장을 쓰는 고령 인구 (1단계 결과)
  avg_walk_m  REAL              -- 평균 도보 거리
);

CREATE TABLE travel_time (      -- 지점 간 차량 이동 (2단계 결과)
  from_id TEXT, to_id TEXT,
  minutes REAL, km REAL,
  path    TEXT,                 -- 도로 경로 좌표 JSON [[lon,lat],…] (지도 그리기용)
  PRIMARY KEY (from_id, to_id)
);

CREATE TABLE bus_trips (        -- 거점 ↔ 시내 버스 편 (770은 한 운행이 입암·기계를 다 거쳐서 여러 줄)
  link_id INTEGER PRIMARY KEY AUTOINCREMENT,
  trip_id TEXT,
  line    TEXT,                 -- '770' | '700'
  dir     TEXT,                 -- 'out' 거점→시내 / 'in' 시내→거점
  hub     TEXT,                 -- 'IA' | 'GG'
  dep_min REAL, arr_min REAL
);

CREATE TABLE vehicles (
  vehicle_id TEXT PRIMARY KEY,  -- DRT-1 …
  depot      TEXT,              -- 대기 위치 (IA)
  capacity   INTEGER,           -- 정원 (5)
  model      TEXT
);

CREATE TABLE calls (            -- 하루 외출 목록 (사람 1명 = 가는 길 + 오는 길)
  call_id     TEXT PRIMARY KEY, -- O000 … / KIM
  name        TEXT,
  village     TEXT,
  home_stop   TEXT REFERENCES stops(stop_id),
  walk_m      REAL,             -- 집 → 가상 정류장 도보 거리
  dest        TEXT,             -- 'CITY' 시내 | 'IA' 입암 | 'GG' 기계
  appt_min    REAL,             -- 볼일 시작 시각 (이때까지 도착 희망)
  stay_min    REAL,             -- 볼일 시간
  ready_min   REAL,             -- 볼일 끝나는 시각 (= appt + stay)
  call_min    REAL,             -- 가는 길 호출 시각 (전날 예약이면 06:00)
  want_go     INTEGER,          -- 1: 가는 길에 DRT 호출 (버스보다 20분 이상 빠르거나 버스 없음)
  want_back   INTEGER,          -- 1: 오는 길에 DRT 호출
  bus_ok_go   INTEGER,          -- 버스만으로 갈 수 있나
  bus_leave   REAL,             -- 버스로 갈 때 집 나서는 시각
  bus_go_arr  REAL,             -- 버스로 갈 때 목적지 도착
  bus_ok_back INTEGER,
  bus_back_dep REAL,            -- 버스로 올 때 목적지 출발
  bus_home    REAL              -- 버스로 올 때 집 도착
);

CREATE TABLE dispatch_log (     -- 웹앱이 운행하며 기록 (처음엔 비어 있음)
  log_id      INTEGER PRIMARY KEY AUTOINCREMENT,
  t_min       REAL,             -- 기록 시각
  call_id     TEXT REFERENCES calls(call_id),
  leg         TEXT,             -- 'go' 가는 길 | 'back' 오는 길 | 'emg' 응급 | 'rescue' 고장 구조
  event       TEXT,             -- 'proposed' 'approved' 'rejected' 'picked' 'dropped' 'bus' 'cancelled'
  vehicle_id  TEXT,
  rank        INTEGER,          -- 승인한 배차안 순위 (1 = 최적)
  route_label TEXT,             -- 예: 기계환승센터 → 700번 12:48
  score       REAL,             -- 점수 = 승객 시간 증가 + λ × 차량 시간 증가
  pax_delta   REAL,
  veh_delta   REAL,
  pick_min    REAL,
  drop_min    REAL,
  onboard     INTEGER,          -- 그 순간 차 안 인원
  shared      INTEGER           -- 1: 다른 승객과 같이 탄 구간
);

CREATE TABLE alarms (
  alarm_id   INTEGER PRIMARY KEY AUTOINCREMENT,
  t_min      REAL,
  type       TEXT,              -- 'emergency' | 'breakdown'
  vehicle_id TEXT,
  stop_id    TEXT,
  detail     TEXT,
  resolved   INTEGER DEFAULT 0
);

CREATE TABLE residents (        -- 등록 주민 (가상): 전화 접수 시 발신 번호로 본인 확인
  resident_id TEXT PRIMARY KEY, -- calls.call_id 와 같은 값 (KIM, O000 …)
  name        TEXT,
  village     TEXT,
  home_stop   TEXT REFERENCES stops(stop_id),
  walk_m      REAL,             -- 집 → 가상 정류장 도보 거리
  phone       TEXT              -- 가상 전화번호 (실제 번호 아님)
);

CREATE TABLE params (key TEXT PRIMARY KEY, value TEXT);
"""


def kim_outing(dem, bs, net):
    d = dem[dem.village == KIM["village"]].sort_values("elderly", ascending=False).iloc[0]
    A, Sm = KIM["A"], KIM["S"]
    return dict(oid="KIM", node=d.node, village=KIM["village"], stop=d.stop_id, walk_m=d.walk_m,
                bus_stop=bs[d.node][0], bus_walk_m=bs[d.node][1], dest=KIM["dest"], A=A, S=Sm,
                R=A + Sm, call=KIM["call"])


def main():
    net = D.Network()
    trip, conns, db = S.bus_conns()
    dem = pd.read_csv(OUT / "demand_assign.csv", encoding="utf-8-sig", dtype={"node": str})
    bsd = S.nearest_bus_stop(conns, db)
    bs = {r.node: (r.bus_stop, r.bus_walk_m) for r in bsd.itertuples()}
    outs = S.make_outings(np.random.default_rng(1000), "base", dem, bs)   # simulate.py base 1일차
    outs.insert(KIM["order"], kim_outing(dem, bs, net))
    bus = {o["oid"]: S.bus_trip(trip, conns, o) for o in outs}

    # 파이썬 기준 결과 (JS 엔진 검증용, 차 3대 · 자동 승인)
    drt, stats = S.drt_day(net, outs, N_VEH, bus)
    ref = S.summarize(outs, bus, drt)
    m = S.day_metrics(ref, stats, N_VEH)
    ref_out = dict(metrics={k: (None if pd.isna(v) else float(v)) for k, v in m.items()},
                   legs={oid: {k: (v if not isinstance(v, (np.floating, np.integer)) else float(v))
                               for k, v in r.items() if k in ("pick", "drop", "vid", "drt_go", "drt_back")}
                         for oid, r in drt.items()})
    (OUT / "js_reference.json").write_text(json.dumps(ref_out, ensure_ascii=False, indent=1, default=str))

    if DB.exists():
        DB.unlink()
    con = sqlite3.connect(DB)
    con.executescript(SCHEMA)
    # stops
    vs = pd.read_csv(OUT / "virtual_stops.csv", encoding="utf-8-sig").set_index("stop_id")
    for pid, r in net.pts.iterrows():
        e = vs.elderly.get(pid, None)
        w = vs.avg_walk_m.get(pid, None)
        con.execute("INSERT INTO stops VALUES (?,?,?,?,?,?,?,?)",
                    (pid, r["name"], r.kind, r.village if isinstance(r.village, str) else "",
                     float(r.lon), float(r.lat), None if e is None else round(float(e), 2),
                     None if w is None else round(float(w), 1)))
    # travel_time + 경로
    paths = json.load(open(OUT / "drive_paths.json"))
    K = pd.read_csv(OUT / "travel_dist_km.csv", index_col=0, encoding="utf-8-sig")
    for a in net.T.index:
        for b in net.T.columns:
            if a == b:
                continue
            p = paths[f"{a}|{b}"]
            p = p[::2] + ([p[-1]] if (len(p) - 1) % 2 else [])   # 지도용이라 점을 절반으로
            con.execute("INSERT INTO travel_time VALUES (?,?,?,?,?)",
                        (a, b, round(float(net.T.loc[a, b]), 2), round(float(K.loc[a, b]), 3),
                         json.dumps(p, separators=(",", ":"))))
    # bus_trips
    for r in net.bus.itertuples():
        con.execute("INSERT INTO bus_trips (trip_id, line, dir, hub, dep_min, arr_min) VALUES (?,?,?,?,?,?)",
                    (r.trip, r.line, r.dir, r.hub, float(r.dep), float(r.arr)))
    # vehicles
    for k in range(1, N_VEH + 1):
        con.execute("INSERT INTO vehicles VALUES (?,?,?,?)",
                    (f"DRT-{k}", "IA", D.CAP, "중형 승합 자율주행 개조"))
    # calls
    for o in outs:
        b = bus[o["oid"]]
        eg, eb = S.drt_est(net, o)
        bus_go = (o["A"] - b["leave"]) if b.get("ok_go") else None
        bus_back = (b["home"] - o["R"]) if b.get("ok_back") else None
        want_go = eg is not None and (bus_go is None or bus_go > eg + S.MIN_GAIN)
        want_back = eb is not None and (bus_back is None or bus_back > eb + S.MIN_GAIN)
        name = KIM["name"] if o["oid"] == "KIM" else f"주민 {o['oid'][1:]}"
        g = lambda k: None if b.get(k) is None else round(float(b[k]), 1)
        con.execute("INSERT INTO calls VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (o["oid"], name, o["village"], o["stop"], round(float(o["walk_m"]), 1), o["dest"],
                     o["A"], o["S"], o["R"], o["call"], int(want_go), int(want_back),
                     int(bool(b.get("ok_go"))), g("leave"), g("go_arr"),
                     int(bool(b.get("ok_back"))), g("back_dep"), g("home")))
    # 등록 주민 (가상): calls 의 사람들에게 가상 전화번호를 붙임
    rows = con.execute("SELECT call_id, name, village, home_stop, walk_m FROM calls ORDER BY call_id = 'KIM' DESC, call_id").fetchall()
    for i, r in enumerate(rows):
        con.execute("INSERT INTO residents VALUES (?,?,?,?,?,?)", (*r, f"010-0000-{1000 + i:04d}"))
    # params
    P = dict(capacity=D.CAP, boarding_min=D.BOARD, transfer_min=D.TRANSFER, max_detour_min=D.MAX_DETOUR,
             max_hub_wait_min=D.MAX_HUB_WAIT, bus_choices=D.BUS_CHOICES, lambda_=D.LAMBDA,
             retry_back=json.dumps(S.RETRY_BACK), walk_m_per_min=S.WALK_MPM, day_start=S.DAY_START,
             day_end=S.DAY_END, n_vehicles=N_VEH, demand="base 1일차 + 김순자", built="2026-12-09")
    for k, v in P.items():
        con.execute("INSERT INTO params VALUES (?,?)", (k.rstrip("_"), str(v)))
    con.commit()
    con.execute("VACUUM")
    con.close()
    (DOCS / "schema.sql").write_text(SCHEMA.strip() + "\n", encoding="utf-8")
    size = DB.stat().st_size / 1e6
    print(f"docs/drt.db {size:.1f}MB · 외출 {len(outs)}건 · 파이썬 기준(차 {N_VEH}대): 외출 {S.fmt(m['sys_out_min'])}, "
          f"성공 {m['sys_success']:.0%}, DRT {m['drt_legs']:.0f}회")


if __name__ == "__main__":
    main()
