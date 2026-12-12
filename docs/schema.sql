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
