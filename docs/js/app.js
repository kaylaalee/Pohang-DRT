/* 죽장면 DRT 운영관제시스템 — 화면 로직
 * drt.db(SQLite)를 sql.js로 열고, engine.js(배차 엔진)로 하루를 진행하며
 * 배차·탑승·하차·알람을 dispatch_log / alarms 표에 INSERT 한다. KPI는 SQL로 계산.
 */
(async function () {
  "use strict";
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const hm = DRT.hm;
  const VCOL = { "DRT-1": "#5aa2f7", "DRT-2": "#43c38c", "DRT-3": "#e2b440", "DRT-4": "#a78bfa", "DRT-5": "#f07fb4" };
  const END = 23 * 60 + 30;

  // ---------------------------------------------------------------- DB 열기
  const SQL = await initSqlJs({ locateFile: (f) => `lib/sqljs/${f}` });
  let db;
  try {
    const buf = await (await fetch("drt.db")).arrayBuffer();
    db = new SQL.Database(new Uint8Array(buf));
  } catch (e) {
    $("#loading").innerHTML = `<div style="max-width:520px;line-height:1.8">drt.db 로드 실패<br>
      로컬 파일로 직접 연 경우 브라우저 보안 정책으로 차단됩니다.<br>
      <code>cd docs && python -m http.server</code> 후 localhost:8000 으로 접속하세요.</div>`;
    return;
  }
  db.create_function("hm", (m) => (m == null ? null : hm(m)));

  function rows(sql, params) {
    const st = db.prepare(sql);
    if (params) st.bind(params);
    const out = [];
    while (st.step()) out.push(st.getAsObject());
    st.free();
    return out;
  }
  const scalar = (sql, params) => { const r = rows(sql, params)[0]; return r ? Object.values(r)[0] : null; };
  const run = (sql, params) => db.run(sql, params);

  // 설정값
  const prm = Object.fromEntries(rows("SELECT key, value FROM params").map((r) => [r.key, r.value]));
  Object.assign(DRT.P, {
    CAP: +prm.capacity, BOARD: +prm.boarding_min, TRANSFER: +prm.transfer_min, MAX_DETOUR: +prm.max_detour_min,
    MAX_HUB_WAIT: +prm.max_hub_wait_min, BUS_CHOICES: +prm.bus_choices, LAMBDA: +prm.lambda,
    RETRY_BACK: JSON.parse(prm.retry_back), DAY_START: +prm.day_start,
  });
  const N_VEH = +prm.n_vehicles;
  const WALK = +prm.walk_m_per_min;

  // 네트워크
  const T = {}, K = {};
  for (const r of rows("SELECT from_id, to_id, minutes, km FROM travel_time")) {
    (T[r.from_id] ||= {})[r.to_id] = r.minutes;
    (K[r.from_id] ||= {})[r.to_id] = r.km;
  }
  const pts = Object.fromEntries(rows("SELECT * FROM stops").map((r) => [r.stop_id, r]));
  const bus = rows("SELECT trip_id AS trip, line, dir, hub, dep_min AS dep, arr_min AS arr FROM bus_trips");
  const calls = rows("SELECT * FROM calls ORDER BY rowid");   // 같은 시각 호출은 이 순서대로 처리
  const callMap = new Map(calls.map((c) => [c.call_id, c]));
  const net = new DRT.Network({ T, K, pts, bus });

  const pathStmt = db.prepare("SELECT path FROM travel_time WHERE from_id = ? AND to_id = ?");
  const pathCache = new Map();
  function getPath(a, b) {
    if (a === b) return [[pts[a].lat, pts[a].lon]];
    const k = a + "|" + b;
    if (!pathCache.has(k)) {
      pathStmt.bind([a, b]);
      let p = [[pts[a].lon, pts[a].lat], [pts[b].lon, pts[b].lat]];
      if (pathStmt.step()) p = JSON.parse(pathStmt.getAsObject().path);
      pathStmt.reset();
      const ll = p.map(([x, y]) => [y, x]);
      const cum = [0];
      for (let i = 1; i < ll.length; i++) cum.push(cum[i - 1] + Math.hypot(ll[i][0] - ll[i - 1][0], (ll[i][1] - ll[i - 1][1]) * 0.81));
      ll.cum = cum;
      pathCache.set(k, ll);
    }
    return pathCache.get(k);
  }
  function along(path, f) {
    if (path.length < 2) return path[0];
    const L = path.cum[path.length - 1] * f;
    let i = 1;
    while (i < path.length - 1 && path.cum[i] < L) i++;
    const seg = path.cum[i] - path.cum[i - 1] || 1e-9, g = Math.min(1, Math.max(0, (L - path.cum[i - 1]) / seg));
    return [path[i - 1][0] + g * (path[i][0] - path[i - 1][0]), path[i - 1][1] + g * (path[i][1] - path[i - 1][1])];
  }

  // ---------------------------------------------------------------- 상태
  let sim, now, playing = false, speed = 5, pending = null;
  const autoBox = $("#autoApprove");
  const callIdOf = (req) => req.callId || req.rid.slice(0, -1);
  const legOf = (req) => ({ go: "go", back: "back", emg: "emg", rescue: "rescue" }[req.kind]);
  const pname = (req) => { const c = callMap.get(callIdOf(req)); return c ? c.name : req.rid; };

  const insLog = db.prepare(`INSERT INTO dispatch_log
    (t_min, call_id, leg, event, vehicle_id, rank, route_label, score, pax_delta, veh_delta, pick_min, drop_min, onboard, shared)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  function log(o) {
    insLog.run([o.t, o.call_id, o.leg, o.event, o.vid ?? null, o.rank ?? null, o.label ?? null, o.score ?? null,
      o.pax ?? null, o.veh ?? null, o.pick ?? null, o.drop ?? null, o.onboard ?? null, o.shared ?? null]);
  }
  const r1 = (x) => (x == null ? null : Math.round(x * 10) / 10);

  const hooks = {
    onStop(v, s, t, info) {
      const req = s.leg.req, cid = callIdOf(req);
      if (s.kind === "P") {
        log({ t, call_id: cid, leg: legOf(req), event: "picked", vid: v.vid, pick: r1(t), onboard: info.onboard });
      } else {
        log({ t, call_id: cid, leg: legOf(req), event: "dropped", vid: v.vid, pick: r1(info.pick), drop: r1(t),
          onboard: info.onboard, shared: info.shared ? 1 : 0 });
        if (req.kind === "emg") {
          run("UPDATE alarms SET resolved = 1 WHERE type = 'emergency' AND vehicle_id = ? AND resolved = 0", [v.vid]);
          v.emg = null;
          feed(t, "완료", "ok", `${v.vid} 응급 이송 완료 · ${esc(net.short(s.leg.to))} 인계`, true);
          refreshAlarmCount();
        }
      }
    },
    onEvent(job, plan, out) { logDecision(job, plan, out, plan ? 1 : null, "auto"); },
  };

  let nCalls = 0;
  function logDecision(job, plan, out, rank, mode) {
    const { req, call: c } = job, t = job.event.t;
    const dir = req.kind === "go" ? "출발" : "귀가";
    nCalls++;
    if (plan) {
      log({ t, call_id: c.call_id, leg: req.kind, event: "approved", vid: plan.vehicle.vid, rank,
        label: DRT.legLabel(net, plan.leg), score: r1(plan.score), pax: r1(plan.delta), veh: r1(plan.veh),
        pick: r1(plan.pick), drop: r1(plan.drop) });
      if (mode === "auto") feed(t, "배차", "info", `${esc(c.name)} ${dir} → ${plan.vehicle.vid} · 탑승 ${hm(plan.pick)}`);
      else feed(t, "승인", "info", `${esc(c.name)} ${dir} → ${plan.vehicle.vid} ${esc(DRT.legLabel(net, plan.leg))}${rank > 1 ? ` (${rank}순위안)` : ""}`, true);
    } else if (out === "retry") {
      log({ t, call_id: c.call_id, leg: req.kind, event: "retry" });
      feed(t, "재시도", "warn", `${esc(c.name)} 귀가 배차 불가 → 30분 후 재호출`);
    } else {
      const okBus = req.kind === "go" ? c.bus_ok_go : c.bus_ok_back;
      log({ t, call_id: c.call_id, leg: req.kind, event: okBus ? "bus" : "rejected" });
      feed(t, "불가", "warn", `${esc(c.name)} ${dir} DRT 불가 → ${okBus ? "버스 안내" : "이동 수단 없음"}`);
    }
  }

  // ---------------------------------------------------------------- 지도
  const map = L.map("map", { zoomControl: false, zoomSnap: 0.25, attributionControl: true });
  L.control.zoom({ position: "topright" }).addTo(map);
  // CARTO 바탕 지도 무료 키 (carto.com/basemaps/apikey 에서 발급). 비어 있으면 "API KEY REQUIRED" 워터마크가 보임
  const CARTO_KEY = "cb1_5p5k_1_a6d48325a4a3555cb223472c";
  L.tileLayer("https://basemaps.cartocdn.com/rastertiles/dark_all/{z}/{x}/{y}{r}.png" + (CARTO_KEY ? "?key=" + CARTO_KEY : ""), {
    maxZoom: 18,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> &copy; <a href="https://carto.com/">CARTO</a>',
  }).addTo(map);
  const allPts = Object.values(pts);
  const BOUNDS = L.latLngBounds(allPts.map((p) => [p.lat, p.lon]));
  const fit = () => { map.invalidateSize(); map.fitBounds(BOUNDS, { padding: [40, 40] }); };
  fit();

  // 도로 뼈대: 입암에서 각 정류장·기계까지 경로 (바탕 지도가 안 떠도 길이 보이게)
  const roadLayer = L.layerGroup().addTo(map);
  for (const p of allPts) if (p.stop_id !== "IA") {
    L.polyline(getPath("IA", p.stop_id), { color: "#323840", weight: 3, opacity: 0.9, interactive: false }).addTo(roadLayer);
  }
  for (const p of allPts) {
    if (p.kind === "stop") {
      L.circleMarker([p.lat, p.lon], { radius: 3.5, color: "#0d0f11", weight: 1, fillColor: "#8a929b", fillOpacity: 1 })
        .bindTooltip(`${esc(p.name)} (${p.stop_id}) · 고령 ${Math.round(p.elderly || 0)}명 · 평균 도보 ${Math.round(p.avg_walk_m || 0)}m`)
        .addTo(map);
    } else {
      L.marker([p.lat, p.lon], { icon: L.divIcon({ className: "", iconSize: [12, 12], iconAnchor: [6, 6], html: '<div class="hub-icon"></div>' }) })
        .bindTooltip(p.stop_id === "IA" ? "입암 · 죽장정류장 (770번·마을버스)" : "기계환승센터 (700번·770번)", { direction: "top" })
        .addTo(map);
      L.marker([p.lat, p.lon], { interactive: false, icon: L.divIcon({ className: "", iconSize: [120, 16], iconAnchor: [-10, 8],
        html: `<div class="hub-label">${p.stop_id === "IA" ? "입암" : "기계환승센터"}</div>` }) }).addTo(map);
    }
  }
  const routeLayer = L.layerGroup().addTo(map);
  const waitLayer = L.layerGroup().addTo(map);
  const previewLayer = L.layerGroup().addTo(map);
  const vMarkers = new Map();

  function vehLatLng(v) {
    if (!v.active) return [pts[v.loc].lat, pts[v.loc].lon];
    const w = DRT.whereIs(net, v, now);
    if (w.from === w.to || w.frac <= 0) return [pts[w.from].lat, pts[w.from].lon];
    return along(getPath(w.from, w.to), w.frac);
  }
  function routeLatLngs(v, route) {
    const seq = [v.loc].concat(route.map(DRT.stopPoint));
    let ll = [];
    for (let i = 0; i < seq.length - 1; i++) if (seq[i] !== seq[i + 1]) ll = ll.concat(getPath(seq[i], seq[i + 1]));
    return ll;
  }
  function vehIconHtml(v) {
    const n = v.vid.split("-")[1];
    const cls = [!v.active ? "broken" : v.emg ? "emg" : "", inc && inc.v === v ? "alert" : ""].join(" ");
    return `<div class="veh ${cls}" style="background:${VCOL[v.vid]}">${n}<span class="occ">${v.onboard.size}/${DRT.P.CAP}</span></div>`;
  }
  function drawVehicles() {
    for (const v of sim.fleet) {
      let m = vMarkers.get(v.vid);
      const html = vehIconHtml(v);
      if (!m) {
        m = L.marker(vehLatLng(v), { zIndexOffset: 1000, icon: L.divIcon({ className: "", iconSize: [30, 30], iconAnchor: [15, 15], html }) })
          .bindTooltip(v.vid, { direction: "top", offset: [0, -14] }).addTo(map);
        m._html = html;
        vMarkers.set(v.vid, m);
      }
      if (m._html !== html) { m.setIcon(L.divIcon({ className: "", iconSize: [30, 30], iconAnchor: [15, 15], html })); m._html = html; }
      m.setLatLng(vehLatLng(v));
    }
  }
  function drawRoutesAndWaits() {
    routeLayer.clearLayers(); waitLayer.clearLayers();
    for (const v of sim.fleet) {
      if (!v.active || !v.route.length) continue;
      const ll = routeLatLngs(v, v.route);
      if (ll.length > 1) L.polyline(ll, { color: VCOL[v.vid], weight: 2.5, opacity: 0.6, dashArray: "5 6" }).addTo(routeLayer);
      v.route.forEach((s, i) => {
        if (s.kind !== "P" || v.times[i] - now > 60) return;
        const p = pts[s.leg.frm];
        L.marker([p.lat, p.lon], { icon: L.divIcon({ className: "", iconSize: [14, 14], iconAnchor: [7, 7], html: '<div class="wait-dot"></div>' }) })
          .bindTooltip(`${hm(v.times[i])} ${esc(pname(s.leg.req))} 탑승 예정 · ${v.vid}`).addTo(waitLayer);
      });
    }
  }

  // ---------------------------------------------------------------- 차량 현황
  function vStatus(v) {
    if (!v.active) return v.repairReady ? ["repair", "정비 완료"] : ["broken", "고장 · 정비 중"];
    if (v.emg) return ["emg", "응급 이송"];
    if (v.repos && now < v.repos.t1) return ["back", "입암 복귀"];
    if (v.route.length) {
      const w = DRT.whereIs(net, v, now);
      return w.frac > 0 ? ["run", "운행"] : ["idle", "출발 대기"];
    }
    return ["idle", "대기"];
  }
  // 카드는 한 번만 만들고 글자만 고친다. 버튼은 상태(사고·정비)가 바뀔 때만 다시 만든다.
  const fleetRows = {};
  function drawFleet() {
    const box = $("#fleet");
    let nRun = 0, nIdle = 0, nDown = 0;
    sim.fleet.forEach((v) => {
      let row = fleetRows[v.vid];
      if (!row || !box.contains(row.el)) {
        const el = document.createElement("div");
        el.className = "vrow";
        el.innerHTML = `<div class="vinfo"></div><div class="vbtns"></div>`;
        box.appendChild(el);
        row = fleetRows[v.vid] = { el, info: el.querySelector(".vinfo"), btns: el.querySelector(".vbtns"), infoHtml: "", btnKey: null };
      }
      const [cls, txt] = vStatus(v);
      if (!v.active) nDown++; else if (cls === "idle") nIdle++; else nRun++;
      let next = `<span class="dim">배정 운행 없음</span>`;
      if (v.route.length) {
        const s = v.route[0];
        next = `다음 <span class="mono">${hm(v.times[0])}</span> ${esc(net.name(DRT.stopPoint(s)))} ${s.kind === "P" ? "승차" : "하차"} · ${esc(pname(s.leg.req))}`;
      }
      if (!v.active) next = v.repairReady ? "정비 완료 · 운행 복귀 승인 대기"
        : `${esc(net.name(v.loc))} 부근 정차 · 정비 완료 예정 <span class="mono">${hm(v.repairAt)}</span>`;
      const infoHtml = `<div class="v1"><span class="vid"><i class="vchip" style="background:${VCOL[v.vid]}"></i>${v.vid}</span>
          <span class="vst ${cls}"><i></i>${txt}</span>
          <span class="vmeta">승객 ${v.onboard.size}/${DRT.P.CAP} · ${v.km.toFixed(0)}km</span></div>
          <div class="v2">${next}</div>`;
      if (infoHtml !== row.infoHtml) { row.info.innerHTML = infoHtml; row.infoHtml = infoHtml; }
      const hot = inc && inc.v === v ? inc.type : "";
      const btnKey = `${v.active}|${hot}|${!!v.repairReady}`;
      if (btnKey !== row.btnKey) {
        row.el.classList.toggle("hot", !!hot);
        row.btns.innerHTML = v.active
          ? `<button class="tbtn sm ${hot === "emergency" ? "crit" : ""}" data-act="emg" data-vid="${v.vid}" ${hot === "emergency" ? "" : "disabled"}>응급 대응</button>
             <button class="tbtn sm ${hot === "breakdown" ? "crit" : ""}" data-act="brk" data-vid="${v.vid}" ${hot === "breakdown" ? "" : "disabled"}>고장 처리</button>`
          : `<button class="tbtn sm ${v.repairReady ? "primary" : ""}" data-act="fix" data-vid="${v.vid}" ${v.repairReady ? "" : "disabled"}>운행 복귀</button>`;
        row.btnKey = btnKey;
      }
    });
    $("#cntRun").textContent = nRun; $("#cntIdle").textContent = nIdle; $("#cntDown").textContent = nDown;
    $("#fleetSum").textContent = `${sim.fleet.length - nDown}/${sim.fleet.length}대 가용 · 정원 ${DRT.P.CAP}`;
  }
  $("#fleet").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-act]");
    if (!b || b.disabled) return;
    const v = sim.fleet.find((x) => x.vid === b.dataset.vid);
    if (b.dataset.act === "fix") repair(v);
    else resolveIncident();
    refreshSlow();
  });

  // ---------------------------------------------------------------- 이벤트 로그 · 알림
  const feedItems = [];
  function feed(t, label, kind, text, hi) {
    feedItems.unshift(`<li class="${hi || kind === "crit" ? "hi" : ""}"><span class="t">${hm(t)}</span><span class="ft ${kind}">${label}</span><span>${text}</span></li>`);
    if (feedItems.length > 120) feedItems.pop();
    $("#feed").innerHTML = feedItems.join("");
  }
  let noticeTimer;
  function notice(msg) {
    const el = $("#notice");
    el.textContent = msg; el.className = "notice show";
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => (el.className = "notice"), 3500);
  }

  // ---------------------------------------------------------------- 배차 승인
  function openApproval(job) {
    const opts = DRT.bestPerOption(job.plans).slice(0, 3);
    pending = { job, opts };
    const c = job.call, r = job.req;
    const home = net.name(c.home_stop);
    const dest = c.dest === "CITY" ? "포항 시내" : net.short(c.dest);
    const sub = r.kind === "go"
      ? `${esc(home)} (도보 ${Math.round(c.walk_m)}m) → ${dest} · <b>${hm(c.appt_min)}</b> 도착 희망`
      : `${dest} 용무 종료 <b>${hm(r.time)}</b> → ${esc(home)}`;
    const items = opts.map((p, k) => {
      const arr = p.leg.bus ? (r.kind === "go" ? `시내 ${hm(p.leg.bus.arr)}` : `귀가 ${hm(p.drop)}`) : `하차 ${hm(p.drop)}`;
      return `<div class="opt ${k === 0 ? "best" : ""}" data-k="${k}">
        <div class="rk">${k + 1}</div>
        <div><div class="o-main"><i class="vchip" style="background:${VCOL[p.vehicle.vid]}"></i>${p.vehicle.vid} · ${esc(DRT.legLabel(net, p.leg))}</div>
          <div class="o-sub">탑승 ${hm(p.pick)} → ${arr} · 본인 ${Math.round(p.own)} / 타승객 +${Math.round(p.others)} / 차량 +${Math.round(p.veh)}분</div></div>
        <div class="sc">${Math.round(p.score)}</div>
        <button class="tbtn sm ${k === 0 ? "primary" : ""}" data-approve="${k}">${k === 0 ? "승인" : "선택"}</button>
      </div>`;
    }).join("");
    const when = job.event.t <= DRT.P.DAY_START && r.kind === "go" ? "사전 예약" : `호출 ${hm(job.event.t)}`;
    $("#approvalBody").className = "";
    $("#approvalBody").innerHTML = `
      <div class="call-h">${esc(c.name)} <span class="cid">${esc(c.call_id)} · ${esc(c.village)}</span>
        <span style="margin-left:auto" class="tag">${when}</span><span class="tag">${r.kind === "go" ? "출발" : "귀가"}</span></div>
      <div class="call-sub">${sub}</div>
      <div class="opts">${items}</div>
      <div class="ap-foot"><span>후보 ${job.plans.length}건 · score = Δ승객 + ${DRT.P.LAMBDA}·Δ차량</span>
        <button class="tbtn sm" data-reject="1">버스 안내</button></div>`;
    $("#approvalState").textContent = "1건 대기";
    $("#approvalState").className = "ph-meta live";
    preview(0);
  }
  function preview(k) {
    previewLayer.clearLayers();
    if (!pending) return;
    const p = pending.opts[k];
    if (!p) return;
    document.querySelectorAll(".opt").forEach((el) => el.classList.toggle("hover", +el.dataset.k === k));
    const ll = routeLatLngs(p.vehicle, p.route);
    if (ll.length > 1) {
      L.polyline(ll, { color: "#000", weight: 8, opacity: 0.55 }).addTo(previewLayer);
      L.polyline(ll, { color: VCOL[p.vehicle.vid], weight: 4, opacity: 1 }).addTo(previewLayer);
    }
    const s = pts[p.leg.frm];
    L.circleMarker([s.lat, s.lon], { radius: 8, color: "#fff", weight: 2, fillColor: "#d9a13b", fillOpacity: 1 })
      .bindTooltip(`탑승 ${hm(p.pick)}`, { permanent: true, direction: "right" }).addTo(previewLayer);
  }
  function closeApproval() {
    pending = null;
    previewLayer.clearLayers();
    $("#approvalBody").className = "empty";
    $("#approvalBody").textContent = autoBox.checked ? "자동 승인 중 · 대기 요청 없음" : "대기 중인 요청 없음";
    $("#approvalState").textContent = "0건";
    $("#approvalState").className = "ph-meta";
  }
  $("#approvalBody").addEventListener("mouseover", (e) => {
    const o = e.target.closest(".opt");
    if (o && pending) preview(+o.dataset.k);
  });
  $("#approvalBody").addEventListener("click", (e) => {
    if (!pending) return;
    const a = e.target.closest("[data-approve]"), rj = e.target.closest("[data-reject]");
    if (!a && !rj) return;
    const { job, opts } = pending;
    const plan = a ? opts[+a.dataset.approve] : null;
    const out = sim.decide(job, plan);
    logDecision(job, plan, out, a ? +a.dataset.approve + 1 : null, "manual");
    closeApproval();
    refreshSlow();
  });

  // ---------------------------------------------------------------- 사고: 응급 · 고장
  // 하루 중 정해진 시각에 발생. 조건에 맞는 차가 없으면 1분씩 미뤄서 다시 확인한다.
  const INCIDENT_PLAN = [
    { type: "emergency", t: 9 * 60 + 50 },
    { type: "breakdown", t: 13 * 60 + 40 },
  ];
  const REPAIR_MIN = 90;
  let incQueue = [], inc = null;

  function insAlarm(type, v, stop, detail) {
    run("INSERT INTO alarms (t_min, type, vehicle_id, stop_id, detail) VALUES (?,?,?,?,?)", [r1(now), type, v.vid, stop, detail]);
  }
  function pickVehicle(type) {
    const act = sim.fleet.filter((v) => v.active && !v.emg);
    if (type === "emergency") {
      // 승객이 탄 채 달리고 있고, 가까운 거점까지 5분 이상 남은 차 우선
      const far = (v) => { const h = hereOf(v); return Math.min(net.tt(h, "IA"), net.tt(h, "GG")); };
      const cand = act.filter((v) => v.onboard.size && DRT.whereIs(net, v, now).frac > 0);
      return cand.filter((v) => far(v) >= 5).sort((a, b) => b.onboard.size - a.onboard.size)[0] || null;
    }
    const moving = act.filter((v) => v.route.length && DRT.whereIs(net, v, now).frac > 0);
    return moving.sort((a, b) => b.onboard.size - a.onboard.size)[0] || null;
  }
  function hereOf(v) {
    const w = DRT.whereIs(net, v, now);
    return w.frac > 0.5 ? w.to : w.from;
  }
  function raiseIncident(type, v) {
    const here = hereOf(v);
    inc = { type, v, t: now, here };
    let rows = "", action = "";
    if (type === "emergency") {
      const [, ob] = [...v.onboard.entries()][0];
      const c = callMap.get(callIdOf(ob.leg.req));
      const tgt = net.tt(here, "IA") <= net.tt(here, "GG") ? "IA" : "GG";
      const tName = tgt === "IA" ? "입암 보건지소" : "기계 (119 연계)";
      inc.patient = c.name;
      insAlarm("emergency", v, here, `${c.name} 차내 비상호출`);
      feed(now, "응급", "crit", `${v.vid} 차내 비상호출 · ${esc(c.name)} · ${esc(net.name(here))} 부근`);
      rows = `<tr><td>차량</td><td class="mono">${v.vid} · 승객 ${v.onboard.size}/${DRT.P.CAP}</td></tr>
        <tr><td>위치</td><td>${esc(net.name(here))} 부근</td></tr>
        <tr><td>감지</td><td>차내 비상호출 버튼</td></tr>
        <tr><td>대상</td><td>${esc(c.name)} (${esc(c.village)})</td></tr>
        <tr><td>권장 조치</td><td>${tName} 우선 이송 · 예상 도착 <span class="mono">${hm(now + net.tt(here, tgt))}</span><br>이 차량의 대기 예약은 다른 차량으로 재배차</td></tr>`;
      action = "우선 이송 승인";
    } else {
      const unpicked = v.route.filter((s) => s.kind === "P" && !v.onboard.has(s.leg.req.rid)).length;
      insAlarm("breakdown", v, here, `${net.name(here)} 부근 차량 이상, 탑승 ${v.onboard.size}명`);
      feed(now, "고장", "crit", `${v.vid} 차량 이상 신호 · ${esc(net.name(here))} 부근 비상 정차 · 탑승 ${v.onboard.size}명`);
      rows = `<tr><td>차량</td><td class="mono">${v.vid} · 승객 ${v.onboard.size}/${DRT.P.CAP}</td></tr>
        <tr><td>위치</td><td>${esc(net.name(here))} 부근 비상 정차</td></tr>
        <tr><td>감지</td><td>구동계 이상 신호 (자율주행 시스템)</td></tr>
        <tr><td>영향</td><td>탑승객 ${v.onboard.size}명 · 대기 예약 ${unpicked}건</td></tr>
        <tr><td>권장 조치</td><td>탑승객 구조 차량 배정 · 예약 재배차<br>차량 정비 (약 ${REPAIR_MIN}분)</td></tr>`;
      action = "구조 배차 실행";
    }
    $("#incident").innerHTML = `
      <div class="inc-h"><span class="lv">${type === "emergency" ? "EMERGENCY" : "FAULT"}</span>${type === "emergency" ? "응급 상황 발생" : "차량 고장 발생"}<span class="t">${hm(now)}</span></div>
      <div class="inc-b"><table>${rows}</table></div>
      <div class="inc-f"><button class="tbtn crit" data-inc="go">${action}</button><button class="tbtn" data-inc="loc">위치 보기</button></div>`;
    $("#incident").hidden = false;
    map.panTo(vehLatLng(v));
    refreshAlarmCount();
    refreshSlow();
  }
  $("#incident").addEventListener("click", (e) => {
    const b = e.target.closest("[data-inc]");
    if (!b || !inc) return;
    if (b.dataset.inc === "loc") { map.setView(vehLatLng(inc.v), 13); return; }
    resolveIncident();
    refreshSlow();
  });
  function resolveIncident() {
    if (!inc) return;
    const { type, v } = inc;
    inc = null;
    $("#incident").hidden = true;
    if (type === "emergency") emergency(v); else breakdown(v);
    refreshAlarmCount();
  }

  function redispatch(reqs, why) {
    for (const req0 of reqs) {
      const req = Object.assign({}, req0, { tCall: now });
      let plans = DRT.propose(net, req, sim.fleet, now);
      if (!plans.length && req.kind === "go") plans = DRT.propose(net, req, sim.fleet, now, 4);
      const c = callMap.get(callIdOf(req));
      if (plans.length) {
        DRT.commit(plans[0]);
        log({ t: now, call_id: c.call_id, leg: req.kind, event: "approved", vid: plans[0].vehicle.vid, rank: 1,
          label: "재배차 · " + DRT.legLabel(net, plans[0].leg), score: r1(plans[0].score), pick: r1(plans[0].pick), drop: r1(plans[0].drop) });
        feed(now, "재배차", "warn", `${esc(c.name)} (${why}) → ${plans[0].vehicle.vid} · 탑승 ${hm(plans[0].pick)}`);
      } else {
        const okBus = req.kind === "go" ? c.bus_ok_go : c.bus_ok_back;
        log({ t: now, call_id: c.call_id, leg: req.kind, event: okBus ? "bus" : "rejected" });
        feed(now, "재배차", "warn", `${esc(c.name)} (${why}) 배정 불가 → ${okBus ? "버스 안내" : "관제사 유선 연락"}`);
      }
    }
  }
  function emergency(v) {
    if (!v.active || !v.onboard.size) return;
    const [rid, ob] = [...v.onboard.entries()][0];
    const c = callMap.get(callIdOf(ob.leg.req));
    const here = v.locked && v.route.length ? DRT.stopPoint(v.route[0]) : v.loc;
    const target = net.tt(here, "IA") <= net.tt(here, "GG") ? "IA" : "GG";
    const emgLeg = { req: Object.assign({}, ob.leg.req, { kind: "emg", time: now }), frm: ob.leg.frm, to: target,
      E: -DRT.INF, L: DRT.INF, Ldrop: DRT.INF, direct: net.tt(here, target), hub: target, bus: null };
    ob.leg = emgLeg;
    const onIds = new Set(v.onboard.keys());
    const lockedPart = v.route.slice(0, v.locked).filter((s) => !(s.kind === "D" && s.leg.req.rid === rid));
    const lockedPick = new Set(lockedPart.filter((s) => s.kind === "P").map((s) => s.leg.req.rid));
    const rest = v.route.slice(v.locked);
    const keep = rest.filter((s) => s.kind === "D" && s.leg.req.rid !== rid && (onIds.has(s.leg.req.rid) || lockedPick.has(s.leg.req.rid)));
    const removed = rest.filter((s) => s.kind === "P").map((s) => s.leg.req);
    v.route = lockedPart.concat([{ leg: emgLeg, kind: "D" }], keep);
    v.times = DRT.schedule(net, v, v.route, true).times;
    v.repos = null; v.emg = rid;
    sim.q = sim.q.filter((e) => e.callId !== c.call_id);   // 응급 승객의 귀가 예약 취소
    const tName = target === "IA" ? "입암 보건지소" : "기계 (119 연계)";
    const eta = v.times[v.route.findIndex((s) => s.leg === emgLeg)];
    feed(now, "조치", "info", `${v.vid} 우선 이송 승인 → ${tName} · 도착 ${hm(eta)} · 대기 예약 ${removed.length}건 재배차`, true);
    redispatch(removed, "응급 우회");
  }
  function breakdown(v) {
    if (!v.active) return;
    const point = hereOf(v);
    const onb = [...v.onboard.entries()];
    const unpicked = v.route.filter((s) => s.kind === "P" && !v.onboard.has(s.leg.req.rid)).map((s) => s.leg.req);
    v.active = false; v.route = []; v.times = []; v.onboard.clear(); v.loc = point; v.repos = null; v.emg = null;
    v.repairAt = now + REPAIR_MIN; v.repairReady = false;
    feed(now, "조치", "info", `${v.vid} 운행 중지 · 탑승객 ${onb.length}명 구조, 예약 ${unpicked.length}건 재배차`, true);
    for (const [, ob] of onb) {
      const orig = ob.leg, c = callMap.get(callIdOf(orig.req));
      const rreq = Object.assign({}, orig.req, { kind: "rescue", time: now, tCall: now });
      const mk = (Ldrop) => ({ req: rreq, frm: point, to: orig.to, E: now, L: now + 60, Ldrop, direct: net.tt(point, orig.to), hub: orig.hub, bus: orig.bus });
      let plans = DRT.propose(net, rreq, sim.fleet, now, 2, [mk(orig.Ldrop)]), missed = false;
      if (!plans.length) { plans = DRT.propose(net, rreq, sim.fleet, now, 2, [mk(DRT.INF)]); missed = !!plans.length && orig.Ldrop < DRT.INF; }
      if (plans.length) {
        DRT.commit(plans[0]);
        log({ t: now, call_id: c.call_id, leg: "rescue", event: "approved", vid: plans[0].vehicle.vid, rank: 1,
          label: "고장 구조 → " + net.short(orig.to), score: r1(plans[0].score), pick: r1(plans[0].pick), drop: r1(plans[0].drop) });
        feed(now, "구조", "warn", `${esc(c.name)} → ${plans[0].vehicle.vid} · 현장 도착 ${hm(plans[0].pick)}` + (missed ? " · 환승 버스 다음 편 안내" : ""));
      } else {
        log({ t: now, call_id: c.call_id, leg: "rescue", event: "rejected" });
        feed(now, "구조", "crit", `${esc(c.name)} 구조 차량 없음 → 택시 연계`);
      }
    }
    redispatch(unpicked, "고장");
  }
  function repair(v) {
    v.active = true; v.t = now; v.route = []; v.times = []; v.locked = 0; v.repairAt = null; v.repairReady = false;
    run("UPDATE alarms SET resolved = 1 WHERE type = 'breakdown' AND vehicle_id = ? AND resolved = 0", [v.vid]);
    feed(now, "복귀", "ok", `${v.vid} 정비 완료 · 운행 복귀 (입암 대기)`, true);
    refreshAlarmCount();
  }
  function checkRepairs() {
    for (const v of sim.fleet) {
      if (v.active || v.repairReady || v.repairAt == null || now < v.repairAt) continue;
      v.repairReady = true;
      if (autoBox.checked) repair(v);
      else feed(now, "정비", "ok", `${v.vid} 정비 완료 · 운행 복귀 승인 대기`, true);
    }
  }
  function refreshAlarmCount() {
    const n = scalar("SELECT COUNT(*) FROM alarms WHERE resolved = 0");
    $("#alarmCount").textContent = `미처리 알람 ${n}`;
    $("#alarmCount").classList.toggle("on", !!inc);
  }

  // ---------------------------------------------------------------- KPI (SQL)
  const KPI_SQL = {
    done: "SELECT COUNT(*) AS 완료\nFROM dispatch_log\nWHERE event = 'dropped';",
    shared: "SELECT ROUND(AVG(shared) * 100, 1) AS 합승률\nFROM dispatch_log\nWHERE event = 'dropped';",
    ride: "SELECT ROUND(AVG(drop_min - pick_min), 1) AS 평균승차분\nFROM dispatch_log\nWHERE event = 'dropped';",
    reject: "SELECT hm(t_min) AS 시각, call_id, leg, event\nFROM dispatch_log\nWHERE event IN ('rejected', 'bus')\nORDER BY t_min;",
    hourly: "SELECT CAST(t_min / 60 AS INTEGER) AS 시,\n       SUM(event = 'dropped') AS 완료,\n       SUM(event IN ('rejected', 'bus')) AS 불가\nFROM dispatch_log\nGROUP BY 시\nORDER BY 시;",
  };
  function drawKpis() {
    $("#kDone").textContent = scalar("SELECT COUNT(*) FROM dispatch_log WHERE event = 'dropped'");
    const sh = scalar("SELECT AVG(shared) * 100 FROM dispatch_log WHERE event = 'dropped'");
    $("#kShared").textContent = sh == null ? "-" : Math.round(sh);
    const rd = scalar("SELECT AVG(drop_min - pick_min) FROM dispatch_log WHERE event = 'dropped'");
    $("#kRide").textContent = rd == null ? "-" : Math.round(rd);
    $("#kReject").textContent = scalar("SELECT COUNT(*) FROM dispatch_log WHERE event IN ('rejected', 'bus')");
    $("#kRejectSub").textContent = `버스 안내 ${scalar("SELECT COUNT(*) FROM dispatch_log WHERE event = 'bus'")}`;
    $("#kKm").textContent = Math.round(sim.fleet.reduce((a, v) => a + v.km, 0)).toLocaleString();
    $("#cntCalls").textContent = nCalls;
    const hr = rows(KPI_SQL.hourly);
    const by = Object.fromEntries(hr.map((r) => [r["시"], r]));
    const H0 = 6, H1 = 23, W = 360, Hh = 56, bw = W / (H1 - H0 + 1);
    const mx = Math.max(4, ...hr.map((r) => (r["완료"] || 0) + (r["불가"] || 0)));
    let svg = `<line x1="0" x2="${W}" y1="${Hh - 11}" y2="${Hh - 11}" stroke="#2a2e34"/>`;
    for (let h = H0; h <= H1; h++) {
      const r = by[h] || {}, d = r["완료"] || 0, j = r["불가"] || 0, x = (h - H0) * bw + 1.5;
      const hd = (d / mx) * (Hh - 14), hj = (j / mx) * (Hh - 14);
      svg += `<rect x="${x}" y="${Hh - 11 - hd}" width="${bw - 3}" height="${hd}" fill="#3d8bfd"/>`;
      svg += `<rect x="${x}" y="${Hh - 11 - hd - hj}" width="${bw - 3}" height="${hj}" fill="#7a5a2a"/>`;
      if (h % 3 === 0) svg += `<text x="${x + (bw - 3) / 2}" y="${Hh - 1}" fill="#6a717a" font-size="9" text-anchor="middle" font-family="monospace">${String(h).padStart(2, "0")}</text>`;
    }
    const nowX = ((now / 60 - H0) / (H1 - H0 + 1)) * W;
    svg += `<line x1="${nowX}" x2="${nowX}" y1="0" y2="${Hh - 11}" stroke="#d9a13b" stroke-width="1"/>`;
    $("#hourChart").innerHTML = svg;
  }
  document.querySelectorAll(".kpi[data-sql]").forEach((el) => el.addEventListener("click", () => {
    setTab("sql"); $("#sqlInput").value = KPI_SQL[el.dataset.sql]; runSql();
  }));

  // ---------------------------------------------------------------- 시계
  // target 시각까지 호출을 처리하며 진행. 수동 승인 대기가 생기면 false.
  function advanceTo(target) {
    while (sim.q.length && sim.q[0].t <= target) {
      const job = sim.prepare();
      now = job.event.t;
      if (!autoBox.checked && job.plans.length) { openApproval(job); refreshSlow(); return false; }
      const plan = job.plans[0] || null;
      logDecision(job, plan, sim.decide(job, plan), plan ? 1 : null, "auto");
    }
    sim.step(target);
    now = target;
    checkRepairs();
    return true;
  }
  function advanceClock(dm) {
    const target = Math.min(now + dm, END);
    const nx = incQueue[0];
    if (nx && nx.t <= target) {
      if (!advanceTo(Math.max(now, nx.t))) return;
      const v = pickVehicle(nx.type);
      if (v) { incQueue.shift(); raiseIncident(nx.type, v); }
      else if (now - nx.t0 > 180) incQueue.shift();   // 3시간 동안 조건 맞는 차가 없으면 건너뜀
      else nx.t = now + 1;
      return;
    }
    if (!advanceTo(target)) return;
    if (now >= END) { setPlaying(false); notice("운행 종료 · 운행 기록 조회 탭에서 오늘 기록을 확인할 수 있습니다"); }
  }
  const ICON_PLAY = '<svg viewBox="0 0 12 12"><path d="M2 1 L11 6 L2 11 Z"/></svg>';
  const ICON_PAUSE = '<svg viewBox="0 0 12 12"><rect x="2" y="1" width="3" height="10"/><rect x="7" y="1" width="3" height="10"/></svg>';
  function setPlaying(p) {
    playing = p;
    $("#btnPlay").innerHTML = p ? ICON_PAUSE : ICON_PLAY;
  }
  let lastTs = performance.now(), lastSlow = 0;
  function frame(ts) {
    const dt = Math.min(0.25, (ts - lastTs) / 1000);
    lastTs = ts;
    if (playing && !pending && !inc) advanceClock(dt * speed);
    $("#clock").textContent = hm(now);
    drawVehicles();
    if (ts - lastSlow > 400) { refreshSlow(); lastSlow = ts; }
    requestAnimationFrame(frame);
  }
  function refreshSlow() {
    drawRoutesAndWaits(); drawFleet(); drawKpis();
    const st = $("#simState");
    if (inc) { st.textContent = inc.type === "emergency" ? "응급 대응 대기" : "고장 처리 대기"; st.className = "tb-state alert"; }
    else if (pending) { st.textContent = "배차 승인 대기"; st.className = "tb-state paused"; }
    else if (playing) { st.textContent = `진행 중 · ${speed}분/s`; st.className = "tb-state"; }
    else { st.textContent = now >= END ? "운행 종료" : "일시정지"; st.className = "tb-state paused"; }
  }

  function reset() {
    run("DELETE FROM dispatch_log"); run("DELETE FROM alarms");
    run("DELETE FROM sqlite_sequence WHERE name IN ('dispatch_log', 'alarms')");
    sim = new DRT.Sim(net, calls, N_VEH, hooks);
    now = DRT.P.DAY_START; nCalls = 0;
    incQueue = INCIDENT_PLAN.map((x) => ({ ...x, t0: x.t })); inc = null; $("#incident").hidden = true;
    for (const m of vMarkers.values()) m.remove();
    vMarkers.clear();
    feedItems.length = 0; $("#feed").innerHTML = "";
    closeApproval(); setPlaying(false); refreshAlarmCount();
    const nGo = calls.filter((c) => c.want_go).length;
    feed(now, "시스템", "sys", `운행 개시 · 차량 ${N_VEH}대 입암 대기 · 금일 이용 예정 ${calls.length}명 (출발 호출 ${nGo}건)`);
    refreshSlow();
  }

  $("#btnPlay").onclick = () => { setPlaying(!playing); refreshSlow(); };
  $("#speedSeg").onclick = (e) => {
    const b = e.target.closest("button"); if (!b) return;
    speed = +b.dataset.s;
    document.querySelectorAll("#speedSeg button").forEach((x) => x.classList.toggle("on", x === b));
  };
  autoBox.onchange = () => { if (!pending) closeApproval(); };
  $("#btnReset").onclick = reset;
  document.addEventListener("keydown", (e) => {
    if (e.target.tagName === "TEXTAREA") return;
    if (e.code === "Space") { e.preventDefault(); setPlaying(!playing); refreshSlow(); }
    // 발표 시연용: Shift+E 응급, Shift+B 고장을 지금 바로 발생
    if (e.shiftKey && (e.code === "KeyE" || e.code === "KeyB") && !inc && !pending) {
      const type = e.code === "KeyE" ? "emergency" : "breakdown";
      const v = pickVehicle(type);
      if (v) raiseIncident(type, v);
      else notice(type === "emergency" ? "승객이 탑승한 차량이 없습니다" : "운행 중인 차량이 없습니다");
    }
  });

  // ---------------------------------------------------------------- 탭
  function setTab(t) {
    document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("on", b.dataset.tab === t));
    for (const id of ["ops", "sql", "schema"]) $("#tab-" + id).hidden = id !== t;
    if (t === "ops") setTimeout(() => map.invalidateSize(), 50);
    if (t === "schema") drawSchema();
  }
  document.querySelectorAll(".tab").forEach((b) => (b.onclick = () => setTab(b.dataset.tab)));

  // ---------------------------------------------------------------- SQL 콘솔
  const PRESETS = [
    ["차량별 처리 실적", "dispatch_log",
      "SELECT vehicle_id AS 차량,\n       COUNT(*) AS 하차건수,\n       ROUND(AVG(shared) * 100, 1) AS 합승률,\n       ROUND(AVG(drop_min - pick_min), 1) AS 평균승차분\nFROM dispatch_log\nWHERE event = 'dropped'\nGROUP BY vehicle_id;"],
    ["마을별 외출과 DRT 이용", "calls JOIN dispatch_log",
      "SELECT c.village AS 마을,\n       COUNT(DISTINCT c.call_id) AS 외출,\n       SUM(d.event = 'dropped') AS DRT하차,\n       SUM(d.event IN ('rejected', 'bus')) AS 거절\nFROM calls c\nLEFT JOIN dispatch_log d ON d.call_id = c.call_id\nGROUP BY c.village\nORDER BY 외출 DESC;"],
    ["이용자 이력 조회", "call_id = KIM",
      "SELECT hm(t_min) AS 시각, leg, event, vehicle_id, route_label,\n       hm(pick_min) AS 탑승, hm(drop_min) AS 하차\nFROM dispatch_log\nWHERE call_id = 'KIM'\nORDER BY log_id;"],
    ["DRT 불가 호출", "rejected · bus",
      "SELECT hm(d.t_min) AS 시각, c.name, c.village, d.leg, d.event,\n       c.dest AS 목적지, hm(c.appt_min) AS 볼일시작\nFROM dispatch_log d\nJOIN calls c USING (call_id)\nWHERE d.event IN ('rejected', 'bus')\nORDER BY d.t_min;"],
    ["시간대별 완료 · 불가", "dispatch_log GROUP BY", KPI_SQL.hourly],
    ["배차 점수 분포", "approved",
      "SELECT rank AS 순위, COUNT(*) AS 건수,\n       ROUND(AVG(score), 1) AS 평균점수,\n       ROUND(AVG(pax_delta), 1) AS 승객증가,\n       ROUND(AVG(veh_delta), 1) AS 차량증가\nFROM dispatch_log\nWHERE event = 'approved'\nGROUP BY rank;"],
    ["알람 이력", "alarms",
      "SELECT alarm_id, hm(t_min) AS 시각, type, vehicle_id, stop_id, detail,\n       CASE resolved WHEN 1 THEN '해결' ELSE '진행 중' END AS 상태\nFROM alarms\nORDER BY t_min;"],
    ["고령 인구 상위 정류장", "stops",
      "SELECT stop_id, name, village,\n       ROUND(elderly, 1) AS 고령인구,\n       ROUND(avg_walk_m) AS 평균도보m\nFROM stops\nWHERE kind = 'stop'\nORDER BY elderly DESC\nLIMIT 10;"],
    ["700·770번 기계 출발편", "bus_trips",
      "SELECT line AS 노선, hm(dep_min) AS 기계출발, hm(arr_min) AS 시내도착\nFROM bus_trips\nWHERE dir = 'out' AND hub = 'GG'\nORDER BY dep_min;"],
    ["석계리 → 거점 소요시간", "travel_time",
      "SELECT s.name AS 출발, t.to_id AS 도착,\n       ROUND(t.minutes, 1) AS 분, ROUND(t.km, 1) AS km\nFROM travel_time t\nJOIN stops s ON s.stop_id = t.from_id\nWHERE s.village = '석계리' AND t.to_id IN ('IA', 'GG');"],
  ];
  $("#presetList").innerHTML = PRESETS.map(([t, s], i) => `<button class="preset" data-i="${i}">${esc(t)}<small>${esc(s)}</small></button>`).join("");
  $("#presetList").onclick = (e) => {
    const b = e.target.closest(".preset"); if (!b) return;
    document.querySelectorAll(".preset").forEach((x) => x.classList.toggle("on", x === b));
    $("#sqlInput").value = PRESETS[+b.dataset.i][2]; runSql();
  };
  $("#sqlInput").value = PRESETS[0][2];
  function runSql() {
    const sql = $("#sqlInput").value, t0 = performance.now();
    try {
      const res = db.exec(sql);
      const ms = (performance.now() - t0).toFixed(1);
      if (!res.length) {
        $("#sqlResult").innerHTML = `<div class="sql-empty">실행 완료 · 반환 행 없음 · 변경 ${db.getRowsModified()}행</div>`;
        $("#sqlInfo").textContent = `${ms}ms`;
        return;
      }
      const { columns, values } = res[res.length - 1];
      const show = values.slice(0, 500);
      $("#sqlResult").innerHTML = `<table class="res"><thead><tr>${columns.map((c) => `<th>${esc(c)}</th>`).join("")}</tr></thead><tbody>` +
        show.map((r) => `<tr>${r.map((v) => `<td>${v === null ? '<span class="null">NULL</span>' : esc(typeof v === "number" && !Number.isInteger(v) ? Math.round(v * 100) / 100 : v)}</td>`).join("")}</tr>`).join("") +
        `</tbody></table>`;
      $("#sqlInfo").textContent = `${values.length}행 · ${ms} ms` + (values.length > 500 ? " · 상위 500행 표시" : "");
    } catch (err) {
      $("#sqlResult").innerHTML = `<div class="sql-err">${esc(err.message)}</div>`;
      $("#sqlInfo").textContent = "오류";
    }
  }
  $("#btnRun").onclick = runSql;
  $("#sqlInput").addEventListener("keydown", (e) => { if ((e.metaKey || e.ctrlKey) && e.key === "Enter") { e.preventDefault(); runSql(); } });
  $("#btnDownload").onclick = () => {
    const blob = new Blob([db.export()], { type: "application/x-sqlite3" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `jukjang_drt_${hm(now).replace(":", "")}.db`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  };

  // ---------------------------------------------------------------- 데이터 구조
  const TDESC = {
    stops: ["가상 정류장 50개 + 환승 거점 2곳", "1단계 p-median 결과"],
    travel_time: ["지점 간 차량 이동시간·거리·도로 경로", "2단계 결과 · 52×51 쌍"],
    bus_trips: ["거점 ↔ 시내 버스 편 (770, 700)", "700번은 실제 시간표"],
    vehicles: ["DRT 차량", "중형 승합 자율주행 개조"],
    calls: ["하루 이용 예정 목록 (1명 = 출발 + 귀가)", "base 수요 1일차"],
    dispatch_log: ["배차·승인·탑승·하차 기록", "운행 중 INSERT"],
    alarms: ["응급 · 고장 알람", "운행 중 발생 시 INSERT"],
    params: ["설정값", "정원, 우회 한도, λ …"],
  };
  const REL = {
    calls: { home_stop: "→ stops" },
    travel_time: { from_id: "→ stops", to_id: "→ stops" },
    bus_trips: { hub: "→ stops (IA·GG)" },
    dispatch_log: { call_id: "→ calls", vehicle_id: "→ vehicles" },
    alarms: { vehicle_id: "→ vehicles", stop_id: "→ stops" },
  };
  function drawSchema() {
    const tables = rows("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").map((r) => r.name);
    $("#schemaGrid").innerHTML = tables.map((t) => {
      const cols = rows(`PRAGMA table_info(${t})`);
      const n = scalar(`SELECT COUNT(*) FROM ${t}`);
      const [d1, d2] = TDESC[t] || ["", ""];
      return `<div class="tcard"><h3>${t}<span>${n.toLocaleString()} rows</span></h3><p>${esc(d1)} · ${esc(d2)}</p><table>` +
        cols.map((c) => `<tr><td class="${c.pk ? "pk" : ""}">${c.name}</td><td>${c.type}</td><td class="rel">${(REL[t] || {})[c.name] || ""}</td></tr>`).join("") +
        `</table></div>`;
    }).join("");
  }

  // ---------------------------------------------------------------- 시작
  reset();
  $("#loading").remove();
  fit();
  requestAnimationFrame(frame);
  window.__drt = { sim: () => sim, db, net, now: () => now, advance: (m) => advanceClock(m), setAuto: (b) => (autoBox.checked = b), pending: () => pending, raise: (t) => { const v = pickVehicle(t); if (v) raiseIncident(t, v); return !!v; }, inc: () => inc };
})();
