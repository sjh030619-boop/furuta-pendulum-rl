/* 화면 흐름과 상태.
 *
 * 화면은 하나입니다(엔트리 배치). 왼쪽에 실행 화면·시작하기·보조 창, 오른쪽에 살펴보기·블록·그래프·예시 규칙.
 * 활동 순서(1 살펴보기 → 2 점수 규칙 만들기 → 3 가르치고 시험하기)는 화면을 바꾸지 않고 지금 할 일만 알려 줍니다.
 *
 * 시작 묶음은 조건 → 학습 → 시험 순서로 구성합니다. 같은 규칙으로 이미 배웠으면 정책을 재사용합니다.
 *   · 따라 하기: 고르는 칸 아홉 조합마다 MuJoCo에서 미리 학습해 둔 정책을 불러오고, 그때 기록된 점수 곡선을 보여 줍니다.
 *   · 자유롭게 만들기: 가장 가까운 정책에서 출발해 화면 안에서 CEM으로 고쳐 배웁니다(몇 초~수십 초).
 * 실제 키트에서는 같은 정책이 시뮬레이션에서 진자를 세운 뒤에만 시험할 수 있습니다.
 */
(function (PS) {
  "use strict";

  var C = PS.MODEL;
  var GT = C ? C.gate.conds.length * C.gate.starts.length : 0;
  var $ = function (q) { return document.querySelector(q); };
  var id = function (x) { return document.getElementById(x); };

  var st = {
    mode: "guide", smooth: 1, effort: 1, env: "sim", tab: "intro", step: 1, done1: false,
    policy: null, policyKey: null, simOK: false, learnedSec: null, gate: null, fallback: null,
    busy: false, fileBusy: false, projectLoading: false, policyCheck: null, policyNeedsCheck: false,
    savedResults: false, run: null, trainer: null, anim: null,
    kit: null, kitReady: false, runNo: 0, row: null, rowKey: null, prev: null
  };

  st.classroom = PS.Classroom.empty(); st.learningSource = "정책 준비 전";
  var inquiry = null, lessonSession = null;
  var simDev = new PS.SimDevice(C);
  var classicalRun = null, classicalChecked = null, controlResume = false;
  var controlRequests = new Set(), controlRunIds = new Set();
  function controlPost(message) {
    if (id('controlFrame').contentWindow && id('controlFrame').getAttribute('src') !== 'about:blank')
      id('controlFrame').contentWindow.postMessage(message, '*');
  }
  function controlEvent(event, data, runId) { controlPost({type:'control-kit-event',event:event,data:data,runId:runId || null}); }
  function controlStatus() {
    var dev = st.kit, connected = !!(dev && dev.connected && st.kitReady);
    return {connected:connected, capable:!!(connected && dev.info && dev.info.control1),
      busy:!!(st.busy || st.fileBusy || devConnecting || kitChecking || (dev && dev.running)),
      checked:!!(connected && classicalChecked === dev), name:connected ? dev.name : '',
      port:connected ? dev.port : '', fake:!!(connected && dev.info.fake),
      imu:connected ? dev.imu : {status:'disconnected'}};
  }
  function finishClassical(run, end) {
    if (classicalRun !== run || run.finished) return;
    run.finished = true; classicalRun = null;
    st.busy = false; classicalChecked = null;
    controlEvent('end', end, run.id); refresh();
  }
  function stopClassical() {
    if (!classicalRun) return;
    classicalRun.cancelled = true;
    if (classicalRun.dev.running) classicalRun.dev.stop();
    controlEvent('message', {code:'stopping',args:[classicalRun.phase]}, classicalRun.id);
  }
  id('mControl').addEventListener('click', function () {
    if (st.busy || st.fileBusy || devConnecting || kitChecking) return;
    controlRequests.clear();
    id('controlFrame').src = 'control.html?v=20261128imu1';
    id('controlDialog').showModal();
  });
  async function closeControlLab() {
    if (classicalRun) { stopClassical(); return; }
    if (kitChecking || devConnecting || controlResume) return;
    try { if(lessonSession) await lessonSession.capture('control'); } catch(e) { projectMessage(e.message); return; }
    if(lessonSession)lessonSession.detach('control');
    id('controlDialog').close(); id('controlFrame').src = 'about:blank'; id('mControl').focus();
  }
  window.addEventListener('message', function (e) { if(e.source === id('controlFrame').contentWindow && e.data && e.data.type === 'control-lab-close') closeControlLab(); });
  id('controlDialog').addEventListener('cancel', function (e) { e.preventDefault(); closeControlLab(); });
  window.addEventListener('message', function (e) {
    var request = e.data;
    if (e.source !== id('controlFrame').contentWindow || !request || request.type !== 'control-kit-request') return;
    if (typeof request.id !== 'string' || request.id.length > 100 || controlRequests.has(request.id)) return;
    controlRequests.add(request.id);
    if (controlRequests.size > 200) controlRequests.delete(controlRequests.values().next().value);
    function reply(ok, data, error) { controlPost({type:'control-kit-response',id:request.id,ok:ok,data:data,error:error}); }
    function fail(error) { reply(false, null, String(error && error.message || error)); }
    try {
      if (request.action === 'status') { reply(true, controlStatus()); return; }
      if (request.action === 'stop') {
        var matchesRun = !!(classicalRun && request.payload && request.payload.runId === classicalRun.id);
        if (matchesRun) stopClassical();
        reply(true, {requested:matchesRun}); return;
      }
      if (!id('controlDialog').open || st.busy || st.fileBusy || devConnecting || kitChecking || (st.kit && st.kit.running))
        throw new Error('현재 작업이 끝난 뒤 다시 시도해 주세요');
      if (request.action === 'connect') {
        controlResume = true;
        id('controlDialog').close(); // Keep the iframe alive while the shared port chooser is on screen.
        openDevices(); reply(true, controlStatus()); return;
      }
      var dev = st.kit;
      if (!dev || !st.kitReady || !dev.connected) throw new Error('키트를 먼저 연결해 주세요');
      if (request.action === 'check') {
        kitChecking = true; classicalChecked = null; refresh();
        dev.check().then(function (check) {
          if (st.kit !== dev || !dev.connected) throw new Error('점검 중 키트 연결이 바뀌었습니다');
          if (!check.ok) throw new Error('키트 점검: ' + check.text);
          classicalChecked = dev;
          reply(true, Object.assign({check:check}, controlStatus()));
        }).catch(fail).finally(function () { kitChecking = false; refresh(); });
        return;
      }
      if (request.action !== 'start') throw new Error('지원하지 않는 제어실험실 요청입니다');
      if (!dev.info.control1) throw new Error('이 키트는 PID·LQR·LMPC 실물 실행이 꺼져 있습니다. 시뮬레이션으로 비교하세요 (켜려면 Pi의 키트 수신기를 --classical 로 시작)');
      if (classicalChecked !== dev) throw new Error('현재 연결에서 키트 점검을 먼저 완료해 주세요');
      var payload = request.payload || {}, sent = payload.config, seconds = payload.seconds;
      if (!sent || !sent.parameters || sent.method !== sent.parameters.method ||
          typeof payload.runId !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(payload.runId) || controlRunIds.has(payload.runId))
        throw new Error('실험 설정 또는 실행 번호가 올바르지 않습니다');
      if (!Number.isFinite(seconds) || seconds < 1 || seconds > 20) throw new Error('실물 실험 시간은 1~20초입니다');
      // Rebuild from the app's own model and bounded lesson options, not arbitrary iframe coefficients.
      var config = PS.ControlLab.buildHardwareConfig(C, sent.parameters);
      if (JSON.stringify(config) !== JSON.stringify(sent)) throw new Error('제어기 설정이 현재 모델과 다릅니다. 제어실험실을 다시 열어 주세요');
      var packed = PS.KitDevice.packController(config);
      var run = {id:payload.runId,dev:dev,phase:'upload',cancelled:false,finished:false};
      controlRunIds.add(run.id);
      if (controlRunIds.size > 200) controlRunIds.delete(controlRunIds.values().next().value);
      classicalRun = run; st.busy = true; refresh();
      reply(true, {runId:run.id,crc:packed.crc});
      controlEvent('message', {code:'upload',args:[]}, run.id);
      dev.uploadController(config).then(function (crc) {
        if (classicalRun !== run) return;
        if (run.cancelled) { finishClassical(run, {reason:'cancelled',steps:0,detail:'제어기 전송 후 시작 요청을 취소했습니다'}); return; }
        if (st.kit !== dev || !dev.connected) throw new Error('제어기를 보내는 중 키트 연결이 바뀌었습니다');
        run.phase = 'running';
        dev.runController(seconds, crc, {
          onMsg:function (code,args) { if (classicalRun === run) controlEvent('message',{code:code,args:args},run.id); },
          onState:function (state) { if (classicalRun === run) controlEvent('state',state,run.id); },
          onControl:function (diagnostic) { if (classicalRun === run) controlEvent('control',diagnostic,run.id); },
          onEnd:function (end) { finishClassical(run,end); }
        });
      }).catch(function (error) {
        finishClassical(run,{reason:run.cancelled?'cancelled':'error',steps:0,detail:String(error && error.message || error)});
      });
    } catch (error) { fail(error); }
  });
  var stage = new PS.Stage($('[data-stage="a"]'), { nums: true });
  var blocks = new PS.Blocks(id("boardHost"), id("palette"), id("rail"), {
    onChange: function () { changed(); },
    onPick: function (name, tip) {
      id("helpName").textContent = name;
      id("helpText").textContent = tip || "이 블록의 설명은 아직 없습니다.";
    },
    onGuide: function (type, lv) {
      if (type === "g_smooth") st.smooth = +lv;
      if (type === "g_effort") st.effort = +lv;
    }
  });

  /* ── 그래프: 이번 시도와 지난번 시도를 겹쳐 봅니다 ── */
  var CUR = "#3b6de4", PREV = "#8a8880";
  var charts = {
    learn: new PS.Chart(id("chLearn"), { xlabel: "세대", digits: 2 }),
    height: new PS.Chart(id("chHeight"), { xlabel: "초", ymin: 0, ymax: 100, digits: 0 }),
    force: new PS.Chart(id("chForce"), { xlabel: "초", ymin: 0, ymax: 100, digits: 0 }),
    arm: new PS.Chart(id("chArm"), { xlabel: "초", ymin: 0, digits: 1 })
  };
  function newRun() { return { label: "", curve: [], t: [], height: [], force: [], arm: [], error: [], velocity: [], action: [], secs: 10 }; }
  st.runData = newRun();
  st.rows = [];
  st.curRow = null;
  st.pin = null;
  /* 비교 대상: 기록 표에서 눌러 고른 시도, 없으면 이번 시도 바로 앞의 시도 */
  function compareRow() {
    if (st.pin && st.pin !== st.curRow) return st.pin;
    for (var i = 0; i < st.rows.length; i++) if (st.rows[i] !== st.curRow) return st.rows[i];
    return null;
  }
  function drawCharts(which) {
    var c = st.runData, cr = compareRow(), p = cr ? cr.data : null;
    function ser(xc, yc, xp, yp) {
      var out = [];
      if (p && yp.length) out.push({ name: "비교", color: PREV, dash: "5 4", x: xp, y: yp });
      out.push({ name: "이번", color: CUR, x: xc, y: yc });
      return out;
    }
    function idx(a) { return a.map(function (_v, i) { return i + 1; }); }
    var comparableCurve=cr && cr.snapshot && st.curRow && st.curRow.snapshot && cr.snapshot.rewardKey===st.curRow.snapshot.rewardKey && cr.snapshot.learningSource===st.curRow.snapshot.learningSource;
    if (!which || which === "learn") charts.learn.set(ser(idx(c.curve), c.curve, p && comparableCurve ? idx(p.curve) : [], p && comparableCurve ? p.curve : []));
    if (!which || which === "test") {
      var xm = Math.max(c.secs, p && p.t.length ? p.secs : 0);
      charts.height.set(ser(c.t, c.height, p ? p.t : [], p ? p.height : []), xm);
      charts.force.set(ser(c.t, c.force, p ? p.t : [], p ? p.force : []), xm);
      charts.arm.set(ser(c.t, c.arm, p ? p.t : [], p ? p.arm : []), xm);
    }
    id("gPrev").hidden = !p;
    id("gNote").textContent = cr ? "비교: " + cr.no + "회 · " + cr.label + " (왼쪽 기록 표에서 바꿀 수 있습니다)"
      : "한 번 더 시도하면 앞의 시도와 겹쳐 보입니다";
    if(cr&&!comparableCurve)id("gNote").textContent+=" · 학습 곡선은 보상·준비 방식이 같을 때만 겹칩니다.";
  }
  window.addEventListener("resize", function () { drawCharts(); });

  var HINT = {
    0: function () { return "개념을 익히고 길찾기·탐험·미래 보상을 직접 체험합니다"; },
    1: function () { return "미리 배운 에이전트를 실행해 보고, 학습지 2쪽에 본 것을 적습니다"; },
    2: function () {
      return st.mode === "guide"
        ? "블록 안의 고르는 칸(▼)을 바꿔 규칙을 정하고, 학습지 3쪽에 예상을 적습니다"
        : "블록을 끌어다 점수 규칙을 만들고, 학습지 3쪽에 예상을 적습니다";
    },
    3: function () { return "시작하기를 누르면 배우고 나서 시험합니다. 결과를 학습지 3쪽에 옮겨 적습니다"; }
  };

  /* ── 규칙 ── */
  function rule() {
    return st.mode === "guide" ? PS.reward.basic(st.smooth, st.effort) : blocks.rule();
  }
  function runOpts() {
    if (st.mode === "guide") return { gens: 24, pop: 20, sigma: 0.06, learn: true, test: 10 };
    return blocks.runOpts();
  }
  function keyOf(r, o) {
    return st.mode === "guide" ? r.key : r.key + "|" + o.gens + "|" + o.pop + "|" + o.sigma;
  }
  function say(text) { id("runMsg").textContent = text || ""; }

  /* ── 결과 판정: 학습지 3쪽의 보기와 같은 말로 ── */
  function Judge() {
    this.up = null; this.fell = null; this.held = 0; this.wob = 0; this.peak = 0;
    this.fsum = 0; this.fn = 0; this.th0 = null; this.th1 = 0;
    this.hold = 0; this.psum = 0; this.pn = 0; this.tEnd = 0;
  }
  Judge.prototype.tick = function (s, phi, dt) {
    var deg = Math.abs(phi) * 180 / Math.PI, t = s.t;
    if (s.flags & 2) this.stopped = true;
    if (this.th0 === null) this.th0 = s.th;
    this.th1 = s.th;
    this.peak = Math.max(this.peak, 180 - deg);
    /* 공통 지표: 직립 유지 시간(|기울기| < 10°, 진자 속도 < 2 rad/s 인 시간의 합), 모터 출력 크기(실행 전체의 |지령| 평균) */
    if (deg < 10 && Math.abs(s.ald) < 2) this.hold += dt;
    this.psum += Math.abs(s.u); this.pn++; this.tEnd = t;
    if (deg < 17 && Math.abs(s.ald) < 3) {
      this.held += dt;
      if (this.up === null && this.held > 0.4) this.up = t - 0.4;
    } else this.held = 0;
    if (this.up !== null && this.fell === null) {
      if (deg > 45) this.fell = t;
      else if (t > this.up + 1) {
        this.wob = Math.max(this.wob, deg);
        this.fsum += Math.abs(s.u);
        this.fn++;
      }
    }
  };
  /* 키트가 알려 준 끝난 까닭 (규약 v2 의 R END) */
  var KITEND = {
    stop: ["정지했습니다", "정지"],
    pend_speed: ["안전 정지 (너무 빨리 돌았습니다)", "안전 정지"],
    arm_speed: ["안전 정지 (너무 빨리 돌았습니다)", "안전 정지"],
    spin: ["안전 정지 (진자가 계속 돌았습니다)", "안전 정지(회전)"],
    base: ["안전 정지 (받침이 움직였습니다)", "안전 정지(받침)"],
    broken: ["안전 정지 (모터는 도는데 진자 엔코더가 안 바뀝니다. 진자가 부러졌거나 엔코더 선이 빠졌는지 보세요)", "안전 정지(진자 파손)"],
    not_still: ["시작 못 함 (진자가 아래로 멈추지 않았습니다)", "시작 못 함"],
    check: ["시작 못 함 (키트 점검에서 걸렸습니다)", "시작 못 함"],
    hot: ["시작 못 함 (모터가 뜨겁습니다. 식힌 뒤 다시 하세요)", "모터 과열"],
    link: ["연결이 끊겨 실물 상태를 확인할 수 없습니다", "연결 끊김"],
    watchdog: ["모터가 응답하지 않아 멈췄습니다", "모터 응답 없음"],
    motor: ["모터가 응답하지 않아 시작하지 못했습니다", "모터 응답 없음"],
    nopolicy: ["키트에 정책이 없습니다", "키트 오류"],
    tilt: ["시작 못 함 (받침이 너무 기울었습니다. 수평을 맞춘 뒤 다시 하세요)", "받침 기울어짐"],
    level: ["시작 못 함 (진자 영점이 맞지 않습니다. 키트 맞추기를 다시 하세요)", "영점 다름"],
    error: ["키트 오류로 멈췄습니다", "키트 오류"]
  };
  var KITMSG = {
    upload: "정책을 키트로 보내는 중…",
    check: "키트 점검 중…",
    still: "진자가 멈추기를 기다리는 중…",
    brake: "브레이크 푸는 중…",
    level: "받침 수평 재는 중…",
    start: ""
  };

  /* 실행 전 안내 한 줄. 수평 측정은 "level 1/3 …" 다음 "level ok tilt=… dir=…" 로 옵니다. */
  function kitMsgText(code, args) {
    if (code === "still" && args[0]) return KITMSG.still + " " + args[0] + "초";
    if (code === "level" && args[0] === "ok") {
      var t = +((args[1] || "").split("=")[1] || 0);
      return "받침 기울기 " + t.toFixed(1) + "° → 이번 실행의 진자 영점을 고쳤습니다";
    }
    if (code === "level" && (args[0] || "").indexOf("/") >= 0) return "받침 수평 재는 중 (" + args[0] + ")…";
    return KITMSG[code] || "";
  }

  Judge.prototype.outcome = function () {
    if (this.end && this.end.reason !== "done") {
      var k = KITEND[this.end.reason] || KITEND.error;
      return { long: k[0], short: k[1], ok: false };
    }
    if (this.stopped) return { long: "안전 정지 (너무 빨리 돌았습니다)", short: "안전 정지", ok: false };
    if (this.up === null) return { long: "못 세움", short: "못 세움", ok: false };
    var t = this.up.toFixed(1) + "초";
    if (this.fell !== null) return { long: t + " 만에 세움 → 쓰러짐", short: t + " · 쓰러짐", ok: false };
    var shake = this.wob > 3;
    return {
      long: t + " 만에 세움 · 끝까지 버팀" + (shake ? " (덜덜 떨림)" : ""),
      short: t + " · 버팀" + (shake ? "(떨림)" : ""), ok: true
    };
  };
  Judge.prototype.metrics = function () {
    return {
      up: this.up,
      force: this.fn ? this.fsum / this.fn * 100 : null,
      arm: this.th0 === null ? null : Math.abs(this.th1 - this.th0) / (2 * Math.PI),
      hold: this.pn ? this.hold : null,
      power: this.pn ? this.psum / this.pn * 100 : null,
      secs: this.pn ? this.tEnd : null
    };
  };

  /* ── 가치: 그 순간부터 앞으로 받을 보상을 가까운 것일수록 크게 쳐서 더한 값.
   *    시뮬레이션에서 같은 정책을 미리 한 번 돌려 구합니다. ── */
  function valueTrace(mlp, r, secs) {
    var sim = new PS.Furuta(C), obs = new Float64Array(PS.OBS_N);
    var n = Math.round(secs / sim.ctrlDt), R = new Float64Array(n), G = new Float64Array(n), g = 0.99;
    sim.reset(0, 0, 0, 0);
    for (var i = 0; i < n; i++) {
      sim.obs(obs);
      var u = mlp.forward(obs);
      sim.step(u);
      R[i] = r.fn(sim.phi(), sim.ald, sim.thd, u, sim.th);
      if (r.lastError || !Number.isFinite(R[i])) throw blockCalculationError(r.lastError);
    }
    G[n - 1] = R[n - 1] / (1 - g);
    if (!Number.isFinite(G[n - 1])) throw blockCalculationError();
    for (i = n - 2; i >= 0; i--) { G[i] = R[i] + g * G[i + 1]; if (!Number.isFinite(G[i])) throw blockCalculationError(); }
    var lo = Infinity, hi = -Infinity;
    for (i = 0; i < n; i++) { lo = Math.min(lo, G[i]); hi = Math.max(hi, G[i]); }
    var span = hi - lo || 1;
    if (!Number.isFinite(span)) throw blockCalculationError();
    for (i = 0; i < n; i++) G[i] = (G[i] - lo) / span;
    return G;
  }

  /* ── 한 번 시험하기 ── */
  function runTest(dev, label, r, mlp, secs, opts) {
    opts = opts || {};
    var judge = new Judge(), vals = valueTrace(mlp, r, secs);
    var rec = opts.record ? st.runData : null;
    stage.label(label);
    stage.busy(true);
    stage.clearResult();
    var dt = dev.ctrlDt, lastT = 0, n = 0, failed = false, episode = null, latestReward = 0;
    if (dev.kind === "kit") stage.show({ t: 0, th: 0, al: 0, thd: 0, ald: 0, u: 0, flags: 0 }, { reward: 0, value: 0, peak: 0, tend: secs });
    episode = PS.runEpisode(dev, function (o) { return mlp.forward(o); }, {
      seconds: secs,
      policy: mlp,
      onMsg: function (code, args) {
        stage.note(kitMsgText(code, args));
        if (code === "start") say("키트 실행 중");
      },
      onSample: function (s) {
        if (failed) return false;
        var phi = PS.wrap(s.al - Math.PI);
        judge.tick(s, phi, s.t - lastT);
        lastT = s.t;
        var rv = r.fn(phi, s.ald, s.thd, s.u, s.th);
        if (r.lastError || !Number.isFinite(rv)) {
          failed = true; var error = blockCalculationError(r.lastError);
          setTimeout(function () { if (st.run !== episode) return; st.run = null; episode.cancel(); blockFailure(error); }, 0);
          return false;
        }
        latestReward = rv;
        if (rec) {
          rec.t.push(s.t); rec.error.push(phi*180/Math.PI); rec.velocity.push(s.ald); rec.action.push(s.u);
          rec.height.push(50 * (1 + Math.cos(phi)));
          rec.force.push(Math.abs(s.u) * 100);
          rec.arm.push(Math.abs(s.th - judge.th0) / (2 * Math.PI));
        }
      },
      onTick: function (s) {
        if (failed) return;
        var vi = Math.min(vals.length - 1, Math.max(0, Math.round(s.t / dt)));
        stage.show(s, { reward: latestReward, value: vals[vi], peak: judge.peak, tend: secs });
        n++;
        if (opts.live && r.trace && n % 3 === 0) blocks.live(r.trace(PS.wrap(s.al - Math.PI), s.ald, s.thd, s.u, s.th));
        if (rec && n % 6 === 0 && st.tab === "graphs") drawCharts("test");
      },
      onDone: function (s, end) {
        if (failed) return;
        if (end) {
          judge.end = end;
          stage.note("");
          say("");
          id("alertLine").textContent = end.reason === "done" || end.reason === "stop" || !end.detail ? "" : "키트: " + end.detail;
        }
        var out = judge.outcome();
        stage.busy(false);
        stage.show(s, { reward: 0, value: 0, peak: judge.peak, tend: secs, result: "결과: " + out.long });
        blocks.live(null);
        if (rec) drawCharts("test");
        if (opts.onDone) opts.onDone(out, judge);
      }
    });
    if(opts.record){var cancel=episode.cancel;episode.cancel=function(){cancel();if(!failed&&opts.onDone){failed=true;opts.onDone({ok:false,short:'중단',long:'사용자가 중단한 시험'},judge);}};}
    return episode;
  }

  /* ── 살펴보기: 미리 배운 에이전트 ── */
  id("runPre").addEventListener("click", function () {
    if (st.busy) return;
    var r = PS.reward.basic(1, 1), got = PS.pickPolicy(r);
    if (!got) { alert("번들된 정책이 없습니다. rl/export_for_app.py 를 먼저 실행하세요."); return; }
    setBusy(true);
    id("preResult").hidden = true;
    st.run = runTest(simDev, "시뮬레이션 (미리 배운 에이전트)", r, new PS.MLP(got.spec), 10, {
      onDone: function (out) {
        id("preResult").textContent = out.long;
        id("preResult").hidden = false;
        st.done1 = true;
        st.run = null;
        setBusy(false);
      }
    });
  });
  id("toBlocks").addEventListener("click", function () { setStep(2); });

  /* ── 규칙이 바뀌었을 때 ── */
  function changed() {
    if (st.busy || st.projectLoading) return;
    var currentRule = rule(), currentOptions = runOpts();
    if (st.policy && currentRule.ok && st.policyKey === keyOf(currentRule, currentOptions)) { refresh(); return; }
    st.policy = null;
    st.policyKey = null; st.learningSource = "정책 준비 전";
    st.simOK = false;
    st.gate = null;
    st.fallback = null;
    st.policyNeedsCheck = false;
    st.learnedSec = null;
    st.safety = null; st.simPlayed = null;
    id("wrote").checked = false;
    id("trainBar").style.width = "0";
    id("learnState").textContent = "모델없음";
    id("trainMsg").textContent = "시작하기를 누르면 배웁니다";
    id("resBanner").hidden = true;
    say("");
    refresh();
  }

  /* ── 배우기 ── */
  function drawCurve(points) {
    st.runData.curve = points.slice();
    if (st.tab === "graphs") drawCharts("learn");
  }

  function learn(r, o, key, then) {
    var got = PS.pickPolicy(r);
    if (!got) { alert("번들된 정책이 없습니다."); setBusy(false); return; }
    var base = new PS.MLP(got.spec);
    id("learnState").textContent = "학습중";
    blocks.mark("learn");

    if (r.kind === "basic" && got.exact) {
      /* 미리 학습해 둔 결과를 불러옵니다. 그때 실제로 기록된 점수 곡선을 그대로 보여 줍니다. */
      id("trainMsg").textContent = "미리 학습해 둔 정책을 불러옵니다";
      var curve = got.spec.curve || [], shown = [], i = 0, t0 = performance.now(), k = presetScale(curve, base, r);
      popNote("미리 학습해 둔 정책을 불러오는 중 · 미리 학습할 때 기록한 곡선입니다");
      st.anim = { stop: false };
      var anim = st.anim;
      (function tick() {
        if (anim.stop) return;
        var p = Math.min(1, (performance.now() - t0) / 2200);
        id("trainBar").style.width = (p * 100) + "%";
        var want = Math.round(p * curve.length);
        while (i < want) shown.push(curve[i++]);
        var moment = k === null ? [] : shown.map(function (v) { return v * k; });
        drawCurve(moment);
        popCurve(moment, null, curve.length);
        if (p < 1) { setTimeout(tick, 30); return; }
        st.anim = null;
        st.policy = base;
        st.policyKey = key;
        st.gate = got.spec.gate === undefined ? null : got.spec.gate;
        st.fallback = null; st.learningSource = "SAC 사전 정책";
        id("learnState").textContent = "학습완료";
        id("trainMsg").textContent = "미리 학습해 둔 정책" + (st.gate === null ? "" : " · 안전 시험 " + st.gate + "/" + GT);
        popLearned("미리 학습해 둔 정책을 불러왔습니다");
        then();
      })();
      return;
    }

    /* 새로 만든 규칙: 미리 배운 정책에서 출발해 지금 고쳐 배우고, 안전 시험으로 고릅니다. */
    var started = performance.now();
    st.trainer = PS.learn.run(C, base, r,
      { gens: o.gens, pop: o.pop, elite: Math.max(3, Math.round(o.pop / 4)), sigma: o.sigma },
      function (p, hist, tr, phase) {
        id("trainBar").style.width = (p * 100) + "%";
        id("trainMsg").textContent = phase === "gate" ? "안전 시험을 보는 중" : "세대 " + tr.gen + " / " + tr.gens;
        var moment = hist.map(function (v) { return v / tr.steps; });
        drawCurve(moment);
        popCurve(moment, tr.baseScore / tr.steps, tr.gens);
        popTrain(tr, phase);
      },
      function (res) {
        st.trainer = null;
        st.policy = res.mlp;
        st.policyKey = key;
        st.gate = res.gate;
        st.fallback = res.fallback;
        st.learningSource = res.fallback ? "SAC 사전 정책 (CEM 후보 미채택: "+(res.fallback==="gate"?"고정 시험 미통과":"개선 없음")+")" : "CEM 추가 학습";
        st.learnedSec = (performance.now() - started) / 1000;
        id("learnState").textContent = "학습완료";
        id("trainMsg").textContent = res.fallback === "gate"
          ? "고친 정책이 안전 시험에서 떨어졌습니다 (" + res.gate + "/" + GT + "). 미리 배운 정책으로 시험합니다"
          : res.fallback === "noimprove"
            ? "고쳐도 점수가 오르지 않아 미리 배운 정책을 그대로 씁니다"
            : st.learnedSec.toFixed(0) + "초 동안 고쳐 배웠습니다 · 안전 시험 " + res.gate + "/" + GT;
        popLearned(res.fallback === "gate" ? "고친 후보가 안전 시험을 넘지 못해, 출발 정책으로 재생합니다"
          : res.fallback === "noimprove" ? "고쳐도 점수가 오르지 않아, 출발 정책으로 재생합니다"
          : "학습 끝 · '" + res.picked + "' 채택 · " + st.learnedSec.toFixed(0) + "초");
        then();
      }, function (error, trainer) { if (st.trainer === trainer) blockFailure(error); });
  }

  function blockCalculationError(issue) {
    var error = new Error(issue ? issue.message : "점수 계산이나 누적 결과가 너무 커졌어요. 숫자와 계산의 크기를 줄여 주세요.");
    error.issue = issue || { level: "error", code: "score-overflow", id: null, message: error.message };
    return error;
  }
  function blockFailure(error) {
    if (st.trainer) st.trainer.stopped = true;
    st.trainer = null; st.policy = null; st.policyKey = null; st.simOK = false; st.gate = null;
    stage.busy(false); blocks.mark(null); blocks.live(null); setBusy(false);
    id("learnState").textContent = "규칙 수정 필요";
    id("trainMsg").textContent = "계산을 중단했습니다. 표시한 블록을 고쳐 주세요.";
    var issue = error && error.issue || { level: "error", code: "calculation-failed", id: null, message: error && error.message || "계산을 마치지 못했어요. 규칙을 확인해 주세요." };
    blocks.setCheck({ level: "error", msg: issue.message, issues: [issue] });
    setTab("blocks"); blocks.focusIssue(issue); say(issue.message);
  }

  /* ── 결과 카드와 기록 ── */
  /* 공통 성능 지표 칸. 점수(보상)는 규칙마다 기준이 달라 비교하지 않고, 모든 규칙에 같은 기준인 값만 보여 줍니다. */
  function rateText(row, box) {
    if (!row) return "-";
    var sim = row.gate !== null && row.gate !== undefined, bits = [];
    if (sim) bits.push("시뮬 " + row.gate + "/" + GT);
    if (row.kitN) bits.push("키트 " + row.kitOk + "/" + row.kitN);
    if (!bits.length) return "-";
    if (!box) return bits.join(" · ");
    var main = sim ? Math.round(100 * row.gate / GT) + "%" : Math.round(100 * row.kitOk / row.kitN) + "%";
    return main + "<small>" + bits.join(" · ") + "</small>";
  }
  function cell(now, prev, digits, unit, tag, extra) {
    var bits = [];
    if (prev !== null && prev !== undefined) bits.push((tag || "비교") + " " + prev.toFixed(digits));
    if (extra) bits.push(extra);
    return now.toFixed(digits) + unit + (bits.length ? "<small>" + bits.join(" · ") + "</small>" : "");
  }
  function paintMetrics(m, p, tag, row) {
    p = p || {};
    id("mUp").innerHTML = !m || m.up === null || m.up === undefined ? (m ? "못 세움" : "-") : cell(m.up, p.up, 1, "초", tag);
    id("mHold").innerHTML = !m || m.hold === null || m.hold === undefined ? "-" : cell(m.hold, p.hold, 1, "초", tag, m.secs ? m.secs.toFixed(0) + "초 중" : "");
    id("mPower").innerHTML = !m || m.power === null || m.power === undefined ? "-" : cell(m.power, p.power, 0, "%", tag);
    id("mRate").innerHTML = rateText(row, true);
  }
  function paintResult() {
    var L = st.lastResult;
    if (!L) {
      if (st.savedResults && st.curRow && st.curRow.m) {
        var banner = id("resBanner");
        banner.hidden = false; banner.className = "banner";
        banner.textContent = "저장된 실험 기록 · 현재 실행 결과는 아닙니다";
        paintMetrics(st.curRow.m, null, null, st.curRow);
      }
      return;
    }
    var m = L.m, b = id("resBanner"), cr = compareRow(), p = cr && cr.m ? cr.m : {}, tag = "비교";
    if (L.kit && st.curRow && st.curRow.ms) { p = st.curRow.ms; tag = "시뮬"; }
    var min = C.gate.pass_min, good = L.pass;
    b.hidden = false;
    b.className = "banner " + (good ? "ok" : !L.kit && L.ok && L.tier === "warn" ? "warn" : "bad");
    if (L.kit) b.textContent = L.ok ? "✔ 실제 키트에서 세웠어요 · 작은 글씨는 시뮬레이션 값" : "✖ 실제 키트에서 못 세웠어요 · 시뮬레이션과 달랐던 점을 적어 보세요";
    else if (L.tier === "block") b.textContent = "✖ 시뮬레이션 안전 시험에서 키트 안전 정지가 " + L.dead + "번 났어요 · 키트로 보내지 않습니다";
    else if (L.fallback === "gate") b.textContent = "✖ 이 규칙으로 고친 정책은 안전 시험에서 떨어졌어요 (" + L.gate + "/" + GT + ") · 규칙을 고쳐 보세요";
    else if (!L.ok) b.textContent = "✖ 시뮬레이션에서 못 세웠어요 · 점수 규칙을 고쳐 보세요";
    else if (L.gate !== null && L.gate < min) b.textContent = "⚠ 안전 시험 " + L.gate + "/" + GT + " (" + min + " 미만) · 키트에서는 넘어질 수 있어요";
    else b.textContent = "✔ 안전 시험 통과" + (L.gate === null ? "" : " (" + L.gate + "/" + GT + ")") + " · 실제 키트에서 시험할 수 있어요";
    paintMetrics(m, p, tag, st.curRow);
  }
  function both(row, key, digits) {
    var a = row.ms && row.ms[key], b = row.mk && row.mk[key], f = function (v) { return v === null || v === undefined ? "-" : v.toFixed(digits); };
    if (!row.ms && !row.mk) return row.m && row.m[key] !== undefined && row.m[key] !== null ? row.m[key].toFixed(digits) : "-";
    return row.mk ? f(a) + " / " + f(b) : f(a);
  }
  function paintRows() {
    var cr = compareRow();
    st.rows.forEach(function (row) {
      var c = row.tr.cells, m = row.m || {};
      row.tr.className = "row" + (row === st.curRow ? " cur" : "") + (row === cr ? " cmp" : "");
      c[0].innerHTML = row.no + "회" + (row === st.curRow ? '<span class="tag cur">이번</span>' : row === cr ? '<span class="tag cmp">비교</span>' : "");
      c[1].textContent = row.label;
      c[1].title = row.text;
      c[2].textContent = row.sim;
      c[3].textContent = row.kit;
      c[4].textContent = both(row, "hold", 1);
      c[5].textContent = both(row, "power", 0);
      c[6].textContent = rateText(row, false);
    });
  }
  function attachLogRow(row, index) {
    row.tr = id("log").insertRow(index);
    row.tr.innerHTML = '<td></td><td></td><td></td><td></td><td class="num"></td><td class="num"></td><td class="num"></td>';
    row.tr.addEventListener("click", function () {
      if (row === st.curRow) return;
      st.pin = st.pin === row ? null : row;
      paintRows(); paintResult(); drawCharts();
    });
  }
  function logRow(r, kit, out, judge) {
    var log = id("log");
    if (!st.curRow) {
      if (!st.rows.length) log.innerHTML = "";
      st.runNo++;
      var row = { no: st.runNo, label: r.label || "직접 만든 규칙", text: r.text || "", sim: "-", kit: "-", m: null, data: null };
      attachLogRow(row, 0);
      st.rows.unshift(row);
      st.curRow = row;

    }
    st.curRow[kit ? "kit" : "sim"] = out.short;
    st.curRow.m = judge.metrics();
    if (kit) { st.curRow.mk = st.curRow.m; st.curRow.kitN = (st.curRow.kitN || 0) + 1; st.curRow.kitOk = (st.curRow.kitOk || 0) + (out.ok ? 1 : 0); }
    else {
      st.curRow.ms = st.curRow.m;
      st.curRow.gate = st.safety ? st.safety.pass : st.gate;
      st.curRow.dead = st.safety ? st.safety.dead : null;
    }
    st.curRow.data = PS.Classroom.data(st.runData);
    st.curRow.snapshot = PS.Classroom.data(st.experimentSnapshot);
    st.curRow.analysis = PS.Classroom.metrics(st.runData.t.map(function(t,i){return {t:t,error:st.runData.error[i],velocity:st.runData.velocity[i],u:st.runData.action[i]};}));
    var mission=st.classroom.missions[st.runMission]||(st.classroom.missions[st.runMission]={predict:'',observe:'',explain:'',runs:[],complete:false});
    mission.runs.push(st.curRow.no);mission.complete=false;
    var gateOK = st.fallback !== "gate" && (st.gate === null || st.gate >= C.gate.pass_min);
    var tier = st.safety ? st.safety.tier : null;
    st.lastResult = { m: st.curRow.m, ok: out.ok, kit: kit, gate: st.gate, fallback: st.fallback, tier: tier, dead: st.safety ? st.safety.dead : 0, pass: kit ? out.ok : out.ok && gateOK && tier !== "block" };
    paintRows();
    paintResult();
  }

  /* 키트로 보내기 전 안전 등급(learn.safety). 정책마다 한 번만 잽니다. */
  function ensureSafety() {
    if (st.policy && st.safetyFor !== st.policy) {
      st.safety = PS.learn.safety(C, st.policy); st.safetyFor = st.policy;
      /* 미리 배운 정책 파일에 적힌 값은 예전 물리로 잰 것일 수 있어, 화면에는 지금 앱 물리로 잰 값 하나만 씁니다. */
      st.gate = st.safety.pass;
      var tm = id("trainMsg");
      tm.textContent = tm.textContent.replace(/안전 시험 [0-9]+.[0-9]+/, "안전 시험 " + st.safety.pass + "/" + st.safety.total);
    }
    return st.safety;
  }
  function policyCurrent() {
    return !!st.policy && st.policyKey === keyOf(rule(), runOpts()) && !st.policyNeedsCheck;
  }
  function test(r, secs, onKit) {
    var kit = !!onKit, dev = kit ? st.kit : simDev;
    if (!kit) { try { ensureSafety(); } catch (e) { st.safety = null; } }
    st.runMission=st.classroom.active;
    st.experimentSnapshot={rewardKey:r.key,options:runOpts(),modelSignature:JSON.stringify(PS.Project.runtime(C,PS.OBS_N)),source:kit?(dev.info?.fake?'fake':'kit'):'sim',start:kit?{kind:'observed'}:{arm:0,pendulum:0,armVelocity:0,pendulumVelocity:0},seconds:secs,learningSource:st.learningSource,policyDigest:PS.Classroom.digest(PS.Project.capturePolicy(st.policy)),createdAt:new Date().toISOString(),blocks:blocks.exportModel()};
    id("learnState").textContent = "학습완료";
    blocks.mark("test");
    try { st.run = runTest(dev, kit ? "실제 키트" : "시뮬레이션", r, st.policy, secs, {
      record: true, live: true,
      onDone: function (out, judge) {
        st.run = null;
        logRow(r, kit, out, judge);
        drawCharts();
        if (!kit) {
          st.simOK = st.lastResult.pass;
          st.simPlayed = st.policy;
          var tier = st.safety ? st.safety.tier : null;
          say(tier === "block" ? "시뮬레이션 재생 끝 · 키트로는 보내지 않습니다" : "시뮬레이션 재생 끝");
        }
        popRunDone(kit, out);
        blocks.mark(null);
        setBusy(false);
      }
    }); } catch (error) { blockFailure(error); }
  }

  /* ── 시작하기 / 정지하기 ── */
  function checkLoadedPolicy(then) {
    var check = { stopped: false }, at = 0, passed = 0;
    st.policyCheck = check;
    id("learnState").textContent = "정책 확인중";
    function next() {
      if (check.stopped) return;
      try {
        if (at < GT) {
          var ci = Math.floor(at / C.gate.starts.length), si = at % C.gate.starts.length;
          var sim = new PS.Furuta(C, C.gate.conds[ci].over), startAt = C.gate.starts[si];
          if (PS.learn.strictEpisode(sim, st.policy, startAt[0], startAt[1], C.gate.secs, C.gate.hold) >= 0) passed++;
          at++;
          id("trainBar").style.width = (100 * at / GT) + "%";
          id("trainMsg").textContent = "불러온 정책의 시뮬레이션 안전 시험 " + at + "/" + GT;
          setTimeout(next, 0);
          return;
        }
        st.gate = passed;
        st.fallback = null;
        st.policyNeedsCheck = false;
        st.policyCheck = null;
        id("trainMsg").textContent = "불러온 정책 · 안전 시험 " + passed + "/" + GT;
        then();
      } catch (e) {
        st.policyCheck = null;
        st.gate = null; st.simOK = false;
        id("learnState").textContent = "확인 필요";
        say("불러온 정책을 확인하지 못했습니다. 규칙을 확인한 뒤 다시 시도하세요.");
        setBusy(false);
      }
    }
    setTimeout(next, 0);
  }
  function start() {
    if (st.busy || st.fileBusy || devConnecting || kitChecking) return;
    if(st.rows.length>=100){say("수업 파일에는 시험 100회까지 보관합니다. 저장한 뒤 새 수업을 시작해 주세요.");return;}
    var r = rule(), o = runOpts(), key = keyOf(r, o);
    var checked = PS.reward.check(r);
    if (!r.ok || checked.level === "error") {
      say(checked.msg); setTab("blocks"); blocks.setCheck(checked);
      var first = (checked.issues || []).find(function (issue) { return issue.level === "error"; });
      if (first) blocks.focusIssue(first);
      return;
    }
    if (!id("wrote").checked) {
      say("학습지에 예상을 먼저 적고, 위의 '학습지에 예상을 적었어요'에 표시하세요.");
      id("wroteBox").classList.add("need");
      return;
    }
    var need = !st.policy || st.policyKey !== key;
    /* 실행 위치가 '실제 키트'여도 새 정책은 늘 시뮬레이션에서 먼저 재생하고, 키트는 '실제 키트에서 재생'으로 움직입니다. */
    if (st.env === "kit" && !need && !st.policyNeedsCheck && st.simPlayed === st.policy) { playKit(); return; }
    if (need && !o.learn) { say("'내 점수 규칙으로 정책 학습하기' 블록을 시작하기 아래에 붙이세요."); return; }
    if (!need && !o.test) { say("이미 배웠습니다. '초 동안 시험하기' 블록을 붙이면 시험합니다."); return; }
    say("");
    setStep(3, true);
    setBusy(true);
    /* Repeated tests preserve independent, immutable records. */
    var keep = need ? [] : st.runData.curve.slice();
    st.curRow = null;
    st.savedResults = false;
    st.lastResult = null;
    id("resBanner").hidden = true;
    st.runData = newRun();
    st.runData.curve = keep;
    paintRows();
    st.runData.label = r.label || "";
    st.runData.secs = o.test || 10;
    drawCharts();
    var after = function () {
      if (o.test) test(r, o.test);
      else { blocks.mark(null); say("배우기만 했습니다. '초 동안 시험하기' 블록을 붙이면 시험합니다."); setBusy(false); }
    };
    popOpen(r, need);
    if (need) learn(r, o, key, after);
    else if (st.policyNeedsCheck) checkLoadedPolicy(after);
    else after();
  }
  /* ── 학습 과정 탭(왼쪽 아래): 시작하기를 누르면 이 탭으로 바뀌고, 학습 곡선 → 시뮬레이션 재생 → 실제 키트 재생을 한 곳에서 봅니다.
   * 곡선의 점수는 학생이 블록으로 만든 '매 순간 점수'와 같은 단위입니다: 8초 시험 동안 받은 순간 점수의 평균.
   * (학습이 실제로 비교하는 값은 그 합계이고, 순간 수 400으로 나눈 것뿐이라 오르내림은 똑같습니다.) */
  var pop = { chart: null, open: false, curve: null };
  /* 학습 과정 칸의 크기가 바뀌면(결과 표가 나타나거나 창 크기가 바뀌면) 곡선을 다시 그립니다. */
  if (window.ResizeObserver) new ResizeObserver(function () { if (pop.chart) pop.chart.draw(); }).observe(id("lpChart"));
  /* 미리 학습한 정책의 곡선은 파이썬 학습 때의 에피소드 합계라 단위가 다릅니다. 마지막 값이 이 앱에서 잰
   * 그 정책의 '매 순간 점수 평균'과 같아지도록 비례로 맞춥니다(맞출 수 없으면 null). */
  function presetScale(curve, mlp, r) {
    try {
      var last = curve.length ? curve[curve.length - 1] : 0;
      if (!last) return null;
      var steps = Math.round(C.episode_sec / new PS.Furuta(C, {}).ctrlDt);
      var sims = C.robust.map(function (over) { return new PS.Furuta(C, over); });
      return PS.learn.score(sims, mlp, r, steps) / steps / last;
    } catch (e) { return null; }
  }
  function showSub(name) {
    var b = id("subTabs").querySelector('[data-sub="' + name + '"]');
    if (b) b.click();
  }
  function popStep(n) {
    [1, 2, 3].forEach(function (k) {
      var li = id("lpS" + k);
      li.className = k < n ? "done" : k === n ? "now" : "";
    });
  }
  function popNote(text) { id("lpNote").textContent = text; }
  function popOpen(r, learning) {
    if (!pop.chart) pop.chart = new PS.Chart(id("lpChart"), { xlabel: "세대", digits: 2, left: 48 });
    id("lpMetrics").hidden = true;
    pop.open = true;
    showSub("learn");
    if (learning) {
      pop.curve = { best: [], base: null, gens: 24 };
      pop.chart.set([], 24);
      id("lpScore").textContent = "";
      popStep(1);
      popNote("학습을 준비하는 중");
    } else {
      popStep(2);
      popNote("이미 배운 정책입니다 · 시뮬레이션에서 다시 재생합니다");
      pop.chart.draw();
    }
    paintPlay();
  }
  function popCurve(best, base, gens) {
    if (!pop.chart) return;
    var hasBase = base !== null && base !== undefined && isFinite(base);
    pop.curve = { best: best.slice(), base: hasBase ? base : null, gens: gens };
    var x = best.map(function (_v, i) { return i + 1; }), series = [], big = hasBase ? Math.abs(base) : 0;
    best.forEach(function (v) { big = Math.max(big, Math.abs(v)); });
    var dg = big >= 100 ? 0 : big >= 10 ? 1 : 2;
    pop.chart.opt.digits = dg;
    if (hasBase) series.push({ name: "출발 정책", color: "#8a8880", dash: "5 4", x: [0, gens], y: [base, base] });
    series.push({ name: "이번 세대 최고", color: CUR, x: x, y: best });
    pop.chart.set(series, gens);
    id("lgBase").hidden = !hasBase;
    if (best.length) {
      var last = best[best.length - 1];
      id("lpScore").textContent = "지금 " + last.toFixed(dg) + "점" + (hasBase ? " · 출발 " + base.toFixed(dg) + "점" : "");
    }
  }
  function popTrain(tr, phase) {
    if (phase === "gate") popNote("학습 끝 · 후보들을 안전 시험(40칸)으로 확인하는 중");
    else popNote("세대 " + tr.gen + " / " + tr.gens + " 학습 중");
  }
  function popLearned(text) {
    popStep(2);
    popNote(text + " → 시뮬레이션에서 재생 중 (왼쪽 화면)");
  }
  function popRunDone(kit, out) {
    var row = st.curRow;
    popStep(3);
    if (kit) popNote(out.ok ? "✔ 실제 키트에서 세웠어요" : "✖ 실제 키트에서 못 세웠어요 (" + out.short + ")");
    else popNote(st.safety && st.safety.tier === "block" ? "시뮬레이션 재생 끝 · 안전 정지가 나는 정책이라 키트로는 보내지 않습니다" : "시뮬레이션 재생 끝 · 아래 버튼을 누르면 실제 키트가 같은 정책으로 움직입니다");
    if (!row) return;
    var f = function (m, k, d, u) { return !m || m[k] === null || m[k] === undefined ? "-" : m[k].toFixed(d) + u; };
    var tr = function (name, m, extra) {
      return "<tr><th>" + name + "</th><td>" + (m && m.up === null ? "못 세움" : f(m, "up", 1, "초")) + "</td><td>" + f(m, "hold", 1, "초") + "</td><td>" + f(m, "power", 0, "%") + "</td><td>" + extra + "</td></tr>";
    };
    var html = "<table><thead><tr><th></th><th>세우는 시간</th><th>직립 유지</th><th>모터 출력</th><th>성공률</th></tr></thead><tbody>";
    html += tr("시뮬레이션", row.ms, row.gate === null || row.gate === undefined ? "-" : row.gate + "/" + GT);
    if (row.mk) html += tr("실제 키트", row.mk, row.kitOk + "/" + row.kitN);
    id("lpMetrics").innerHTML = html + "</tbody></table>";
    id("lpMetrics").hidden = false;
  }
  /* ── 실제 키트에서 재생: 시뮬레이션에서 재생한 그 정책을 키트로 보내고, 끝나면 같은 공통 지표로 바로 보여 줍니다. ── */
  function playKit() {
    if (st.busy || st.fileBusy || devConnecting || kitChecking) return;
    if (!policyCurrent() || st.simPlayed !== st.policy) { say("먼저 시작하기로 시뮬레이션에서 재생해야 키트에서 재생할 수 있어요."); return; }
    var sf = ensureSafety();
    if (!sf) { say("안전 등급을 확인하지 못했습니다. 시뮬레이션에서 다시 재생해 주세요."); return; }
    if (sf.tier === "block") { say("이 정책은 시뮬레이션 안전 시험에서 키트 안전 정지가 " + sf.dead + "번 나서 키트로 보내지 않습니다. 규칙을 고쳐 보세요."); return; }
    if (!st.kitReady) { openDevices(); say("키트를 연결한 뒤 '실제 키트에서 재생'을 다시 누르세요."); return; }
    if (st.kit.running) { say("키트가 아직 멈추는 중입니다. 잠깐 뒤에 다시 누르세요."); return; }
    if (st.rows.length >= 100) { say("수업 파일에는 시험 100회까지 보관합니다. 저장한 뒤 새 수업을 시작해 주세요."); return; }
    if (sf.tier === "warn" && !window.confirm("시뮬레이션 안전 시험에서 " + sf.pass + "/" + sf.total + "칸만 세웠습니다. 실제 키트에서는 넘어질 수 있어요.\n그래도 실행할까요? (안전 정지 조건은 그대로 켜져 있습니다)")) return;
    var r = rule(), secs = runOpts().test || st.runData.secs || 10;
    say("");
    setStep(3, true);
    setBusy(true);
    st.lastResult = null;
    id("resBanner").hidden = true;
    var keep = st.runData.curve.slice();
    st.runData = newRun();
    st.runData.curve = keep;
    st.runData.label = (r.label || "") + " · 키트";
    st.runData.secs = secs;
    drawCharts();
    if (pop.open) { popStep(3); popNote("실제 키트에서 실행 중 · 키트 옆에서 지켜봐 주세요 (정지하기로 언제든 멈춤)"); }
    test(r, secs, true);
  }
  function paintPlay() {
    var box = id("kitPlay"), btn = id("btnKitPlay"), note = id("kitPlayNote");
    if (!box) return;
    var ready = policyCurrent() && st.simPlayed === st.policy && st.safety && st.safetyFor === st.policy;
    box.hidden = !ready;
    var lp = id("lpKit"), lpTier = id("lpTier");
    lp.hidden = !ready; lpTier.textContent = "";
    if (!ready) return;
    var sf = st.safety, lock = st.busy || st.fileBusy || devConnecting || kitChecking;
    box.className = "kitplay " + sf.tier;
    btn.disabled = lock || sf.tier === "block";
    btn.textContent = st.kitReady ? "▶ 실제 키트에서 재생" : "▶ 키트 연결하고 재생";
    lp.disabled = btn.disabled; lp.textContent = btn.textContent;
    lp.className = "big" + (sf.tier === "warn" ? " warn" : "");
    lpTier.className = "lptier " + sf.tier;
    lpTier.textContent = sf.tier === "ok" ? "안전 등급 통과 · 시험 " + sf.pass + "/" + sf.total : sf.tier === "warn" ? "주의 · 시험 " + sf.pass + "/" + sf.total + " · 누르면 한 번 더 묻습니다" : "차단 · 안전 정지 " + sf.dead + "번 · 시뮬레이션만";
    note.textContent = sf.tier === "ok" ? "안전 등급 통과" : sf.tier === "warn" ? "주의 · 한 번 더 묻습니다" : "차단 · 시뮬레이션만";
    btn.title = sf.tier === "ok" ? "안전 시험 " + sf.pass + "/" + sf.total + ", 시뮬레이션 안전 정지 0"
      : sf.tier === "warn" ? "안전 시험 " + sf.pass + "/" + sf.total + " (37 미만), 안전 정지 0 · 누르면 실행할지 한 번 더 묻습니다"
      : "시뮬레이션 안전 시험에서 키트 안전 정지 " + sf.dead + "번 · 키트로 보내지 않습니다";
  }
  function stop() {
    if (classicalRun) { stopClassical(); return; }
    if (!st.busy) return;
    if (st.kit && st.kit._cal) { st.kit.stop(); say("키트 맞추기 정지를 기다립니다."); return; }
    if (st.run) { st.run.cancel(); st.run = null; }
    if (st.trainer) { st.trainer.stopped = true; st.trainer = null; id("learnState").textContent = "모델없음"; id("trainBar").style.width = "0"; }
    if (pop.open) popNote("정지했습니다");
    if (st.anim) { st.anim.stop = true; st.anim = null; id("learnState").textContent = "모델없음"; id("trainBar").style.width = "0"; }
    if (st.policyCheck) {
      st.policyCheck.stopped = true; st.policyCheck = null;
      st.policyNeedsCheck = true; st.simOK = false;
      id("learnState").textContent = "확인 필요";
      id("trainMsg").textContent = "불러온 정책 확인을 중단했습니다";
      id("trainBar").style.width = "0";
    }
    stage.busy(false);
    stage.result("정지했습니다");
    blocks.live(null);
    blocks.mark(null);
    say("정지했습니다.");
    setBusy(false);
  }
  id("btnStart").addEventListener("click", start);
  id("btnKitPlay").addEventListener("click", playKit);
  id("lpKit").addEventListener("click", playKit);
  id("btnStop").addEventListener("click", stop);
  id("wrote").addEventListener("change", function () { id("wroteBox").classList.remove("need"); say(""); refresh(); });

  /* ── 따라 하기 / 자유롭게 만들기 ── */
  function setMode(m) {
    st.mode = m;
    blocks.setMode(m, { smooth: st.smooth, effort: st.effort });
    changed();
  }
  id("modeSeg").querySelectorAll("button").forEach(function (b) {
    b.addEventListener("click", function () { if (!st.busy) { setMode(b.dataset.m); setStep(2); } });
  });

  /* ── 시뮬레이션 / 실제 키트 ── */
  id("envSeg").querySelectorAll("button").forEach(function (b) {
    b.addEventListener("click", function () {
      if (st.busy) return;
      st.env = b.dataset.env;
      if (st.env === "kit" && !st.kitReady) openDevices();
      say("");
      refresh();
    });
  });

  /* ── 탭 ── */
  function setTab(tab) {
    st.tab = tab;
    document.querySelectorAll(".mainpane").forEach(function (p) { p.classList.toggle("on", p.dataset.pane === tab); });
    id("mainTabs").querySelectorAll("button").forEach(function (b) { b.setAttribute("aria-pressed", String(b.dataset.tab === tab)); });
    if (tab === "blocks") blocks.refresh();
    if (tab === "graphs") drawCharts();
    if (tab === "examples") requestAnimationFrame(function () { id("examples").querySelectorAll(".expic[open] .expreview").forEach(function (el) { blocks.decorate(el); }); });
    if (tab === "inquiry" && inquiry) inquiry.refresh();
  }
  id("mainTabs").querySelectorAll("button").forEach(function (b) {
    b.addEventListener("click", function () {
      setTab(b.dataset.tab);
      if (b.dataset.tab === "intro") setStep(1, true);
      else if (st.step === 1) setStep(2, true);
    });
  });
  id("subTabs").querySelectorAll("button").forEach(function (b) {
    b.addEventListener("click", function () {
      id("subTabs").querySelectorAll("button").forEach(function (x) { x.setAttribute("aria-pressed", String(x === b)); });
      document.querySelectorAll(".subpane").forEach(function (p) { p.classList.toggle("on", p.dataset.pane === b.dataset.sub); });
      if (b.dataset.sub === "learn" && pop.chart) pop.chart.draw();
    });
  });

  /* ── 활동 순서 ── */
  function setStep(n, keepTab) {
    if (n === 0 && (st.busy || st.kitReady)) {
      say("실행을 마치고 키트 연결을 끊은 뒤 배경지식을 열어 주세요.");
      return;
    }
    st.step = n;
    document.body.classList.toggle("primer-open", n === 0);
    id("primerPanel").hidden = n !== 0;
    if (n === 0 && !id("primerFrame").getAttribute("src")) id("primerFrame").src = "primer.html?v=20261126model1";
    if (n !== 0 && id("primerFrame").contentWindow) id("primerFrame").contentWindow.postMessage({ type: "primer-pause" }, "*");
    if (!keepTab && n !== 0) setTab(n === 1 ? "intro" : "blocks");
    refresh();
  }
  window.addEventListener("message", function (e) {
    if (e.source === id("primerFrame").contentWindow && e.data && e.data.type === "primer-continue") setStep(1);
  });
  document.querySelectorAll(".gstep").forEach(function (b) {
    b.addEventListener("click", function () { setStep(+b.dataset.step); });
  });

  /* ── 예시 규칙 ── */
  var EXAMPLES = PS.EXAMPLES;
  function paintExamples() {
    var box = id("examples");
    box.innerHTML = "";
    EXAMPLES.forEach(function (ex) {
      var c = document.createElement("section");
      c.className = "card excard" + (ex.bad ? " bad" : "");
      c.innerHTML = "<h3></h3><p class='muted'></p><button class='big alt'>이 규칙 불러오기</button>";
      c.querySelector("h3").textContent = ex.name;
      c.querySelector("p").textContent = ex.why;
      /* 수식 대신 실제 블록 모양을 보여 줍니다(누르면 펼침). */
      var picBox = document.createElement('details'); picBox.className = 'expic';
      var picSum = document.createElement('summary'); picSum.textContent = '블록 그림 보기'; picBox.appendChild(picSum);
      var pic = document.createElement('div'); pic.className = 'expreview';
      picBox.appendChild(pic);
      picBox.addEventListener('toggle', function () {
        picSum.textContent = picBox.open ? '블록 그림 접기' : '블록 그림 보기';
        if (!picBox.open) return;
        if (!pic.firstChild) {
          try { pic.appendChild(blocks.preview(ex.nodes, ex.variables)); } catch (e) { pic.textContent = '블록 그림을 만들지 못했습니다'; }
        }
        requestAnimationFrame(function () { blocks.decorate(pic); });
      });
      c.insertBefore(picBox, c.querySelector('button'));
      c.querySelector("button").setAttribute("aria-label", ex.name + " 규칙 불러오기");
      c.querySelector("button").addEventListener("click", function () {
        if (st.busy || st.fileBusy) return;
        if (st.mode !== "free") { st.mode = "free"; blocks.setMode("free"); }
        blocks.loadReward(ex.nodes, ex.variables);
        setStep(2);
      });
      box.appendChild(c);
    });
  }

  /* ── 실행 화면 크게 보기 ── */
  $(".bigbtn").addEventListener("click", function () {
    var on = $(".body").classList.toggle("stagebig");
    $(".bigbtn").setAttribute("aria-pressed", String(on));
    $(".bigbtn span").textContent = on ? "작게 보기" : "크게 보기";
    if (!on) { if (st.tab === "blocks") blocks.refresh(); drawCharts(); }
  });

  /* ── 되돌리기 / 다시 실행 ── */
  id("mUndo").addEventListener("click", function () { if (!st.busy) blocks.undo(); });
  id("mRedo").addEventListener("click", function () { if (!st.busy) blocks.redo(); });
  window.addEventListener("keydown", function (e) {
    if (st.busy || st.fileBusy || !(e.ctrlKey || e.metaKey)) return;
    var tag = (e.target && e.target.tagName) || "";
    if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
    var k = e.key.toLowerCase();
    if (k === "z" && !e.shiftKey) { blocks.undo(); e.preventDefault(); }
    else if (k === "y" || (k === "z" && e.shiftKey)) { blocks.redo(); e.preventDefault(); }
  });

  /* ── 새로 만들기 / 불러오기 / 저장하기 / 도움말 ── */
  function projectMessage(text) {
    id("projectNotice").textContent = text;
    id("projectNotice").hidden = !text;
  }
  function clearProjectResults() {
    st.rows = []; st.runNo = 0; st.curRow = null; st.pin = null;
    st.runData = newRun(); st.lastResult = null; st.savedResults = false;
    id("log").innerHTML = "";
    id("resBanner").hidden = true;
    ["mUp", "mHold", "mPower", "mRate"].forEach(function (name) { id(name).textContent = "-"; });
    st.safety = null; st.safetyFor = null; st.simPlayed = null;
    stage.busy(false); stage.clearResult(); stage.label("시뮬레이션");
    simDev.reset(0, 0, 0, 0);
    stage.show(simDev.state(), { tend: 10 });
    blocks.live(null); blocks.mark(null);
    id("preResult").hidden = true;
  }
  function projectSnapshot() {
    var r = rule(), o = runOpts(), validPolicy = st.policy && st.policyKey === keyOf(r, o);
    return {
      app: "pendulum-studio", v: 4, name: id("projName").value || "회전 도립 진자 수업", savedAt: new Date().toISOString(),
      mode: st.mode, smooth: st.smooth, effort: st.effort, blocks: blocks.exportModel(),
      view: { step: st.step, tab: st.tab }, progress: { done1: st.done1, wrote: id("wrote").checked },
      classroom: st.classroom,
      runtime: PS.Project.runtime(C, PS.OBS_N),
      learning: validPolicy ? { policy: PS.Project.capturePolicy(st.policy), key: st.policyKey, seconds: st.learnedSec, source: st.learningSource } : null,
      results: {
        runNo: st.runNo, currentNo: st.curRow ? st.curRow.no : null, pinnedNo: st.pin ? st.pin.no : null,
        runData: st.runData,
        rows: st.rows.map(function (row) {
          return { no: row.no, label: row.label, text: row.text, sim: row.sim, kit: row.kit, m: row.m, ms: row.ms || null, mk: row.mk || null, gate: row.gate === undefined ? null : row.gate, dead: row.dead === undefined ? null : row.dead, kitN: row.kitN || 0, kitOk: row.kitOk || 0, data: row.data, snapshot: row.snapshot || null, analysis: row.analysis || null };
        })
      }
    };
  }
  function loadProjectText(text, filename) {
    // Decode and construct the policy before changing any current project state.
    var decoded = PS.Project.decode(text), d = decoded.project;
    if (d.runtime && !PS.Project.sameRuntime(d.runtime, PS.Project.runtime(C, PS.OBS_N))) {
      throw new Error("이 수업 파일의 진자 모델·관측 규격이 현재 앱과 다릅니다. 저장할 때 사용한 앱 버전에서 열어 주세요.");
    }
    var r = d.mode === "guide" ? PS.reward.basic(d.smooth, d.effort) : PS.reward.blocks(d.blocks);
    var o = d.mode === "guide" ? { gens: 24, pop: 20, sigma: 0.06 } : PS.reward.runOpts(d.blocks);
    var expectedKey = d.mode === "guide" ? r.key : r.key + "|" + o.gens + "|" + o.pop + "|" + o.sigma;
    var oldPolicyContract = !!(d.mode === "free" && d.learning && d.learning.key.indexOf("blocks:") === 0);
    if (d.learning && d.learning.key !== expectedKey && !oldPolicyContract) throw new Error("저장된 정책과 점수 규칙·학습 조건이 서로 맞지 않습니다.");
    var policy = d.learning && !oldPolicyContract ? new PS.MLP(d.learning.policy) : null;
    st.projectLoading = true;
    try {
      if (!blocks.importModel(d.blocks)) throw new Error("블록 정보를 불러올 수 없습니다.");
      st.smooth = d.smooth; st.effort = d.effort;
      setMode(d.mode);
      clearProjectResults();
      id("projName").value = d.name;
      st.policy = policy; st.policyKey = policy ? expectedKey : null;
      st.learnedSec = policy ? d.learning.seconds : null;
      st.learningSource = policy ? d.learning.source : "정책 준비 전";
      st.classroom = d.classroom; if(lessonSession)lessonSession.restore(); if(inquiry)inquiry.reset();
      st.simOK = false; st.gate = null; st.fallback = null;
      st.policyNeedsCheck = !!policy;
      st.env = "sim";
      st.done1 = d.progress.done1; id("wrote").checked = d.progress.wrote;
      id("wroteBox").classList.remove("need");
      st.rows = d.results.rows;
      st.runNo = d.results.runNo;
      st.rows.forEach(function (row) { attachLogRow(row, -1); });
      st.curRow = st.rows.find(function (row) { return row.no === d.results.currentNo; }) || null;
      st.pin = st.rows.find(function (row) { return row.no === d.results.pinnedNo; }) || null;
      st.runData = d.results.runData;
      st.savedResults = st.rows.length > 0;
      id("learnState").textContent = policy ? "정책 불러옴" : "모델없음";
      id("trainBar").style.width = "0";
      id("trainMsg").textContent = policy ? "시작하기를 누르면 불러온 정책을 시뮬레이션에서 다시 확인합니다" : "시작하기를 누르면 배웁니다";
      setStep(d.view.step === 0 && st.kitReady ? 1 : d.view.step, true);
      setTab(d.view.tab);
      paintRows(); paintResult(); drawCharts(); refresh(); say("");
    } finally { st.projectLoading = false; }
    projectMessage(filename + " · " + (oldPolicyContract ? "블록·진행·실험 기록을 불러왔습니다. 규칙 식별 방식이 바뀌어 이전 정책은 적용하지 않았습니다. 현재 규칙으로 다시 학습해 주세요." : decoded.legacy ? "이전 작품의 블록과 조건을 불러왔습니다. 다음 저장부터 .pendulum 파일을 사용합니다."
      : "수업을 불러왔습니다. 규칙·정책·기록을 확인하고 시뮬레이션에서 이어가세요."));
  }
  function fileFailure(error) {
    var message = error && error.message ? error.message : "파일을 처리하지 못했습니다.";
    projectMessage(message);
    alert(message);
  }
  id("mNew").addEventListener("click", function () {
    if (st.busy || st.fileBusy) return;
    if (!confirm("새 수업을 시작할까요? 현재 블록·정책·실험 기록이 초기화됩니다. 보관하려면 먼저 저장하세요.")) return;
    st.classroom=PS.Classroom.empty(); st.learningSource="정책 준비 전"; if(lessonSession)lessonSession.restore(); if(inquiry)inquiry.reset();
    st.smooth = 1; st.effort = 1;
    blocks.reset();
    blocks.importModel(blocks.exportModel());
    setMode("guide");
    clearProjectResults();
    st.done1 = false; st.env = "sim";
    id("projName").value = "회전 도립 진자 수업";
    setStep(st.kitReady ? 1 : 0);
    drawCharts(); projectMessage("");
  });
  id("mSave").addEventListener("click", async function () {
    if (st.busy || st.fileBusy) return;
    var unfinished = blocks.inputIssues();
    if (unfinished.length) { projectMessage("입력 중인 숫자를 먼저 완성하거나 Esc로 취소해 주세요. 잘못된 글자를 다른 숫자로 저장하지 않습니다."); setMode("free"); setTab("blocks"); blocks.focusIssue(unfinished[0]); return; }
    st.fileBusy = true; refresh();
    try {
      projectMessage("");
      if(lessonSession)await lessonSession.flush();
      var text = PS.Project.encode(projectSnapshot()), name = PS.Project.filename(id("projName").value);
      if (window.studio && window.studio.project) {
        var result = await window.studio.project.save({ name: name, text: text });
        if (result.error) throw new Error(result.error);
        if (!result.canceled) projectMessage(result.name + " · 규칙·정책·미션·활동 0·제어 실험 기록을 저장했습니다.");
      } else {
        var a = document.createElement("a"), url = URL.createObjectURL(new Blob([text], { type: "application/json;charset=utf-8" }));
        a.href = url; a.download = name;
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
        projectMessage(name + " · 수업 파일 다운로드를 요청했습니다.");
      }
    } catch (e) { fileFailure(e); }
    finally { st.fileBusy = false; refresh(); }
  });
  id("mOpen").addEventListener("click", async function () {
    if (st.busy || st.fileBusy) return;
    if (!(window.studio && window.studio.project)) { id("fileIn").click(); return; }
    st.fileBusy = true; refresh();
    try {
      projectMessage("");
      var result = await window.studio.project.open();
      if (result.error) throw new Error(result.error);
      if (!result.canceled) loadProjectText(result.text, result.name);
    } catch (e) { fileFailure(e); }
    finally { st.fileBusy = false; refresh(); }
  });
  id("fileIn").addEventListener("change", async function () {
    var f = id("fileIn").files[0];
    if (!f) return;
    if (st.busy || st.fileBusy) { id("fileIn").value = ""; return; }
    st.fileBusy = true; refresh();
    try {
      if (!/\.(pendulum|json)$/i.test(f.name)) throw new Error(".pendulum 수업 파일 또는 이전 .json 작품 파일을 선택해 주세요.");
      if (f.size > PS.Project.MAX_BYTES) throw new Error("수업 파일은 8 MB 이하만 불러올 수 있습니다.");
      loadProjectText(await f.text(), f.name);
    } catch (e) { fileFailure(e); }
    finally { id("fileIn").value = ""; st.fileBusy = false; refresh(); }
  });
  var helpDialog = id("helpDialog"), helpReturnFocus = null;
  var helpTabs = Array.from(helpDialog.querySelectorAll("[data-help-tab]"));
  function showHelpTab(name, focus) {
    if (!helpTabs.some(function (button) { return button.dataset.helpTab === name; })) return;
    helpTabs.forEach(function (button) {
      var active = button.dataset.helpTab === name;
      button.setAttribute("aria-selected", String(active));
      button.tabIndex = active ? 0 : -1;
      if (active && focus) button.focus();
    });
    helpDialog.querySelectorAll("[data-help-panel]").forEach(function (panel) {
      panel.hidden = panel.dataset.helpPanel !== name;
    });
    helpDialog.querySelector(".help-body").scrollTop = 0;
  }
  helpTabs.forEach(function (button, index) {
    button.addEventListener("click", function () { showHelpTab(button.dataset.helpTab); });
    button.addEventListener("keydown", function (e) {
      var next = index;
      if (e.key === "ArrowRight") next = (index + 1) % helpTabs.length;
      else if (e.key === "ArrowLeft") next = (index + helpTabs.length - 1) % helpTabs.length;
      else if (e.key === "Home") next = 0;
      else if (e.key === "End") next = helpTabs.length - 1;
      else return;
      e.preventDefault();
      showHelpTab(helpTabs[next].dataset.helpTab, true);
    });
  });
  helpDialog.querySelectorAll("[data-help-close]").forEach(function (button) {
    button.addEventListener("click", function () { helpDialog.close(); });
  });
  // Keep app-wide editing shortcuts from changing blocks behind this reading window.
  helpDialog.addEventListener("keydown", function (e) { e.stopPropagation(); });
  helpDialog.addEventListener("cancel", function (e) { e.preventDefault(); helpDialog.close(); });
  helpDialog.addEventListener("close", function () {
    var opener = helpReturnFocus;
    helpReturnFocus = null;
    if (opener && opener.isConnected) opener.focus({ preventScroll: true });
  });
  id("mHelp").addEventListener("click", function (e) {
    if (helpDialog.open) return;
    helpReturnFocus = e.currentTarget;
    helpDialog.showModal();
    showHelpTab("start", true);
  });

  /* ── 키트 연결 ── */
  var devSel = null, devPorts = [], devConnecting = false, devScanning = false, devScanVersion = 0, kitChecking = false;
  var levelPanel = new PS.ImuLevelPanel(id('devLevelPanel'));
  function paintBaseLevel() {
    var dev = st.kit, connected = !!(dev && dev.connected);
    id('devLevelPanel').hidden = !connected;
    levelPanel.update(dev && dev.imu, connected, !!(dev && (dev.running || dev._uploading) || kitChecking));
  }

  function openDevices() {
    if (st.busy || st.fileBusy || kitChecking) return;
    id("devModal").classList.add("on");
    refreshPorts();
    id("devClose").focus();
  }
  function closeDevices() {
    if (devConnecting) return;
    id('devModal').classList.remove('on');
    if (controlResume) {
      controlResume = false;
      id('controlDialog').showModal(); id('controlFrame').focus();
      controlEvent('status', controlStatus());
    } else id('mConn').focus();
  }

  function paintDeviceControls() {
    var connected = st.kit && st.kit.connected;
    paintBaseLevel();
    id("devConnect").disabled = devConnecting || devScanning || !devSel || !!(connected && st.kit.port === devSel);
    id("devConnect").textContent = devConnecting ? "확인 중…" : connected && st.kit.port === devSel ? "연결됨" : "연결";
    id("devRefresh").disabled = devConnecting || devScanning;
    id("devClose").disabled = devConnecting;
    id("devDisconnect").hidden = !connected;
    id("devDisconnect").disabled = devConnecting || st.busy || kitChecking;
    id("devConnected").hidden = !connected;
    if (connected) id("devConnected").textContent = "연결 확인 · " + st.kit.port + " · " + st.kit.name + " · 프로그램 " + st.kit.info.fw + " · " + st.kit.info.hz + " Hz" + (st.kit.info.fake ? " · 가상 키트" : "");
    id("devGrid").querySelectorAll("button").forEach(function (button) { button.disabled = devConnecting; });
  }

  function refreshPorts() {
    if (devConnecting || devScanning) return;
    var scan = ++devScanVersion;
    devScanning = true; paintDeviceControls();
    id("devNote").textContent = "키트를 찾는 중…";
    var api = window.studio && window.studio.serial;
    if (!api) {
      devPorts = []; devSel = null; devScanning = false;
      id("devNote").textContent = "이 창에서는 키트를 연결할 수 없습니다. 설치한 Pendulum Studio 앱에서 연결하세요.";
      paintDevices();
      return;
    }
    api.available().then(function (ok) {
      if (!ok) {
        devPorts = []; devSel = null;
        id("devNote").textContent = "USB 통신 모듈을 읽지 못했습니다. app 폴더에서 npm.cmd install 후 다시 열어 주세요.";
        paintDevices();
        return;
      }
      return api.list().then(function (ps) {
        if (scan !== devScanVersion) return;
        devPorts = ps;
        if (!ps.some(function (p) { return p.path === devSel; })) devSel = null;
        id("devNote").textContent = ps.length ? "Pi에 연결한 포트를 직접 고르세요. 연결하면 키트 프로그램의 응답을 확인합니다." : "USB 직렬 포트가 없습니다. 케이블·Pi 장치 모드·어댑터를 확인하세요.";
        paintDevices();
      });
    }).catch(function (e) {
      devPorts = []; devSel = null;
      id("devNote").textContent = String(e && e.message || e);
      paintDevices();
    }).finally(function () { if (scan === devScanVersion) { devScanning = false; paintDeviceControls(); } });
  }

  function paintDevices() {
    var grid = id("devGrid");
    grid.innerHTML = "";
    devPorts.forEach(function (p) {
      var b = document.createElement("button");
      b.className = "devcard";
      b.setAttribute("aria-pressed", String(devSel === p.path));
      b.innerHTML = '<span class="ic">🔌</span><b></b><span></span>';
      b.querySelector("b").textContent = p.path;
      var bluetooth = /bluetooth|bthenum|bthmodem/i.test([p.manufacturer, p.friendlyName, p.pnpId].join(" "));
      b.querySelector("span:last-child").textContent = (bluetooth ? "Bluetooth 포트 · USB 키트와 구분하세요" : p.friendlyName || p.manufacturer || "직렬 포트 · 장치 확인 필요") + (p.vendorId ? "  " + p.vendorId + ":" + p.productId : "");
      b.addEventListener("click", function () { if (devConnecting) return; devSel = p.path; paintDevices(); });
      grid.appendChild(b);
    });
    if (!devPorts.length) { var empty = document.createElement("p"); empty.className = "device-empty"; empty.textContent = "인식된 직렬 포트가 여기에 표시됩니다. 연결 준비 후 ‘다시 찾기’를 눌러 주세요."; grid.appendChild(empty); }
    paintDeviceControls();
  }

  id("mConn").addEventListener("click", openDevices);
  id("kitConnect").addEventListener("click", openDevices);
  id("devClose").addEventListener("click", closeDevices);
  id("devRefresh").addEventListener("click", refreshPorts);
  id("devConnect").addEventListener("click", function () {
    if (!devSel || devConnecting || devScanning || st.busy || st.fileBusy || kitChecking) return;
    if (st.kit && st.kit.connected && st.kit.port === devSel) return;
    var dev = new PS.KitDevice(devSel);
    id("calModal").classList.remove("on");
    devConnecting = true; paintDeviceControls(); refresh();
    id("devNote").textContent = "포트를 열고 Pi 키트 프로그램의 응답을 확인하는 중…";
    var previous = st.kit; st.kit = null; setConn(false, "연결 확인 중");
    var old = previous ? previous.disconnect() : Promise.resolve();
    old.then(function () { return dev.connect(); }).then(function () {
      st.kit = dev;
      setConn(true, "키트 연결됨 · " + dev.port + (dev.info.fake ? " (가상 키트)" : ""));
      id("kitNote").textContent = "키트 프로그램 " + dev.info.fw + " · 제어 " + dev.info.hz + " Hz · 모터 힘 한계 " +
        (dev.info.tau_mNm / 1000).toFixed(2) + " N·m. 정책은 키트 안에서 실행됩니다.";
      id("kitCheckOut").textContent = "";
      dev.on("alert", function (a) { if (st.kit === dev) id("alertLine").textContent = "키트: " + a.code + " " + a.message; });
      dev.on('imu', function (sample) {
        if (st.kit !== dev) return;
        paintBaseLevel();
        controlEvent('imu', sample);
      });
      dev.on("status", function (d) {
        if (st.kit !== dev) return;
        paintBaseLevel();
        if (!d.connected) { setConn(false, "연결이 끊어졌습니다"); paintDeviceControls(); refresh(); }
        controlEvent('status', controlStatus());
      });
      id("alertLine").textContent = "";
      id("devNote").textContent = "연결됐습니다. 위 수평계로 받침을 조정한 뒤, 키트 점검 → 시뮬레이션 확인 → 실제 키트 시작 순서로 진행하세요.";
      if (st.step === 0) setStep(1, true);
      dev.calInfo().then(function () { if (st.kit === dev) paintCalNote(); }).catch(function (e) { if (st.kit === dev) id("kitCalOut").textContent = "저장된 맞추기 값을 읽지 못했습니다: " + (e.message || e); });
    }).catch(function (e) {
      setConn(false, "Pi 응답을 확인하지 못했습니다");
      id("devNote").textContent = "연결 실패: " + (e && e.message || e);
    }).finally(function () { devConnecting = false; paintDeviceControls(); refresh(); });
  });
  id("devDisconnect").addEventListener("click", function () {
    if (devConnecting || st.busy || kitChecking || !st.kit) return;
    var dev = st.kit; devConnecting = true; paintDeviceControls(); refresh();
    dev.disconnect().then(function () { if (st.kit === dev) st.kit = null; setConn(false, "연결을 끊었습니다"); id("devNote").textContent = "연결을 끊었습니다. 다시 연결해도 정책 실행은 직접 시작해야 합니다."; })
      .catch(function (e) { id("devNote").textContent = "연결 해제 오류: " + (e.message || e); })
      .finally(function () { devConnecting = false; paintDeviceControls(); refresh(); });
  });
  id("devModal").addEventListener("keydown", function (e) {
    e.stopPropagation();
    if (e.key === "Escape") { e.preventDefault(); closeDevices(); }
    if (e.key === "Tab") {
      var items = Array.from(id("devModal").querySelectorAll("button:not(:disabled),select:not(:disabled),summary")).filter(function (el) { return el.getClientRects().length; });
      var first = items[0], last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
  });

  /* 키트 점검: 모터를 움직이지 않고 읽기만 합니다. */
  id("kitCheck").addEventListener("click", function () {
    var out = id("kitCheckOut");
    if (!st.kitReady || st.busy || devConnecting || kitChecking || st.kit.running) { out.textContent = "키트를 연결하고, 실행이 끝난 뒤에 눌러 주세요."; return; }
    var checkedDevice = st.kit;
    classicalChecked = null; kitChecking = true; refresh();
    out.textContent = "점검하는 중…";
    checkedDevice.check().then(function (c) {
      if (st.kit !== checkedDevice || !checkedDevice.connected) throw new Error('점검 중 키트 연결이 바뀌었습니다');
      if (!c.ok) { out.textContent = "✖ 점검에서 걸렸습니다: " + c.text; return; }
      classicalChecked = checkedDevice;
      var off = (c.raw - c.zero) * 360 / 4096, hang = Math.abs(off) <= 5.3;
      out.textContent = "✔ 모터 응답 정상 · 모터 온도 " + c.temp + "°C · 진자 " +
        (hang ? "아래로 매달림 (영점에서 " + off.toFixed(1) + "°)" : "아래에서 " + off.toFixed(0) + "° 벗어남 (멈출 때까지 기다린 뒤 시작합니다)");
    }).catch(function (e) { out.textContent = "✖ " + (e && e.message || e); }).finally(function () { kitChecking = false; refresh(); });
  });

  /* ── 키트 맞추기 (연결 후 별도 버튼). 모터가 움직이므로 확인 단추를 눌러야 시작합니다.
   *    학습 범위는 s2r/s2r_env.py 의 RANGE (정책을 배운 조건의 폭) 그대로입니다. ── */
  var TRAIN = { Jm: [0.0210, 0.0260, 0.0245], Fc: [0.42, 0.85, 0.69], b: [0.06, 0.30, 0.17] };

  function stampText(s) {
    if (!s) return "";
    var m = /^(\d{4})(\d\d)(\d\d)_(\d\d)(\d\d)/.exec(s);
    return m ? m[1] + "-" + m[2] + "-" + m[3] + " " + m[4] + ":" + m[5] : s;
  }

  function paintCalNote() {
    var c = st.kit && st.kit.cal, el = id("kitCalOut");
    if (!c) { el.textContent = ""; return; }
    el.textContent = c.none ? "키트 맞추기를 아직 하지 않았습니다. 진자 영점은 기본값을 씁니다." :
      "마지막 키트 맞추기 " + stampText(c.stamp) + " (키트 시계) · 팔 관성 " + (c.Jm || 0).toFixed(4) +
      " · 진자 주기 " + (c.T0 ? c.T0.toFixed(3) + " s" : "-") + (c.ok ? "" : " · 다시 맞추기를 권합니다");
  }

  function calRow(name, val, range, unit, digits) {
    var ok = val !== null && val !== undefined && val >= range[0] && val <= range[1];
    return "<tr><td>" + name + "</td><td><b>" + (val === null || val === undefined ? "-" : val.toFixed(digits)) + "</b> " + unit +
      "</td><td>" + range[0] + " ~ " + range[1] + " (공칭 " + range[2] + ")</td><td class=\"" + (ok ? "ok" : "warn") + "\">" +
      (ok ? "✔ 범위 안" : "⚠ 범위 밖") + "</td></tr>";
  }

  function paintCalResult(c) {
    var d = c.T0 && c.T0m ? (c.T0 / c.T0m - 1) * 100 : null, pOk = d !== null && Math.abs(d) <= 2;
    id("calTable").innerHTML = "<tr><th>항목</th><th>이 키트</th><th>정책이 배운 폭</th><th></th></tr>" +
      calRow("팔 관성 (모터)", c.Jm, TRAIN.Jm, "kg·m²", 4) +
      calRow("팔 마찰 + 방향", c.Fp, TRAIN.Fc, "N·m", 2) +
      calRow("팔 마찰 − 방향", c.Fm, TRAIN.Fc, "N·m", 2) +
      calRow("팔 점성", c.b, TRAIN.b, "N·m·s", 3) +
      "<tr><td>진자 흔들림 주기</td><td><b>" + (c.T0 ? c.T0.toFixed(3) : "-") + "</b> s</td><td>모델 " + (c.T0m || 0).toFixed(3) +
      " s</td><td class=\"" + (pOk ? "ok" : "warn") + "\">" + (d === null ? "⚠ 못 잼" : (pOk ? "✔ " : "⚠ ") + "모델과 " +
      (d >= 0 ? "+" : "") + d.toFixed(1) + "%") + "</td></tr>" +
      "<tr><td>받침 기울기</td><td><b>" + (c.tilt || 0).toFixed(1) + "</b>°</td><td>실행마다 다시 잽니다</td><td class=\"" +
      ((c.tilt || 0) <= 1 ? "ok" : "warn") + "\">" + ((c.tilt || 0) <= 1 ? "✔ 평평함" : "⚠ 수평을 맞추면 좋습니다") + "</td></tr>";
    id("calTable").hidden = false;
  }

  function openCal(fromConnect) {
    if (!st.kitReady || st.busy || st.fileBusy || devConnecting || kitChecking) return;
    var c = st.kit.cal;
    id("calLast").textContent = !c ? "" : c.none ? "이 키트는 아직 맞춘 적이 없습니다." :
      "마지막으로 맞춘 때: " + stampText(c.stamp) + " (키트 시계). 그 값을 그대로 써도 됩니다.";
    id("calProg").textContent = "";
    id("calTable").hidden = true;
    id("calGo").disabled = false;
    id("calGo").textContent = "맞추기 시작";
    id("calLater").textContent = fromConnect ? "나중에" : "닫기";
    if (c && !c.none) paintCalResult(c);
    id("calModal").classList.add("on");
  }

  id("calLater").addEventListener("click", function () {
    if (st.kit && st.kit._cal) { st.kit.stop(); return; }
    id("calModal").classList.remove("on");
  });
  id("kitCal").addEventListener("click", function () { openCal(false); });
  id("calGo").addEventListener("click", function () {
    var dev = st.kit;
    if (!dev || !st.kitReady || st.busy || st.fileBusy || devConnecting || kitChecking || dev.running) { id("calProg").textContent = "실행이 끝난 뒤에 눌러 주세요."; return; }
    var steps = { check: "키트 점검 중…", still: "진자가 멈추기를 기다리는 중…", brake: "브레이크 푸는 중…", arm: "팔 마찰·관성 재는 중 (팔이 세게 돌았다 멈춥니다)…",
      swing: "팔을 잠그고 진자 흔들림 재는 중 (10초)…" };
    id("calGo").disabled = true;
    id("calLater").textContent = "멈추기";
    id("calTable").hidden = true;
    id("calProg").textContent = "시작합니다…";
    setBusy(true);
    dev.calibrate({
      onMsg: function (code, args) {
        if (code === "level" && (args[0] || "").indexOf("/") >= 0) id("calProg").textContent = "진자 영점 재는 중 (" + args[0] + ", 팔이 90°씩 돕니다)…";
        else if (code === "level" && args[0] === "ok") id("calProg").textContent = "진자 영점 끝 · " + args.slice(1).join(" ");
        else if (steps[code] && args[0] !== "ok") id("calProg").textContent = steps[code];
      }
    }).then(function (c) {
      id("calProg").textContent = c.ok ? "✔ 다 맞췄습니다. 키트에 저장했고, 다음 실행부터 이 영점으로 수평을 잽니다." :
        "⚠ 끝났지만 일부 값이 이상합니다. 키트를 확인하고 다시 맞춰 보세요.";
      id("calLast").textContent = "방금 맞췄습니다: " + stampText(c.stamp) + " (키트 시계)";
      paintCalResult(c);
      paintCalNote();
    }).catch(function (e) {
      id("calProg").textContent = "✖ 키트 맞추기를 끝내지 못했습니다: " + (e && e.message || e);
    }).then(function () {
      id("calGo").disabled = false;
      id("calGo").textContent = "다시 맞추기";
      id("calLater").textContent = "닫기";
      setBusy(false);
    });
  });

  function setConn(on, text) {
    if (!on) classicalChecked = null;
    st.kitReady = on;
    id("kitCheck").disabled = !on;
    id("kitCal").disabled = !on;
    if (!on) { id("kitNote").textContent = "USB 케이블로 키트를 연결한 뒤 아래 버튼을 누르세요."; id("kitCalOut").textContent = ""; if (st.env === "kit") st.env = "sim"; }
    id("connName").textContent = on ? text : "키트 연결하기";
    id("mConn").classList.toggle("on", on);
    id("kitDot").classList.toggle("on", on);
    id("kitState").textContent = on ? text : (text || "키트가 연결되지 않았습니다");
  }

  /* ── 새로 그리기 ── */
  function setBusy(on) {
    st.busy = on;
    refresh();
  }
  function refresh() {
    var r = rule(), lock = st.busy || st.fileBusy || devConnecting || kitChecking;
    blocks.setCheck(PS.reward.check(r));
    if (lock !== st.locked) { st.locked = lock; blocks.lock(lock); }
    id("btnStart").disabled = lock;
    id("btnStop").disabled = !st.busy;
    id("wrote").disabled = lock;
    id("runPre").disabled = lock;
    id("mUndo").disabled = lock || !blocks.canUndo();
    id("mRedo").disabled = lock || !blocks.canRedo();
    ["mNew", "mOpen", "mSave", "mControl", "mConn", "projName"].forEach(function (name) { id(name).disabled = lock; });
    id("kitConnect").disabled = lock;
    id("kitCheck").disabled = lock || !st.kitReady;
    id("kitCal").disabled = lock || !st.kitReady;
    id("modeSeg").querySelectorAll("button").forEach(function (b) {
      b.setAttribute("aria-pressed", String(b.dataset.m === st.mode));
      b.disabled = lock;
    });
    id("envSeg").querySelectorAll("button").forEach(function (b) {
      b.setAttribute("aria-pressed", String(b.dataset.env === st.env));
      b.disabled = lock;
    });
    document.querySelectorAll(".gstep").forEach(function (b) {
      var n = +b.dataset.step;
      b.disabled = st.fileBusy;
      b.setAttribute("aria-current", String(n === st.step));
      b.classList.toggle("done", (n === 1 && st.done1) || (n === 2 && id("wrote").checked) || (n === 3 && !!st.simOK));
    });
    id("examples").querySelectorAll("button").forEach(function (b) { b.disabled = lock; });
    id("guideHint").textContent = HINT[st.step]();
    id("wroteBox").style.visibility = st.step <= 1 ? "hidden" : "visible";
    controlEvent('status', controlStatus());
    if(inquiry && st.tab==="inquiry")inquiry.refresh();
    paintPlay();
    scheduleAutosave();
  }

  /* ── 시작 ── */
  function boot() {
    if (!C) {
      document.body.innerHTML = '<p style="padding:40px;font-size:18px">모델 파일이 없습니다. ' +
        '프로젝트 루트에서 <code>python rl/export_for_app.py</code> 를 먼저 실행하세요.</p>';
      return;
    }
    id("modelNote").textContent = "rev11 실기 보정 모델 · 제어 " + C.ctrl_hz + " Hz · 미리 배운 정책 " +
      Object.keys(PS.POLICIES || {}).length + "개";
    simDev.reset(0, 0, 0, 0);
    stage.show(simDev.state(), { tend: 10 });
    setConn(false);
    id("trainMsg").textContent = "시작하기를 누르면 배웁니다";
    paintExamples();
    drawCharts();
    blocks.setMode("guide", { smooth: st.smooth, effort: st.effort });
    setStep(0);
    /* 주소 뒤에 ?mode=free 또는 ?step=2 를 붙이면 그 상태로 엽니다 (미리보기·수업 자료용). */
    var q = new URLSearchParams(location.search);
    if (q.get("mode") === "free") setMode("free");
    if (q.has("step")) setStep(Math.max(0, Math.min(3, +q.get("step") || 0)));
  }

  var autosaveTimer=null, autosaveReady=false, recovery=null, autosaveFailed=false;
  var AUTO_KEY='pendulum-classroom-autosave-v4';
  try{recovery=localStorage.getItem(AUTO_KEY);}catch(_){}
  function scheduleAutosave(){
    if(!autosaveReady||recovery||st.projectLoading)return;
    // A throttle, not a trailing debounce: continuous typing/status updates must
    // not postpone the only recovery copy forever. Read current data when due.
    if(autosaveTimer!==null)return;
    autosaveTimer=setTimeout(function(){
      autosaveTimer=null;
      if(recovery||st.projectLoading)return;
      if(st.busy||st.fileBusy||blocks.inputIssues().length)return;
      try{localStorage.setItem(AUTO_KEY,PS.Project.encode(projectSnapshot()));autosaveFailed=false;}
      catch(error){if(!autosaveFailed)projectMessage('자동 저장을 완료하지 못했습니다. 상단 저장하기로 .pendulum 파일을 보관해 주세요. '+error.message);autosaveFailed=true;}
    },800);
  }
  lessonSession=new PS.LessonSession({state:()=>st.classroom,change:scheduleAutosave,error:e=>projectMessage('수업 기록: '+e.message)});
  inquiry=new PS.ClassroomUI(id('inquiry'),{state:()=>st.classroom,rule:rule,model:()=>blocks.exportModel(),rows:()=>st.rows,busy:()=>st.busy||st.fileBusy,source:()=>st.learningSource,
    change:scheduleAutosave,focus:blockId=>{setTab('blocks');blocks.focusIssue({id:blockId});},
    loadExample:name=>{if(st.busy||st.fileBusy)return;var ex=PS.EXAMPLES.find(x=>x.name===name);if(!ex)return;st.mode='free';blocks.setMode('free');blocks.loadReward(ex.nodes,ex.variables);setStep(2);}
  });
  ['input','change','click'].forEach(event=>document.addEventListener(event,scheduleAutosave));
  boot(); autosaveReady=true;
  if(recovery){
    const bar=document.createElement('aside');bar.className='recovery-bar';bar.setAttribute('aria-label','자동 저장 복구');
    const label=document.createElement('span');label.textContent='이 PC에 자동 저장한 수업이 있습니다.';
    const restore=document.createElement('button');restore.textContent='수업 복구';const discard=document.createElement('button');discard.textContent='자동 저장본 지우기';bar.append(label,restore,discard);document.body.append(bar);
    restore.onclick=()=>{if(st.busy||st.fileBusy)return;try{loadProjectText(recovery,'자동 저장본');recovery=null;bar.remove();scheduleAutosave();}catch(e){label.textContent='복구하지 못했습니다: '+e.message;}};
    discard.onclick=()=>{try{localStorage.removeItem(AUTO_KEY);}catch(_){}recovery=null;bar.remove();scheduleAutosave();};
  }

})(window.PS = window.PS || {});
