"""발표용 화면: 지금 나가면, 언제 돌아올까?
실행:  streamlit run presentation/app.py   (Pohang_DRT 폴더에서)
"""
import datetime as dt
import json

import pandas as pd
import pydeck as pdk
import streamlit as st

import trip

st.set_page_config(page_title="지금 나가면 언제 돌아올까", page_icon="🚌", layout="wide")

ORANGE, BLUE, INK = "#E0662A", "#2463D6", "#17242B"
KIND_COLOR = {"집에서 대기": "#E6E0D3", "버스": INK, "환승 대기": ORANGE, "시내 볼일": BLUE, "귀가 불가": "#F3C29C"}
SEV = [("~4시간", [243, 194, 156]), ("~6시간", [236, 154, 98]), ("~8시간", [224, 102, 42]),
       ("8시간+", [184, 70, 26]), ("귀가 불가", [90, 101, 109])]
FONT = '"Malgun Gothic, Apple SD Gothic Neo, Noto Sans CJK KR, sans-serif"'
TEXT_OPTS = dict(character_set='"auto"', font_family=FONT, size_units='"pixels"',
                 font_settings={"sdf": True}, outline_width=4, outline_color=[255, 255, 255])


def hm(m):
    m = int(round(m))
    return f"{m // 60 % 24:02d}:{m % 60:02d}"


def dur(m):
    m = int(round(m))
    h, r = divmod(m, 60)
    return (f"{h}시간 {r}분" if r else f"{h}시간") if h else f"{r}분"


@st.cache_resource
def get_data():
    conns, names, db = trip.build_connections()
    legs = json.load(open(trip.ROOT / "data" / "legs.json", encoding="utf-8"))
    roads, seen = [], set()
    for k, v in legs.items():
        a, b = k.split("|")
        if {"CH", "MA"} & {a, b} or frozenset([a, b]) in seen:
            continue
        seen.add(frozenset([a, b]))
        roads.append({"path": v})
    return conns, names, db["stops_all"], roads


conns, NAMES, STOPS, ROADS = get_data()

# ── 입력 ─────────────────────────────────────────
st.title("지금 나가면, 언제 돌아올까?")
st.caption("죽장면 마을에서 포항 시내까지, **지금 있는 버스만** 타고 가서 볼일을 보고 돌아오는 하루")

c1, c2, c3, c4, c5 = st.columns([1, 1, 1, 1, 1.4])
if "hh" not in st.session_state:
    st.session_state.hh, st.session_state.mm = 9, 0


def set_now():
    now = dt.datetime.now()
    m = min(20 * 60 + 55, max(5 * 60, round((now.hour * 60 + now.minute) / 5) * 5))
    st.session_state.hh, st.session_state.mm = m // 60, m % 60


c1.selectbox("출발 시", list(range(5, 21)), key="hh", format_func=lambda h: f"{h:02d}시")
c2.selectbox("분", list(range(0, 60, 5)), key="mm", format_func=lambda m: f"{m:02d}분")
c3.selectbox("시내 볼일", [30, 60, 120], index=1, key="stay", format_func=dur)
jang = c4.toggle("장날", value=False)
c5.write("")
c5.button("지금 시각으로", on_click=set_now)

t0 = st.session_state.hh * 60 + st.session_state.mm
stay = st.session_state.stay
plans = [trip.day_plan(conns, v, t0, stay, jang) for v in trip.VILLAGES]

# ── 요약 숫자 ─────────────────────────────────────
ok = [p for p in plans if p["ok"] and p["back"]]
no_go = sum(not p["ok"] for p in plans)
no_back = sum(p["ok"] and not p["back"] for p in plans)
wait = lambda p: sum(b - a for a, b, k, _ in trip.segments(p, t0) if k in ("집에서 대기", "환승 대기"))  # noqa: E731
m1, m2, m3, m4 = st.columns(4)
m1.metric(f"귀가까지 평균 (돌아올 수 있는 {len(ok)}곳)", dur(sum(p["home"] - t0 for p in ok) / len(ok)) if ok else "—")
m2.metric("그중 버스 기다리는 시간", dur(sum(map(wait, ok)) / len(ok)) if ok else "—")
m3.metric("오늘 시내에 못 가는 마을", f"{no_go}곳 / 15")
m4.metric("시내는 가도 버스로 못 돌아오는 마을", f"{no_back}곳 / 15")

st.markdown(f"### {hm(t0)}에 집을 나설 준비가 됐다면")
left, right = st.columns([1.7, 1])

# ── 간트 차트 (HTML로 직접 그린다: Altair/pyarrow 없이 동작) ──────────────
T0, T1 = 300, 1440
order = list(trip.VILLAGES)
X = lambda m: (min(max(m, T0), T1) - T0) / (T1 - T0) * 100
STYLE = {"집에서 대기": "background:#E6E0D3;top:8px;height:8px;border-radius:4px",
         "걷기": "background:#9AA3A9;top:5px;height:12px",
         "버스": f"background:{INK}", "환승 대기": f"background:{ORANGE}", "시내 볼일": f"background:{BLUE}",
         "귀가 불가": f"background:repeating-linear-gradient(135deg,{ORANGE} 0 6px,transparent 6px 12px);opacity:.75"}
legend = "".join(f'<span style="margin-right:18px"><i style="display:inline-block;width:22px;height:12px;'
                 f'border-radius:3px;vertical-align:-1px;margin-right:6px;{STYLE[k].split(";top")[0]}"></i>{lab}</span>'
                 for k, lab in [("집에서 대기", "집에서 버스 기다림"), ("걷기", "정류장까지 걷기"), ("버스", "버스 타는 중"), ("환승 대기", "정류장·시내에서 대기"),
                                ("시내 볼일", "시내 볼일"), ("귀가 불가", "그날 버스로 귀가 불가")])
ticks = "".join(f'<span style="position:absolute;left:{X(h * 60)}%;transform:translateX(-50%)">{h}시</span>'
                for h in range(6, 24, 2))
grid = "".join(f'<div style="position:absolute;top:0;bottom:0;left:{X(h * 60)}%;width:1px;background:#E8E2D6"></div>'
               for h in range(6, 25))
html = [f'<div style="font-size:14px;color:#5A656D;margin-bottom:10px">{legend}</div>',
        '<div style="display:grid;grid-template-columns:70px 1fr 220px;gap:10px;color:#5A656D;font-size:13px">'
        f'<span></span><div style="position:relative;height:20px">{ticks}</div><span style="text-align:right">귀가</span></div>']
for p in plans:
    segs = trip.segments(p, t0) if p["ok"] else [(t0, T1, "귀가 불가", "오늘 시내행 버스 없음")]
    bars = "".join(f'<div title="{lab} {hm(a)}–{hm(b)}" style="position:absolute;top:0;height:100%;left:{X(a)}%;'
                   f'width:{X(b) - X(a)}%;border-radius:3px;{STYLE[k]}"></div>' for a, b, k, lab in segs)
    if not p["ok"]:
        right_txt = f'<b style="color:{ORANGE}">시내행 없음</b>'
    elif not p["back"]:
        ia = f' <span style="color:#5A656D;font-weight:400">(입암 {hm(p["ia"])}까지만)</span>' if p.get("ia") else ""
        right_txt = f'시내 {hm(p["go"]["arr"])}<br><b style="color:{ORANGE}">귀가 불가</b>{ia}'
    else:
        right_txt = f'시내 {hm(p["go"]["arr"])}<br>귀가 <b>{hm(p["home"])}</b>'
    html.append('<div style="display:grid;grid-template-columns:70px 1fr 220px;gap:10px;align-items:center;height:50px">'
                f'<b style="font-size:17px">{p["village"]}</b>'
                f'<div style="position:relative;height:22px">{grid}{bars}'
                f'<div style="position:absolute;top:-6px;bottom:-6px;left:{X(t0)}%;width:2px;background:{ORANGE}"></div></div>'
                f'<span style="text-align:right;font-size:14px;line-height:1.25">{right_txt}</span></div>')
with left:
    st.markdown("".join(html), unsafe_allow_html=True)
    st.caption("세로 주황선 = 출발 준비 시각 · 빗금 = 볼일은 끝났는데 **그날 돌아오는 버스가 없어** 집에 못 감")

# ── 지도 + 선택 마을 일정 ────────────────────────────
OFFSET = {"골안": [26, -4], "방흥": [26, 8], "합덕": [-26, -10], "현내": [-24, -12], "침곡": [24, 6], "매현": [0, -18], "감곡": [26, 0]}


def sev(p):
    if not (p["ok"] and p["back"]):
        return 4
    h = (p["home"] - t0) / 60
    return 0 if h <= 4 else 1 if h <= 6 else 2 if h <= 8 else 3


with right:
    sel = st.selectbox("마을 자세히 보기", order, index=order.index("석계"))
    pts = pd.DataFrame([dict(name=p["village"], lon=STOPS.lon[trip.VILLAGES[p["village"]][0][0]],
                             lat=STOPS.lat[trip.VILLAGES[p["village"]][0][0]], color=SEV[sev(p)][1] + [235],
                             r=650 if p["village"] == sel else 420,
                             off=OFFSET.get(p["village"], [0, -18]),
                             tip=f"{p['village']}: " + ("못 감" if not p["ok"] else "귀가 불가" if not p["back"] else f"귀가 {hm(p['home'])}"))
                        for p in plans])
    hubs = pd.DataFrame([dict(name=n, lon=STOPS.lon[s], lat=STOPS.lat[s]) for n, s in (("입암", "IA"), ("기계", "GG"))])
    layers = [
        pdk.Layer("PathLayer", ROADS, get_path="path", get_color=[200, 192, 178], width_min_pixels=3),
        pdk.Layer("ScatterplotLayer", pts, get_position=["lon", "lat"], get_fill_color="color", get_radius="r",
                  stroked=True, get_line_color=[23, 36, 43], line_width_min_pixels=1, pickable=True),
        pdk.Layer("TextLayer", pts, get_position=["lon", "lat"], get_text="name", get_size=13,
                  get_color=[23, 36, 43], get_pixel_offset="off", **TEXT_OPTS),
        pdk.Layer("ScatterplotLayer", hubs, get_position=["lon", "lat"], get_fill_color=[23, 36, 43], get_radius=380),
        pdk.Layer("TextLayer", hubs, get_position=["lon", "lat"], get_text="name", get_size=15,
                  get_color=[23, 36, 43], get_pixel_offset=[0, 20], **TEXT_OPTS),
    ]
    st.pydeck_chart(pdk.Deck(layers=layers, initial_view_state=pdk.ViewState(longitude=129.11, latitude=36.18, zoom=10.2),
                             map_provider="carto", tooltip={"text": "{tip}"},
                             map_style="https://basemaps.cartocdn.com/gl/positron-nolabels-gl-style/style.json"),
                    height=380)
    st.caption("  ".join(f"● {n}" for n, _ in SEV) + "  (지금부터 귀가까지)")

    p = next(q for q in plans if q["village"] == sel)
    st.markdown(f"#### {sel}에서 출발")
    if not p["ok"]:
        st.warning(f"{hm(t0)} 이후로는 오늘 시내에 갈 수 있는 버스가 없다.")
    else:
        steps, cur = [], t0

        def ride(legs, first):
            global cur
            for i, g in enumerate(legs):
                if g["dep"] > cur:
                    steps.append((hm(cur), f"{NAMES[g['frm']] + '에서' if i else first} {dur(g['dep'] - cur)} 대기"))
                steps.append((hm(g["dep"]), f"{NAMES[g['frm']]} → **{g['line']}** 탑승"))
                cur = g["arr"]
        if p["go"]["walk"]:
            d0 = p["go"]["legs"][0]["dep"] - p["go"]["walk"]
            if d0 > cur:
                steps.append((hm(cur), f"집에서 {dur(d0 - cur)} 대기"))
            steps.append((hm(d0), f"{NAMES[p['go']['stop']]}까지 걷기 ({dur(p['go']['walk'])})"))
            cur = p["go"]["legs"][0]["dep"]
        ride(p["go"]["legs"], "집에서")
        steps += [(hm(p["go"]["arr"]), "포항 시내 도착"), (hm(p["go"]["arr"]), f":blue[**볼일 {dur(stay)}**]")]
        cur = p["free"]
        if p["back"]:
            ride(p["back"]["legs"], "시내에서")
            if p["back"]["walk"]:
                steps.append((hm(cur), f"{NAMES[p['back']['stop']]}에서 집까지 걷기 ({dur(p['back']['walk'])})"))
            steps.append((hm(p["home"]), f"**{sel} 도착** (지금부터 {dur(p['home'] - t0)})"))
        else:
            steps.append((hm(p["free"]), ":orange[**마을로 돌아오는 버스가 끊겼다**]"))
            if p.get("ia"):
                steps.append((hm(p["ia"]), f"막차로 입암까지는 올 수 있다 (거기서 {sel}까지 가는 버스 없음)"))
        st.markdown("\n".join(f"- `{a}` {b}" for a, b in steps))

st.caption("평일 기준(장날을 켜면 장날 추가편 포함). 2026.1.1 시행 기계지선·죽장 희망버스 시간표. 버스끼리는 같은 시각이면 바로 갈아탄다고 가정"
           "(실제보다 유리). 770번 기계→시내 30분, 700번은 기계↔시내 05:50~22:30 30분 간격·40분 소요로 가정. "
           "희망버스 입암 귀환 시각 일부 추정. 770번·마을버스는 TAGO 노선 정류소 목록의 중간 정류장에도 선다고 보고 시각은 거리로 추정. 희망버스는 시간표에 적힌 정류장만(희망② 17:20편 CALL 포함). 감곡은 감곡입구(국도변)까지 걸어서 30분도 고려. 상옥·하옥(청하 생활권, 580번) 제외. DRT 없이 지금 버스만으로 계산.")
