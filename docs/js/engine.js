/* 배차 엔진 — optim/dispatch.py 를 JavaScript로 옮긴 것 (같은 규칙, 같은 결과)
 *
 * 호출 1건 → 이동 방법 후보(입암→770 / 기계→700·770) × 모든 차 × 경로의 모든 자리에 끼워 보고
 * 조건(우회 ≤ 15분, 희망 시각, 정원)을 지키는 안 중
 *   점수 = 승객 총 이동시간 증가 + λ × 차량 운행시간 증가
 * 가 가장 작은 안을 고른다. 시간은 '자정부터 몇 분'.
 *
 * 브라우저: window.DRT / node: module.exports
 */
(function (root) {
  "use strict";
  const INF = 1e9;

  const P = {
    CAP: 5, BOARD: 1, TRANSFER: 5, MAX_DETOUR: 15, MAX_HUB_WAIT: 30,
    BUS_CHOICES: 2, LAMBDA: 1, PICK_EARLY: 0,
    RETRY_BACK: [30, 60, 90], DAY_START: 360, REPOSITION: true, DEPOT: "IA",
  };

  const hm = (m) => {
    m = Math.round(m);
    return String(Math.floor(m / 60)).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0");
  };

  // ------------------------------------------------------------ 네트워크
  class Network {
    /** T[a][b] 분, K[a][b] km, pts {id:{name,kind,village,lon,lat}}, bus [{trip,line,dir,hub,dep,arr}] */
    constructor({ T, K, pts, bus }) {
      this.T = T; this.K = K; this.pts = pts; this.bus = bus;
    }
    tt(a, b) { return a === b ? 0 : this.T[a][b]; }
    km(a, b) { return a === b ? 0 : this.K[a][b]; }
    name(id) { return id === "CITY" ? "포항 시내" : (this.pts[id] ? this.pts[id].name : id); }
    short(id) { return this.name(id).split(" ")[0]; }
    outBuses(hub, arriveBy, n) {
      return this.bus.filter((b) => b.dir === "out" && b.hub === hub && b.arr <= arriveBy)
        .sort((x, y) => y.dep - x.dep).slice(0, n);
    }
    inBus(hub, ready) {
      const c = this.bus.filter((b) => b.dir === "in" && b.hub === hub && b.dep >= ready)
        .sort((x, y) => x.arr - y.arr);
      return c.length ? c[0] : null;
    }
  }

  // req: {rid, tCall, kind:'go'|'back'|'emg'|'rescue', home, dest, time, name, callId}
  // leg: {req, frm, to, E, L, Ldrop, direct, hub, bus}
  function legLabel(net, leg) {
    const r = leg.req;
    if (r.kind === "emg") return `응급 → ${net.short(leg.to)}`;
    if (r.kind === "rescue") return `고장 구조 → ${net.short(leg.to)}`;
    if (!leg.bus) return r.kind === "go" ? `DRT 직행 → ${net.short(leg.to)}` : `${net.short(leg.frm)} → DRT`;
    const line = leg.bus.line + "번";
    if (r.kind === "go") return `${net.short(leg.hub)} → ${line} ${hm(leg.bus.dep)}`;
    return `${line} → ${net.short(leg.hub)} ${hm(leg.bus.arr)}`;
  }

  function makeLegs(net, r, now, nBus = P.BUS_CHOICES) {
    const legs = [];
    if (r.kind === "go") {
      if (r.dest === "CITY") {
        for (const hub of ["IA", "GG"]) {
          for (const b of net.outBuses(hub, r.time, nBus)) {
            const d = net.tt(r.home, hub), Ld = b.dep - P.TRANSFER;
            legs.push({ req: r, frm: r.home, to: hub, E: Math.max(now, Ld - d - P.MAX_DETOUR - P.PICK_EARLY),
              L: Ld - d, Ldrop: Ld, direct: d, hub, bus: b });
          }
        }
      } else {
        const d = net.tt(r.home, r.dest);
        legs.push({ req: r, frm: r.home, to: r.dest, E: Math.max(now, r.time - d - P.MAX_DETOUR - P.PICK_EARLY),
          L: r.time - d, Ldrop: r.time, direct: d, hub: r.dest, bus: null });
      }
    } else if (r.kind === "back") {
      if (r.dest === "CITY") {
        for (const hub of ["IA", "GG"]) {
          const b = net.inBus(hub, r.time);
          if (b) {
            const d = net.tt(hub, r.home);
            legs.push({ req: r, frm: hub, to: r.home, E: b.arr, L: b.arr + P.MAX_HUB_WAIT, Ldrop: INF, direct: d, hub, bus: b });
          }
        }
      } else {
        const d = net.tt(r.dest, r.home);
        legs.push({ req: r, frm: r.dest, to: r.home, E: r.time, L: r.time + P.MAX_HUB_WAIT, Ldrop: INF, direct: d, hub: r.dest, bus: null });
      }
    }
    return legs.filter((l) => l.L >= now);
  }

  const stopPoint = (s) => (s.kind === "P" ? s.leg.frm : s.leg.to);
  const stopE = (s) => (s.kind === "P" ? s.leg.E : -INF);
  const stopL = (s) => (s.kind === "P" ? s.leg.L : s.leg.Ldrop);

  function paxCost(leg, tPick, tDrop) {
    const r = leg.req;
    if (r.kind === "go") return r.time - tPick;
    return tDrop - r.time;
  }

  class Vehicle {
    constructor(vid, loc, t) {
      this.vid = vid; this.loc = loc; this.t = t;
      this.route = []; this.times = [];
      this.onboard = new Map();     // rid -> {t, leg}
      this.locked = 0;
      this.log = [];
      this.km = 0; this.busy = 0; this.occKm = 0;
      this.active = true;           // 고장 나면 false
      this.repos = null;            // 빈 차 입암 복귀 애니메이션 {from,to,t0,t1}
      this.shared = new Set();      // 다른 승객과 같이 탄 rid
    }
  }

  /** 경로 → {times, cost} 또는 null. 먼저 ASAP, 시내행(go)은 ALAP로 뒤로 민다. relaxed면 시간·우회 조건 무시. */
  function schedule(net, v, route, relaxed = false) {
    let t = v.t, loc = v.loc, load = v.onboard.size;
    const B = [];
    for (const s of route) {
      t += net.tt(loc, stopPoint(s));
      const b = Math.max(t, stopE(s));
      if (!relaxed && b > stopL(s) + 1e-6) return null;
      load += s.kind === "P" ? 1 : -1;
      if (!relaxed && load > P.CAP) return null;
      B.push(b);
      t = b + P.BOARD; loc = stopPoint(s);
    }
    if (relaxed) return { times: B, cost: 0 };
    const n = route.length;
    const Lp = route.map((s, i) => (s.leg.req.kind === "go" ? stopL(s) : B[i]));
    const LB = B.slice();
    for (let i = n - 1; i >= 0; i--) {
      const nxt = i === n - 1 ? INF : LB[i + 1] - P.BOARD - net.tt(stopPoint(route[i]), stopPoint(route[i + 1]));
      LB[i] = Math.max(B[i], Math.min(Lp[i], nxt));
    }
    if (v.locked) {
      for (let i = 0; i < Math.min(v.locked, n); i++) LB[i] = B[i];
      for (let i = v.locked; i < n; i++) LB[i] = Math.max(LB[i], LB[i - 1] + P.BOARD + net.tt(stopPoint(route[i - 1]), stopPoint(route[i])));
    }
    for (const cand of [LB, B]) {
      const cost = check(v, route, cand);
      if (cost !== null) return { times: cand, cost };
    }
    return null;
  }

  function check(v, route, times) {
    const pick = new Map();
    for (const [rid, o] of v.onboard) pick.set(rid, o.t);
    let cost = 0;
    for (let i = 0; i < route.length; i++) {
      const s = route[i], t = times[i], rid = s.leg.req.rid;
      if (s.kind === "P") pick.set(rid, t);
      else {
        if (t > s.leg.Ldrop + 1e-6) return null;
        if (t - pick.get(rid) > s.leg.direct + P.MAX_DETOUR + 1e-6) return null;
        cost += paxCost(s.leg, pick.get(rid), t);
      }
    }
    return cost;
  }

  function routeDrive(net, v, route) {
    let t = 0, loc = v.loc;
    for (const s of route) { t += net.tt(loc, stopPoint(s)) + P.BOARD; loc = stopPoint(s); }
    return t;
  }

  function routeCost(net, v) {
    if (!v.route.length) return 0;
    const r = schedule(net, v, v.route);
    return r ? r.cost : INF;
  }

  /** 배차안 목록 (좋은 순). legs를 주면 그 이동 방법만 평가. */
  function propose(net, req, vehicles, now, nBus = P.BUS_CHOICES, legs = null) {
    const plans = [];
    const cand = legs || makeLegs(net, req, now, nBus);
    for (const v of vehicles) {
      if (!v.active) continue;
      const base = routeCost(net, v), baseDrive = routeDrive(net, v, v.route), n = v.route.length;
      for (const leg of cand) {
        const Ps = { leg, kind: "P" }, Ds = { leg, kind: "D" };
        for (let i = v.locked; i <= n; i++) {
          for (let j = i; j <= n; j++) {
            const route = v.route.slice(0, i).concat([Ps], v.route.slice(i, j), [Ds], v.route.slice(j));
            const res = schedule(net, v, route);
            if (!res) continue;
            const tp = res.times[i], td = res.times[j + 1];
            const own = paxCost(leg, tp, td);
            const veh = routeDrive(net, v, route) - baseDrive;
            const delta = res.cost - base;
            plans.push({ req, vehicle: v, leg, route, times: res.times, delta, own, pick: tp, drop: td,
              veh, score: delta + P.LAMBDA * veh, others: delta - own });
          }
        }
      }
    }
    plans.sort((a, b) => a.score - b.score || a.drop - b.drop);
    return plans;
  }

  function bestPerOption(plans) {
    const seen = new Set(), out = [];
    for (const p of plans) {
      const k = `${p.vehicle.vid}|${p.leg.hub}|${p.leg.bus ? p.leg.bus.trip : ""}`;
      if (!seen.has(k)) { seen.add(k); out.push(p); }
    }
    return out;
  }

  function commit(plan) {
    const v = plan.vehicle;
    v.route = plan.route; v.times = plan.times; v.repos = null;
  }

  /** now까지 차를 움직인다. onStop(v, stop, t, info) 콜백으로 탑승·하차를 알린다. */
  function advance(net, v, now, onStop) {
    while (v.route.length && v.times[0] <= now) {
      const s = v.route.shift(), t = v.times.shift();
      const pt = stopPoint(s);
      const d = net.km(v.loc, pt);
      v.km += d; v.occKm += d * v.onboard.size; v.busy += net.tt(v.loc, pt) + P.BOARD;
      const rid = s.leg.req.rid;
      if (s.kind === "P") {
        if (v.onboard.size) { v.shared.add(rid); for (const k of v.onboard.keys()) v.shared.add(k); }
        v.onboard.set(rid, { t, leg: s.leg });
        if (onStop) onStop(v, s, t, { onboard: v.onboard.size });
      } else {
        const o = v.onboard.get(rid);
        v.onboard.delete(rid);
        const rec = { rid, vid: v.vid, leg: s.leg, pick: o ? o.t : t, drop: t,
          cost: paxCost(s.leg, o ? o.t : t, t), shared: v.shared.has(rid) };
        v.log.push(rec);
        if (onStop) onStop(v, s, t, Object.assign({ onboard: v.onboard.size }, rec));
      }
      v.loc = pt; v.t = t + P.BOARD;
      v.locked = Math.max(0, v.locked - 1);
    }
    if (v.route.length) {
      const depart = v.times[0] - net.tt(v.loc, stopPoint(v.route[0]));
      v.locked = now >= depart ? 1 : 0;
      if (!v.locked) v.t = Math.max(v.t, Math.min(now, depart));
    } else {
      v.t = Math.max(v.t, now); v.locked = 0;
    }
  }

  /** 빈 차는 입암으로 (simulate.py REPOSITION) */
  function reposition(net, v, now) {
    if (P.REPOSITION && v.active && !v.route.length && v.loc !== P.DEPOT && v.t <= now) {
      v.km += net.km(v.loc, P.DEPOT); v.busy += net.tt(v.loc, P.DEPOT);
      v.repos = { from: v.loc, to: P.DEPOT, t0: now, t1: now + net.tt(v.loc, P.DEPOT) };
      v.t = now + net.tt(v.loc, P.DEPOT); v.loc = P.DEPOT;
    }
  }

  /** 지금 차가 지도 위 어디쯤인가: {from, to, frac} (경로 좌표 보간용) */
  function whereIs(net, v, now) {
    if (v.repos && now < v.repos.t1) {
      const f = (now - v.repos.t0) / Math.max(v.repos.t1 - v.repos.t0, 1e-9);
      return { from: v.repos.from, to: v.repos.to, frac: Math.min(1, Math.max(0, f)) };
    }
    if (v.route.length) {
      const nxt = stopPoint(v.route[0]);
      const d = net.tt(v.loc, nxt);
      const depart = v.times[0] - d;
      if (nxt !== v.loc && now > depart && d > 0) {
        return { from: v.loc, to: nxt, frac: Math.min(1, (now - depart) / d) };
      }
    }
    return { from: v.loc, to: v.loc, frac: 0 };
  }

  // ------------------------------------------------------------ 하루 진행 (simulate.py drt_day)
  class Sim {
    /** calls: DB calls 표 행 배열. hooks: {onStop, onEvent} */
    constructor(net, calls, nVeh, hooks = {}) {
      this.net = net; this.hooks = hooks;
      this.calls = new Map(calls.map((c) => [c.call_id, c]));
      this.fleet = [];
      for (let k = 1; k <= nVeh; k++) this.fleet.push(new Vehicle(`DRT-${k}`, P.DEPOT, P.DAY_START));
      this.q = []; this.seq = 0; this.now = P.DAY_START;
      this.res = new Map(calls.map((c) => [c.call_id, {}]));
      for (const c of calls) {
        if (c.want_go) this.push(c.call_min, "go", c.call_id, 0);
        else if (c.bus_ok_go && c.want_back) this.push(c.ready_min, "back", c.call_id, 0);
      }
    }
    push(t, kind, callId, tries, extra) {
      const e = { t, seq: this.seq++, kind, callId, tries, extra };
      let lo = 0, hi = this.q.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1, m = this.q[mid];
        if (m.t < t || (m.t === t && m.seq < e.seq)) lo = mid + 1; else hi = mid;
      }
      this.q.splice(lo, 0, e);
    }
    peek() { return this.q[0]; }
    step(now) {
      for (const v of this.fleet) {
        if (!v.active) continue;
        advance(this.net, v, now, this.hooks.onStop);
        reposition(this.net, v, now);
      }
      this.now = Math.max(this.now, now);
    }
    /** 이벤트 하나를 꺼내 배차안을 계산 → {event, request, plans} (아직 확정 안 함) */
    prepare() {
      const e = this.q.shift();
      this.step(e.t);
      const c = this.calls.get(e.callId), net = this.net;
      if (e.kind === "go") {
        const req = { rid: c.call_id + "g", tCall: e.t, kind: "go", home: c.home_stop, dest: c.dest, time: c.appt_min,
          name: c.name, callId: c.call_id };
        let plans = propose(net, req, this.fleet, e.t);
        if (!plans.length) plans = propose(net, req, this.fleet, e.t, 4);
        return { event: e, req, plans, call: c };
      }
      const ready = c.ready_min + (e.tries ? P.RETRY_BACK[e.tries - 1] : 0);
      const req = { rid: c.call_id + "b", tCall: e.t, kind: "back", home: c.home_stop, dest: c.dest, time: ready,
        name: c.name, callId: c.call_id };
      return { event: e, req, plans: propose(net, req, this.fleet, e.t), call: c };
    }
    /** 관제 결정 적용. plan = 고른 배차안(없으면 거절). */
    decide(job, plan) {
      const { event: e, req, call: c } = job, r0 = this.res.get(c.call_id);
      if (e.kind === "go") {
        if (plan) { commit(plan); Object.assign(r0, { drt_go: true, vid: plan.vehicle.vid, go_leg: legLabel(this.net, plan.leg) }); }
        else r0.drt_go_rejected = true;
        if ((plan || c.bus_ok_go) && c.want_back) this.push(c.ready_min, "back", c.call_id, 0);
      } else {
        if (plan) { commit(plan); Object.assign(r0, { drt_back: true, back_leg: legLabel(this.net, plan.leg) }); }
        else if (e.tries < P.RETRY_BACK.length && !c.bus_ok_back) {
          this.push(c.ready_min + P.RETRY_BACK[e.tries], "back", c.call_id, e.tries + 1);
          return "retry";
        } else r0.drt_back_rejected = true;
      }
      return plan ? "assigned" : "rejected";
    }
    /** 자동 승인으로 t까지 진행 */
    runUntil(t, decideFn) {
      while (this.q.length && this.q[0].t <= t) {
        const job = this.prepare();
        const plan = decideFn ? decideFn(job) : (job.plans[0] || null);
        const out = this.decide(job, plan);
        if (this.hooks.onEvent) this.hooks.onEvent(job, plan, out);
      }
      this.step(t);
    }
    collect() {
      for (const v of this.fleet) for (const e of v.log) {
        const oid = e.rid.slice(0, -1), way = e.rid.slice(-1), r = this.res.get(oid);
        if (!r) continue;
        if (way === "g") Object.assign(r, { pick: e.pick, go_drop: e.drop, go_arr: e.leg.bus ? e.leg.bus.arr : e.drop,
          go_hub_wait: e.leg.bus ? e.leg.bus.dep - e.drop : 0 });
        else if (way === "b") Object.assign(r, { back_pick: e.pick, drop: e.drop, back_dep: e.leg.bus ? e.leg.bus.dep : e.pick });
      }
      return this.res;
    }
  }

  const api = { P, INF, hm, Network, Vehicle, makeLegs, schedule, propose, bestPerOption, commit, advance,
    reposition, whereIs, routeDrive, legLabel, stopPoint, paxCost, Sim };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.DRT = api;
})(typeof window !== "undefined" ? window : this);
