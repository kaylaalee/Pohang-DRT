/* 죽장 DRT 관제센터 — 화면 로직
 * drt.db(SQLite)를 sql.js로 열고, engine.js(배차 엔진)로 하루를 진행하며
 * 배차·탑승·하차·알람을 dispatch_log / alarms 표에 INSERT 한다. KPI는 SQL로 계산.
 */
(async function () {
  "use strict";
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const hm = DRT.hm;
  const VCOL = { "DRT-1": "#4c9be8", "DRT-2": "#3fb950", "DRT-3": "#d8a53a", "DRT-4": "#a78bfa", "DRT-5": "#f472b6" };
  const END = 23 * 60 + 30;

  // ---------------------------------------------------------------- DB 열기
  const SQL = await initSqlJs({ locateFile: (f) => `lib/sqljs/${f}` });
  let db;
  try {
    const buf = await (await fetch("drt.db")).arrayBuffer();
    db = new SQL.Database(new Uint8Array(buf));
  } catch (e) {
    $("#loading").innerHTML = `<div style="max-width:520px;line-height:1.7">데이터베이스(drt.db)를 못 열었어요.<br>
      파일을 더블클릭해서 연 경우 브라우저 보안 때문에 그래요.<br>
      터미널에서 <code>cd docs && python -m http.server</code> 실행 후 <b>localhost:8000</b> 으로 열거나,
      GitHub Pages 주소로 열어 주세요.</div>`;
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
        if (cid === "KIM") feed(t, "📌", `김순자 할머니 ${net.name(s.leg.frm)}에서 ${v.vid} 탑승`, "good");
      } else {
        log({ t, call_id: cid, leg: legOf(req), event: "dropped", vid: v.vid, pick: r1(info.pick), drop: r1(t),
          onboard: info.onboard, shared: info.shared ? 1 : 0 });
        if (req.kind === "emg") {
          run("UPDATE alarms SET resolved = 1 WHERE type = 'emergency' AND vehicle_id = ? AND resolved = 0", [v.vid]);
          v.emg = null;
          feed(t, "✅", `${v.vid} 응급환자 ${net.short(s.leg.to)} 도착 · 119·보건지소 인계 완료`, "good");
        } else if (cid === "KIM") {
          const b = s.leg.bus;
          feed(t, "📌", `김순자 할머니 ${net.short(s.leg.to)} 하차` + (b ? ` → ${b.line}번 ${hm(b.dep)} 환승` : ""), "good");
        }
      }
    },
    onEvent(job, plan, out) { logDecision(job, plan, out, plan ? 1 : null, "auto"); },
  };

  function logDecision(job, plan, out, rank, mode) {
    const { req, call: c } = job, t = job.event.t;
    if (plan) {
      log({ t, call_id: c.call_id, leg: req.kind, event: "approved", vid: plan.vehicle.vid, rank,
        label: DRT.legLabel(net, plan.leg), score: r1(plan.score), pax: r1(plan.delta), veh: r1(plan.veh),
        pick: r1(plan.pick), drop: r1(plan.drop) });
      if (mode !== "auto" || c.call_id === "KIM")
        feed(t, "✔", `${esc(c.name)} ${req.kind === "go" ? "가는 길" : "오는 길"} → ${plan.vehicle.vid} ${esc(DRT.legLabel(net, plan.leg))}` +
          (mode === "auto" ? " (자동)" : rank > 1 ? ` (${rank}순위 선택)` : " (승인)"), "good");
      else feed(t, "·", `${esc(c.name)} → ${plan.vehicle.vid} 배정 (자동)`, "");
    } else if (out === "retry") {
      log({ t, call_id: c.call_id, leg: req.kind, event: "retry" });
      feed(t, "↻", `${esc(c.name)} 오는 길 배정 불가 → 30분 뒤 다시 시도`, "warn");
    } else {
      const okBus = req.kind === "go" ? c.bus_ok_go : c.bus_ok_back;
      log({ t, call_id: c.call_id, leg: req.kind, event: okBus ? "bus" : "rejected" });
      feed(t, okBus ? "🚌" : "✖", `${esc(c.name)} ${req.kind === "go" ? "가는 길" : "오는 길"} DRT 불가 → ${okBus ? "버스 안내" : "이동 수단 없음"}`, "warn");
    }
  }

  // ---------------------------------------------------------------- 지도
  const map = L.map("map", { zoomControl: true, zoomSnap: 0.25, attributionControl: true });
  L.tileLayer("https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png", {
    subdomains: "abcd", maxZoom: 18,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> &copy; <a href="https://carto.com/">CARTO</a>',
  }).addTo(map);
  const allPts = Object.values(pts);
  const BOUNDS = L.latLngBounds(allPts.map((p) => [p.lat, p.lon]));
  const fit = () => { map.invalidateSize(); map.fitBounds(BOUNDS, { padding: [40, 40] }); };
  fit();

  // 도로 뼈대: 입암에서 각 정류장·기계까지 경로 (바탕 지도가 안 떠도 길이 보이게)
  const roadLayer = L.layerGroup().addTo(map);
  for (const p of allPts) if (p.stop_id !== "IA") {
    L.polyline(getPath("IA", p.stop_id), { color: "#2a3a48", weight: 3, opacity: 0.9, interactive: false }).addTo(roadLayer);
  }
  for (const p of allPts) {
    if (p.kind === "stop") {
      L.circleMarker([p.lat, p.lon], { radius: 4, color: "#0b1117", weight: 1, fillColor: "#7c8a97", fillOpacity: 0.95 })
        .bindTooltip(`${esc(p.name)} · 고령 ${Math.round(p.elderly || 0)}명 · 평균 도보 ${Math.round(p.avg_walk_m || 0)}m`)
        .addTo(map);
    } else {
      L.marker([p.lat, p.lon], { icon: L.divIcon({ className: "", iconSize: [16, 16], iconAnchor: [8, 8], html: '<div class="hub-icon"></div>' }) })
        .bindTooltip(p.stop_id === "IA" ? "입암 · 죽장정류장 (770번·마을버스)" : "기계환승센터 (700번·770번)", { direction: "top" })
        .addTo(map);
      L.marker([p.lat, p.lon], { interactive: false, icon: L.divIcon({ className: "", iconSize: [120, 16], iconAnchor: [-12, 8],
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
    const n = v.vid.split("-")[1], cls = !v.active ? "broken" : v.emg ? "emg" : "";
    return `<div class="veh ${cls}" style="background:${VCOL[v.vid]}">${n}<span class="occ">${v.onboard.size}/${DRT.P.CAP}</span></div>`;
  }
  function drawVehicles() {
    for (const v of sim.fleet) {
      let m = vMarkers.get(v.vid);
      const html = vehIconHtml(v);
      if (!m) {
        m = L.marker(vehLatLng(v), { zIndexOffset: 1000, icon: L.divIcon({ className: "", iconSize: [34, 34], iconAnchor: [17, 17], html }) })
          .bindTooltip(v.vid, { direction: "top", offset: [0, -16] }).addTo(map);
        m._html = html;
        vMarkers.set(v.vid, m);
      }
      if (m._html !== html) { m.setIcon(L.divIcon({ className: "", iconSize: [34, 34], iconAnchor: [17, 17], html })); m._html = html; }
      m.setLatLng(vehLatLng(v));
    }
  }
  function drawRoutesAndWaits() {
    routeLayer.clearLayers(); waitLayer.clearLayers();
    for (const v of sim.fleet) {
      if (!v.active || !v.route.length) continue;
      const ll = routeLatLngs(v, v.route);
      if (ll.length > 1) L.polyline(ll, { color: VCOL[v.vid], weight: 3, opacity: 0.55, dashArray: "6 6" }).addTo(routeLayer);
      v.route.forEach((s, i) => {
        if (s.kind !== "P" || v.times[i] - now > 60) return;
        const p = pts[s.leg.frm], kim = callIdOf(s.leg.req) === "KIM";
        L.marker([p.lat, p.lon], { icon: L.divIcon({ className: "", iconSize: [16, 16], iconAnchor: [8, 8],
          html: `<div class="wait-dot ${kim ? "kim" : ""}"></div>` }) })
          .bindTooltip(`${hm(v.times[i])} ${esc(pname(s.leg.req))} 탑승 예정 · ${v.vid}`).addTo(waitLayer);
      });
    }
  }

  // ---------------------------------------------------------------- 오른쪽 패널
  function vStatus(v) {
    if (!v.active) return ["broken", "고장"];
    if (v.emg) return ["emg", "응급 이송"];
    if (v.repos && now < v.repos.t1) return ["back", "입암 복귀"];
    if (v.route.length) {
      const w = DRT.whereIs(net, v, now);
      return w.frac > 0 ? ["run", "운행 중"] : ["idle", "출발 대기"];
    }
    return ["idle", "대기"];
  }
  function drawFleet() {
    const html = sim.fleet.map((v) => {
      const [cls, txt] = vStatus(v);
      let next = "배정된 운행 없음";
      if (v.route.length) {
        const s = v.route[0];
        next = `다음 ${hm(v.times[0])} ${esc(net.name(DRT.stopPoint(s)))} ${s.kind === "P" ? "승차" : "하차"} · ${esc(pname(s.leg.req))}`;
      }
      if (!v.active) next = `${esc(net.name(v.loc))} 부근 정차 · 정비 대기`;
      const occ = Array.from({ length: DRT.P.CAP }, (_, i) => `<i class="${i < v.onboard.size ? "on" : ""}"></i>`).join("");
      const btns = v.active
        ? `<button class="btn small danger" data-emg="${v.vid}" ${v.onboard.size ? "" : "disabled title='탑승객이 있을 때만'"}>🚑 응급</button>
           <button class="btn small" data-brk="${v.vid}">⚠ 고장</button>`
        : `<button class="btn small" data-fix="${v.vid}">🔧 복구</button>`;
      return `<div class="vcard">
        <div class="vdot" style="background:${VCOL[v.vid]}">${v.vid.split("-")[1]}</div>
        <div><div class="vname">${v.vid} <span class="vstat ${cls}">${txt}</span>
          <span class="muted" style="font-size:11.5px">· ${v.km.toFixed(0)}km</span></div>
          <div class="vnext">${next}</div><div class="occbar">${occ}</div></div>
        <div class="vbtns">${btns}</div></div>`;
    }).join("");
    $("#fleet").innerHTML = html;
    const act = sim.fleet.filter((v) => v.active).length;
    $("#fleetSum").textContent = `${act}/${sim.fleet.length}대 운행 가능 · 정원 ${DRT.P.CAP}명`;
  }
  $("#fleet").addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    const v = sim.fleet.find((x) => x.vid === (b.dataset.emg || b.dataset.brk || b.dataset.fix));
    if (b.dataset.emg) emergency(v);
    else if (b.dataset.brk) breakdown(v);
    else if (b.dataset.fix) repair(v);
    refreshSlow();
  });

  const feedItems = [];
  function feed(t, icon, text, cls) {
    feedItems.unshift(`<li class="${cls || ""}"><span class="t">${hm(t)}</span><span>${icon}</span><span>${text}</span></li>`);
    if (feedItems.length > 80) feedItems.pop();
    $("#feed").innerHTML = feedItems.join("");
  }
  let toastTimer;
  function toast(msg, red) {
    const el = $("#mapToast");
    el.textContent = msg; el.className = "map-toast show" + (red ? " red" : "");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (el.className = "map-toast"), 3500);
  }

  // ---------------------------------------------------------------- 배차 승인
  function openApproval(job) {
    const opts = DRT.bestPerOption(job.plans).slice(0, 3);
    pending = { job, opts };
    const c = job.call, r = job.req, kim = c.call_id === "KIM";
    const home = net.name(c.home_stop);
    const dest = c.dest === "CITY" ? "포항 시내" : net.short(c.dest);
    const sub = r.kind === "go"
      ? `${esc(home)} (집에서 ${Math.round(c.walk_m)}m) → ${dest} · <b>${hm(c.appt_min)}까지 도착</b> 희망`
      : `${dest} 볼일 끝 <b>${hm(r.time)}</b> → ${esc(home)}`;
    const items = opts.map((p, k) => {
      const arr = p.leg.bus ? (r.kind === "go" ? `시내 ${hm(p.leg.bus.arr)}` : `집 ${hm(p.drop)}`) : `하차 ${hm(p.drop)}`;
      return `<div class="opt ${k === 0 ? "best" : ""}" data-k="${k}">
        <div class="rank">${k + 1}</div>
        <div><div class="o-main"><span class="vchip" style="background:${VCOL[p.vehicle.vid]}"></span>${p.vehicle.vid} · ${esc(DRT.legLabel(net, p.leg))}</div>
          <div class="o-sub"><span>탑승 <b>${hm(p.pick)}</b></span> <span>→ ${arr}</span></div>
          <div class="o-sub"><span>본인 ${Math.round(p.own)}분</span> · <span>다른 승객 +${Math.round(p.others)}분</span> · <span>차량 +${Math.round(p.veh)}분</span></div></div>
        <div class="o-score"><b>${Math.round(p.score)}</b><div>점수</div>
          <button class="btn small ${k === 0 ? "primary" : ""}" data-approve="${k}">${k === 0 ? "승인" : "이 안으로"}</button></div>
      </div>`;
    }).join("");
    $("#approvalBody").className = "";
    $("#approvalBody").innerHTML = `
      <div class="call-h">📞 ${job.event.t <= DRT.P.DAY_START && r.kind === "go" ? "전날 예약" : hm(job.event.t)} ${esc(c.name)} <span class="muted" style="font-size:12px">${esc(c.village)}</span>
        ${kim ? '<span class="badge">📌 페르소나</span>' : ""}<span class="pill live" style="margin-left:auto">${r.kind === "go" ? "가는 길" : "오는 길"}</span></div>
      <div class="call-sub">${sub}</div>
      ${items}
      <div class="approval-foot"><span class="muted">차 ${sim.fleet.filter((v) => v.active).length}대 × 이동 방법 × 끼워 넣을 자리 → ${job.plans.length}개 안 평가<br>
        점수 = 승객 시간 증가 + λ(${DRT.P.LAMBDA}) × 차량 운행 증가</span>
        <button class="btn small" data-reject="1">버스로 안내</button></div>`;
    $("#approvalState").textContent = "승인 대기";
    $("#approvalState").className = "pill live";
    preview(0);
    if (kim) toast("📌 김순자 할머니 예약 — 배차안을 비교하고 승인해 주세요");
  }
  function preview(k) {
    previewLayer.clearLayers();
    if (!pending) return;
    const p = pending.opts[k];
    if (!p) return;
    document.querySelectorAll(".opt").forEach((el) => el.classList.toggle("hover", +el.dataset.k === k));
    const ll = routeLatLngs(p.vehicle, p.route);
    if (ll.length > 1) {
      L.polyline(ll, { color: "#000", weight: 9, opacity: 0.5 }).addTo(previewLayer);
      L.polyline(ll, { color: VCOL[p.vehicle.vid], weight: 5, opacity: 1 }).addTo(previewLayer);
    }
    const s = pts[p.leg.frm];
    L.circleMarker([s.lat, s.lon], { radius: 10, color: "#fff", weight: 2, fillColor: "#f0803c", fillOpacity: 1 })
      .bindTooltip(`탑승 ${hm(p.pick)}`, { permanent: true, direction: "right" }).addTo(previewLayer);
  }
  function closeApproval() {
    pending = null;
    previewLayer.clearLayers();
    $("#approvalBody").className = "approval-empty";
    $("#approvalBody").innerHTML = autoBox.checked
      ? "자동 승인이 켜져 있어요. 끄면 호출이 들어올 때마다 여기서 배차안을 비교하고 승인해요."
      : "수동 승인 모드예요. 다음 호출이 들어오면 시계가 멈추고 배차안이 여기에 떠요.";
    $("#approvalState").textContent = "대기 없음";
    $("#approvalState").className = "pill";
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

  // ---------------------------------------------------------------- 알람: 응급 · 고장
  function insAlarm(type, v, stop, detail) {
    run("INSERT INTO alarms (t_min, type, vehicle_id, stop_id, detail) VALUES (?,?,?,?,?)", [r1(now), type, v.vid, stop, detail]);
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
        feed(now, "⇄", `${esc(c.name)} 재배차 (${why}) → ${plans[0].vehicle.vid} 탑승 ${hm(plans[0].pick)}`, "warn");
      } else {
        const okBus = req.kind === "go" ? c.bus_ok_go : c.bus_ok_back;
        log({ t: now, call_id: c.call_id, leg: req.kind, event: okBus ? "bus" : "rejected" });
        feed(now, okBus ? "🚌" : "✖", `${esc(c.name)} 재배차 실패 (${why}) → ${okBus ? "버스 안내" : "관제사 전화 연락"}`, "alarm");
      }
    }
  }
  function emergency(v) {
    if (!v.active || !v.onboard.size) { toast("탑승객이 있는 차에서만 응급 상황을 만들 수 있어요"); return; }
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
    // 응급환자의 오는 길 예약 취소
    sim.q = sim.q.filter((e) => e.callId !== c.call_id);
    const tName = target === "IA" ? "입암 보건지소" : "기계 (119 연계)";
    insAlarm("emergency", v, here, `${c.name} 차량 내 응급 → ${tName}`);
    feed(now, "🚑", `<b>응급</b> ${v.vid} 차 안 ${esc(c.name)} 이상 → ${tName}로 바로 이동 (도착 ${hm(v.times[v.route.indexOf(v.route.find((s) => s.leg === emgLeg))])})`, "alarm");
    toast(`🚑 ${v.vid} 응급 상황 — ${tName}로 우선 이송, 대기 승객 ${removed.length}명 재배차`, true);
    redispatch(removed, "응급 우회");
    refreshAlarmCount();
  }
  function breakdown(v) {
    if (!v.active) return;
    const w = DRT.whereIs(net, v, now);
    const point = w.frac > 0.5 ? w.to : w.from;
    const onb = [...v.onboard.entries()];
    const unpicked = v.route.filter((s) => s.kind === "P" && !v.onboard.has(s.leg.req.rid)).map((s) => s.leg.req);
    v.active = false; v.route = []; v.times = []; v.onboard.clear(); v.loc = point; v.repos = null; v.emg = null;
    insAlarm("breakdown", v, point, `${net.name(point)} 부근 정차, 탑승 ${onb.length}명`);
    feed(now, "⚠", `<b>고장</b> ${v.vid} ${esc(net.name(point))} 부근 정차 · 탑승객 ${onb.length}명 구조, 예약 ${unpicked.length}건 재배차`, "alarm");
    toast(`⚠ ${v.vid} 고장 — 탑승객 ${onb.length}명 구조 차량 배정 중`, true);
    for (const [rid, ob] of onb) {
      const orig = ob.leg, c = callMap.get(callIdOf(orig.req));
      const rreq = Object.assign({}, orig.req, { kind: "rescue", time: now, tCall: now });
      const mk = (Ldrop) => ({ req: rreq, frm: point, to: orig.to, E: now, L: now + 60, Ldrop, direct: net.tt(point, orig.to), hub: orig.hub, bus: orig.bus });
      let plans = DRT.propose(net, rreq, sim.fleet, now, 2, [mk(orig.Ldrop)]), missed = false;
      if (!plans.length) { plans = DRT.propose(net, rreq, sim.fleet, now, 2, [mk(DRT.INF)]); missed = !!plans.length && orig.Ldrop < DRT.INF; }
      if (plans.length) {
        DRT.commit(plans[0]);
        log({ t: now, call_id: c.call_id, leg: "rescue", event: "approved", vid: plans[0].vehicle.vid, rank: 1,
          label: "고장 구조 → " + net.short(orig.to), score: r1(plans[0].score), pick: r1(plans[0].pick), drop: r1(plans[0].drop) });
        feed(now, "🛟", `${esc(c.name)} 구조 → ${plans[0].vehicle.vid} ${hm(plans[0].pick)} 도착` + (missed ? " (버스는 놓쳐서 다음 편 안내)" : ""), "warn");
      } else {
        log({ t: now, call_id: c.call_id, leg: "rescue", event: "rejected" });
        feed(now, "✖", `${esc(c.name)} 구조 차량 없음 → 관제사가 택시 연계`, "alarm");
      }
    }
    redispatch(unpicked, "고장");
    refreshAlarmCount();
  }
  function repair(v) {
    v.active = true; v.t = now; v.route = []; v.times = []; v.locked = 0;
    run("UPDATE alarms SET resolved = 1 WHERE type = 'breakdown' AND vehicle_id = ? AND resolved = 0", [v.vid]);
    feed(now, "🔧", `${v.vid} 정비 완료 · 다시 운행 (입암으로 복귀)`, "good");
    refreshAlarmCount();
  }
  function refreshAlarmCount() {
    const n = scalar("SELECT COUNT(*) FROM alarms WHERE resolved = 0");
    $("#alarmCount").hidden = !n;
    $("#alarmCount").textContent = `미해결 ${n}`;
  }

  // ---------------------------------------------------------------- KPI (SQL)
  const KPI_SQL = {
    done: "SELECT COUNT(*) AS 완료\nFROM dispatch_log\nWHERE event = 'dropped';",
    shared: "SELECT ROUND(AVG(shared) * 100, 1) AS 합승률\nFROM dispatch_log\nWHERE event = 'dropped';",
    ride: "SELECT ROUND(AVG(drop_min - pick_min), 1) AS 평균승차분\nFROM dispatch_log\nWHERE event = 'dropped';",
    reject: "SELECT hm(t_min) AS 시각, call_id, leg, event\nFROM dispatch_log\nWHERE event IN ('rejected', 'bus')\nORDER BY t_min;",
    hourly: "SELECT CAST(t_min / 60 AS INTEGER) AS 시,\n       SUM(event = 'dropped') AS 완료,\n       SUM(event IN ('rejected', 'bus')) AS 거절\nFROM dispatch_log\nGROUP BY 시\nORDER BY 시;",
  };
  function drawKpis() {
    $("#kDone").textContent = scalar("SELECT COUNT(*) FROM dispatch_log WHERE event = 'dropped'");
    const sh = scalar("SELECT AVG(shared) * 100 FROM dispatch_log WHERE event = 'dropped'");
    $("#kShared").textContent = sh == null ? "–" : Math.round(sh) + "%";
    const rd = scalar("SELECT AVG(drop_min - pick_min) FROM dispatch_log WHERE event = 'dropped'");
    $("#kRide").textContent = rd == null ? "–" : Math.round(rd) + "분";
    $("#kReject").textContent = scalar("SELECT COUNT(*) FROM dispatch_log WHERE event IN ('rejected', 'bus')");
    $("#kRejectSub").textContent = `그중 버스로 안내 ${scalar("SELECT COUNT(*) FROM dispatch_log WHERE event = 'bus'")}건`;
    $("#kKm").textContent = Math.round(sim.fleet.reduce((a, v) => a + v.km, 0));
    const hr = rows(KPI_SQL.hourly);
    const by = Object.fromEntries(hr.map((r) => [r["시"], r]));
    const H0 = 6, H1 = 23, W = 360, Hh = 70, bw = W / (H1 - H0 + 1);
    const mx = Math.max(4, ...hr.map((r) => (r["완료"] || 0) + (r["거절"] || 0)));
    let svg = "";
    for (let h = H0; h <= H1; h++) {
      const r = by[h] || {}, d = r["완료"] || 0, j = r["거절"] || 0, x = (h - H0) * bw + 2;
      const hd = (d / mx) * (Hh - 14), hj = (j / mx) * (Hh - 14);
      svg += `<rect x="${x}" y="${Hh - 12 - hd}" width="${bw - 4}" height="${hd}" rx="2" fill="#4c9be8"/>`;
      svg += `<rect x="${x}" y="${Hh - 12 - hd - hj}" width="${bw - 4}" height="${hj}" rx="2" fill="#f85149"/>`;
      if (h % 3 === 0) svg += `<text x="${x + (bw - 4) / 2}" y="${Hh - 1}" fill="#5c6b78" font-size="9" text-anchor="middle">${h}시</text>`;
    }
    const nowX = ((now / 60 - H0) / (H1 - H0 + 1)) * W;
    svg += `<line x1="${nowX}" x2="${nowX}" y1="0" y2="${Hh - 12}" stroke="#f0803c" stroke-width="1.5" stroke-dasharray="3 3"/>`;
    $("#hourChart").innerHTML = svg;
  }
  document.querySelectorAll(".kpi[data-sql]").forEach((el) => el.addEventListener("click", () => {
    setTab("sql"); $("#sqlInput").value = KPI_SQL[el.dataset.sql]; runSql();
  }));

  // ---------------------------------------------------------------- 시계
  function advanceClock(dm) {
    const target = Math.min(now + dm, END);
    while (sim.q.length && sim.q[0].t <= target) {
      const job = sim.prepare();
      now = job.event.t;
      if (!autoBox.checked && job.plans.length) { openApproval(job); refreshSlow(); return; }
      const plan = job.plans[0] || null;
      logDecision(job, plan, sim.decide(job, plan), plan ? 1 : null, "auto");
    }
    sim.step(target);
    now = target;
    if (now >= END) { setPlaying(false); toast("하루 운행 종료 — SQL 콘솔에서 오늘 기록을 분석해 보세요"); }
  }
  function setPlaying(p) {
    playing = p;
    $("#btnPlay").textContent = p ? "⏸" : "▶";
  }
  let lastTs = performance.now(), lastSlow = 0;
  function frame(ts) {
    const dt = Math.min(0.25, (ts - lastTs) / 1000);
    lastTs = ts;
    if (playing && !pending) advanceClock(dt * speed);
    $("#clock").textContent = hm(now);
    drawVehicles();
    if (ts - lastSlow > 400) { refreshSlow(); lastSlow = ts; }
    requestAnimationFrame(frame);
  }
  function refreshSlow() {
    drawRoutesAndWaits(); drawFleet(); drawKpis();
    $("#clockSub").textContent = `${pending ? "⏸ 승인 대기" : playing ? `▶ ${speed}분/초` : "⏸ 일시정지"} · 차량 ${sim.fleet.length}대 · 외출 ${calls.length}건`;
  }

  function reset() {
    run("DELETE FROM dispatch_log"); run("DELETE FROM alarms");
    run("DELETE FROM sqlite_sequence WHERE name IN ('dispatch_log', 'alarms')");
    sim = new DRT.Sim(net, calls, N_VEH, hooks);
    now = DRT.P.DAY_START;
    for (const m of vMarkers.values()) m.remove();
    vMarkers.clear();
    feedItems.length = 0; $("#feed").innerHTML = "";
    closeApproval(); setPlaying(false); refreshAlarmCount();
    const nGo = calls.filter((c) => c.want_go).length;
    feed(now, "●", `운행 준비 · 차량 ${N_VEH}대 입암 대기 · 오늘 외출 ${calls.length}건 (가는 길 DRT 호출 예정 ${nGo}건)`, "");
    refreshSlow();
  }

  $("#btnPlay").onclick = () => setPlaying(!playing);
  $("#speedSeg").onclick = (e) => {
    const b = e.target.closest("button"); if (!b) return;
    speed = +b.dataset.s;
    document.querySelectorAll("#speedSeg button").forEach((x) => x.classList.toggle("on", x === b));
  };
  autoBox.onchange = () => { if (!pending) closeApproval(); };
  $("#btnReset").onclick = reset;
  $("#btnKim").onclick = () => {
    // 06:00 전날 예약 처리 중, 김순자 할머니 예약 차례 직전까지 자동으로 진행
    reset();
    while (sim.q.length && !(sim.q[0].callId === "KIM" && sim.q[0].kind === "go")) {
      const job = sim.prepare();
      const plan = job.plans[0] || null;
      logDecision(job, plan, sim.decide(job, plan), plan ? 1 : null, "auto");
    }
    now = sim.q.length ? sim.q[0].t : now;
    const nBefore = scalar("SELECT COUNT(*) FROM dispatch_log WHERE event = 'approved'");
    autoBox.checked = false; closeApproval();
    speed = 1;
    document.querySelectorAll("#speedSeg button").forEach((x) => x.classList.toggle("on", x.dataset.s === "1"));
    feed(now, "📌", `전날 예약 처리 중 · 앞선 예약 ${nBefore}건 배차 완료 → 다음은 김순자 할머니 예약 (수동 승인)`, "");
    setPlaying(true);
    refreshSlow();
  };
  document.addEventListener("keydown", (e) => {
    if (e.target.tagName === "TEXTAREA") return;
    if (e.code === "Space") { e.preventDefault(); setPlaying(!playing); }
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
    ["차량별 처리 건수 · 합승률", "오늘 기록 (dispatch_log)",
      "SELECT vehicle_id AS 차량,\n       COUNT(*) AS 하차건수,\n       ROUND(AVG(shared) * 100, 1) AS 합승률,\n       ROUND(AVG(drop_min - pick_min), 1) AS 평균승차분\nFROM dispatch_log\nWHERE event = 'dropped'\nGROUP BY vehicle_id;"],
    ["마을별 외출과 DRT 이용", "calls JOIN dispatch_log",
      "SELECT c.village AS 마을,\n       COUNT(DISTINCT c.call_id) AS 외출,\n       SUM(d.event = 'dropped') AS DRT하차,\n       SUM(d.event IN ('rejected', 'bus')) AS 거절\nFROM calls c\nLEFT JOIN dispatch_log d ON d.call_id = c.call_id\nGROUP BY c.village\nORDER BY 외출 DESC;"],
    ["김순자 할머니 하루 기록", "한 사람 추적",
      "SELECT hm(t_min) AS 시각, leg, event, vehicle_id, route_label,\n       hm(pick_min) AS 탑승, hm(drop_min) AS 하차\nFROM dispatch_log\nWHERE call_id = 'KIM'\nORDER BY log_id;"],
    ["거절 · 버스 안내된 호출", "DRT로 못 받은 것",
      "SELECT hm(d.t_min) AS 시각, c.name, c.village, d.leg, d.event,\n       c.dest AS 목적지, hm(c.appt_min) AS 볼일시작\nFROM dispatch_log d\nJOIN calls c USING (call_id)\nWHERE d.event IN ('rejected', 'bus')\nORDER BY d.t_min;"],
    ["시간대별 완료 · 거절", "KPI 그래프와 같은 쿼리", KPI_SQL.hourly],
    ["배차 점수 분포", "승인된 배차안",
      "SELECT rank AS 순위, COUNT(*) AS 건수,\n       ROUND(AVG(score), 1) AS 평균점수,\n       ROUND(AVG(pax_delta), 1) AS 승객증가,\n       ROUND(AVG(veh_delta), 1) AS 차량증가\nFROM dispatch_log\nWHERE event = 'approved'\nGROUP BY rank;"],
    ["알람 기록", "응급 · 고장",
      "SELECT alarm_id, hm(t_min) AS 시각, type, vehicle_id, stop_id, detail,\n       CASE resolved WHEN 1 THEN '해결' ELSE '진행 중' END AS 상태\nFROM alarms\nORDER BY t_min;"],
    ["고령 인구 많은 정류장 TOP 10", "stops (1단계 결과)",
      "SELECT stop_id, name, village,\n       ROUND(elderly, 1) AS 고령인구,\n       ROUND(avg_walk_m) AS 평균도보m\nFROM stops\nWHERE kind = 'stop'\nORDER BY elderly DESC\nLIMIT 10;"],
    ["기계 → 시내 버스 시간표", "bus_trips",
      "SELECT line AS 노선, hm(dep_min) AS 기계출발, hm(arr_min) AS 시내도착\nFROM bus_trips\nWHERE dir = 'out' AND hub = 'GG'\nORDER BY dep_min;"],
    ["석계에서 가는 데 걸리는 시간", "travel_time",
      "SELECT s.name AS 출발, t.to_id AS 도착,\n       ROUND(t.minutes, 1) AS 분, ROUND(t.km, 1) AS km\nFROM travel_time t\nJOIN stops s ON s.stop_id = t.from_id\nWHERE s.village = '석계리' AND t.to_id IN ('IA', 'GG');"],
  ];
  $("#presetList").innerHTML = PRESETS.map(([t, s], i) => `<button class="preset" data-i="${i}">${esc(t)}<small>${esc(s)}</small></button>`).join("");
  $("#presetList").onclick = (e) => {
    const b = e.target.closest(".preset"); if (!b) return;
    $("#sqlInput").value = PRESETS[+b.dataset.i][2]; runSql();
  };
  $("#sqlInput").value = PRESETS[0][2];
  function runSql() {
    const sql = $("#sqlInput").value, t0 = performance.now();
    try {
      const res = db.exec(sql);
      const ms = (performance.now() - t0).toFixed(1);
      if (!res.length) {
        $("#sqlResult").innerHTML = `<div class="sql-empty">실행 완료 · 돌려줄 행 없음 (변경된 행 ${db.getRowsModified()})</div>`;
        $("#sqlInfo").textContent = `${ms}ms`;
        return;
      }
      const { columns, values } = res[res.length - 1];
      const show = values.slice(0, 500);
      $("#sqlResult").innerHTML = `<table class="res"><thead><tr>${columns.map((c) => `<th>${esc(c)}</th>`).join("")}</tr></thead><tbody>` +
        show.map((r) => `<tr>${r.map((v) => `<td>${v === null ? '<span class="muted">NULL</span>' : esc(typeof v === "number" && !Number.isInteger(v) ? Math.round(v * 100) / 100 : v)}</td>`).join("")}</tr>`).join("") +
        `</tbody></table>`;
      $("#sqlInfo").textContent = `${values.length}행 · ${ms}ms` + (values.length > 500 ? " (500행까지 표시)" : "");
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
    a.download = `drt_session_${hm(now).replace(":", "")}.db`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  };

  // ---------------------------------------------------------------- 데이터 구조
  const TDESC = {
    stops: ["가상 정류장 50개 + 환승 거점 2곳", "1단계 p-median 결과"],
    travel_time: ["지점 간 차량 이동시간·거리·도로 경로", "2단계 결과 · 52×51 쌍"],
    bus_trips: ["거점 ↔ 시내 버스 편 (770, 700)", "700번은 실제 시간표"],
    vehicles: ["DRT 차량", "중형 승합 자율주행 개조"],
    calls: ["하루 외출 목록 (사람 1명 = 가는 길 + 오는 길)", "base 수요 1일차 + 김순자"],
    dispatch_log: ["배차·승인·탑승·하차 기록", "관제 탭에서 시간이 흐르며 INSERT"],
    alarms: ["응급 · 고장 알람", "관제 탭 차량 버튼으로 발생"],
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
      return `<div class="tcard"><h3>${t}<span>${n.toLocaleString()}행</span></h3><p>${esc(d1)} · ${esc(d2)}</p><table>` +
        cols.map((c) => `<tr><td>${c.pk ? "🔑 " : ""}${c.name}</td><td>${c.type}</td><td class="rel">${(REL[t] || {})[c.name] || ""}</td></tr>`).join("") +
        `</table></div>`;
    }).join("");
  }

  // ---------------------------------------------------------------- 시작
  reset();
  $("#loading").remove();
  fit();
  requestAnimationFrame(frame);
  window.__drt = { sim: () => sim, db, net, now: () => now, advance: (m) => advanceClock(m), setAuto: (b) => (autoBox.checked = b), pending: () => pending };
})();
