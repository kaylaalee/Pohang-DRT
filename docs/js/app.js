/* 죽장면 DRT 운영관제시스템 — 화면 로직
 * drt.db(SQLite)를 sql.js로 열고, engine.js(배차 엔진)로 하루를 진행하며
 * 배차·탑승·하차·알람을 dispatch_log / alarms 표에 INSERT 한다. KPI는 SQL로 계산.
 */
(async function () {
  "use strict";
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const hm = DRT.hm;
  const VCOL = { "DRT-1": "#2f7cf0", "DRT-2": "#1fa971", "DRT-3": "#8b5cf6", "DRT-4": "#a78bfa", "DRT-5": "#f07fb4" };
  const END = 23 * 60 + 30;

  // ---------------------------------------------------------------- DB 열기
  const SQL = await initSqlJs({ locateFile: (f) => `lib/sqljs/${f}` });
  let db;
  try {
    const buf = await (await fetch("drt.db?v=11", { cache: "no-store" })).arrayBuffer();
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
  // 호출 채널: 전날 예약 / 전화 / 앱. 실제 기록이 없어 고령 이용자가 많다는 가정으로 전화 70%를 배정
  const hash01 = (str) => { let h = 2166136261; for (const ch of str) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); } return ((h >>> 0) % 10000) / 10000; };
  function channelOf(c, kind) {
    if (c.channel) return c.channel;
    if (kind === "go" && c.call_min <= DRT.P.DAY_START) return "예약";
    return hash01(c.call_id + kind) < 0.7 ? "전화" : "앱";
  }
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
        feed(t, "승차", "sys", `${esc(pname(req))} · ${v.vid} · ${esc(net.name(DRT.stopPoint(s)))} · 카드 태그 확인`);
      } else {
        log({ t, call_id: cid, leg: legOf(req), event: "dropped", vid: v.vid, pick: r1(info.pick), drop: r1(t),
          onboard: info.onboard, shared: info.shared ? 1 : 0 });
        feed(t, "하차", "sys", `${esc(pname(req))} · ${v.vid} · ${esc(net.name(DRT.stopPoint(s)))}`);
        if (req.kind === "go" && s.leg.bus)
          feed(t, "알림", "sys", `환승 안내 → ${esc(pname(req))} · ${s.leg.bus.line}번 ${hm(s.leg.bus.dep)} ${esc(net.short(s.leg.to))} 출발`);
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

  let nCalls = 0, chCount = { 전화: 0, 앱: 0, 예약: 0 };
  function logDecision(job, plan, out, rank, mode) {
    const { req, call: c } = job, t = job.event.t;
    const ch = channelOf(c, req.kind);
    const dir = `<span class="ch">${ch}</span>${req.kind === "go" ? "출발" : "귀가"}`;
    nCalls++;
    if (!job.event.tries) chCount[ch]++;
    if (plan) {
      log({ t, call_id: c.call_id, leg: req.kind, event: "approved", vid: plan.vehicle.vid, rank,
        label: DRT.legLabel(net, plan.leg), score: r1(plan.score), pax: r1(plan.delta), veh: r1(plan.veh),
        pick: r1(plan.pick), drop: r1(plan.drop) });
      if (mode === "auto") feed(t, "배차", "info", `${dir} ${esc(c.name)} → ${plan.vehicle.vid} · 탑승 ${hm(plan.pick)}`);
      else feed(t, "승인", "info", `${dir} ${esc(c.name)} → ${plan.vehicle.vid} ${esc(DRT.legLabel(net, plan.leg))}${rank > 1 ? ` (${rank}순위안)` : ""}`, true);
      feed(t, "알림", "sys", `${ch === "전화" ? "ARS 회신" : "문자 발송"} → ${esc(c.name)} · ${hm(plan.pick)} ${esc(net.name(plan.leg.frm))} 탑승 · ${plan.vehicle.vid}`);
    } else if (out === "retry") {
      log({ t, call_id: c.call_id, leg: req.kind, event: "retry" });
      feed(t, "재시도", "warn", `${dir} ${esc(c.name)} 배차 불가 → 30분 후 재호출`);
    } else {
      const okBus = req.kind === "go" ? c.bus_ok_go : c.bus_ok_back;
      log({ t, call_id: c.call_id, leg: req.kind, event: okBus ? "bus" : "rejected" });
      feed(t, "불가", "warn", `${dir} ${esc(c.name)} DRT 불가 → ${okBus ? "버스 안내" : "이동 수단 없음"}`);
    }
  }

  // ---------------------------------------------------------------- 지도
  const map = L.map("map", { zoomControl: false, zoomSnap: 0.25, attributionControl: true });
  L.control.zoom({ position: "topright" }).addTo(map);
  // CARTO 바탕 지도 무료 키 (carto.com/basemaps/apikey 에서 발급). 비어 있으면 "API KEY REQUIRED" 워터마크가 보임
  const CARTO_KEY = "cb1_5p5k_1_a6d48325a4a3555cb223472c";
  L.tileLayer("https://basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png" + (CARTO_KEY ? "?key=" + CARTO_KEY : ""), {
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
    L.polyline(getPath("IA", p.stop_id), { color: "#5b6573", weight: 2, opacity: 0.22, interactive: false }).addTo(roadLayer);
  }
  for (const p of allPts) {
    if (p.kind === "stop") {
      L.circleMarker([p.lat, p.lon], { radius: 4, color: "#ffffff", weight: 1.5, fillColor: "#4b5563", fillOpacity: 1 })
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
  // 주의 구간: 입암 ↔ 기계 국도 (제한 60km/h)
  L.polyline(getPath("IA", "GG"), { color: "#e08a00", weight: 10, opacity: 0.3 })
    .bindTooltip("주의 구간 · 국도 (제한 60km/h, 교차로·대형차 혼재)", { sticky: true }).addTo(map);
  const trailLayer = L.layerGroup().addTo(map);
  const routeLayer = L.layerGroup().addTo(map);
  const waitLayer = L.layerGroup().addTo(map);
  const previewLayer = L.layerGroup().addTo(map);
  const vMarkers = new Map();

  function vehLatLng(v) {
    if (v.held) return v.held.ll;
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
    const cls = [v.held ? "held" : !v.active ? "broken" : v.emg ? "emg" : "", inc && inc.v === v ? "alert" : ""].join(" ");
    return `<div class="veh ${cls}" style="background:${VCOL[v.vid]}">${n}<span class="occ">${v.onboard.size}/${DRT.P.CAP}</span></div>`;
  }
  // 지나온 길: 승객이 타 있는 운행 동안만 차량 색으로 표시, 모두 내리면 지움
  const trailLines = new Map();
  function partialPath(path, f) {
    if (path.length < 2 || f <= 0) return [];
    const L0 = path.cum[path.length - 1] * Math.min(1, f), out = [path[0]];
    for (let i = 1; i < path.length; i++) {
      if (path.cum[i] <= L0) { out.push(path[i]); continue; }
      const g = (L0 - path.cum[i - 1]) / ((path.cum[i] - path.cum[i - 1]) || 1e-9);
      out.push([path[i - 1][0] + g * (path[i][0] - path[i - 1][0]), path[i - 1][1] + g * (path[i][1] - path[i - 1][1])]);
      break;
    }
    return out;
  }
  function updateTrail(v) {
    // 승객이 타 있는 동안만 (첫 승차 → 마지막 하차). 빈 차로 이동할 때는 표시하지 않음
    const inService = (v.active || v.held) && v.onboard.size > 0;
    if (!inService) { v.trail = null; v.trailLL = null; }
    else {
      if (!v.trail) { v.trail = [v.loc]; v.trailLL = []; }
      if (v.trail[v.trail.length - 1] !== v.loc) {
        const a = v.trail[v.trail.length - 1];
        v.trail.push(v.loc);
        v.trailLL = v.trailLL.concat(getPath(a, v.loc));
      }
    }
    let line = trailLines.get(v.vid);
    if (!v.trail) { if (line) line.setLatLngs([]); return; }
    let ll = v.trailLL;
    if (!v.held) {
      const w = DRT.whereIs(net, v, now);
      if (w.frac > 0 && w.from === v.loc && w.from !== w.to) ll = ll.concat(partialPath(getPath(w.from, w.to), w.frac));
    } else ll = ll.concat([v.held.ll]);
    if (!line) {
      line = L.polyline([], { color: VCOL[v.vid], weight: 4.5, opacity: 0.9, interactive: false }).addTo(trailLayer);
      trailLines.set(v.vid, line);
    }
    line.setLatLngs(ll.length > 1 ? ll : []);
  }
  function drawVehicles() {
    for (const v of sim.fleet) {
      updateTrail(v);
      let m = vMarkers.get(v.vid);
      const html = vehIconHtml(v);
      if (!m) {
        m = L.marker(vehLatLng(v), { zIndexOffset: 1000, icon: L.divIcon({ className: "", iconSize: [30, 30], iconAnchor: [15, 15], html }) })
          .bindTooltip(v.vid, { direction: "top", offset: [0, -14] }).addTo(map);
        m.on("click", () => selectVehicle(v.vid));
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
      if ((!v.active && !v.held) || !v.route.length) continue;
      if (v.vid === selVid) {
        const ll = routeLatLngs(v, v.route);
        if (ll.length > 1) L.polyline(ll, { color: VCOL[v.vid], weight: 2.5, opacity: 0.85, dashArray: "6 7" }).addTo(routeLayer);
      }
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
    if (v.held) return ["hold", "원격 정지"];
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
      if (!v.active && !v.held) nDown++; else if (cls === "idle") nIdle++; else nRun++;
      let next = `<span class="dim">배정 운행 없음</span>`;
      if (v.route.length) {
        const s = v.route[0];
        next = `다음 <span class="mono">${hm(v.times[0])}</span> ${esc(net.name(DRT.stopPoint(s)))} ${s.kind === "P" ? "승차" : "하차"} · ${esc(pname(s.leg.req))}`;
      }
      if (v.held) next = `${esc(net.name(v.held.near))} 부근 원격 정지 · ${Math.round(now - v.held.t0)}분 경과`;
      else if (!v.active) next = v.repairReady ? "정비 완료 · 운행 복귀 승인 대기"
        : `${esc(net.name(v.loc))} 부근 정차 · 정비 완료 예정 <span class="mono">${hm(v.repairAt)}</span>`;
      const infoHtml = `<div class="v1"><span class="vid"><i class="vchip" style="background:${VCOL[v.vid]}"></i>${v.vid}</span>
          <span class="vst ${cls}"><i></i>${txt}</span>
          <span class="vmeta">승객 ${v.onboard.size}/${DRT.P.CAP} · ${v.km.toFixed(0)}km</span></div>
          <div class="v2">${next}</div>`;
      if (infoHtml !== row.infoHtml) { row.info.innerHTML = infoHtml; row.infoHtml = infoHtml; }
      row.el.classList.toggle("sel", selVid === v.vid);
      const hot = inc && inc.v === v ? inc.type : "";
      const btnKey = `${v.active}|${hot}|${!!v.repairReady}|${!!v.held}`;
      if (btnKey !== row.btnKey) {
        row.el.classList.toggle("hot", !!hot);
        row.btns.innerHTML = v.held
          ? `<button class="tbtn sm primary" data-act="resume" data-vid="${v.vid}">운행 재개</button>`
          : v.active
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
    if (!b) {
      const row = Object.entries(fleetRows).find(([, r]) => r.el.contains(e.target));
      if (row) selectVehicle(row[0]);
      return;
    }
    if (b.disabled) return;
    const v = sim.fleet.find((x) => x.vid === b.dataset.vid);
    if (b.dataset.act === "fix") repair(v);
    else if (b.dataset.act === "resume") resumeVehicle(v);
    else resolveIncident();
    refreshSlow();
  });

  // ---------------------------------------------------------------- 이벤트 로그 · 알림
  const CAT = { 배차: "dispatch", 승인: "dispatch", 불가: "dispatch", 재시도: "dispatch", 재배차: "dispatch", 구조: "dispatch",
    승차: "board", 하차: "board", 알림: "notify", 접수: "dispatch", 예약: "dispatch" };
  const feedItems = [];
  let feedFilter = "all", feedDirty = false;
  function feed(t, label, kind, text, hi) {
    const cat = CAT[label] || (label === "시스템" ? "sys" : "alert");
    feedItems.unshift({ cat, html: `<li class="${hi || kind === "crit" ? "hi" : ""}"><span class="t">${hm(t)}</span><span class="ft ${kind}">${label}</span><span>${text}</span></li>` });
    if (feedItems.length > 400) feedItems.pop();
    feedDirty = true;
  }
  function drawFeed() {
    if (!feedDirty) return;
    feedDirty = false;
    $("#feed").innerHTML = feedItems.filter((x) => feedFilter === "all" || x.cat === feedFilter).slice(0, 150).map((x) => x.html).join("");
  }
  $("#fchips").onclick = (e) => {
    const b = e.target.closest("button"); if (!b) return;
    feedFilter = b.dataset.f; feedDirty = true;
    document.querySelectorAll("#fchips button").forEach((x) => x.classList.toggle("on", x === b));
    drawFeed();
  };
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
        <span style="margin-left:auto" class="tag">${channelOf(c, r.kind)}</span><span class="tag">${when}</span><span class="tag">${r.kind === "go" ? "출발" : "귀가"}</span></div>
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
    if (job.onDone) setTimeout(() => job.onDone(plan), 800);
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

  // ---------------------------------------------------------------- 차량 상태 (텔레메트리, 시뮬레이션 값)
  // 실제 센서가 없어서 주행 기록으로 만든 값: 속도 = 구간 거리/시간, 배터리 = 주행 km 소모 + 입암 대기 중 충전
  const SOC_PER_KM = 0.2, CHG_PER_MIN = 1.0, LOW_SOC = 20;
  const LAT_PLAN = [{ t: 11 * 60 + 20, dur: 4 }, { t: 17 * 60 + 5, dur: 3 }];
  let latEvents = [];
  const vh = (v) => hash01(v.vid) * 10;
  function legNow(v) {
    const w = DRT.whereIs(net, v, now);
    return w.frac > 0 && w.frac < 1 && w.from !== w.to ? w : null;
  }
  const onRisk = (w) => !!w && (w.from === "GG" || w.to === "GG");
  function speedOf(v) {
    if (!v.active || v.held) return 0;
    const w = legNow(v);
    if (!w) return 0;
    const base = (K[w.from][w.to] / Math.max(T[w.from][w.to], 0.1)) * 60;
    return Math.max(5, Math.round(base + Math.sin(now * 1.7 + vh(v)) * 3));
  }
  function latencyOf(v) {
    if (v.latSpike && now < v.latSpike.t1) return Math.round(380 + Math.sin(now * 5) * 40);
    return Math.round(38 + 16 * (0.5 + 0.5 * Math.sin(now * 0.9 + vh(v))) + (onRisk(legNow(v)) ? 28 : 0));
  }
  function updateTelemetry() {
    for (const v of sim.fleet) {
      const dkm = v.km - v.lastKm, dt = Math.max(0, now - v.lastT);
      v.lastKm = v.km; v.lastT = now;
      v.soc -= dkm * SOC_PER_KM;
      const parked = v.active && !v.held && !v.route.length && v.loc === "IA" && !(v.repos && now < v.repos.t1);
      if (parked) v.soc += dt * CHG_PER_MIN;
      v.soc = Math.min(100, Math.max(5, v.soc));
      if (v.soc < LOW_SOC && !v.lowBat) { v.lowBat = true; feed(now, "경고", "warn", `${v.vid} 배터리 ${Math.round(v.soc)}% · 운행 후 입암 충전 필요`, true); }
      if (v.soc > 60) v.lowBat = false;
      if (v.latSpike && now >= v.latSpike.t1) { v.latSpike = null; feed(now, "통신", "ok", `${v.vid} 통신 정상 복구 · ${latencyOf(v)}ms`); }
    }
    while (latEvents.length && now >= latEvents[0].t) {
      const e = latEvents[0];
      const v = sim.fleet.find((x) => x.active && !x.held && legNow(x));
      if (!v) { e.t = now + 1; if (e.t > END) latEvents.shift(); break; }
      latEvents.shift();
      v.latSpike = { t0: now, t1: now + e.dur };
      feed(now, "통신", "warn", `${v.vid} 통신 지연 ${latencyOf(v)}ms · 원격 감시 영상 품질 저하 (기준 200ms)`, true);
    }
  }

  // ---------------------------------------------------------------- 원격 개입
  function holdVehicle(v) {
    if (!v.active || v.held) return;
    const ll = vehLatLng(v), w = DRT.whereIs(net, v, now);
    v.held = { t0: now, ll, near: w.frac > 0.5 ? w.to : w.from };
    v.active = false;
    feed(now, "원격", "warn", `${v.vid} 원격 정지 지시 · ${esc(net.name(v.held.near))} 부근 갓길 정차 · 승객 ${v.onboard.size}명`, true);
  }
  function resumeVehicle(v) {
    if (!v.held) return;
    const dt = now - v.held.t0;
    v.times = v.times.map((x) => x + dt); v.t += dt;
    if (v.repos) { v.repos.t0 += dt; v.repos.t1 += dt; }
    v.held = null; v.active = true;
    feed(now, "원격", "info", `${v.vid} 운행 재개 · 이후 일정 ${Math.round(dt)}분 지연`, true);
  }

  // ---------------------------------------------------------------- 차량 상세
  let selVid = null, vpKey = "";
  function selectVehicle(vid) {
    selVid = vid; vpKey = "";
    const v = sim.fleet.find((x) => x.vid === vid);
    $("#vpanel").hidden = false;
    $("#vpanel").innerHTML = `
      <div class="vp-h"><i class="vchip" style="background:${VCOL[vid]}"></i><span class="mono">${vid}</span>
        <span class="vst" id="vpSt"><i></i></span><button class="vp-x" data-vp="close" title="닫기">×</button></div>
      <table>
        <tr><td>운행 모드</td><td id="vpMode"></td></tr>
        <tr><td>속도</td><td class="mono" id="vpSpd"></td></tr>
        <tr><td>배터리</td><td><span class="soc"><i id="vpSocBar"></i></span><span class="mono" id="vpSoc"></span></td></tr>
        <tr><td>통신 지연</td><td class="mono" id="vpLat"></td></tr>
        <tr><td>센서</td><td id="vpSen"></td></tr>
        <tr><td>현재 구간</td><td id="vpLeg"></td></tr>
        <tr><td>탑승객</td><td id="vpPax"></td></tr>
        <tr><td>금일 주행</td><td class="mono" id="vpKm"></td></tr>
      </table>
      <div class="vp-f" id="vpF"></div>`;
    map.panTo(vehLatLng(v));
    drawDetail(); drawFleet(); drawRoutesAndWaits();
  }
  $("#vpanel").addEventListener("click", (e) => {
    const b = e.target.closest("[data-vp]"); if (!b) return;
    const v = sim.fleet.find((x) => x.vid === selVid);
    const a = b.dataset.vp;
    if (a === "close") { selVid = null; $("#vpanel").hidden = true; drawFleet(); drawRoutesAndWaits(); return; }
    if (a === "hold") holdVehicle(v);
    if (a === "resume") resumeVehicle(v);
    if (a === "center") map.setView(vehLatLng(v), 13);
    refreshSlow();
  });
  function drawDetail() {
    if (!selVid) return;
    const v = sim.fleet.find((x) => x.vid === selVid);
    if (!v) return;
    const [cls, txt] = vStatus(v), w = legNow(v);
    const st = $("#vpSt"); st.className = "vst " + cls; st.innerHTML = `<i></i>${txt}`;
    const faulty = inc && inc.v === v && inc.type === "breakdown";
    $("#vpMode").textContent = v.held ? "원격 정지 (관제 개입)" : !v.active ? "운행 중지 · 정비" : faulty ? "비상 정차 (시스템 감지)"
      : onRisk(w) ? "자율주행 Lv.4 · 주의 구간" : "자율주행 Lv.4";
    $("#vpSpd").textContent = `${faulty ? 0 : speedOf(v)} km/h`;
    const soc = Math.round(v.soc);
    $("#vpSoc").textContent = ` ${soc}%`;
    const bar = $("#vpSocBar"); bar.style.width = soc + "%"; bar.className = soc < LOW_SOC ? "low" : "";
    const lat = v.active || v.held ? latencyOf(v) : null;
    $("#vpLat").textContent = lat == null ? "-" : `${lat} ms`;
    $("#vpLat").className = "mono" + (lat > 200 ? " bad" : "");
    $("#vpSen").textContent = faulty ? "구동계 이상 신호" : !v.active && !v.held ? "점검 중" : "라이다 · 카메라 · GNSS 정상";
    $("#vpSen").className = faulty ? "bad" : "";
    $("#vpLeg").textContent = w ? `${net.name(w.from)} → ${net.name(w.to)}` : `${net.name(v.held ? v.held.near : v.loc)} 정차`;
    const pax = [...v.onboard.values()].map((o) => pname(o.leg.req));
    $("#vpPax").textContent = pax.length ? pax.join(", ") : "없음";
    $("#vpKm").textContent = `${v.km.toFixed(1)} km`;
    const key = `${v.active}|${!!v.held}`;
    if (key !== vpKey) {
      vpKey = key;
      $("#vpF").innerHTML = (v.held ? `<button class="tbtn primary" data-vp="resume">운행 재개</button>`
        : v.active ? `<button class="tbtn" data-vp="hold">원격 정지</button>` : `<button class="tbtn" disabled>원격 정지</button>`)
        + `<button class="tbtn" data-vp="center">위치로 이동</button>`;
    }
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
    $("#cntCh").textContent = `전화 ${chCount.전화} · 앱 ${chCount.앱} · 예약 ${chCount.예약}`;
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
    updateTelemetry();
    drawRoutesAndWaits(); drawFleet(); drawKpis(); drawDetail(); drawFeed();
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
    now = DRT.P.DAY_START; nCalls = 0; chCount = { 전화: 0, 앱: 0, 예약: 0 };
    for (const v of sim.fleet) Object.assign(v, { soc: 100, lastKm: 0, lastT: now, held: null, lowBat: false, latSpike: null });
    latEvents = LAT_PLAN.map((x) => ({ ...x }));
    selVid = null; $("#vpanel").hidden = true;
    incQueue = INCIDENT_PLAN.map((x) => ({ ...x, t0: x.t })); inc = null; $("#incident").hidden = true;
    for (const m of vMarkers.values()) m.remove();
    vMarkers.clear();
    trailLayer.clearLayers(); trailLines.clear();
    feedItems.length = 0; feedDirty = true; $("#feed").innerHTML = "";
    resetPhoneCalls();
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

  // ---------------------------------------------------------------- 전화 접수 (ARS 시연)
  // 브라우저 음성 합성(안내)·음성 인식(응답)·키패드로 어르신 전화 호출을 받아, 같은 배차 엔진으로 처리한다.
  // 등록 주민은 가상 데이터(residents 표), 실제 전화망은 쓰지 않는다.
  // residents 표가 없는 예전 drt.db(캐시 등)여도 멈추지 않게 calls 표로 대신 만든다
  let residents;
  try { residents = rows("SELECT * FROM residents ORDER BY resident_id = 'KIM' DESC, resident_id"); }
  catch (e) {
    residents = rows("SELECT call_id AS resident_id, name, village, home_stop, walk_m FROM calls ORDER BY call_id = 'KIM' DESC, call_id")
      .map((r, i) => Object.assign(r, { phone: `010-0000-${String(1000 + i).padStart(4, "0")}` }));
  }
  const PH = { on: false, state: "idle", res: null, dest: null, day: null, time: null, digits: "", prompt: "", tries: 0,
    t0: 0, timer: null, wait: null, rec: null, listening: false, wasPlaying: false, nPhone: 0, phoneIds: [] };
  const SR = null;   // 음성 인식은 쓰지 않음 (키패드 입력만). 오인식으로 단계가 건너뛰는 문제 때문
  let micOn = !!SR, koVoice = null;
  // 기본 한국어 여성 목소리(맥 '유나')로 고정. 없으면 첫 번째 한국어 목소리
  function pickVoice() {
    const ko = (speechSynthesis.getVoices() || []).filter((v) => /^ko/i.test(v.lang));
    koVoice = ko.find((v) => /^(yuna|유나)$/i.test(v.name.trim())) || ko.find((v) => /yuna|유나/i.test(v.name)) || ko[0] || null;
  }
  if ("speechSynthesis" in window) { pickVoice(); speechSynthesis.onvoiceschanged = pickVoice; }

  $("#phCaller").innerHTML = residents.map((r) =>
    `<option value="${esc(r.resident_id)}">${esc(r.name)} · ${esc(r.village)} · ${esc(r.phone)}</option>`).join("");
  const DEST_NAME = { CITY: "포항 시내", IA: "입암", GG: "기계" };
  const spokenTime = (m) => {
    const h = Math.floor(m / 60) % 24, mm = Math.round(m % 60);
    const ap = h < 12 ? "오전" : "오후", hh = h % 12 === 0 ? 12 : h % 12;
    return `${ap} ${hh}시${mm ? ` ${mm}분` : ""}`;
  };
  const spokenStop = (id) => net.name(id).replace(/\s*\(.*\)/, "").replace(/-/g, " ");

  // --- 소리: 버튼음(DTMF), 연결음
  let actx = null;
  function tone(fs, ms, gain = 0.08) {
    try {
      actx ||= new (window.AudioContext || window.webkitAudioContext)();
      const g = actx.createGain(); g.gain.value = gain; g.connect(actx.destination);
      for (const f of fs) { const o = actx.createOscillator(); o.frequency.value = f; o.connect(g); o.start(); o.stop(actx.currentTime + ms / 1000); }
    } catch (e) { /* 소리 없이 진행 */ }
  }
  const DTMF = { 1: [697, 1209], 2: [697, 1336], 3: [697, 1477], 4: [770, 1209], 5: [770, 1336], 6: [770, 1477],
    7: [852, 1209], 8: [852, 1336], 9: [852, 1477], "*": [941, 1209], 0: [941, 1336], "#": [941, 1477] };

  // --- 말하기 / 듣기
  // 새 안내가 시작되면 이전 안내의 끝 처리(다음 단계·재질문 타이머)는 무시한다 (gen 번호로 구분)
  PH.gen = 0;
  function say(text, then) {
    const g = ++PH.gen;
    PH.prompt = text;
    $("#phText").textContent = text;
    stopListen(); clearTimeout(PH.wait);
    if (!("speechSynthesis" in window)) { if (then) setTimeout(then, 600); return; }
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = "ko-KR"; u.rate = 0.92; if (koVoice) u.voice = koVoice;
    let done = false;
    const fin = () => { if (done || g !== PH.gen) return; done = true; if (PH.on && then) then(); };
    u.onend = fin; u.onerror = fin;
    speechSynthesis.speak(u);
    setTimeout(fin, 1500 + text.length * 260);   // onend가 안 오는 브라우저 대비
  }
  function ask(text) {   // 질문하고 키패드 응답을 기다림, 10초 응답 없으면 다시 물음
    say(text, () => {
      const g = PH.gen;
      clearTimeout(PH.wait);
      PH.wait = setTimeout(() => {
        if (!PH.on || g !== PH.gen) return;
        if (++PH.tries >= 3) return toOperator("응답이 없으셔서");
        ask(PH.prompt);
      }, 10000);
    });
  }
  function startListen() {
    if (!SR || !micOn || !PH.on) return;
    try {
      const r = new SR();
      r.lang = "ko-KR"; r.interimResults = false; r.maxAlternatives = 3;
      r.onresult = (e) => {
        const alts = [...e.results[0]].map((a) => a.transcript.trim());
        $("#phHeard").textContent = `음성 인식: "${alts[0]}"`;
        onSpeech(alts);
      };
      r.onend = () => { PH.listening = false; drawMic(); };
      r.onerror = () => { PH.listening = false; drawMic(); };
      r.start(); PH.rec = r; PH.listening = true; drawMic();
    } catch (e) { PH.listening = false; drawMic(); }
  }
  function stopListen() { try { PH.rec && PH.rec.abort(); } catch (e) {} PH.rec = null; PH.listening = false; drawMic(); }
  function drawMic() {
    const b = $("#phMic");
    if (!b) return;
    if (!SR) { b.textContent = "음성 인식 미지원"; b.disabled = true; return; }
    b.textContent = !micOn ? "음성 응답 꺼짐" : PH.listening ? "듣는 중…" : "음성 응답 켜짐";
    b.classList.toggle("on", micOn); b.classList.toggle("live", PH.listening);
  }
  if ($("#phMic")) $("#phMic").onclick = () => { micOn = !micOn; if (!micOn) stopListen(); else if (PH.on && PH.state !== "busy") startListen(); drawMic(); };

  // --- 말 → 키 변환
  const has = (alts, words) => alts.some((a) => words.some((w) => a.includes(w)));
  const KO_NUM = { 한: 1, 두: 2, 세: 3, 네: 4, 다섯: 5, 여섯: 6, 일곱: 7, 여덟: 8, 아홉: 9, 열: 10, 열한: 11, 열두: 12 };
  function parseTime(alts) {
    for (const a of alts) {
      const s = a.replace(/\s/g, "");
      let h = null, m = 0;
      let mt = s.match(/(\d{1,2})시(?:(\d{1,2})분|반)?/);
      if (mt) { h = +mt[1]; m = mt[2] ? +mt[2] : /반/.test(s) ? 30 : 0; }
      else {
        mt = s.match(/(열두|열한|열|한|두|세|네|다섯|여섯|일곱|여덟|아홉)시(반)?/);
        if (mt) { h = KO_NUM[mt[1]]; m = mt[2] ? 30 : 0; }
        else if ((mt = s.match(/^(\d{1,2}):?(\d{2})$/))) { h = +mt[1]; m = +mt[2]; }
      }
      if (h == null) continue;
      if (/오후|저녁|낮/.test(s) && h < 12) h += 12;
      else if (!/오전|아침/.test(s) && h <= 7) h += 12;   // "두 시"는 오후 2시로
      return h * 60 + m;
    }
    return null;
  }
  function onSpeech(alts) {
    clearTimeout(PH.wait);
    const st = PH.state;
    if (has(alts, ["상담", "사람", "직원", "연결"])) return key("0", true);
    if (has(alts, ["다시"])) return key("*", true);
    if (st === "id" || st === "confirm" || st === "alt") {
      if (has(alts, ["아니", "틀려", "다시"])) return key("2", true);
      if (has(alts, ["네", "예", "맞", "응", "그래"])) return key("1", true);
    } else if (st === "dest") {
      if (has(alts, ["시내", "포항", "병원", "시장", "터미널"])) return key("1", true);
      if (has(alts, ["입암", "보건", "면사무소", "농협"])) return key("2", true);
      if (has(alts, ["기계"])) return key("3", true);
    } else if (st === "when") {
      if (has(alts, ["지금", "바로", "당장"])) return key("1", true);
      if (has(alts, ["내일"])) return key("3", true);
      if (has(alts, ["오늘", "시간"])) return key("2", true);
      const t = parseTime(alts);
      if (t != null) { PH.day = "today"; return gotTime(t); }
    } else if (st === "time") {
      const t = parseTime(alts);
      if (t != null) return gotTime(t);
    }
    ask(`잘 알아듣지 못했습니다. ${PH.prompt.replace(/^잘 알아듣지 못했습니다\. /, "")}`);
  }

  // --- 통화 흐름
  function key(k, fromVoice) {
    if (!PH.on || PH.state === "busy" || PH.state === "end") return;
    if (!fromVoice) { tone(DTMF[k], 140); $("#phHeard").textContent = `입력: ${k}`; }
    clearTimeout(PH.wait); stopListen(); PH.tries = 0;
    const st = PH.state;
    if (k === "*") { PH.digits = ""; return ask(PH.prompt); }
    if (k === "0" && !(st === "time" && !fromVoice)) return toOperator("요청하셔서");   // 시각 입력 중의 0은 숫자
    if (st === "id") {
      if (k === "1") return stepDest();
      if (k === "2") return toOperator("등록 정보가 다르셔서");
    } else if (st === "dest") {
      const d = { 1: "CITY", 2: "IA", 3: "GG" }[k];
      if (d) { PH.dest = d; return stepWhen(); }
    } else if (st === "when") {
      if (k === "1") { PH.day = "now"; PH.time = null; return stepConfirm(); }
      if (k === "2" || k === "3") { PH.day = k === "2" ? "today" : "tomorrow"; return stepTime(); }
    } else if (st === "time" && /\d/.test(k)) {
      PH.digits += k;
      $("#phHeard").textContent = `입력: ${PH.digits.padEnd(4, "_")}`;
      if (PH.digits.length < 4) { startListen(); return; }
      const h = +PH.digits.slice(0, 2), m = +PH.digits.slice(2);
      PH.digits = "";
      if (h > 23 || m > 59) return ask("시각을 다시 눌러 주세요. 오후 두 시는 1, 4, 0, 0 입니다.");
      return gotTime(h * 60 + m);
    } else if (st === "confirm") {
      if (k === "1") return submit();
      if (k === "2") return stepDest();
    } else if (st === "alt") {
      const a = PH.alt; PH.alt = null;
      if (k === "1") { PH.time = a.t; return dispatchPhone(a.id, a.t, a.ps); }
      if (k === "2") return dispatchPhone(a.id, PH.time, []);
      PH.alt = a;
    }
    ask(`잘못 누르셨습니다. ${PH.prompt.replace(/^잘못 누르셨습니다\. /, "")}`);
  }
  const setState = (s, label) => { PH.state = s; $("#phState").textContent = label; };
  function stepDest() { setState("dest", "목적지 선택"); ask("어디로 가세요? 포항 시내는 1번, 입암은 2번, 기계는 3번을 눌러 주세요."); }
  function stepWhen() { setState("when", "출발 시점"); ask("언제 가세요? 지금 바로는 1번, 오늘 시간을 정하시려면 2번, 내일 예약은 3번을 눌러 주세요."); }
  function stepTime() {
    setState("time", "도착 시각"); PH.digits = "";
    ask("도착하실 시각을 네 자리로 눌러 주세요. 오후 두 시는 1, 4, 0, 0 입니다. 상담원 연결은 별표 다음 0번입니다.");
  }
  function gotTime(t) {
    if (PH.day === "today" && t < now + 30) {
      setState("time", "도착 시각");
      return ask(`${spokenTime(now)}부터 30분 안에는 도착하기 어렵습니다. 다른 시각을 눌러 주세요.`);
    }
    if (t > 22 * 60) { setState("time", "도착 시각"); return ask("운행은 밤 10시까지입니다. 다른 시각을 눌러 주세요."); }
    PH.time = t; stepConfirm();
  }
  function stepConfirm() {
    setState("confirm", "접수 확인");
    const when = PH.day === "now" ? "지금 바로 출발해서" : `${PH.day === "tomorrow" ? "내일" : "오늘"} ${spokenTime(PH.time)}까지`;
    ask(`${when} ${DEST_NAME[PH.dest]}${PH.day === "now" ? "에 가시는" : " 도착하시는"} 것 맞으시면 1번, 다시 하시려면 2번을 눌러 주세요.`);
  }
  function toOperator(why) {
    setState("busy", "상담원 연결");
    feed(now, "상담", "warn", `전화 상담 요청 · ${esc(PH.res.name)} (${esc(PH.res.village)}) · ${why}`, true);
    notice(`전화 상담 요청 · ${PH.res.name}`);
    say(`${why} 관제센터 상담원에게 연결해 드리겠습니다. 잠시만 기다려 주세요.`, () => hangup(true));
  }
  function sms(text) {
    $("#phSms").hidden = false;
    $("#phSms").innerHTML = `<div class="sms-h">문자 · 죽장 DRT</div><div>${esc(text)}</div>`;
    tone([880], 90, 0.05); setTimeout(() => tone([1175], 120, 0.05), 120);
  }

  function submit() {
    const r = PH.res;
    if (PH.day === "tomorrow") {
      setState("end", "예약 접수");
      feed(now, "예약", "info", `<span class="ch">전화</span>내일 예약 접수 · ${esc(r.name)} (${esc(r.village)}) → ${DEST_NAME[PH.dest]} ${hm(PH.time)} 도착`, true);
      sms(`[죽장 DRT] ${r.name}님, 내일 ${hm(PH.time)} ${DEST_NAME[PH.dest]} 도착 예약이 접수되었습니다. 탑승 시각은 오늘 저녁 문자로 안내드립니다.`);
      return say(`내일 ${spokenTime(PH.time)} ${DEST_NAME[PH.dest]} 도착으로 예약이 접수되었습니다. 탑승 시각과 정류장은 오늘 저녁에 문자로 알려 드립니다. 이용해 주셔서 감사합니다.`, () => hangup());
    }
    setState("busy", "배차 확인 중");
    say("배차를 확인하고 있습니다. 잠시만 기다려 주세요.", () => {});
    const id = `T${String(PH.nPhone + 1).padStart(3, "0")}`;
    const findPlans = (t) => {
      const req = { rid: id + "g", tCall: now, kind: "go", home: r.home_stop, dest: PH.dest, time: t, name: r.name, callId: id };
      let ps = DRT.propose(net, req, sim.fleet, now);
      if (!ps.length) ps = DRT.propose(net, req, sim.fleet, now, 4);
      return ps;
    };
    sim.step(now);
    if (PH.day === "now") {
      for (const t of [60, 90, 120, 150, 180].map((d) => now + d)) { const ps = findPlans(t); if (ps.length) return setTimeout(() => dispatchPhone(id, t, ps), 1500); }
      return setTimeout(() => dispatchPhone(id, now + 120, []), 1500);
    }
    const ps = findPlans(PH.time);
    if (ps.length) return setTimeout(() => dispatchPhone(id, PH.time, ps), 1500);
    // 요청 시각엔 차가 없으면 앞뒤 시각을 찾아 제안
    for (const d of [-30, 30, -60, 60, 90, 120]) {
      const t = PH.time + d;
      if (t < now + 30 || t > 22 * 60) continue;
      const alt = findPlans(t);
      if (alt.length) {
        PH.alt = { id, t, ps: alt };
        return setTimeout(() => {
          setState("alt", "다른 시각 제안");
          ask(`요청하신 ${spokenTime(PH.time)}에는 배차할 수 있는 차량이 없습니다. ${spokenTime(t)} 도착은 가능합니다. 이 시각으로 하시려면 1번, 버스 안내를 받으시려면 2번을 눌러 주세요.`);
        }, 1500);
      }
    }
    setTimeout(() => dispatchPhone(id, PH.time, []), 1500);
  }
  function dispatchPhone(id, time, plans) {
    const r = PH.res;
    setState("busy", "배차 확인 중");
    PH.nPhone++;
    const c = { call_id: id, name: r.name, village: r.village, home_stop: r.home_stop, walk_m: r.walk_m, dest: PH.dest,
      appt_min: time, stay_min: 90, ready_min: time + 90, call_min: now, want_go: 1, want_back: 0, bus_ok_go: 1, bus_ok_back: 1, channel: "전화" };
    callMap.set(id, c); sim.calls.set(id, c); sim.res.set(id, {}); PH.phoneIds.push(id);
    run(`INSERT INTO calls (call_id, name, village, home_stop, walk_m, dest, appt_min, stay_min, ready_min, call_min, want_go, want_back, bus_ok_go, bus_ok_back)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [id, c.name, c.village, c.home_stop, c.walk_m, c.dest, time, c.stay_min, c.ready_min, now, 1, 0, 1, 1]);
    const req = { rid: id + "g", tCall: now, kind: "go", home: r.home_stop, dest: PH.dest, time, name: r.name, callId: id };
    const job = { event: { t: now, seq: -1, kind: "go", callId: id, tries: 0 }, req, plans, call: c, onDone: (plan) => tellResult(plan, c) };
    feed(now, "접수", "info", `<span class="ch">전화</span>ARS 접수 · ${esc(r.name)} (${esc(r.village)}) → ${DEST_NAME[PH.dest]}` +
      (PH.day === "now" ? " · 지금 출발" : ` · ${hm(time)} 도착 희망`), true);
    const go = () => {
      if (pending) { setTimeout(go, 500); return; }
      if (!autoBox.checked && plans.length) {
        say("관제센터에서 배차를 확인하고 있습니다. 잠시만 기다려 주세요.", () => {});
        openApproval(job); notice(`전화 접수 · ${r.name} 배차안을 승인해 주세요`); refreshSlow(); return;
      }
      const plan = plans[0] || null;
      logDecision(job, plan, sim.decide(job, plan), plan ? 1 : null, "auto");
      refreshSlow();
      setTimeout(() => tellResult(plan, c), 1000);
    };
    go();
  }
  function tellResult(plan, c) {
    if (!PH.on) return;
    setState("end", plan ? "배차 완료" : "배차 불가");
    if (!plan) {
      sms(`[죽장 DRT] ${c.name}님, 요청하신 시간에는 배차 가능한 차량이 없습니다. 관제센터에서 버스 이용을 안내해 드리겠습니다.`);
      return say("죄송합니다. 요청하신 시간에는 배차할 수 있는 차량이 없습니다. 관제센터에서 버스 이용을 따로 안내해 드리겠습니다.", () => hangup());
    }
    const vno = plan.vehicle.vid.split("-")[1], b = plan.leg.bus;
    const hubName = plan.leg.hub === "GG" ? "기계환승센터" : "입암";
    let txt = `배차가 완료되었습니다. ${spokenTime(plan.pick)}에 ${spokenStop(plan.leg.frm)} 정류장에서 ${vno}호차를 타세요.`;
    let msg = `[죽장 DRT] ${c.name}님 ${hm(plan.pick)} ${net.name(plan.leg.frm)} 정류장 ${vno}호차 탑승`;
    if (b) {
      txt += ` ${hubName}에서 ${b.line}번 버스 ${spokenTime(b.dep)} 차로 갈아타시면 ${spokenTime(b.arr)}에 시내에 도착합니다.`;
      msg += ` → ${hubName} ${b.line}번 ${hm(b.dep)} 환승 → 시내 ${hm(b.arr)} 도착`;
    } else msg += ` → ${DEST_NAME[c.dest]} ${hm(plan.drop)} 도착`;
    txt += " 탑승 시각은 문자로도 보내 드립니다. 볼일 끝나시면 다시 전화 주세요.";
    sms(msg);
    selectVehicle(plan.vehicle.vid);   // 배정된 차와 운행 계획을 지도에 표시
    say(txt, () => hangup());
  }

  function tickTimer() {
    const s = Math.floor((Date.now() - PH.t0) / 1000);
    $("#phTimer").textContent = `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
  }
  function dial() {
    if (PH.on) return hangup();
    const r = residents.find((x) => x.resident_id === $("#phCaller").value);
    Object.assign(PH, { on: true, res: r, dest: null, day: null, time: null, digits: "", tries: 0, t0: Date.now() });
    PH.wasPlaying = playing; setPlaying(false); refreshSlow();   // 통화하는 동안 시계 멈춤
    $("#phone").classList.add("calling"); $("#phCall").textContent = "종료";
    $("#phCaller").disabled = true; $("#phSms").hidden = true; $("#phHeard").textContent = "";
    PH.timer = setInterval(tickTimer, 500); tickTimer();
    setState("ring", "연결 중"); $("#phText").textContent = "죽장 DRT 1588-0000 연결 중…";
    tone([440, 480], 900, 0.05); setTimeout(() => tone([440, 480], 900, 0.05), 1500);
    setTimeout(() => {
      if (!PH.on) return;
      setState("id", "본인 확인");
      ask(`안녕하세요, 죽장 DRT입니다. ${r.village} ${r.name} 어르신 맞으시면 1번, 아니시면 2번을 눌러 주세요. 상담원 연결은 0번입니다.`);
    }, 2600);
  }
  function hangup(keepPaused) {
    if (!PH.on) return;
    PH.on = false; clearTimeout(PH.wait); clearInterval(PH.timer); stopListen();
    if ("speechSynthesis" in window) speechSynthesis.cancel();
    $("#phone").classList.remove("calling"); $("#phCall").textContent = "통화";
    $("#phCaller").disabled = false;
    if (PH.state !== "end") setState("idle", "통화 종료"); else $("#phState").textContent += " · 통화 종료";
    tone([480, 620], 250, 0.04);
    if (PH.wasPlaying && !keepPaused && !pending) setPlaying(true);
    refreshSlow();
  }
  $("#phCall").onclick = dial;
  $("#phKeys").onclick = (e) => { const b = e.target.closest("button[data-k]"); if (b) key(b.dataset.k); };
  $("#btnPhone").onclick = () => {
    const show = $("#phone").hidden;
    $("#phone").hidden = !show;
    $(".map-wrap").classList.toggle("phone-on", show);
    $("#btnPhone").classList.toggle("on", show);
    if (!show) hangup();
  };
  drawMic();
  function resetPhoneCalls() {
    for (const id of PH.phoneIds) callMap.delete(id);
    PH.phoneIds = []; PH.nPhone = 0;
    run("DELETE FROM calls WHERE call_id LIKE 'T%'");
    hangup(true);
    $("#phSms").hidden = true; setState("idle", "대기");
    $("#phText").textContent = "통화 버튼을 누르면 ARS로 연결됩니다"; $("#phHeard").textContent = "";
  }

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
    residents: ["등록 주민 (가상)", "전화 접수 시 발신 번호로 본인 확인"],
  };
  const REL = {
    calls: { home_stop: "→ stops" },
    travel_time: { from_id: "→ stops", to_id: "→ stops" },
    bus_trips: { hub: "→ stops (IA·GG)" },
    dispatch_log: { call_id: "→ calls", vehicle_id: "→ vehicles" },
    alarms: { vehicle_id: "→ vehicles", stop_id: "→ stops" },
    residents: { home_stop: "→ stops", resident_id: "→ calls" },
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
