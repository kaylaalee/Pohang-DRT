"""죽장면 자율주행 DRT 시뮬레이션

화면 3개 (왼쪽 사이드바에서 고르기)
  🚌 버스 현황   : 시간표 기반 버스 위치 (1단계)
  📱 주민 앱     : 타보소에서 DRT를 부르고 타고 가는 화면
  🖥️ 관제센터   : 호출 승인/거절, DRT 차량 상태

실행:  streamlit run app.py
"""
import time
from datetime import time as dtime, timedelta

import pandas as pd
import pydeck as pdk
import streamlit as st

import drt
from sim import bus_positions, departures, lane_offsets, load, min_to_hm

st.set_page_config(page_title="죽장면 자율주행 DRT", layout="wide")
ss = st.session_state

# ================================================================ 설정값
LINE_COLORS = {  # 노선별 색 [R, G, B] — 범례 버튼의 이모지 색과 맞춤
    "770": [215, 48, 39], "마을버스": [33, 113, 211], "희망①": [46, 160, 67], "희망②": [142, 68, 173],
    "희망③": [243, 130, 30], "희망④": [140, 86, 50], "희망⑤": [235, 190, 0], "580": [120, 120, 120],
}
LINE_EMOJI = {"770": "🟥", "마을버스": "🟦", "희망①": "🟩", "희망②": "🟪", "희망③": "🟧", "희망④": "🟫",
              "희망⑤": "🟨", "580": "⬜"}
LINE_DESC = {
    "770": "770번 (포항 시내 ↔ 기계 ↔ 죽장)", "마을버스": "마을버스 (기계 ↔ 죽장)",
    "희망①": "희망① 두마·봉계·현내", "희망②": "희망② 골안·고란·월평·방흥",
    "희망③": "희망③ 하옥·상옥·가사·침곡", "희망④": "희망④ 상사·하사·합덕·석계", "희망⑤": "희망⑤ 감곡",
    "580": "580번 (포항 ↔ 청하 ↔ 하옥·명안)",
}
ZONE_COLORS = {"거점": [30, 30, 30], "기계 연계 후보": [230, 60, 140], "770 본선": [150, 150, 150],
               "입암 순환": [110, 130, 160], "제외(청하 생활권)": [205, 205, 205]}
DRT_COLOR = [0, 0, 0]
HUB_NAME = {"IA": "입암", "GG": "기계환승센터"}

# pydeck은 문자열 값을 수식으로 읽어서, 글자 그대로 넘기려면 따옴표를 한 번 더 감싸야 한다
FONT = '"Malgun Gothic, Apple SD Gothic Neo, Noto Sans CJK KR, sans-serif"'
TEXT_OPTS = dict(character_set='"auto"', font_family=FONT, size_units='"pixels"',
                 font_settings={"sdf": True}, outline_width=4, outline_color=[255, 255, 255])


@st.cache_resource
def get_data():
    d = load()
    return d, drt.Road(d["stops"])


db, road = get_data()


@st.cache_data
def get_offsets(sel: tuple):
    return lane_offsets(db, list(sel))


# ================================================================ 상태 (화면을 바꿔도 유지)
ss.setdefault("clock", 10 * 60 + 30.0)   # 시뮬레이션 시계 (자정 이후 분)
ss.setdefault("req", None)               # 지금 처리 중인 호출
ss.setdefault("fleet", {})               # 차량ID → 일정 (drt.schedule 결과)
ss.setdefault("log", [])
ss.setdefault("req_no", 0)


def log(msg):
    ss.log.insert(0, dict(시각=min_to_hm(ss.clock), 내용=msg))


def to_time(m):
    m = int(m) % 1440
    return dtime(m // 60, m % 60)


# ================================================================ 사이드바: 화면 선택 + 시계
screen = st.sidebar.radio("화면", ["🚌 버스 현황", "📱 주민 앱 (타보소)", "🖥️ 관제센터"], key="screen")
st.sidebar.markdown("---")

# 시계: 슬라이더는 key로만 값을 관리한다 (value= 를 매번 바꿔 넣으면 다른 버튼을 누를 때 값이 초기화됨)
if "t_slider" not in ss:
    ss.t_slider = ss._sl = to_time(ss.clock)
if ss.t_slider != ss._sl:  # 사람이 슬라이더를 움직였으면 그 시각으로
    ss.clock = float(ss.t_slider.hour * 60 + ss.t_slider.minute)
ss.t_slider = ss._sl = to_time(ss.clock)
if ss.pop("_play_on", False):
    ss.playing = True
if ss.pop("_play_off", False):
    ss.playing = False
st.sidebar.slider("시각 (재생 중에는 멈추면 맞춰져요)", min_value=dtime(0, 0), max_value=dtime(23, 59),
                  step=timedelta(minutes=1), format="HH:mm", key="t_slider")
playing = st.sidebar.toggle("▶ 재생", key="playing")
speed = st.sidebar.select_slider("재생 속도 (1초당 분)", options=[0.5, 1, 2, 5, 10], value=1)
ss.last_tick = None if not playing else ss.get("last_tick")
t = ss.clock

st.sidebar.markdown("---")
market = st.sidebar.checkbox("장날 운행 포함", value=False)
day_types = ("평일", "장날") if market else ("평일",)
show_villages = st.sidebar.checkbox("리 표시 (권역 색)", value=True)
show_stops = st.sidebar.checkbox("정류장 이름 표시", value=True)
base_labels = st.sidebar.checkbox("배경 지도 지명 표시 (영문)", value=False)
st.sidebar.caption("시간표 기반 시뮬레이션이에요. 버스 위치는 실시간 GPS가 아니라 시간표 시각 사이를 "
                   "도로 거리 비율로 나눠 추정해요. 700번은 기계 05:50~22:30, 30분 간격, "
                   "시내까지 40분으로 가정했어요.")

# ================================================================ 차량·호출 정리 (매 화면 공통)
def housekeeping():
    for vid, sched in list(ss.fleet.items()):
        if t >= sched[-1][1]:  # 일정이 끝난 차는 다시 대기
            del ss.fleet[vid]
            log(f"{vid} 입암 차고지 복귀, 대기")


def busy_vehicles():
    req = ss.req
    busy = set(ss.fleet)
    if req and req.get("status") in ("pending", "approved") and req.get("vehicle"):
        busy.add(req["vehicle"])
    return busy


# ================================================================ 지도 그리기 도우미
def base_layers(lines, show_paths=True, with_buses=True):
    layers = []
    offsets = get_offsets(tuple(lines))
    info = db["info"]
    if show_paths:
        for line in lines:
            used = info[(info.line == line) & info.day_type.isin(day_types)].drop_duplicates("path_id")
            rows = [dict(path=offsets[(line, p)].round(6).tolist(), tip=LINE_DESC[line]) for p in used.path_id]
            layers.append(pdk.Layer("PathLayer", rows, get_path="path", get_color=LINE_COLORS[line],
                                    get_width=200, width_units='"meters"', width_min_pixels=3,
                                    cap_rounded=True, joint_rounded=True, pickable=True))
    layers += place_layers()
    buses = bus_positions(db, t, day_types, lines, offsets=offsets) if with_buses else pd.DataFrame()
    if not buses.empty:
        layers += bus_layers(buses)
    return layers, buses


def place_layers(faint=False):
    out = []
    if show_villages:
        v = db["villages"].copy()
        v["color"] = v.zone.map(ZONE_COLORS)
        v["tip"] = v.name + " · " + v.zone
        out.append(pdk.Layer("ScatterplotLayer", v, get_position=["lon", "lat"], get_fill_color="color",
                             get_radius=350, opacity=0.12 if faint else 0.25, pickable=True))
        out.append(pdk.Layer("TextLayer", v, get_position=["lon", "lat"], get_text="name", get_size=13,
                             get_color=[60, 60, 60], **TEXT_OPTS, get_pixel_offset=[0, -14]))
    if show_stops:
        sp = db["stops"][db["stops"].kind == "stop"].copy()
        sp["tip"] = sp.name + " 정류장 · " + sp.note.fillna("")
        out.append(pdk.Layer("ScatterplotLayer", sp, get_position=["lon", "lat"], get_fill_color=[255, 255, 255],
                             get_line_color=[80, 80, 80], stroked=True, line_width_min_pixels=1,
                             get_radius=120, pickable=True))
        vnames = set(db["villages"].name)  # 리 이름과 겹치는 정류장은 글자 생략
        lab = sp[~(sp.name.str.split("(").str[0] + "리").isin(vnames)]
        out.append(pdk.Layer("TextLayer", lab, get_position=["lon", "lat"], get_text="name", get_size=11,
                             get_color=[90, 90, 90], **TEXT_OPTS, get_pixel_offset=[0, 12]))
    hubs = db["stops"][db["stops"].kind == "hub"].copy()
    hubs["tip"] = hubs.name + " · " + hubs.note.fillna("")
    hubs["short"] = hubs.name.str.split("(").str[0]
    out.append(pdk.Layer("ScatterplotLayer", hubs, get_position=["lon", "lat"], get_fill_color=[0, 0, 0],
                         get_radius=220, pickable=True))
    out.append(pdk.Layer("TextLayer", hubs, get_position=["lon", "lat"], get_text="short", get_size=15,
                         get_color=[0, 0, 0], **TEXT_OPTS, get_pixel_offset=[0, 18]))
    return out


def bus_layers(buses):
    buses = buses.copy()
    buses["color"] = buses.line.map(LINE_COLORS)
    buses["tip"] = (buses.label + " | " + buses.status + " · " + buses.prev + " → " + buses.next + " "
                    + buses.next_time + " " + buses.note)
    return [pdk.Layer("ScatterplotLayer", buses, get_position=["lon", "lat"], get_fill_color="color",
                      get_line_color=[255, 255, 255], line_width_min_pixels=2, stroked=True,
                      get_radius=450, pickable=True),
            pdk.Layer("TextLayer", buses, get_position=["lon", "lat"], get_text="line", get_size=12,
                      get_color=[255, 255, 255], **{**TEXT_OPTS, "outline_width": 0})]


def route_layers(plan):
    """선택된 경로를 검은 선으로: DRT 구간(굵게), 버스 구간(점선 대신 얇게)"""
    rows = [dict(path=plan["ride_pts"], w=260, tip="DRT 탑승 구간")]
    b = plan["bus"]
    if b and b[3]:  # 770·마을버스: 시간표 경로에서 입암 → 기계 부분만 잘라서
        tr = db["info"].set_index("trip_id").loc[b[3]]
        rows.append(dict(path=drt.path_slice(db["paths"][tr.path_id], b[4], b[5]), w=120,
                         tip=f"{bus_name(plan)} 구간"))
    o = db["stops"].set_index("stop_id")
    pts = pd.DataFrame([
        dict(lon=o.loc[plan["origin"], "lon"], lat=o.loc[plan["origin"], "lat"], label="탑승",
             tip=f"탑승 {min_to_hm(plan['pickup'])}"),
        dict(lon=o.loc[plan["hub"], "lon"], lat=o.loc[plan["hub"], "lat"],
             label="하차" if not b else "환승", tip=f"DRT 하차 {min_to_hm(plan['drop'])}"),
    ])
    return [pdk.Layer("PathLayer", rows, get_path="path", get_color=[0, 0, 0], get_width="w",
                      width_units='"meters"', width_min_pixels=4, cap_rounded=True, joint_rounded=True,
                      pickable=True),
            pdk.Layer("ScatterplotLayer", pts, get_position=["lon", "lat"], get_fill_color=[255, 255, 255],
                      get_line_color=[0, 0, 0], stroked=True, line_width_min_pixels=3, get_radius=300,
                      pickable=True),
            pdk.Layer("TextLayer", pts, get_position=["lon", "lat"], get_text="label", get_size=14,
                      get_color=[0, 0, 0], **TEXT_OPTS, get_pixel_offset=[0, -22])]


def home_point(origin):
    """내 위치 = 호출한 마을(리)의 중심 좌표. 리가 아닌 정류장(골안·방흥)은 정류장 좌표"""
    name = origin_name(origin)
    v = db["villages"].set_index("name")
    if name in v.index:
        return [float(v.loc[name, "lon"]), float(v.loc[name, "lat"])]
    o = db["stops"].set_index("stop_id")
    return [float(o.loc[origin, "lon"]), float(o.loc[origin, "lat"])]


def stop_point(sid):
    o = db["stops"].set_index("stop_id")
    return [float(o.loc[sid, "lon"]), float(o.loc[sid, "lat"])]


def me_layer(pos):
    """파란 점 + '내 위치' 글자"""
    if pos is None:
        return []
    df = pd.DataFrame([dict(lon=pos[0], lat=pos[1], label="내 위치", tip="내 위치")])
    return [pdk.Layer("ScatterplotLayer", df, get_position=["lon", "lat"], get_fill_color=[30, 110, 255],
                      get_line_color=[255, 255, 255], stroked=True, line_width_min_pixels=3, get_radius=280,
                      radius_min_pixels=7, pickable=True),
            pdk.Layer("TextLayer", df, get_position=["lon", "lat"], get_text="label", get_size=13,
                      get_color=[30, 110, 255], **TEXT_OPTS, get_pixel_offset=[0, -20])]


def drt_layer(only=None):
    rows = []
    for vid, sched in ss.fleet.items():
        if only and vid != only:
            continue
        st_ = drt.vehicle_state(sched, t)
        if st_:
            rows.append(dict(lon=st_[1][0], lat=st_[1][1], id=vid, tip=f"{vid} · {st_[0]} · 탑승 {st_[2]}명"))
    if not rows:
        return []
    df = pd.DataFrame(rows)
    return [pdk.Layer("ScatterplotLayer", df, get_position=["lon", "lat"], get_fill_color=[20, 20, 20],
                      get_line_color=[255, 215, 0], stroked=True, line_width_min_pixels=3, get_radius=420,
                      pickable=True),
            pdk.Layer("TextLayer", df, get_position=["lon", "lat"], get_text="id", get_size=12,
                      get_color=[0, 0, 0], **TEXT_OPTS, get_pixel_offset=[0, 22])]


def show_map(layers, height=560, center=(129.16, 36.17), zoom=10.4):
    st.pydeck_chart(pdk.Deck(layers=layers, initial_view_state=pdk.ViewState(
        longitude=center[0], latitude=center[1], zoom=zoom), tooltip={"text": "{tip}"},
        map_provider="carto",
        map_style="light" if base_labels else
        "https://basemaps.cartocdn.com/gl/positron-nolabels-gl-style/style.json"), height=height)


def bus_name(plan):
    b = plan["bus"]
    if not b:
        return ""
    if b[3] is None:
        return "700번"
    return ("770번" if b[3].startswith("770") else "마을버스") + f" (입암 {min_to_hm(b[0])} 출발)"


def dest_name(code):
    return {v: k for k, v in drt.DESTS.items()}[code]


def origin_name(code):
    return {v: k for k, v in drt.ORIGINS.items()}[code]


def plan_steps(plan):
    """경로를 주민이 읽기 쉬운 단계로"""
    steps = [f"🚐 **{min_to_hm(plan['pickup'])}** {origin_name(plan['origin'])}에서 DRT 탑승",
             f"📍 **{min_to_hm(plan['drop'])}** {HUB_NAME[plan['hub']]} 도착 (DRT {plan['ride']:.0f}분)"]
    if plan["bus"]:
        b = plan["bus"]
        steps.append(f"🚌 **{min_to_hm(b[0])}** {bus_name(plan) if b[3] else '700번 (기계 출발)'} 탑승 "
                     f"(환승 대기 {b[0] - plan['drop']:.0f}분)")
        steps.append(f"🏁 **{min_to_hm(plan['arrive'])}** {dest_name(plan['dest'])} 도착")
    return steps


# ================================================================ 화면 1: 버스 현황
def screen_bus():
    st.title("🚌 죽장면 버스 현황")
    st.subheader(f"🕒 {min_to_hm(t)}")
    picked = st.pills("노선 (누르면 그 노선만 보여요 · 한 번 더 누르면 전체)", list(LINE_COLORS),
                      format_func=lambda k: f"{LINE_EMOJI[k]} {LINE_DESC[k]}", selection_mode="single",
                      key="picked")
    lines = [picked] if picked else list(LINE_COLORS)
    layers, buses = base_layers(lines)
    layers += drt_layer()
    show_map(layers, height=620)
    c1, c2, c3 = st.columns([2, 1, 1])
    with c1:
        st.markdown(f"**지금 운행 중인 버스: {len(buses)}대**")
        if buses.empty:
            st.info("이 시각엔 지도 안을 달리는 버스가 없어요.")
        else:
            st.dataframe(buses[["line", "label", "status", "prev", "next", "next_time"]].rename(columns=dict(
                line="노선", label="운행", status="상태", prev="직전/현재", next="다음 정류장", next_time="도착 예정")),
                hide_index=True, width="stretch")
    for col, sid, name in ((c2, "IA", "입암"), (c3, "GG", "기계")):
        with col:
            st.markdown(f"**{name}에서 곧 출발**")
            st.dataframe(departures(db, sid, t, day_types).rename(columns=dict(dep="출발", line="노선",
                                                                                label="운행")),
                         hide_index=True, width="stretch")


# ================================================================ 화면 2: 주민 앱
def screen_resident():
    st.title("📱 타보소 · 자율주행 DRT")
    st.caption(f"🕒 지금 {min_to_hm(t)}")
    r = ss.req
    left, right = st.columns([1, 2])

    # ---- 1) 호출 전: 입력
    if r is None:
        with left:
            st.markdown("#### 어디로 가세요?")
            o = st.selectbox("출발 마을", list(drt.ORIGINS), index=list(drt.ORIGINS).index("석계리"))
            d = st.selectbox("목적지", list(drt.DESTS))
            # 시간 입력칸은 직접 타이핑하면 자릿수가 밀려서, 시·분을 골라서 넣게 한다
            tdef = min(int(t) + 120, 23 * 60 + 50)
            st.markdown("도착 희망 시각")
            ch, cm = st.columns(2)
            hh = ch.selectbox("시", list(range(24)), index=tdef // 60, format_func=lambda h: f"{h}시",
                              label_visibility="collapsed")
            mm = cm.selectbox("분", list(range(0, 60, 10)), index=(tdef % 60) // 10,
                              format_func=lambda m: f"{m:02d}분", label_visibility="collapsed")
            if st.button("🚐 DRT 호출하기", type="primary", width="stretch"):
                call(drt.ORIGINS[o], drt.DESTS[d], hh * 60 + mm)
                st.rerun()
        with right:
            layers, _ = base_layers(list(LINE_COLORS))
            show_map(layers + me_layer(home_point(drt.ORIGINS[o])))
        return

    status = r["status"]
    # ---- 2) 서비스 불가 / 거절
    if status in ("no_service", "rejected"):
        with left:
            st.error("😥 지금은 가능한 DRT 서비스가 없어요.")
            st.write(r.get("reason", ""))
            if st.button("처음으로", width="stretch"):
                ss.req = None
                st.rerun()
        with right:
            show_map(base_layers(list(LINE_COLORS))[0])
        return

    plan = r["plan"]
    # ---- 3) 관제센터 승인 대기
    if status == "pending":
        with left:
            st.info("⏳ 관제센터에서 호출을 확인하고 있어요…")
            st.caption("왼쪽 메뉴의 **🖥️ 관제센터** 화면에서 승인하거나 거절할 수 있어요.")
            if st.button("호출 취소", width="stretch"):
                log(f"호출 #{r['no']} 주민이 취소")
                ss.req = None
                st.rerun()
        with right:
            show_map(base_layers(list(LINE_COLORS))[0] + me_layer(home_point(plan["origin"])))
        return

    # ---- 4) 승인됨: 검은 경로만 보여주고 시작할지 묻기
    if status == "approved":
        with left:
            st.success("✅ 관제센터가 배차를 확정했어요")
            st.markdown(f"**{origin_name(plan['origin'])} → {dest_name(plan['dest'])}**  \n"
                        f"희망 {min_to_hm(plan['T'])} · 예상 도착 **{min_to_hm(plan['arrive'])}**")
            for s in plan_steps(plan):
                st.markdown(s)
            st.markdown("---")
            st.markdown("#### 이 경로로 시작할까요?")
            y, n = st.columns(2)
            if y.button("예", type="primary", width="stretch"):
                ss.fleet[r["vehicle"]] = drt.schedule(plan, road)
                ss.setdefault("fleet_hub", {})[r["vehicle"]] = {"hub": plan["hub"]}
                r["status"] = "active"
                log(f"호출 #{r['no']} 주민 확정 → {r['vehicle']} 출발 준비")
                ss._play_on = True  # 진행 화면은 시간이 흐르게
                st.rerun()
            if n.button("아니요", width="stretch"):
                log(f"호출 #{r['no']} 주민이 경로를 거절 → {r['vehicle']} 배차 취소")
                ss.req = None
                st.rerun()
        with right:
            show_map(place_layers(faint=True) + route_layers(plan)  # 다른 노선은 숨김
                     + me_layer(home_point(plan["origin"])))
        return

    # ---- 5) 진행 중
    b = plan["bus"]
    vs = drt.vehicle_state(ss.fleet.get(r["vehicle"], []), t)
    extra, me = [], None
    with left:
        st.markdown(f"**{origin_name(plan['origin'])} → {dest_name(plan['dest'])}** · "
                    f"예상 도착 **{min_to_hm(plan['arrive'])}**")
        if t < plan["pickup"]:
            st.info(f"🚐 DRT({r['vehicle']})가 오고 있어요 — **{plan['pickup'] - t:.0f}분 뒤** "
                    f"{origin_name(plan['origin'])} 도착")
            if vs:
                st.caption(f"차량 상태: {vs[0]}")
            me = home_point(plan["origin"])
        elif t < plan["drop"]:
            me = vs[1] if vs else home_point(plan["origin"])  # DRT와 같이 움직임
            st.info(f"🚐 DRT 타고 이동 중 — {HUB_NAME[plan['hub']]} **{min_to_hm(plan['drop'])}** 도착 예정")
        elif b and t < b[0]:
            st.warning(f"🚏 {HUB_NAME[plan['hub']]}에서 내렸어요. **{bus_name(plan) or '700번'}**이 "
                       f"**{b[0] - t:.0f}분 뒤**에 와요.")
            extra, _ = linked_bus(plan, waiting=True)
            me = stop_point(plan["hub"])
        elif b and t < plan["arrive"]:
            st.info(f"🚌 {bus_name(plan) or '700번'} 타고 이동 중 — {dest_name(plan['dest'])} "
                    f"**{min_to_hm(plan['arrive'])}** 도착 예정")
            extra, bpos = linked_bus(plan, waiting=False)
            me = bpos  # 버스와 같이 움직임 (지도 밖이면 표시 안 함)
        else:
            st.success(f"🏁 {dest_name(plan['dest'])}에 도착했어요! ({min_to_hm(plan['arrive'])})")
            me = stop_point(plan["dest"]) if plan["dest"] in ("IA", "GG") else None
            if r["status"] != "done":
                r["status"] = "done"
                log(f"호출 #{r['no']} 승객 목적지 도착")
            if st.button("처음으로", width="stretch"):
                ss.req = None
                ss._play_off = True
                st.rerun()
        st.markdown("---")
        for s in plan_steps(plan):
            st.markdown(s)
    with right:
        show_map(place_layers(faint=True) + route_layers(plan) + extra + drt_layer(only=r["vehicle"])
                 + me_layer(me))


def linked_bus(plan, waiting):
    """환승할 버스 위치 표시 (770·마을버스는 시간표 위치, 700번은 지도 밖)"""
    b = plan["bus"]
    if b[3] is None:
        st.caption("700번은 포항 시내에서 오는 버스라 지도에 위치가 나오지 않아요 (시간표 가정).")
        return [], None
    line = "770" if b[3].startswith("770") else "마을버스"
    bp = bus_positions(db, t, ("평일",), [line])
    bp = bp[bp.trip_id == b[3]]
    if bp.empty:
        if waiting:
            st.caption("버스가 아직 출발 전이에요.")
        else:
            st.caption("버스가 지도 밖(시내 구간)을 달리고 있어요.")
        return [], None
    r0 = bp.iloc[0]
    st.caption(f"버스 위치: {r0.status} · {r0.prev} → {r0.next} {r0.next_time}")
    return bus_layers(bp), [float(r0.lon), float(r0.lat)]


def call(origin, dest, T):
    """호출 접수: 경로 계산 → 빈 차 확인 → 관제센터로 전달"""
    ss.req_no += 1
    no = ss.req_no
    plan = drt.plan_trip(db, road, origin, dest, T, t)
    if plan is None:
        ss.req = dict(no=no, status="no_service", reason="이 시간에 이어서 탈 수 있는 버스가 없어요.")
        log(f"호출 #{no} 연결 버스 없음 → 서비스 불가")
        return
    hubs_now = {k: v.get("hub") for k, v in ss.get("fleet_hub", {}).items() if k in ss.fleet}
    vid = drt.choose_vehicle(plan, busy_vehicles(), "GG" in hubs_now.values())
    if vid is None:
        reason = ("기계까지 가는 차가 이미 운행 중이에요." if plan["hub"] == "GG" else "빈 차량이 없어요.")
        ss.req = dict(no=no, status="no_service", reason=reason, plan=plan)
        log(f"호출 #{no} {reason} → 서비스 불가")
        return
    ss.req = dict(no=no, status="pending", plan=plan, vehicle=vid)
    log(f"호출 #{no} 접수: {origin_name(origin)} → {dest_name(dest)}, 희망 {min_to_hm(T)} → 관제 승인 대기")
    if ss.get("auto_ok_v"):
        ss.req["status"] = "approved"
        log(f"호출 #{no} 자동 승인 ({vid})")


# ================================================================ 화면 3: 관제센터
def screen_control():
    st.title("🖥️ DRT 관제센터")
    fleet = drt.active_fleet(t)
    busy = busy_vehicles()
    m1, m2, m3, m4 = st.columns(4)
    m1.metric("시각", min_to_hm(t))
    m2.metric("운행 가능 차량", f"{len(fleet)}대", "심야 1대 운영" if len(fleet) == 1 else None)
    m3.metric("배차 중", f"{len([v for v in fleet if v['id'] in busy])}대")
    r = ss.req
    m4.metric("승인 대기 호출", "1건" if r and r["status"] == "pending" else "0건")
    # 다른 화면으로 가면 위젯 값이 지워지므로, 따로 저장해 둔 값(auto_ok_v)을 쓴다
    st.toggle("자동 승인 (시연용)", value=ss.get("auto_ok_v", False), key="auto_ok_w",
              on_change=lambda: ss.__setitem__("auto_ok_v", ss.auto_ok_w))

    left, right = st.columns([1, 2])
    with left:
        st.markdown("#### 📨 호출")
        if r and r.get("plan") and r["status"] in ("pending", "approved", "active", "done"):
            p = r["plan"]
            box = st.container(border=True)
            box.markdown(f"**#{r['no']}** {origin_name(p['origin'])} → {dest_name(p['dest'])} "
                         f"· 희망 {min_to_hm(p['T'])}  \n상태: **{dict(pending='승인 대기', approved='승인됨(주민 확인 중)', active='운행 중', done='완료')[r['status']]}** · 배정 {r['vehicle']}")
            comp = " / ".join(f"{HUB_NAME[k]} 경로 {min_to_hm(v)} 도착" for k, v in p["compare"].items())
            box.caption(f"계산: {comp}")
            box.markdown(f"**선택: {HUB_NAME[p['hub']]} 경로** — {p['why']}")
            for s in plan_steps(p):
                box.markdown(s)
            box.caption(f"차고지 출발 {min_to_hm(p['leave_depot'])} · 접근 {p['approach']:.0f}분")
            if r["status"] == "pending":
                a, b = box.columns(2)
                if a.button("✅ 승인", type="primary", width="stretch"):
                    r["status"] = "approved"
                    log(f"호출 #{r['no']} 관제 승인 ({r['vehicle']})")
                    st.rerun()
                if b.button("❌ 거절", width="stretch"):
                    r["status"] = "rejected"
                    r["reason"] = "관제센터가 지금은 배차할 수 없다고 판단했어요."
                    log(f"호출 #{r['no']} 관제 거절")
                    st.rerun()
        else:
            st.caption("들어온 호출이 없어요. 📱 주민 앱 화면에서 DRT를 불러 보세요.")

        st.markdown("#### 🚐 차량")
        rows = []
        for v in drt.VEHICLES:
            sched = ss.fleet.get(v["id"])
            vs = drt.vehicle_state(sched, t) if sched else None
            on = v in fleet
            if vs:
                state, pax = vs[0], vs[2]
            elif r and r.get("vehicle") == v["id"] and r["status"] in ("pending", "approved"):
                state, pax = "배차 예약(대기)", 0
            else:
                state, pax = ("대기 (입암 차고지)" if on else "휴차 (심야)"), 0
            dest = HUB_NAME.get(ss.get("fleet_hub", {}).get(v["id"], {}).get("hub"), "-") if sched else "-"
            rows.append(dict(차량=v["id"], 역할=v["role"], 상태=state, 탑승=f"{pax}명", 목적지=dest))
        st.dataframe(pd.DataFrame(rows), hide_index=True, width="stretch")
    with right:
        layers, _ = base_layers(list(LINE_COLORS), with_buses=True)
        if r and r.get("plan") and r["status"] in ("pending", "approved", "active"):
            layers += route_layers(r["plan"])
        show_map(layers + drt_layer())
        st.markdown("#### 📝 기록")
        st.dataframe(pd.DataFrame(ss.log[:30] or [dict(시각="", 내용="")]), hide_index=True, width="stretch")


# ================================================================ 실행
# 재생 중이면 화면 본문만 1초마다 다시 그린다 (사이드바 슬라이더는 멈추면 맞춰짐)
@st.fragment(run_every=1 if playing else None)
def main():
    global t
    if playing:
        now = time.time()
        if ss.last_tick is not None:
            ss.clock = (ss.clock + speed * (now - ss.last_tick)) % 1440
        ss.last_tick = now
    t = ss.clock
    housekeeping()
    {"🚌 버스 현황": screen_bus, "📱 주민 앱 (타보소)": screen_resident, "🖥️ 관제센터": screen_control}[screen]()


main()
