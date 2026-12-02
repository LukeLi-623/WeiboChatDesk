/* 双栏消息气泡纵向定位回归夹具（离线、假数据）
 * ------------------------------------------------------------------
 * 只在 headless Chromium 里跑：真实 frontend/app.js + frontend/style.css，
 * 后端全部用假响应（不连微博、不碰真实数据库、不开 8766）。
 *
 * 页面在 app.js 之前引入本文件；用 ?s=<scenario> 选择用例。
 * 结果写进 <pre id="mg-result">（JSON），由 tests/merge_layout.browser.test.js 读取断言。
 */
(function () {
  "use strict";

  var Q = new URLSearchParams(location.search);
  var SC = Q.get("s") || "";
  var G1 = 111, G2 = 222;                  // 111 = 左栏，222 = 右栏（mergeGids 顺序）
  var BASE = new Date(2026, 10, 20, 10, 0, 0).getTime();
  var _uid = 5000;

  function msg(gid, sec, text, extra) {
    _uid += 1;
    return Object.assign({
      id: _uid,
      mid: gid + "-" + sec + "-" + _uid,
      gid: gid,
      ts: BASE + Math.round(sec * 1000),
      sender_id: gid === G1 ? 11 : 22,
      sender_name: gid === G1 ? "甲" : "乙",
      text: text == null ? ("m" + sec) : text,
      own_text: text == null ? ("m" + sec) : text,   // 折叠（打招呼/红包感谢）只认 own_text
      media_type: 0,
      kind: "normal",
    }, extra || {});
  }

  // ── 假后端 ───────────────────────────────────────────────
  var FIX = { items: [], bootstrap: null };
  function jsonResp(obj) {
    // 深拷贝：app.js 会把 /api/messages 返回的数组直接挂到 S.items 并原地 sort，
    // 共享引用会让夹具自己的 FIX.items 被重排（用例里按下标取消息就会取错）
    var copy = obj == null ? obj : JSON.parse(JSON.stringify(obj));
    return { ok: true, status: 200, json: function () { return Promise.resolve(copy); } };
  }
  var realFetch = window.fetch ? window.fetch.bind(window) : null;
  window.fetch = function (url, opts) {
    var u = String(url);
    if (u.indexOf("/api/") === 0) {
      if (u.indexOf("/api/bootstrap") === 0) {
        return Promise.resolve(jsonResp(FIX.bootstrap || {
          groups: [], read: {}, owners: {}, ai: null,
          send: { enabled: false }, live: { connected: false, state: "idle" },
        }));
      }
      if (u.indexOf("/api/messages") === 0) return Promise.resolve(jsonResp({ items: FIX.items }));
      if (u.indexOf("/api/emotions") === 0) return Promise.resolve(jsonResp({ items: [] }));
      if (u.indexOf("/api/profiles") === 0) {
        return Promise.resolve(jsonResp({ items: [], dir: "", exists: false, configured: false }));
      }
      if (u.indexOf("/api/status") === 0) {
        return Promise.resolve(jsonResp({ live: { connected: false, state: "idle" } }));
      }
      return Promise.resolve(jsonResp({}));
    }
    return realFetch ? realFetch(url, opts) : Promise.resolve(jsonResp({}));
  };

  // 假 WebSocket：connectWS 能跑通，但一条真实推送都不会来（测试自己用 __wcd.event 灌）
  function FakeWS(url) {
    this.url = String(url || "");
    this.readyState = 1;
    window.__mgWS = this;
    var self = this;
    setTimeout(function () { if (self.onopen) self.onopen({}); }, 0);
  }
  FakeWS.prototype.send = function () {};
  FakeWS.prototype.close = function () { this.readyState = 3; };
  FakeWS.prototype.addEventListener = function () {};
  window.WebSocket = FakeWS;

  // 默认不自动跟读（否则新消息会触发贴底滚动，干扰锚点用例）
  try {
    localStorage.setItem("wcd.seen", "1");
    localStorage.setItem("wcd.gid", "merge");
    localStorage.setItem("wcd.compact", "0");
    localStorage.setItem("wcd.follow", "0");
  } catch (e) {}

  // ── 用例准备 ─────────────────────────────────────────────
  var SCEN = {};
  function def(name, fn) { SCEN[name] = fn; }

  function groupsFix() {
    // total 必须给数值：单群视图会读 g.total.toLocaleString()（缺了就是 TypeError）
    return { groups: [
      { gid: G1, name: "左群", preview: "", last_ts: BASE, unread: 0, total: 0, member_count: 0 },
      { gid: G2, name: "右群", preview: "", last_ts: BASE, unread: 0, total: 0, member_count: 0 },
    ], read: {}, owners: {}, ai: null, send: { enabled: false }, live: { connected: false, state: "idle" } };
  }

  // ── 页面内工具 ───────────────────────────────────────────
  var wait = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  function listNode() { return document.getElementById("msg-list"); }
  function scNode() { return document.getElementById("msg-scroll"); }
  function st() { return window.__wcd.state(); }
  function byMid(mid) { return document.querySelector('[data-mid="' + mid + '"]'); }
  function live(gid, items) { window.__wcd.event({ type: "messages", gid: gid, items: items }); }
  function css(n) {
    var r = n.getBoundingClientRect();
    var b = listNode().getBoundingClientRect();
    return { top: Math.round((r.top - b.top) * 10) / 10, bottom: Math.round((r.bottom - b.top) * 10) / 10,
             h: Math.round(r.height * 10) / 10 };
  }
  function metrics(mids) {
    var out = {};
    (mids || []).forEach(function (mid) {
      var n = byMid(mid);
      out[mid] = n ? css(n) : { missing: true };
    });
    return out;
  }
  // 重叠判定：
  //   ① 同一栏内任意两块（消息/汇总条）不得纵向重叠；
  //   ② 跨栏的两条**消息**也不得并排（双栏共用一条时间轴，严格拉链：
  //      后一条必须在上一条之下）—— 跨栏的日期条/汇总条不受此限（它们是标记，不推挤对栏）。
  // 日期条是 sticky，不参与。
  function overlaps() {
    var bad = [];
    var ns = Array.prototype.slice.call(listNode().querySelectorAll(".msg, .msg-system, .compact-summary"))
      .filter(function (n) { return n.getClientRects().length; });
    var rs = ns.map(function (n) {
      var r = n.getBoundingClientRect();
      return { mid: n.dataset.mid || n.className, col: n.closest(".mg-col"),
               isMark: n.classList.contains("compact-summary"), t: r.top, b: r.bottom };
    }).sort(function (a, b) { return a.t - b.t; });
    for (var i = 1; i < rs.length; i++) {
      for (var j = i - 1; j >= 0; j--) {
        var a = rs[j], b = rs[i];
        if (b.t >= a.b - 1) continue;                  // 不重叠
        if (a.col === b.col || (!a.isMark && !b.isMark)) {
          bad.push({ prev: a.mid, next: b.mid, px: Math.round((a.b - b.t) * 10) / 10 });
        }
      }
    }
    return bad;
  }
  function colOf(gid) { return document.querySelector('.mg-col[data-gid="' + gid + '"]'); }
  function domDump() {
    return Array.prototype.map.call(listNode().querySelectorAll(".mg-col"), function (col) {
      var mids = Array.prototype.map.call(col.querySelectorAll(".msg, .msg-system, .compact-summary, .mg-empty"),
        function (n) { return n.dataset.mid || n.className.split(" ")[0]; });
      return col.dataset.gid + ":" + mids.join(",");
    });
  }
  function emptyIn(gid) { var c = colOf(gid); return !!(c && c.querySelector(".mg-empty")); }
  function dsepsIn(gid) { var c = colOf(gid); return c ? c.querySelectorAll(".mg-dsep").length : 0; }
  function seqInfo() {
    var seq = st().mgSeq || [];
    var detached = seq.filter(function (s) { return s && s.node && !s.node.isConnected; }).length;
    var nodes = new Set(seq.map(function (s) { return s && s.node; }));
    var dom = Array.prototype.slice.call(listNode().querySelectorAll(".msg, .msg-system, .mg-dsep, .compact-summary"))
      .filter(function (n) { return n.getClientRects().length || n.classList.contains("msg"); });
    var missing = dom.filter(function (n) { return !nodes.has(n); }).length;
    return {
      n: seq.length, detached: detached, missingInSeq: missing,
      // 同一个节点被登记多次 = 定位序列重复（排序/账本都会被破坏）
      dup: seq.length - nodes.size,
      seps: seq.filter(function (s) { return s && s.isSep; }).length,
      has: function (mid) {
        return seq.some(function (s) { return s && s.node === byMid(mid); });
      },
      rec: function (mid) {
        var n = byMid(mid);
        return seq.filter(function (s) { return s && s.node === n; })[0] || null;
      },
    };
  }
  function anchorOff(n) {
    return Math.round((n.getBoundingClientRect().top - scNode().getBoundingClientRect().top) * 10) / 10;
  }
  function firstVisible() {
    var r0 = scNode().getBoundingClientRect();
    var best = null;
    Array.prototype.forEach.call(listNode().querySelectorAll(".msg, .msg-system"), function (n) {
      var r = n.getBoundingClientRect();
      if (r.bottom <= r0.top + 8) return;
      if (!best || r.top < best.r.top) best = { n: n, r: r };
    });
    return best;
  }

  async function booted() {
    for (var i = 0; i < 200; i++) {
      if (window.__wcd && st() && st().mode === "live" && listNode().children.length) {
        await wait(400);      // 等首屏定位 + 首轮沉降落定
        return true;
      }
      await wait(50);
    }
    throw new Error("app.js 没能在夹具里启动（bootstrap 失败？）");
  }

  // 拿一条消息的可视高度撑到 ~240px（模拟图片/长文异步撑高）
  function grow(mid, times) {
    var n = byMid(mid);
    var t = n.querySelector(".m-text") || n.querySelector(".m-body");
    var s = "";
    for (var i = 0; i < (times || 12); i++) s += "这是一段会撑高气泡的测试文本。";
    t.textContent = s;
    return css(n).h;
  }

  // ── 用例 ─────────────────────────────────────────────────
  // 1. 单空栏 + 新消息（右栏原本空，先来一条“新”消息）
  def("emptyColNew", async function () {
    FIX.items = [msg(G1, 1, "A"), msg(G1, 3, "C")];
    await booted();
    var out = { emptyBefore: emptyIn(G2), dsepBefore: dsepsIn(G2) };
    var D = msg(G2, 5, "D");
    live(G2, [D]);
    out.now = metrics([FIX.items[0].mid, FIX.items[1].mid, D.mid]);
    out.emptyAfter = emptyIn(G2);
    out.dsepAfter = dsepsIn(G2);
    out.overlapNow = overlaps();
    out.seqNow = seqInfo();
    await wait(900);      // 沉降
    out.settled = metrics([FIX.items[0].mid, FIX.items[1].mid, D.mid]);
    out.expectOrder = [FIX.items[0].mid, FIX.items[1].mid, D.mid];
    out.overlapSettled = overlaps();
    out.seqSettled = seqInfo();
    return out;
  });

  // 2. 单空栏 + 迟到消息（右栏空，后补一条更早的）
  def("emptyColLate", async function () {
    var A = msg(G1, 1, "A"), C = msg(G1, 3, "C");
    FIX.items = [A, C];
    await booted();
    var out = { emptyBefore: emptyIn(G2) };
    var B = msg(G2, 2, "B");
    live(G2, [B]);
    out.now = metrics([A.mid, C.mid, B.mid]);
    out.dom = domDump();
    out.emptyAfter = emptyIn(G2);
    out.dsepAfter = dsepsIn(G2);
    out.overlapNow = overlaps();
    out.seqNow = seqInfo();
    await wait(900);
    out.settled = metrics([A.mid, C.mid, B.mid]);
    out.expectOrder = [A.mid, B.mid, C.mid];      // 全局时间序：A(1s) → B(2s) → C(3s)
    out.overlapSettled = overlaps();
    out.seqSettled = seqInfo();
    return out;
  });

  // 3. 空整表 → 第一条消息（早返把账本清空，再来一条必须能正常上屏）
  def("emptyAll", async function () {
    FIX.items = [];
    await booted();
    var out = { renderedEmpty: !!document.querySelector("#msg-list .empty-state"),
                seqBefore: (st().mgSeq || []).length, bottomBefore: st().mgBottom };
    var A = msg(G1, 1, "A");
    live(G1, [A]);
    out.msgCount = document.querySelectorAll("#msg-list .msg").length;
    out.emptyStateLeft = !!document.querySelector("#msg-list .empty-state");
    out.cols = document.querySelectorAll(".mg-col").length;
    out.seqNow = seqInfo();
    out.pos = byMid(A.mid) ? css(byMid(A.mid)) : null;
    await wait(900);
    out.msgCountSettled = document.querySelectorAll("#msg-list .msg").length;
    out.overlapSettled = overlaps();
    return out;
  });

  // 4. 高度异步变化 + 尾追加（A 撑高后立刻追加 C）
  def("asyncHeightTail", async function () {
    var A = msg(G1, 1, "A"), B = msg(G2, 2, "B");
    FIX.items = [A, B];
    await booted();
    var out = { before: metrics([A.mid, B.mid]), overlapBefore: overlaps() };
    out.grownH = grow(A.mid, 14);
    var C = msg(G1, 3, "C");
    FIX.items.push(C);
    live(G1, [C]);
    out.now = metrics([A.mid, B.mid, C.mid]);
    out.overlapNow = overlaps();
    await wait(1200);
    out.settled = metrics([A.mid, B.mid, C.mid]);
    out.overlapSettled = overlaps();
    out.hGrownAfter = byMid(A.mid) ? css(byMid(A.mid)).h : null;
    return out;
  });

  // 5. 持续事件下沉降必须“有界”（不能被反复 clearTimeout 无限推迟）
  def("settleBound", async function () {
    var A = msg(G1, 1, "A"), B = msg(G2, 2, "B");
    FIX.items = [A, B];
    await booted();
    var before = window.__wcd.mgStats().settles;
    // 连续 1.5s 每 60ms 重排一次请求（模拟图片陆续加载/resize 抖动）
    for (var i = 0; i < 25; i++) { window.__wcd.mgSchedule(400); await wait(60); }
    var mid = window.__wcd.mgStats().settles;
    await wait(1200);
    var after = window.__wcd.mgStats().settles;
    return { settlesBefore: before, settlesDuring: mid, settlesAfter: after,
             overlapSettled: overlaps() };
  });

  // 6. 迟到插入时的视口锚点（用户正停在上方，不能被抢位置）
  def("anchor", async function () {
    FIX.items = [];
    for (var i = 0; i < 30; i++) FIX.items.push(msg(G1 + (i % 2) * 111, i, "m" + i));
    await booted();
    await wait(3300);          // 等首屏贴底窗口结束（bootPin 期间任何沉降都会贴底）
    var out = {};
    var s = st();
    s.follow = false; s.userAwayBottom = true;
    var sc = scNode();
    sc.scrollTop = 500;
    await wait(120);
    var fv = firstVisible();
    out.anchorMid = fv ? fv.n.dataset.mid : null;
    out.anchorClass = fv ? fv.n.className : null;
    out.anchorOff = fv ? anchorOff(fv.n) : null;
    out.scrollTopBefore = sc.scrollTop;
    // 在上方区域补一条迟到消息（比当前尾巴早）
    var late = msg(G2, 4.5, "late");
    live(G2, [late]);
    await wait(50);
    var an = out.anchorMid ? byMid(out.anchorMid) : null;
    out.anchorOffAfter = an ? anchorOff(an) : null;
    out.scrollTopAfter = sc.scrollTop;
    out.overlapAfter = overlaps();
    await wait(900);
    var an2 = out.anchorMid ? byMid(out.anchorMid) : null;
    out.anchorOffSettled = an2 ? anchorOff(an2) : null;
    out.overlapSettled = overlaps();
    return out;
  });

  // 7. 视口顶部锚点是 .msg-system（系统胶囊）时的迟到插入
  def("systemAnchor", async function () {
    FIX.items = [];
    for (var i = 0; i < 40; i++) FIX.items.push(msg(G1, i, "m" + i));
    var sysm = msg(G1, 12.5, "系统提示", { kind: "system", sender_id: 900, sender_name: "" });
    FIX.items.push(sysm);
    FIX.items.sort(function (a, b) { return a.ts - b.ts; });
    await booted();
    await wait(3300);          // 等首屏贴底窗口结束
    var out = {};
    var s = st();
    s.follow = false; s.userAwayBottom = true;
    var sc = scNode();
    // 滚到「顶部第一条可见恰好是系统胶囊」的位置
    var target = null;
    for (var k = 0; k < 200 && !target; k++) {
      sc.scrollTop = 120 + k * 6;
      var fv = firstVisible();
      if (fv && fv.n.classList.contains("msg-system")) target = fv;
    }
    await wait(120);
    var fv2 = firstVisible();
    out.found = !!(fv2 && fv2.n.classList.contains("msg-system"));
    out.dims = { sh: sc.scrollHeight, ch: sc.clientHeight, st: sc.scrollTop, max: sc.scrollHeight - sc.clientHeight };
    out.fv = fv2 ? { mid: fv2.n.dataset.mid, cls: fv2.n.className, top: Math.round(fv2.r.top - sc.getBoundingClientRect().top) } : null;
    out.sysPos = sysm ? (byMid(sysm.mid) ? anchorOff(byMid(sysm.mid)) : -999) : null;
    out.anchorMid = fv2 ? fv2.n.dataset.mid : null;
    out.anchorOff = fv2 ? anchorOff(fv2.n) : null;
    out.scrollTopBefore = sc.scrollTop;
    var late = msg(G2, 12.2, "late");
    live(G2, [late]);
    await wait(50);
    var an = out.anchorMid ? byMid(out.anchorMid) : null;
    out.anchorOffAfter = an ? anchorOff(an) : null;
    out.scrollTopAfter = sc.scrollTop;
    out.overlapAfter = overlaps();
    return out;
  });

  // 8. 折叠（打招呼汇总）产生/删除时，已有节点必须就地重新定位
  def("foldAffectsOld", async function () {
    var A = msg(G1, 1, "A");
    var G = [msg(G1, 2, "早上好"), msg(G1, 3, "早上好"), msg(G1, 4, "早上好")];
    var N = msg(G1, 5, "N");
    var B = msg(G2, 1.5, "B"), C = msg(G2, 4.5, "C");
    FIX.items = [A, B].concat(G, [N, C]).sort(function (a, b) { return a.ts - b.ts; });
    await booted();
    var out = { overlapBefore: overlaps(), summariesBefore: document.querySelectorAll(".compact-summary").length };
    // 打开折叠：汇总条出现在中间，把后面的消息整体下推
    document.getElementById("btn-compact").click();   // 按钮自己 toggle S.compact
    await wait(500);
    out.summariesAfter = document.querySelectorAll(".compact-summary").length;
    out.overlapFolded = overlaps();
    out.seqFolded = seqInfo();
    out.foldedPos = metrics([A.mid, B.mid, N.mid, C.mid]);
    var sum = document.querySelector(".compact-summary");
    if (sum) {
      var nx = sum.nextElementSibling;
      var firstMsg = nx ? (nx.classList.contains("msg-run") ? nx.querySelector(".msg") : nx.querySelector(".msg") || nx) : null;
      out.sumPos = css(sum);
      out.sumNextMid = firstMsg ? firstMsg.dataset.mid : null;
      // 汇总条下面那条消息可能正被折叠（display:none）：像素检查要用第一条可见的块
      var nextVis = null;
      for (var sib = sum.nextElementSibling; sib && !nextVis; sib = sib.nextElementSibling) {
        var cands = sib.matches(".msg, .msg-system")
          ? [sib] : Array.prototype.slice.call(sib.querySelectorAll(".msg, .msg-system"));
        for (var ci = 0; ci < cands.length; ci++) {
          if (cands[ci].getClientRects().length) { nextVis = cands[ci]; break; }
        }
      }
      out.sumNextVisibleMid = nextVis ? nextVis.dataset.mid : null;
      out.sumNextTop = nextVis ? css(nextVis).top : null;
      var rec = (st().mgSeq || []).filter(function (s) { return s && s.node === sum; })[0];
      out.sumRec = rec ? { isSep: !!rec.isSep, beforeMid: rec.before ? rec.before.mid : null,
                           ts: rec.ts, ord: rec.ord } : null;
    }
    await wait(900);
    out.overlapFoldedSettled = overlaps();
    // 关掉折叠：汇总条删除 → 也要重新定位，且不留 detached 记录
    document.getElementById("btn-compact").click();
    await wait(900);
    out.summariesOff = document.querySelectorAll(".compact-summary").length;
    out.overlapOff = overlaps();
    out.seqOff = seqInfo();
    out.offPos = metrics([A.mid, B.mid, N.mid, C.mid]);
    return out;
  });

  // 9. 同秒：汇总条锚定「下一组首」的完整排序键，不抢到同秒正常消息前面
  def("summarySameTs", async function () {
    // 左栏：同秒先来一条正常消息 X，再来两条打招呼（同一人）→ 汇总条应贴在打招呼组前
    var X = msg(G1, 2, "X");
    var G1m = msg(G1, 2, "早上好");
    var G2m = msg(G1, 3, "早上好");
    var B = msg(G2, 2, "B");
    FIX.items = [X, G1m, G2m, B];
    await booted();
    var out = {};
    document.getElementById("btn-compact").click();   // 打开精简 / 折叠
    await wait(700);
    var sum = document.querySelector('.compact-summary');
    out.hasSum = !!sum;
    var rec = (st().mgSeq || []).filter(function (s) { return s && s.node === sum; })[0];
    out.sumRec = rec ? { isSep: !!rec.isSep, ts: rec.ts, ord: rec.ord,
                         beforeMid: rec.before ? rec.before.mid : null } : null;
    if (sum) {
      var nx = sum.nextElementSibling;
      var firstMsg = nx ? (nx.classList.contains("msg-run") ? nx.querySelector(".msg") : (nx.querySelector(".msg") || nx)) : null;
      out.nextMid = firstMsg ? firstMsg.dataset.mid : null;
      out.sum = css(sum); out.next = firstMsg ? css(firstMsg) : null;
    }
    out.overlap = overlaps();
    out.pos = metrics([X.mid, G1m.mid, G2m.mid, B.mid]);
    return out;
  });

  // 10. 普通尾追加（没有任何高度变化）不能触发整表重定位（性能）
  def("tailAppendPerf", async function () {
    FIX.items = [];
    for (var i = 0; i < 20; i++) FIX.items.push(msg(G1 + (i % 2) * 111, i, "m" + i));
    await booted();
    var r0 = window.__wcd.mgStats().relocates || 0;
    var out = {};
    var added = [];
    for (var k = 0; k < 12; k++) {
      var m = msg(G1 + (k % 2) * 111, 100 + k, "tail" + k);
      added.push(m);
      live(m.gid, [m]);
      await wait(30);
    }
    out.relocates = (window.__wcd.mgStats().relocates || 0) - r0;
    out.overlapNow = overlaps();
    await wait(900);
    out.overlapSettled = overlaps();
    out.count = document.querySelectorAll("#msg-list .msg").length;
    out.expect = 20 + added.length;
    out.last = css(byMid(added[added.length - 1].mid));
    out.seq = seqInfo();
    return out;
  });

  // 11. 切窗口后的空状态：空合并视图 → 切单群 → 切回合并 → 第一条消息必须能上屏
  def("emptySwitch", async function () {
    FIX.items = [];
    await booted();
    var out = { emptyRendered: !!document.querySelector("#msg-list .empty-state") };
    window.__wcd.select(G1);
    await wait(300);
    out.currentAfterSelect = st().current;          // 切群真的切成功（不是只点了按钮）
    out.mergeAfterSelect = !!st().merge;
    out.colsAfterSelect = document.querySelectorAll(".mg-col").length;
    window.__wcd.merge();
    await wait(600);
    out.mergeAfterMerge = !!st().merge;
    out.mergeGidsAfterMerge = (st().mergeGids || []).map(Number);
    out.colsAfterMerge = document.querySelectorAll(".mg-col").length;
    out.emptyAfterSwitch = !!document.querySelector("#msg-list .empty-state");
    out.cols = document.querySelectorAll(".mg-col").length;
    var A = msg(G1, 1, "A");
    live(G1, [A]);
    out.colsAfterMessage = document.querySelectorAll(".mg-col").length;
    out.msgCount = document.querySelectorAll("#msg-list .msg").length;
    out.seqNow = seqInfo();
    await wait(900);
    out.msgCountSettled = document.querySelectorAll("#msg-list .msg").length;
    out.overlapSettled = overlaps();
    return out;
  });

  // 12. 折叠后再迟到补入同栏普通消息：汇总条只能有一条，且整组不被顶下去
  //     左(2s 甲) / 右(3s 乙) / 右(5s 招呼 甲)，打开折叠 → 右栏 5s 前出现汇总条；
  //     随后补入 右(3s 乙)：旧实现只按 anchor.previousElementSibling 复用汇总条，
  //     会把旧汇总留在原地、再插一条新的（同一个 key 两条），整组被顶下一个汇总条高。
  def("foldLateSummary", async function () {
    var A = msg(G1, 2, "A");
    var B = msg(G2, 3, "B");
    var H = msg(G2, 5, "早上好", { sender_id: 11, sender_name: "甲" });
    FIX.items = [A, B, H];
    await booted();
    document.getElementById("btn-compact").click();     // 打开精简/折叠
    await wait(600);
    var out = { sumsBefore: document.querySelectorAll(".compact-summary").length };
    out.forBefore = Array.prototype.map.call(document.querySelectorAll(".compact-summary"),
      function (n) { return n.dataset.for; });
    out.overlapBefore = overlaps();
    // 迟到补入：同栏、同作者(乙)、时间在 B 之后 H 之前
    var L = msg(G2, 4, "B2", { sender_id: 22, sender_name: "乙" });
    live(G2, [L]);
    await wait(60);
    out.sumsNow = document.querySelectorAll(".compact-summary").length;
    out.overlapNow = overlaps();
    out.seqNow = seqInfo();
    await wait(1000);                                    // 沉降
    out.sumsSettled = document.querySelectorAll(".compact-summary").length;
    out.forSettled = Array.prototype.map.call(document.querySelectorAll(".compact-summary"),
      function (n) { return n.dataset.for; });
    out.sumMids = Array.prototype.map.call(document.querySelectorAll(".compact-summary"),
      function (n) { return n.dataset.for; });
    out.dom = domDump();
    out.msgCount = document.querySelectorAll("#msg-list .msg").length;
    out.expectCount = 4;
    out.pos = metrics([A.mid, B.mid, L.mid, H.mid]);
    out.expectOrder = [A.mid, B.mid, L.mid];        // 折叠中招呼是 display:none，不参与像素顺序
    out.hiddenH = byMid(H.mid) ? css(byMid(H.mid)).h : null;
    out.overlapSettled = overlaps();
    out.seqSettled = seqInfo();
    out.sumRecs = (st().mgSeq || []).filter(function (s) { return s && s.node && s.node.classList.contains("compact-summary"); }).length;
    // 展开：被折叠的招呼放回来后仍只有一条汇总条、顺序正确、无重叠
    var sum0 = document.querySelector(".compact-summary");
    if (sum0) sum0.click();
    await wait(800);
    out.sumsExpanded = document.querySelectorAll(".compact-summary").length;
    out.posExpanded = metrics([A.mid, B.mid, L.mid, H.mid]);
    out.overlapExpanded = overlaps();
    out.seqExpanded = seqInfo();
    return out;
  });

  // 13. 用户持续滚动（input 不断）时沉降仍须有上限：到 600ms 必须定位，且不抢 scrollTop
  def("settleScrolling", async function () {
    var A = msg(G1, 1, "A"), B = msg(G2, 2, "B"), C = msg(G1, 3, "C");
    FIX.items = [A, B, C];
    await booted();
    var s = st();
    s.follow = false; s.userAwayBottom = true;
    var sc = scNode();
    sc.scrollTop = 120;
    await wait(150);
    var before = window.__wcd.mgStats().settles;
    var st0 = sc.scrollTop;
    // 连续 1.5s：每 60ms 一次用户输入（wheel）+ 一次沉降请求（模拟图片陆续加载）
    for (var i = 0; i < 25; i++) {
      sc.dispatchEvent(new WheelEvent("wheel", { deltaY: -1, bubbles: true }));
      window.__wcd.mgSchedule(400);
      await wait(60);
    }
    var during = window.__wcd.mgStats().settles;
    var st1 = sc.scrollTop;
    await wait(900);
    return { settlesBefore: before, settlesDuring: during, settlesAfter: window.__wcd.mgStats().settles,
             scrollBefore: st0, scrollAfter: st1,
             overlapSettled: overlaps() };
  });

  // 14. 裸节点续条：同批迟到补入「问候 + 正常」，正常消息必须并进问候所在组
  //     初始 左(6s 作者1) / 右(7s 作者1)，compact 打开；同批迟到补
  //     左(1s 作者3 问候)、左(4s 作者3 正常)。问候被折叠成汇总条后，正常消息若是裸节点
  //     （并排挂在日盒下、gfirst=0、无昵称），旧实现只按 isFirst && !cont 判续条，不会降级；
  //     修好后它必须并进问候所在组、拿到可见组首署名，且序列唯一、无重叠。
  def("lateBareGreet", async function () {
    var A = msg(G1, 6, "A6", { sender_id: 1, sender_name: "丙" });
    var B = msg(G2, 7, "B7", { sender_id: 1, sender_name: "丙" });
    FIX.items = [A, B];
    await booted();
    var btn = document.getElementById("btn-compact");
    if (!st().compact) { btn.click(); await wait(400); }
    var H = msg(G1, 1, "早上好", { sender_id: 3, sender_name: "丁" });
    var N = msg(G1, 4, "正常消息", { sender_id: 3, sender_name: "丁" });
    live(G1, [H, N]);                                   // 同批补入
    await wait(60);
    function runOf(n) { return n && n.closest ? n.closest(".msg-run") : null; }
    var out = { compact: !!st().compact, sumsNow: document.querySelectorAll(".compact-summary").length };
    out.msgCount = document.querySelectorAll("#msg-list .msg").length;
    var hn = byMid(N.mid), hh = byMid(H.mid);
    out.nExists = !!hn; out.hExists = !!hh;
    out.nGfirst = hn ? (hn.dataset.gfirst || "0") : null;
    out.nRunIsMsgRun = !!(runOf(hn) && runOf(hn).classList.contains("msg-run"));
    out.nRunIsCont = !!(runOf(hn) && runOf(hn).classList.contains("cont"));
    out.nBare = hn ? hn.parentNode.classList.contains("mg-col") : null;
    out.sameRun = !!(hn && hh && runOf(hn) && runOf(hn) === runOf(hh));
    out.nNameRow = hn ? !!hn.querySelector(".m-name") : null;
    out.pos = metrics([H.mid, N.mid]);
    out.overlapNow = overlaps();
    out.seqNow = seqInfo();
    await wait(1000);
    var hn2 = byMid(N.mid);
    out.sameRunSettled = !!(hn2 && byMid(H.mid) && runOf(hn2) === runOf(byMid(H.mid)));
    out.nGfirstSettled = hn2 ? (hn2.dataset.gfirst || "0") : null;
    out.sumsSettled = document.querySelectorAll(".compact-summary").length;
    out.posSettled = metrics([H.mid, N.mid]);
    out.overlapSettled = overlaps();
    out.seqSettled = seqInfo();
    out.dom = domDump();
    return out;
  });

  // ── 运行 ─────────────────────────────────────────────────
  var RES = { scenario: SC, checks: {}, data: {}, error: null, errors: [] };
  function put() {
    var pre = document.getElementById("mg-result");
    if (!pre) { pre = document.createElement("pre"); pre.id = "mg-result"; document.body.appendChild(pre); }
    pre.textContent = JSON.stringify(RES);
  }
  window.addEventListener("error", function (e) { RES.errors.push(String(e.message || e)); put(); });
  window.addEventListener("unhandledrejection", function (e) {
    RES.errors.push("rejection: " + String((e.reason && (e.reason.stack || e.reason.message)) || e.reason));
    put();
  });

  (async function () {
    try {
      var fn = SCEN[SC];
      if (!fn) throw new Error("未知用例: " + SC);
      FIX.bootstrap = groupsFix();
      RES.data = await fn();
    } catch (e) {
      RES.error = String((e && (e.stack || e.message)) || e);
    }
    put();
    RES.done = true;
    put();
  })();
})();
