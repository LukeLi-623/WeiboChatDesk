// 前端回归测试（问题 5、6）：不需要浏览器 —— 从 app.js 里按名字抽出目标函数，
// 在 vm 沙箱里用桩对象跑真实代码，验证：
//   1. loadOlder 迟到的响应不能追加到别的群
//   2. gapSync 迟到的响应不能追加到别的群；积压超过单页要能继续补载（游标带 id）
//   3. doMarkRead 的已读结果按「发起请求时的群」写回
//   4. 合并视图停在上方时，按各群实际浏览位置推进（不是列表末尾）
//   5. loadNewer 带 after_id 游标（同毫秒多条不会原地打转）
//   6. mgSummarySeq 的排序键取「组内第一条消息」而不是被折叠的那条（否则整组下移 32px）
//   7. applyQuoteOrigin 插入异步作者行后要显式 scheduleMgSettle（不能只靠 RO）
//   8. 附件发送：目标群在入队时固化，切群/切合并目标不改已在排队的批次
//   9. 发送/上传按「发起时的视图代次」回填：切群/搜索/新草稿不被迟到的结果覆盖，
//      结果仍并入正确群缓存且不重复
//  10. 合并视图同批「迟到 + 新消息」：新节点的定位记录并入 S.mgSeq，布局/重排不漏节点
//  11. 发送等待期间就地引用跳转：旧发送完成不再自动返回实时/抢滚动
//  12. 合并视图切换发送目标：旧批次完成不抢导航，job.gid 仍按入队时固化
// 运行：node tests/frontend_scope.test.js
"use strict";
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const SRC = fs.readFileSync(path.join(__dirname, "..", "frontend", "app.js"), "utf8");

function skipString(src, i) {
  const q = src[i];
  i++;
  while (i < src.length) {
    if (src[i] === "\\") { i += 2; continue; }
    if (src[i] === q) return i;
    i++;
  }
  throw new Error("unterminated string");
}

function blockEnd(src, openIdx) {
  let depth = 0;
  let i = openIdx;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "'" || ch === '"' || ch === "`") { i = skipString(src, i) + 1; continue; }
    if (ch === "/" && src[i + 1] === "/") { i = src.indexOf("\n", i); if (i < 0) break; continue; }
    if (ch === "/" && src[i + 1] === "*") { i = src.indexOf("*/", i) + 2; continue; }
    if (ch === "{") depth++;
    else if (ch === "}") { depth--; if (depth === 0) return i + 1; }
    i++;
  }
  throw new Error("unbalanced braces");
}

function paramsEnd(src, i) {
  let depth = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "'" || ch === '"' || ch === "`") { i = skipString(src, i) + 1; continue; }
    if (ch === "(") depth++;
    else if (ch === ")") { depth--; if (depth === 0) return i; }
    i++;
  }
  throw new Error("unbalanced params");
}

function extract(name) {
  const re = new RegExp("(?:async\\s+)?function\\s+" + name + "\\s*\\(");
  const m = re.exec(SRC);
  assert(m, "app.js 里找不到函数 " + name + "（结构变了？）");
  const head = m.index;
  const openParen = SRC.indexOf("(", m.index);
  const closeParen = paramsEnd(SRC, openParen);
  const bodyOpen = SRC.indexOf("{", closeParen);
  const bodyClose = blockEnd(SRC, bodyOpen);
  return SRC.slice(head, bodyClose);
}

// 模拟 /api/messages（store.page）：before 游标 + 升序、取最新 limit 条
function pageOf(dbItems, beforeTs, beforeId, limit) {
  const older = dbItems
    .filter((m) => m.ts < beforeTs || (m.ts === beforeTs && m.id < beforeId))
    .sort((a, b) => (a.ts - b.ts) || (a.id - b.id));
  return older.slice(Math.max(0, older.length - limit));
}

let _rid = 1000;
function item(gid, ts) {
  _rid += 1;
  return { id: _rid, mid: gid + "-" + ts + "-" + _rid, gid: gid, ts: ts, text: "m" + ts };
}

function makeCtx(opts) {
  opts = opts || {};
  const base = {
    S: Object.assign({
      loading: false, loadingNewer: false, hasMore: true, hasMoreDown: true,
      current: 111, mode: "live", merge: false, items: [], mids: new Set(),
      read: {}, sendingRead: false, userAwayBottom: false,
    }, opts.S || {}),
    viewGen: 0,                       // 与 app.js 的视图代次同义（迟到响应据此丢弃）
    jumpEpoch: 0,
    pillPending: new Set(),           // 待看新消息（readPositionsByGid 要跳过它们）
    listEl: { querySelector: () => null, querySelectorAll: () => [] },
    sc: { scrollHeight: 1000, scrollTop: 0, getBoundingClientRect: () => ({ top: 0, bottom: 600 }) },
    $: () => ({ textContent: "", classList: { toggle() {}, add() {}, remove() {} }, disabled: false }),
    preloadImageDims: async () => {},
    prependItems: (items) => base.prepended.push.apply(base.prepended, items),
    renderMergeCols: () => {},
    updateLoadTop: () => {},
    updateLoadBottom: () => {},
    appendItems: (items) => base.appended.push.apply(base.appended, items),
    renderAll: () => { base.rendered = (base.rendered || 0) + 1; },
    nearBottom: () => false,
    pillNode: (mid) => base.nodes[String(mid)] || null,
    setBadge: (gid, n) => base.badges.push([gid, n]),
    autoFollowOn: () => false, bootPin: false, pinUntil: 1,
    msgOfNode: (node) => (base.S.items || []).find((m) => String(m.mid) === String(node && node.dataset.mid)) || null,
    windowResyncing: false,
    appendLive: (items) => base.appended.push.apply(base.appended, items),
    scrollToBottom: () => {}, scheduleMarkRead: () => {},
    pillAdd: (items) => base.pilled.push.apply(base.pilled, items),
    groupById: () => null, previewText: () => "", renderGroups: () => {},
    toast: (msg) => base.toasts.push(msg),
    setTimeout: () => 0, clearTimeout: () => {},
    console: console,
    CSS: { escape: (s) => String(s) },
    prepended: [], appended: [], badges: [], toasts: [], pilled: [],
    nodes: {}, requests: [], answers: [], rendered: 0,
    api: async (url, o) => {
      base.requests.push({ url: url, opts: o || {} });
      if (!base.answers.length) return { items: [] };
      const nxt = base.answers.shift();
      return nxt;
    },
  };
  const ctx = vm.createContext(base);
  (opts.fns || []).forEach((n) => vm.runInContext(extract(n), ctx));
  return base;
}

const tests = [];
function test(name, fn) { tests.push([name, fn]); }

const tick = () => new Promise((r) => setImmediate(r));

// ── 发送面板（composer）测试夹具 ─────────────────────────
// app.js 里的 CP 是模块级 const，vm 沙箱里自带一份；抽出的函数其余依赖全部用桩
// （不连后端、不碰真实群聊/真实文件，上传由测试自己 resolve/reject）。
function makeComposerCtx(opts) {
  opts = opts || {};
  const els = {};
  const base = {
    S: Object.assign({
      merge: false, mergeGids: [111, 222], current: 111, mode: "live",
      loading: false, items: [], mids: new Set(), groupCache: {}, send: { enabled: true },
    }, opts.S || {}),
    CP: { enabled: true, gid: 0, busy: false, pumping: false, queue: [] },
    viewGen: opts.viewGen == null ? 1 : opts.viewGen,
    readGen: opts.readGen == null ? 0 : opts.readGen,
    sc: { scrollTop: 0, scrollHeight: 1000, clientHeight: 600,
          getBoundingClientRect: () => ({ top: 0, bottom: 600 }) },
    els,
    $: (id) => (els[id] || (els[id] = {
      value: "", textContent: "", disabled: false,
      classList: { contains: () => false, add() {}, remove() {}, toggle() {} },
    })),
    api: async (url, o) => {
      base.requests.push({ url, opts: o || {} });
      if (!base.answers.length) return {};
      return base.answers.shift();
    },
    answers: [], requests: [], status: [], toasts: [], returnLive: [],
    appended: [], scrollCalls: 0, marked: 0,
    selectCalls: [], mergeCalls: [], uploads: [], pumpCalls: 0,
    appendLive: (items, stick) => base.appended.push({ items: items.slice(), stick: !!stick }),
    scrollToBottom: () => { base.scrollCalls += 1; },
    scheduleMarkRead: () => { base.marked += 1; },
    groupById: (gid) => ({ gid: Number(gid), name: "g" + gid }),
    previewText: () => "",
    renderGroups: () => {},
    toast: (m) => base.toasts.push(m),
    setTimeout: () => 0, clearTimeout: () => {},
    cpResize: () => {}, cpCloseEmoji: () => {},
    cpSetStatus: (msg, cls) => base.status.push([msg, cls]),
    cpSyncSendBtn: () => {},
    refreshComposer: () => {},
    localStorage: { getItem: () => "", setItem: () => {} },
    cpPump: () => { base.pumpCalls += 1; },
    cpUploadOne: (job) => new Promise((resolve, reject) => base.uploads.push({ job, resolve, reject })),
    cpReturnLive: (gid) => base.returnLive.push([Number(gid) || 0]),
    selectGroup: (gid, o) => { base.selectCalls.push([Number(gid), o || {}]); },
    selectMerge: (o) => { base.mergeCalls.push(o || {}); },
    console,
  };
  const ctx = vm.createContext(base);
  (opts.fns || []).forEach((n) => vm.runInContext(extract(n), ctx));
  return base;
}

// 发送 + 引用跳转共用的沙箱：真实 cpSendText / jumpToQuoteInner，其余桩掉。
function makeSendJumpCtx(opts) {
  opts = opts || {};
  const c = makeComposerCtx({
    S: Object.assign({
      mode: "context", current: 111, merge: false, items: [], mids: new Set(),
      hasMore: true, hasMoreDown: true, jumpStack: [],
      groupCache: { 111: { items: [], mids: new Set(), pending: 0 } },
    }, opts.S || {}),
    viewGen: opts.viewGen == null ? 7 : opts.viewGen,
    fns: ["cpTargetGid", "cpViewSnap", "cpViewSame", "cpCacheAdd", "cpReceive",
          "cpReturnLive", "cpSendText", "qItemFromBtn", "captureView", "captureSource",
          "jumpLog", "pushJumpFrame", "jumpToQuoteInner"],
  });
  c.jumpEpoch = 0;
  c.qResEpoch = 0;
  c.jumpBusy = false;
  c.jumpPending = false;
  c.JUMP_LOG = [];
  c.JUMP_MAX = 8;
  c.pillCount = 0;
  c.pillPending = new Set();
  c.nearBottom = () => false;
  c.origin = { mid: "origin-1", gid: 111 };
  c.qCacheGet = () => c.origin;
  c.resolveQuoteOne = async () => c.origin;
  c.pillReveal = () => null;
  c.jumpScrolls = 0;
  c.scrollToMsg = () => { c.jumpScrolls += 1; };
  c.flashNode = () => {};
  c.closeRecallPop = () => {};
  c.scheduleQuoteResolve = () => {};
  c.updateJumpBack = () => {};
  c.contextJump = async () => { c.contextJumped = true; return true; };
  c.CSS = { escape: (s) => String(s) };
  return c;
}

test("cpQueueFiles：入队固化目标群，首个附件挂起时切群也不改目标", async () => {
  const c = makeComposerCtx({ fns: ["cpKindOf", "cpTargetGid", "cpViewSnap", "cpQueueFiles", "cpPump", "cpViewSame"] });
  c.cpQueueFiles([{ name: "A.txt", size: 10 }, { name: "B.txt", size: 20 }], "file");
  // cpQueueFiles 会同步启动队列：此时 A 已被取出上传，B 还在队列里
  assert.strictEqual(c.uploads[0].job.gid, 111, "入队时就要固化目标群");
  assert.deepStrictEqual(c.CP.queue.map((j) => j.gid), [111]);
  await tick();
  assert.strictEqual(c.uploads.length, 1, "A 开始上传");
  // 上传 A 期间切到群 222（合并视图的下拉目标也改成 222）
  c.S.current = 222; c.CP.gid = 222;
  c.uploads[0].resolve({ ok: true, name: "A.txt" });
  await tick(); await tick();
  assert.strictEqual(c.uploads.length, 2);
  assert.strictEqual(c.uploads[1].job.gid, 111, "B 也必须发到入队时的 111");
  c.uploads[1].resolve({ ok: true, name: "B.txt" });
  for (let i = 0; i < 4; i++) await tick();
  assert.strictEqual(c.CP.pumping, false);
  assert.strictEqual(c.CP.queue.length, 0);
});

test("cpQueueFiles：合并视图切换目标只影响新批次", () => {
  const c = makeComposerCtx({ fns: ["cpKindOf", "cpTargetGid", "cpViewSnap", "cpQueueFiles"] });   // cpPump 用桩，不启动队列
  c.S.merge = true;
  c.S.mergeGids = [111, 222];
  c.CP.gid = 111;
  c.cpQueueFiles([{ name: "C.txt", size: 3 }], "file");
  c.CP.gid = 222;                                  // 下拉框切到 222
  c.cpQueueFiles([{ name: "D.txt", size: 4 }], "file");
  assert.deepStrictEqual(c.CP.queue.map((j) => j.gid), [111, 222],
                         "已排队的保持原目标，新批次才用新目标");
  assert.strictEqual(c.pumpCalls, 2);
});

test("cpQueueFiles：没有有效目标群时拒绝入队", () => {
  const c = makeComposerCtx({ fns: ["cpKindOf", "cpTargetGid", "cpViewSnap", "cpQueueFiles"] });
  c.S.merge = true;
  c.S.mergeGids = [];                              // 合并视图没有可选的群
  c.CP.gid = 0;
  c.cpQueueFiles([{ name: "E.txt", size: 1 }], "file");
  assert.strictEqual(c.CP.queue.length, 0);
  assert.strictEqual(c.pumpCalls, 0);
  assert.ok(c.toasts.some((t) => t.includes("目标群")), c.toasts.join("|"));
});

test("cpSendText：等待期间输入的新草稿不被清空，也不被自动跳转覆盖", async () => {
  const c = makeComposerCtx({ fns: ["cpTargetGid", "cpViewSnap", "cpViewSame", "cpCacheAdd", "cpReceive", "cpReturnLive", "cpSendText"] });
  c.S.mode = "context";                 // 上下文视图：正常完成本来会「返回实时」
  const ta = c.$("cp-text");
  ta.value = "first text";
  let release;
  c.answers.push(new Promise((r) => { release = r; }));
  const running = c.cpSendText();
  await tick();
  ta.value = "second draft";            // 等待期间开始写下一句
  release({ item: { mid: "m-1", gid: 111, ts: 1000, text: "first text" } });
  await running;
  assert.strictEqual(ta.value, "second draft", "新草稿不能被旧请求的完成回调清空");
  assert.strictEqual(c.selectCalls.length, 0, "用户正在写新草稿，不能把视图切走");
  assert.strictEqual(c.scrollCalls, 0);
  assert.strictEqual(c.appended.length, 0, "上下文视图不该往当前列表追加");
});

test("cpSendText：实时视图里等待期间写新草稿 → 上屏但不抢滚动", async () => {
  const c = makeComposerCtx({ fns: ["cpTargetGid", "cpViewSnap", "cpViewSame", "cpCacheAdd", "cpReceive", "cpReturnLive", "cpSendText"] });
  const ta = c.$("cp-text");
  ta.value = "one";
  let release;
  c.answers.push(new Promise((r) => { release = r; }));
  const running = c.cpSendText();
  await tick();
  ta.value = "two";
  release({ item: { mid: "m-live", gid: 111, ts: 1100 } });
  await running;
  assert.deepStrictEqual(c.S.items.map((m) => m.mid), ["m-live"], "消息仍要上屏");
  assert.strictEqual(c.appended.length, 1);
  assert.strictEqual(c.appended[0].stick, false, "用户正在写新草稿，不自动贴底");
  assert.strictEqual(c.scrollCalls, 0);
});

test("cpSendText：上游明确拒绝 → 不显示已发送、不清草稿", async () => {
  const c = makeComposerCtx({ fns: ["cpTargetGid", "cpViewSnap", "cpViewSame", "cpCacheAdd", "cpReceive", "cpReturnLive", "cpSendText"] });
  c.S.mode = "context";
  const ta = c.$("cp-text");
  ta.value = "keep me";
  const err = new Error("发送消息失败：result=false; error_code=99999");
  err.code = "send_failed";
  c.answers.push(Promise.reject(err));
  await c.cpSendText();
  assert.strictEqual(ta.value, "keep me", "明确拒绝不能清草稿");
  assert.ok(!c.status.some((s) => String(s[0]).includes("已发送")),
            "明确拒绝不能显示已发送：" + JSON.stringify(c.status));
  assert.ok(c.toasts.some((t) => t.includes("发送失败")), c.toasts.join("|"));
  assert.strictEqual(c.CP.busy, false);
});

test("cpSendText：结果未确认 → 保留草稿并提示核对，不自动重发", async () => {
  const c = makeComposerCtx({ fns: ["cpTargetGid", "cpViewSnap", "cpViewSame", "cpCacheAdd", "cpReceive", "cpReturnLive", "cpSendText"] });
  const ta = c.$("cp-text");
  ta.value = "maybe sent";
  const err = new Error("发送消息结果未确认：微博没有返回消息 ID。请到群里核对是否已发出，确认没发出再重发（不要连续重试）");
  err.code = "send_unconfirmed";
  c.answers.push(Promise.reject(err));
  await c.cpSendText();
  assert.strictEqual(ta.value, "maybe sent", "结果未知不能自动清草稿后重发");
  assert.ok(c.status.some((s) => String(s[0]).includes("待核对")), JSON.stringify(c.status));
  assert.ok(c.toasts.some((t) => t.includes("核对")), c.toasts.join("|"));
  assert.strictEqual(c.selectCalls.length, 0, "结果未知不能动视图");
});

test("cpSendText：发送失败保留草稿且不动视图", async () => {
  const c = makeComposerCtx({ fns: ["cpTargetGid", "cpViewSnap", "cpViewSame", "cpCacheAdd", "cpReceive", "cpReturnLive", "cpSendText"] });
  c.S.mode = "context";
  const ta = c.$("cp-text");
  ta.value = "keep me";
  c.answers.push(Promise.reject(new Error("网络错误")));
  await c.cpSendText();
  assert.strictEqual(ta.value, "keep me", "失败不能清草稿");
  assert.strictEqual(c.selectCalls.length, 0);
  assert.strictEqual(c.CP.busy, false, "失败后要恢复可发送状态");
  assert.ok(c.toasts.some((t) => t.includes("发送失败")), c.toasts.join("|"));
});

test("cpSendText：上游成功但本地归档待补 → 仍算已发送，明确提示待补", async () => {
  const c = makeComposerCtx({ fns: ["cpTargetGid", "cpViewSnap", "cpViewSame", "cpCacheAdd", "cpReceive", "cpReturnLive", "cpSendText"] });
  c.S.mode = "live";
  const ta = c.$("cp-text");
  ta.value = "sent already";
  c.answers.push({ ok: true, mid: "1008", item: null,
                   archived: false, archive_pending: true, archive_error: "DBWriteError" });
  await c.cpSendText();
  assert.strictEqual(ta.value, "", "发送已确认成功，草稿可以清");
  assert.ok(c.status.some((s) => String(s[0]).includes("本地归档待补")), JSON.stringify(c.status));
  assert.ok(c.toasts.some((t) => t.includes("请勿重复发送")), c.toasts.join("|"));
  assert.ok(!c.toasts.some((t) => t.includes("发送失败")), "不能把已成功的发送报成可重发的失败");
});

test("cpSendText：发送期间切群，迟到的完成只并缓存、不拉回发送群", async () => {
  const c = makeComposerCtx({ fns: ["cpTargetGid", "cpViewSnap", "cpViewSame", "cpCacheAdd", "cpReceive", "cpReturnLive", "cpSendText"] });
  c.S.mode = "context"; c.S.current = 111;
  c.S.groupCache = { 111: { items: [], mids: new Set(), pending: 0 } };
  const ta = c.$("cp-text");
  ta.value = "hello";
  let release;
  c.answers.push(new Promise((r) => { release = r; }));
  const running = c.cpSendText();
  await tick();
  c.S.current = 222; c.viewGen += 1;    // 切到群 222 的上下文（selectGroup/openContext 会 viewGen++）
  release({ item: { mid: "m-2", gid: 111, ts: 2000, text: "hello" } });
  await running;
  assert.strictEqual(ta.value, "", "没有新草稿时仍应清空发出去的那一版");
  assert.strictEqual(c.selectCalls.length, 0, "旧请求完成不能把视图拉回 111");
  assert.strictEqual(c.S.items.length, 0, "A 群的消息不能塞进 B 群视图");
  assert.deepStrictEqual(c.S.groupCache[111].items.map((m) => m.mid), ["m-2"], "要并进 111 的缓存");
  assert.strictEqual(c.S.groupCache[111].pending, 1);
  // 实时通道再推同一条：缓存里不能出现两次
  c.cpReceive([{ mid: "m-2", gid: 111, ts: 2000 }], 111, null, true);
  assert.strictEqual(c.S.groupCache[111].items.length, 1);
});

test("cpSendText：上下文里发送完成且没切视图 → 正常返回实时", async () => {
  const c = makeComposerCtx({ fns: ["cpTargetGid", "cpViewSnap", "cpViewSame", "cpCacheAdd", "cpReceive", "cpReturnLive", "cpSendText"] });
  c.S.mode = "context"; c.S.current = 111;
  c.S.groupCache = { 111: { items: [], mids: new Set(), pending: 0 } };
  const ta = c.$("cp-text");
  ta.value = "hi";
  let release;
  c.answers.push(new Promise((r) => { release = r; }));
  const running = c.cpSendText();
  release({ item: { mid: "m-3", gid: 111, ts: 2100 } });
  await running;
  assert.strictEqual(c.selectCalls.length, 1);
  assert.strictEqual(c.selectCalls[0][0], 111);
  assert.strictEqual(c.selectCalls[0][1].reason, "send");
  assert.strictEqual(ta.value, "");
});

test("cpSendText：等待期间就地引用跳转 → 旧发送完成不结束历史阅读", async () => {
  const c = makeSendJumpCtx();
  const ta = c.$("cp-text");
  ta.value = "sending while reading";
  let release;
  c.answers.push(new Promise((r) => { release = r; }));
  const running = c.cpSendText();
  await tick();

  // 等待发送响应期间，用户点引用按钮，原消息就在当前上下文窗口里 → 就地跳转
  const node = {
    dataset: { mid: "origin-1" },
    getClientRects: () => [{}],
    getBoundingClientRect: () => ({ top: 1000, bottom: 1040, left: 0, right: 100 }),
    classList: { add() {}, remove() {} },
  };
  c.listEl = {
    querySelector: (sel) => (String(sel).includes("origin-1") ? node : null),
    querySelectorAll: () => [],
  };
  const btn = {
    dataset: { qid: "q1", qtext: "被引用的原文", qsrc: "m-src", qts: "1", qgid: "111" },
    classList: { add() {}, remove() {} },
    closest: () => null,
  };
  const gen0 = c.viewGen, ep0 = c.jumpEpoch, qep0 = c.qResEpoch;
  await c.jumpToQuoteInner(btn);

  assert.strictEqual(c.S.jumpStack.length, 1, "就地跳转仍要压返回记录");
  assert.strictEqual(c.S.jumpStack[0].mid, "m-src");
  assert.strictEqual(c.viewGen, gen0, "就地跳转不该改视图代次（别打断在途加载）");
  assert.strictEqual(c.readGen, 1, "要留下能辨别主动阅读导航的代次");
  assert.strictEqual(c.jumpEpoch, ep0, "不能清掉引用返回栈/在途跳转");
  assert.strictEqual(c.qResEpoch, qep0);
  assert.strictEqual(c.jumpScrolls, 1);

  release({ ok: true, mid: "1008", item: { mid: "sent-1", gid: 111, ts: 2000 } });
  await running;

  assert.strictEqual(c.selectCalls.length, 0, "旧发送完成不能把用户拉回实时");
  assert.strictEqual(c.mergeCalls.length, 0);
  assert.strictEqual(c.S.items.length, 0, "上下文视图不能改当前窗口");
  assert.deepStrictEqual(c.S.groupCache[111].items.map((m) => m.mid), ["sent-1"],
                         "发送结果仍要落进正确群的缓存");
  assert.strictEqual(c.S.jumpStack.length, 1, "用户还在历史阅读，返回栈不能被发送完成清掉");
});

test("cpSendText：实时视图就地跳转 → 结果仍上屏但最新位置不被抢", async () => {
  const c = makeSendJumpCtx({ S: { mode: "live" } });
  const ta = c.$("cp-text");
  ta.value = "live send";
  let release;
  c.answers.push(new Promise((r) => { release = r; }));
  const running = c.cpSendText();
  await tick();
  const node = {
    dataset: { mid: "origin-2" },
    getClientRects: () => [{}],
    getBoundingClientRect: () => ({ top: 1000, bottom: 1040, left: 0, right: 100 }),
    classList: { add() {}, remove() {} },
  };
  c.origin = { mid: "origin-2", gid: 111 };
  c.listEl = {
    querySelector: (sel) => (String(sel).includes("origin-2") ? node : null),
    querySelectorAll: () => [],
  };
  const btn = {
    dataset: { qid: "q2", qtext: "原文", qsrc: "m-src-2", qts: "2", qgid: "111" },
    classList: { add() {}, remove() {} },
    closest: () => null,
  };
  await c.jumpToQuoteInner(btn);
  release({ ok: true, mid: "1009", item: { mid: "sent-2", gid: 111, ts: 2000 } });
  await running;

  assert.deepStrictEqual(c.S.items.map((m) => m.mid), ["sent-2"], "当前正确窗口仍要更新");
  assert.strictEqual(c.appended.length, 1);
  assert.strictEqual(c.appended[0].stick, false, "用户刚跳到历史消息，不能自动贴底");
  assert.strictEqual(c.scrollCalls, 0);
  assert.strictEqual(c.selectCalls.length, 0);
});

test("cpPump：切换合并发送目标后，旧批次完成不抢导航、job.gid 保持", async () => {
  const c = makeComposerCtx({
    S: { mode: "context", merge: true, mergeGids: [111, 222], current: 111 },
    fns: ["cpKindOf", "cpTargetGid", "cpViewSnap", "cpSetTarget", "cpQueueFiles",
          "cpPump", "cpViewSame", "cpReturnLive"],
  });
  c.CP.gid = 111;
  c.cpQueueFiles([{ name: "A.txt", size: 10 }], "file");
  await tick();
  assert.strictEqual(c.uploads[0].job.gid, 111, "入队时固化目标");

  c.cpSetTarget(222);                    // 用户换了合并视图的发送目标
  assert.strictEqual(c.readGen, 1);
  assert.strictEqual(c.CP.gid, 222);

  c.uploads[0].resolve({ ok: true, name: "A.txt" });
  for (let i = 0; i < 4; i++) await tick();
  assert.strictEqual(c.selectCalls.length, 0, "旧批次完成不能结束当前上下文阅读");
  assert.strictEqual(c.mergeCalls.length, 0);

  // 新批次按新目标发送；它完成时仍允许正常返回实时
  c.cpQueueFiles([{ name: "B.txt", size: 10 }], "file");
  await tick();
  assert.strictEqual(c.uploads[1].job.gid, 222);
  c.uploads[1].resolve({ ok: true, name: "B.txt" });
  for (let i = 0; i < 4; i++) await tick();
  assert.strictEqual(c.mergeCalls.length, 1, "新批次完成仍应正常返回实时");
});

test("cpSendText：同一实时视图里发送结果只上屏一次", async () => {
  const c = makeComposerCtx({ fns: ["cpTargetGid", "cpViewSnap", "cpViewSame", "cpCacheAdd", "cpReceive", "cpReturnLive", "cpSendText"] });
  const ta = c.$("cp-text");
  ta.value = "yo";
  let release;
  c.answers.push(new Promise((r) => { release = r; }));
  const running = c.cpSendText();
  release({ item: { mid: "m-4", gid: 111, ts: 2200 } });
  await running;
  assert.deepStrictEqual(c.S.items.map((m) => m.mid), ["m-4"]);
  assert.strictEqual(c.appended.length, 1);
  assert.strictEqual(c.appended[0].stick, true);
  assert.strictEqual(c.scrollCalls, 1);
  c.cpReceive([{ mid: "m-4", gid: 111, ts: 2200 }], 111, null, true);   // 实时通道重复推送
  assert.strictEqual(c.S.items.length, 1, "同一条消息不能进列表两次");
});

test("cpReceive：发起视图已过期时数据仍上屏但不自动贴底", () => {
  const c = makeComposerCtx({ fns: ["cpViewSnap", "cpViewSame", "cpCacheAdd", "cpReceive"] });
  const snap = c.cpViewSnap(111);       // 发起时在 111 实时视图
  c.viewGen += 1;                       // 期间搜索/跳转后又回到同一群
  c.cpReceive([{ mid: "m-5", gid: 111, ts: 2300 }], 111, snap);
  assert.deepStrictEqual(c.S.items.map((m) => m.mid), ["m-5"], "数据不能丢");
  assert.strictEqual(c.appended[0].stick, false, "视图代次变了就不抢滚动");
  assert.strictEqual(c.scrollCalls, 0);
});

test("cpPump：附件失败不转向别群，后续仍发原目标", async () => {
  const c = makeComposerCtx({ fns: ["cpKindOf", "cpTargetGid", "cpViewSnap", "cpQueueFiles", "cpPump", "cpViewSame"] });
  c.cpQueueFiles([{ name: "A.txt", size: 10 }, { name: "B.txt", size: 10 }], "file");
  await tick();
  c.S.current = 222; c.CP.gid = 222;               // 失败期间用户切了群
  c.uploads[0].reject(new Error("上传失败（HTTP 500）"));
  await tick(); await tick();
  assert.strictEqual(c.uploads.length, 2, "失败后继续下一项");
  assert.strictEqual(c.uploads[1].job.gid, 111, "不能因为当前视图是 222 就改投 222");
  c.uploads[1].resolve({ ok: true, name: "B.txt" });
  for (let i = 0; i < 4; i++) await tick();
  assert.strictEqual(c.CP.queue.length, 0);
  assert.strictEqual(c.CP.pumping, false);
  assert.ok(c.toasts.some((t) => t.includes("发送失败")), c.toasts.join("|"));
});

test("cpPump：上传完成时已切到别的视图 → 不返回实时、不拉走阅读视图", async () => {
  const c = makeComposerCtx({ fns: ["cpKindOf", "cpTargetGid", "cpViewSnap", "cpViewSame", "cpQueueFiles", "cpPump"] });
  c.S.mode = "context"; c.S.current = 111;
  c.cpQueueFiles([{ name: "A.txt", size: 10 }], "file");
  await tick();
  // 大文件上传期间用户切到群 222 的上下文
  c.S.current = 222; c.viewGen += 1;
  c.uploads[0].resolve({ ok: true, name: "A.txt" });
  for (let i = 0; i < 4; i++) await tick();
  assert.strictEqual(c.CP.pumping, false);
  assert.strictEqual(c.selectCalls.length, 0, "后台队列完成不能把视图拉回发送群");
  assert.strictEqual(c.returnLive.length, 0);
});

test("cpPump：上传完成时仍在发起视图 → 正常返回实时", async () => {
  const c = makeComposerCtx({ fns: ["cpKindOf", "cpTargetGid", "cpViewSnap", "cpViewSame", "cpQueueFiles", "cpPump", "cpReturnLive"] });
  c.S.mode = "context"; c.S.current = 111;
  c.cpQueueFiles([{ name: "A.txt", size: 10 }], "file");
  await tick();
  c.uploads[0].resolve({ ok: true, name: "A.txt" });
  for (let i = 0; i < 4; i++) await tick();
  assert.strictEqual(c.selectCalls.length, 1);
  assert.strictEqual(c.selectCalls[0][0], 111, "仍在原上下文视图：发完回实时");
  assert.strictEqual(c.selectCalls[0][1].reason, "send");
});

test("loadOlder：切群后迟到的响应被丢弃", async () => {
  const c = makeCtx({ fns: ["scopeQS", "loadOlder"] });
  const a = item(111, 100), older = item(111, 90);
  c.S.items = [a];
  c.S.mids = new Set([String(a.mid)]);
  let release;
  c.answers.push(new Promise((r) => { release = r; }));
  const running = c.loadOlder();
  c.S.current = 222;                     // 请求在飞时切到 B 群
  release({ items: [older] });
  await running;
  assert.strictEqual(c.prepended.length, 0, "A 群的旧消息不能追加进 B 群");
  assert.strictEqual(c.S.items.length, 1);
  assert.strictEqual(c.S.loading, false, "丢弃后必须复位 loading");
});

test("loadOlder：同群正常追加", async () => {
  const c = makeCtx({ fns: ["scopeQS", "loadOlder"] });
  const a = item(111, 100), older = item(111, 90);
  c.S.items = [a];
  c.S.mids = new Set([String(a.mid)]);
  c.answers.push({ items: [older] });
  await c.loadOlder();
  assert.strictEqual(c.prepended.length, 1);
  assert.strictEqual(c.S.items.length, 2);
});

test("readPositionsByGid：停在底部也不把浮标里的新消息算已读", async () => {
  const c = makeCtx({ fns: ["readPositionsByGid"] });
  const a = item(111, 100), b = item(111, 200);   // b 是"视口下方"的新消息
  c.S.items = [a, b];
  c.nearBottom = () => true;                     // 旧逻辑会直接 forEach 全算已读
  c.pillPending.add(String(b.mid));
  const pos = c.readPositionsByGid();
  assert.strictEqual(pos.get(111), a.ts, "待看的新消息不能推进已读水位");
});

test("doMarkRead：已读结果按发起请求时的群写回", async () => {
  const c = makeCtx({ fns: ["readPositionsByGid", "doMarkRead", "applyUnreadRead"] });
  c.S.current = 111;
  const a = item(111, 100), b = item(111, 200);
  c.S.items = [a, b];
  c.S.mids = new Set([a.mid, b.mid].map(String));
  c.nearBottom = () => true;
  let release;
  c.answers.push(new Promise((r) => { release = r; }));
  const running = c.doMarkRead();
  c.S.current = 222;                     // 请求在飞时切群
  release({ ts: 250 });
  await running;
  assert.strictEqual(c.S.read[111], 250, "A 群的已读水位要记在 A 群");
  assert.strictEqual(c.S.read[222], undefined, "不能覆盖 B 群的页面状态");
  const body = JSON.parse(c.requests[0].opts.body);
  assert.strictEqual(body.gid, 111);
  assert.strictEqual(body.ts, 200);
});

test("doMarkRead：合并视图停在上方时按各群实际浏览位置推进", async () => {
  const c = makeCtx({ fns: ["readPositionsByGid", "doMarkRead", "applyUnreadRead"] });
  c.S.merge = true;
  c.S.current = 111;
  const a1 = item(111, 10), a2 = item(111, 20), a3 = item(111, 30);
  const b1 = item(222, 100), b2 = item(222, 200);
  c.S.items = [a1, a2, a3, b1, b2];
  c.S.mids = new Set(c.S.items.map((m) => String(m.mid)));
  c.nearBottom = () => false;            // 用户停在上方（视口下沿 600）
  const tops = new Map([[a1.mid, 10], [a2.mid, 100], [a3.mid, 700],
                        [b1.mid, 50], [b2.mid, 900]]);
  c.pillNode = (mid) => ({ getBoundingClientRect: () => ({ top: tops.get(String(mid)) }) });
  c.answers.push({ ts: 20 }, { ts: 100 });
  await c.doMarkRead();
  const byGid = {};
  c.requests.forEach((r) => { const b = JSON.parse(r.opts.body); byGid[b.gid] = b.ts; });
  assert.strictEqual(byGid[111], 20, "应按看过的 20 推进，而不是列表末尾的 30");
  assert.strictEqual(byGid[222], 100, "应按看过的 100 推进，而不是列表末尾的 200");
});

test("gapSync：积压超过单页时继续补载，第二页带 after_id", async () => {
  const c = makeCtx({ fns: ["scopeQS", "gapSync"] });
  const base = item(111, 1000);
  c.S.items = [base];
  c.S.mids = new Set([String(base.mid)]);
  const page1 = [], page2 = [];
  for (let i = 0; i < 300; i++) page1.push(item(111, 1001 + i));
  for (let i = 0; i < 40; i++) page2.push(item(111, 2001 + i));
  c.answers.push({ items: page1 }, { items: page2 });
  await c.gapSync();
  assert.strictEqual(c.requests.length, 2, "300 条拉满后必须再拉一页");
  assert.ok(/after_id=\d+/.test(c.requests[1].url), "第二页必须带 after_id 游标");
  assert.strictEqual(c.appended.length, 340);
  assert.strictEqual(c.S.items.length, 341);
});

test("gapSync：切群后迟到的响应整批丢弃", async () => {
  const c = makeCtx({ fns: ["scopeQS", "gapSync"] });
  const base = item(111, 1000);
  c.S.items = [base];
  c.S.mids = new Set([String(base.mid)]);
  let release;
  c.answers.push(new Promise((r) => { release = r; }));
  const running = c.gapSync();
  c.S.current = 222;
  release({ items: [item(111, 1001)] });
  await running;
  assert.strictEqual(c.appended.length, 0, "A 群消息不能塞进 B 群视图");
  assert.strictEqual(c.S.items.length, 1);
});

test("gapSync：合并视图里任一 gid 变化都算换视图", async () => {
  const c = makeCtx({ fns: ["scopeQS", "gapSync"] });
  c.S.merge = true;
  c.S.mergeGids = [111, 222];
  const base = item(111, 1000);
  c.S.items = [base];
  c.S.mids = new Set([String(base.mid)]);
  let release;
  c.answers.push(new Promise((r) => { release = r; }));
  const running = c.gapSync();
  c.S.mergeGids = [111, 333];            // 合并的另一半换了
  release({ items: [item(111, 1001)] });
  await running;
  assert.strictEqual(c.appended.length, 0);
});

test("loadNewer：上下文模式带 after_id 续载", async () => {
  const c = makeCtx({ fns: ["scopeQS", "loadNewer"] });
  c.S.mode = "context";
  const a = item(111, 100);
  c.S.items = [a];
  c.S.mids = new Set([String(a.mid)]);
  c.answers.push({ items: [] });
  await c.loadNewer();
  assert.ok(c.requests[0].url.indexOf("after_id=" + a.id) >= 0,
            "只用 after_ts 会在同毫秒消息上原地打转");
});


test("resyncWindow：补进窗口内部的消息（第 1、3 条之间补第 2 条）", async () => {
  const c = makeCtx({ fns: ["scopeQS", "resyncWindow"] });
  const m1 = item(111, 100), m3 = item(111, 300), m2 = item(111, 200);
  c.S.items = [m1, m3];
  c.S.mids = new Set([String(m1.mid), String(m3.mid)]);
  c.answers.push({ items: [m1, m2, m3] });
  const n = await c.resyncWindow();
  assert.strictEqual(n, 1, "窗口内部缺的 1 条要补进来");
  assert.deepStrictEqual(c.S.items.map((m) => m.ts), [100, 200, 300],
                         "补进来的消息要按时间插到中间，不能推到末尾");
  assert.strictEqual(c.rendered, 1, "补洞后要重渲染");
});

test("resyncWindow：期间切群则整批丢弃", async () => {
  const c = makeCtx({ fns: ["scopeQS", "resyncWindow"] });
  const m1 = item(111, 100), m3 = item(111, 300);
  c.S.items = [m1];
  c.S.mids = new Set([String(m1.mid)]);
  let release;
  c.answers.push(new Promise((r) => { release = r; }));
  const running = c.resyncWindow();
  c.S.current = 222;
  release({ items: [m1, m3] });
  await running;
  assert.strictEqual(c.S.items.length, 1);
  assert.strictEqual(c.rendered, 0);
});

test("syncToastText：partial 不能显示成「已补齐」", async () => {
  const c = makeCtx({ fns: ["syncToastText"] });
  const ok = c.syncToastText({ auto: true, new: 12, status: "ok" });
  const partial = c.syncToastText({ auto: true, new: 12, status: "partial" });
  assert.strictEqual(ok, "已自动补齐 12 条消息");
  assert.ok(partial.indexOf("还没补完") >= 0, partial);
  assert.strictEqual(c.syncToastText({ auto: true, new: 0, status: "ok" }), "");
});


test("resyncWindow：窗口 400 条时也能补到 300 条之外的空洞", async () => {
  const c = makeCtx({ fns: ["scopeQS", "resyncWindow"] });
  const all = [];
  for (let ts = 1001; ts <= 1400; ts++) all.push(item(111, ts));
  const hole = all.find((m) => m.ts === 1100);
  c.S.items = all.filter((m) => m !== hole);          // 页面有 399 条，缺 ts=1100
  c.S.mids = new Set(c.S.items.map((m) => String(m.mid)));
  const page1 = all.filter((m) => m.ts >= 1101);      // 最新 300 条
  const page2 = all.filter((m) => m.ts >= 1002 && m.ts <= 1100);   // 再往回 99 条（含空洞）
  c.answers.push({ items: page1 }, { items: page2 });
  const n = await c.resyncWindow();
  assert.strictEqual(n, 1, "300 条之外的空洞也要补进来");
  assert.strictEqual(c.requests.length, 2, "400 条的窗口必须翻两页");
  assert.ok(/before_ts=/.test(c.requests[1].url), "第二页要带 before_ts 游标");
  assert.deepStrictEqual(c.S.items.map((m) => m.ts),
                         Array.from({ length: 400 }, (_, i) => 1001 + i));
});


test("resyncWindow：窗口开头补入 2 条（与最早一条同毫秒）也要补齐", async () => {
  const c = makeCtx({ fns: ["scopeQS", "resyncWindow"] });
  const all = [];
  for (let ts = 1001; ts <= 1400; ts++) all.push(item(111, ts));
  c.S.items = all.slice();
  c.S.mids = new Set(c.S.items.map((m) => String(m.mid)));
  const anchor = all[0];
  const newest = all[all.length - 1];
  // 数据库在窗口开头又补进 2 条（与锚点同毫秒、id 更大）
  const extra = [item(111, 1001), item(111, 1001)];
  const db = all.concat(extra);
  // 复现旧实现的问题：按「条数」拉最新 400 条只看到其中 1 条
  //（2 条都挤在窗口开头，窗口整体上移把较老的那条挤出范围）
  const newest400 = pageOf(db, 1e15, 1e15, 400);
  const seenByCount = newest400.filter((m) => !c.S.mids.has(String(m.mid))).length;
  assert.strictEqual(seenByCount, 1, "夹具自检：按条数只能看到 1 条（这就是旧 bug）");
  const p1 = pageOf(db, newest.ts, newest.id, 300);
  const p2 = pageOf(db, p1[0].ts, p1[0].id, 220);
  c.answers.push({ items: p1 }, { items: p2 });
  const n = await c.resyncWindow();
  assert.strictEqual(n, 2, "两条都要补进来");
  assert.strictEqual(c.S.items.length, 402);
  assert.strictEqual(c.S.items[0], anchor, "锚点仍在最前");
  assert.deepStrictEqual([c.S.items[1], c.S.items[2]], [extra[0], extra[1]]);
  assert.strictEqual(c.S.items[2].ts, 1001);
});


test("gapSync：采集期间实时推送推来同一批消息，不能重复上屏", async () => {
  const c = makeCtx({ fns: ["scopeQS", "gapSync"] });
  const base = item(111, 1000);
  c.S.items = [base];
  c.S.mids = new Set([String(base.mid)]);
  const page1 = [];
  for (let i = 0; i < 300; i++) page1.push(item(111, 1001 + i));
  const page2 = [item(111, 1500)];
  let release;
  c.answers.push({ items: page1 });
  c.answers.push(new Promise((r) => { release = r; }));
  const running = c.gapSync();
  // 让第一页先收完、进入第二页等待
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  // 实时通道把第一页里的一条推上屏（模拟 handleEvent("messages")）
  const dup = page1[99];
  c.S.mids.add(String(dup.mid));
  c.S.items.push(dup);
  release({ items: page2 });
  await running;
  const mids = c.S.items.map((m) => String(m.mid));
  assert.strictEqual(new Set(mids).size, mids.length, "同一条消息不能进列表两次");
  assert.strictEqual(mids.length, 302);
});

test("applyUnreadRead：按真正读过的条数递减，不清零", async () => {
  const c = makeCtx({ fns: ["applyUnreadRead"] });
  const g = { gid: 111, unread: 7 };
  c.groupById = (gid) => (Number(gid) === 111 ? g : null);
  c.applyUnreadRead(111, 1);
  assert.strictEqual(g.unread, 6);
  c.applyUnreadRead(111, 99);
  assert.strictEqual(g.unread, 0, "减到 0 为止");
});

test("doMarkRead：2 条只读了第 1 条 → 徽标剩 1（不能清零）", async () => {
  const c = makeCtx({ fns: ["readPositionsByGid", "doMarkRead", "applyUnreadRead"] });
  const a = item(111, 100), b = item(111, 200);
  c.S.items = [a, b];
  c.S.mids = new Set([a.mid, b.mid].map(String));
  c.S.current = 111;
  c.S.read = { 111: 0 };
  c.nearBottom = () => false;
  c.pillNode = (mid) => ({
    getBoundingClientRect: () => ({ top: String(mid) === String(a.mid) ? 10 : 700 }),
  });
  const g = { gid: 111, unread: 2 };
  c.groupById = (gid) => (Number(gid) === 111 ? g : null);
  c.answers.push({ ts: 100 });
  await c.doMarkRead();
  assert.strictEqual(c.S.read[111], 100, "已读水位停在第一条");
  assert.strictEqual(g.unread, 1, "只读了 2 条里的第 1 条 → 还剩 1 条未读");
});

test("mgSummarySeq：汇总条排序键取组内第一条消息（不是被折叠的打招呼）", async () => {
  const c = makeCtx({ fns: ["mgSummarySeq"] });
  c.S.merge = true;
  c.S.mergeGids = [111, 222];
  const msg = (ts, cls) => ({
    dataset: { ts: String(ts) },
    classList: { contains: (x) => x === cls },
  });
  const run = (firstTs, secondTs) => {
    const msgs = [msg(firstTs, "msg")];
    if (secondTs) msgs.push(msg(secondTs, "msg"));
    return {
      classList: { contains: (x) => x === "msg-run" },
      querySelector: (sel) => (sel === ".msg" ? msgs[0] : null),
    };
  };
  const summary = (ts, next) => ({
    getClientRects: () => [{}],
    dataset: { ts: String(ts) },
    nextElementSibling: next || null,
    closest: () => ({ dataset: { gid: "111" } }),
  });
  const s1 = summary(1600, run(1000, 1600));   // 组首 1000，被折叠的打招呼 1600
  const s2 = summary(2500, msg(2000, "msg"));  // 裸消息（无 .msg-run）
  const s3 = summary(3000, null);              // 没有后继 → 退回 dataset.ts
  c.listEl = {
    classList: { contains: (x) => x === "merged-cols" },
    querySelectorAll: (sel) => (sel === ".compact-summary" ? [s1, s2, s3] : []),
  };
  const out = c.mgSummarySeq();
  assert.strictEqual(out.length, 3);
  assert.strictEqual(out[0].ts, 1000, "汇总条必须排在组首之前，否则 margin 会把整组顶下去");
  assert.strictEqual(out[1].ts, 2000);
  assert.strictEqual(out[2].ts, 3000);
});

test("mgSummarySeq：相邻汇总条不打断，找真正的组首（同锚点多条排序稳定）", () => {
  const c = makeCtx({ fns: ["mgSummarySeq", "mgSortKey", "mgCmp", "mgOrdOf", "mgIdOf", "mgMidOf"] });
  c.S.merge = true;
  c.S.mergeGids = [111, 222];
  const head = { dataset: { ts: "2000", mid: "g-head" }, classList: { contains: (x) => x === "msg" } };
  const sum = (next) => ({
    getClientRects: () => [{}],
    dataset: { ts: "9999" },     // 汇总条自己的 ts 是被折叠的招呼：排序键不能取它
    classList: { contains: (x) => x === "compact-summary" },
    nextElementSibling: next,
    closest: () => ({ dataset: { gid: "111" } }),
  });
  const s2 = sum(head), s1 = sum(s2);      // 同一个组首前连着两条汇总条
  c.listEl = {
    classList: { contains: (x) => x === "merged-cols" },
    querySelectorAll: (sel) => (sel === ".compact-summary" ? [s1, s2] : []),
  };
  const out = c.mgSummarySeq();
  assert.strictEqual(out.length, 2);
  out.forEach((r) => {
    assert.ok(r.before, "必须绑定到实际组首（要跳过相邻的汇总条）");
    assert.strictEqual(r.before.ts, 2000);
    assert.strictEqual(r.before.mid, "g-head");
  });
  assert.ok(c.mgCmp(out[0], out[1]) < 0, "同锚点的多条汇总条要按 DOM 先后稳定排序");
  assert.ok(c.mgCmp(out[1], out[0]) > 0);
});

test("appendMergeCols：纯尾追加时定位序列只登记一次（不重复）", () => {
  const c = makeMergeCtx();
  const T = new Date(2026, 10, 27, 12, 0, 0).getTime();
  const d1 = mmsg(111, T, "d1");
  seedMerge(c, [d1]);
  const d2 = mmsg(111, T + 1000, "d2"), d3 = mmsg(111, T + 2000, "d3");
  c.S.items = [d1, d2, d3];
  const ret = c.appendMergeCols([d2, d3]);
  assert.strictEqual(ret, false, "纯尾追加返回 false（调用方自己回填滚动）");
  const nodes = c.S.mgSeq.map((s) => s && s.node);
  assert.strictEqual(new Set(nodes).size, nodes.length, "同一个节点不能重复登记进 S.mgSeq");
  assert.deepStrictEqual(c.S.mgSeq.filter((s) => !s.isSep).map((s) => String(s.m.mid)).sort(),
                         ["d1", "d2", "d3"], "S.mgSeq 里每条消息恰好一次");
  const placed = c.placed[c.placed.length - 1];
  const pn = placed.map((s) => s.node);
  assert.strictEqual(new Set(pn).size, pn.length, "本轮布局序列里也不能重复");
});

test("applyQuoteOrigin：补作者行后显式重排（后台页 RO 不回调也能修正）", async () => {
  const c = makeCtx({ fns: ["applyQuoteOrigin"] });
  c.S.merge = true;
  const text = { kind: "q-text" };
  const btn = { dataset: { qtext: "被引用的文字" }, title: "", classList: { toggle() {} } };
  const body = {
    author: null,
    inserted: null,
    querySelector(sel) {
      if (sel === ":scope > .q-author") return this.author;
      if (sel === ":scope > .q-text") return text;
      if (sel === ":scope > .q-jump") return btn;
      return null;
    },
    insertBefore(node, ref) {
      this.author = node;
      this.inserted = { node, ref };
    },
  };
  const block = {
    classList: { add() {} },
    querySelector: (sel) => (sel === ":scope > .q-body" ? body : null),
  };
  c.document = { querySelectorAll: () => [block] };
  c.CSS = { escape: (s) => String(s) };
  c.listEl = { contains: () => true, classList: { contains: () => true } };
  c.el = (tag, cls) => ({ tag, cls, textContent: "", title: "", classList: { add() {} } });
  c.settleCalls = [];
  c.scheduleMgSettle = (ms) => c.settleCalls.push(ms);

  c.applyQuoteOrigin("q1", { sender_name: "张三" });
  assert.ok(body.inserted, "作者行应插入 .q-body");
  assert.strictEqual(body.inserted.ref, text, "作者行插在引用正文之前");
  assert.strictEqual(body.inserted.node.textContent, "张三：");
  assert.deepStrictEqual(c.settleCalls, [160], "高度变了必须显式重排");

  // 已补过作者：不再重复插入，也不再排一次
  c.applyQuoteOrigin("q1", { sender_name: "张三" });
  assert.deepStrictEqual(c.settleCalls, [160]);

  // 查不到原消息：不插行，不触发重排
  body.author = null;
  c.applyQuoteOrigin("q2", null);
  assert.deepStrictEqual(c.settleCalls, [160]);
});

// ── 合并视图增量渲染测试夹具（极简 DOM）──────────────────
// appendMergeCols / mgAppendNewNodes 直接操作 DOM，这里用只支持测试所需选择器的
// 假节点跑真实代码；布局/分组/折叠用桩，只验证「序列与节点是否一致」。
class FakeEl {
  constructor(tag, cls) {
    this.tagName = String(tag || "div").toUpperCase();
    this._cls = String(cls || "").split(/\s+/).filter(Boolean);
    this.children = [];
    this.parentNode = null;
    this.dataset = {};
    this.style = {};
    this._text = "";
  }
  get className() { return this._cls.join(" "); }
  set className(v) { this._cls = String(v || "").split(/\s+/).filter(Boolean); }
  get classList() {
    const self = this;
    return {
      contains: (c) => self._cls.includes(c),
      add: (...cs) => { cs.forEach((c) => { if (!self._cls.includes(c)) self._cls.push(c); }); },
      remove: (...cs) => { self._cls = self._cls.filter((c) => !cs.includes(c)); },
      toggle: (c, on) => {
        const want = on === undefined ? !self._cls.includes(c) : !!on;
        if (want) { if (!self._cls.includes(c)) self._cls.push(c); }
        else self._cls = self._cls.filter((x) => x !== c);
        return want;
      },
    };
  }
  appendChild(n) {
    if (n.parentNode) n.parentNode.removeChild(n);
    n.parentNode = this; this.children.push(n); return n;
  }
  insertBefore(n, ref) {
    if (!ref) return this.appendChild(n);
    const i = this.children.indexOf(ref);
    if (i < 0) return this.appendChild(n);
    if (n.parentNode) n.parentNode.removeChild(n);
    n.parentNode = this; this.children.splice(i, 0, n); return n;
  }
  removeChild(n) { const i = this.children.indexOf(n); if (i >= 0) this.children.splice(i, 1); n.parentNode = null; return n; }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  get firstChild() { return this.children[0] || null; }
  get lastElementChild() { return this.children[this.children.length - 1] || null; }
  get nextElementSibling() {
    const p = this.parentNode; if (!p) return null;
    return p.children[p.children.indexOf(this) + 1] || null;
  }
  get previousElementSibling() {
    const p = this.parentNode; if (!p) return null;
    const i = p.children.indexOf(this); return i > 0 ? p.children[i - 1] : null;
  }
  get textContent() { return this._text; }
  set textContent(v) { this._text = String(v); }
  // 夹具没有真实的 document：定位代码里的 isConnected 一律当作“仍在文档里”。
  // （真实 DOM 下“剪掉 detached 记录”的行为由 tests/merge_layout.browser.test.js 覆盖）
  get isConnected() { return true; }
  getClientRects() { return [{}]; }
  getBoundingClientRect() { return { top: 0, bottom: 0, height: 0, left: 0, right: 0, width: 0 }; }
  matches(sel) {
    return sel.split(",").some((chain) => {
      const parts = chain.trim().split(/\s+/);
      if (!matchPart(this, parts[parts.length - 1])) return false;
      let i = parts.length - 2, n = this.parentNode;
      while (i >= 0 && n) { if (matchPart(n, parts[i])) i--; n = n.parentNode; }
      return i < 0;
    });
  }
  closest(sel) {
    let n = this;
    while (n) { if (n.matches(sel)) return n; n = n.parentNode; }
    return null;
  }
  querySelectorAll(sel) { return collect(this, sel); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
}
function matchPart(node, part) {
  const m = /^([a-zA-Z]*)(.*)$/.exec(part || "");
  if (!m) return false;
  if (m[1] && node.tagName !== m[1].toUpperCase()) return false;
  const re = /\.([\w-]+)|\[([\w-]+)(?:=(?:"([^"]*)"|'([^']*)'))?\]/g;
  let r;
  while ((r = re.exec(m[2] || ""))) {
    if (r[1]) { if (!node.classList.contains(r[1])) return false; }
    else {
      const k = String(r[2]).replace(/^data-/, ""), v = r[3] !== undefined ? r[3] : r[4];
      if (v === undefined) { if (!(k in node.dataset)) return false; }
      else if (String(node.dataset[k]) !== v) return false;
    }
  }
  return true;
}
function collect(root, sel) {
  const chains = sel.split(",").map((s) => s.trim().split(/\s+/));
  const out = [];
  const walk = (n) => {
    n.children.forEach((c) => {
      const hit = chains.some((ch) => {
        if (!matchPart(c, ch[ch.length - 1])) return false;
        let i = ch.length - 2, up = c.parentNode;
        while (i >= 0 && up) { if (matchPart(up, ch[i])) i--; up = up.parentNode; }
        return i < 0;
      });
      if (hit && !out.includes(c)) out.push(c);
      walk(c);
    });
  };
  walk(root);
  return out;
}

function mmsg(gid, ts, mid, sender) {
  return { gid, ts, mid, id: ts, sender_id: sender || 7, sender_name: "S" + (sender || 7), text: mid, kind: "text" };
}

function makeMergeCtx() {
  const base = {
    S: {
      merge: true, mergeGids: [111, 222], current: 111, mode: "live", loading: false,
      items: [], mids: new Set(), follow: false,
      mgBottom: {}, mgDay: {}, mgLast: {}, mgLastReal: {}, mgSysSince: {}, mgSinceOther: {},
      mgSeq: [], mgLastTop: 0, mgLastBottom: 0, mgLastGid: null,
    },
    listEl: new FakeEl("div", "merged-cols"),
    sc: { scrollTop: 0, scrollHeight: 1000, getBoundingClientRect: () => ({ top: 0, bottom: 600 }) },
    window: {},
    placed: [], settleMs: [], renderCalls: 0, lateMids: [], mgRelocN: 0,
    el: (tag, cls, html) => { const e = new FakeEl(tag, cls); if (html != null) e._text = String(html); return e; },
    renderMsg: (m, first) => {
      const n = new FakeEl("div", "msg");
      n.dataset.mid = String(m.mid); n.dataset.ts = String(m.ts);
      n.dataset.gfirst = first ? "1" : "0"; n.dataset.sid = String(m.sender_id || 0);
      return n;
    },
    runEl: (m, cont) => new FakeEl("div", cont ? "msg-run cont" : "msg-run"),
    esc: (s) => String(s == null ? "" : s),
    fmtDay: (ts) => "DAY" + new Date(ts).toDateString(),
    nearBottom: () => true,
    applyCompaction: () => {},
    mgApplyGrouping: () => 0,
    mgRefreshTailState: () => {},
    mgInsertLate: (m) => {
      const col = base.col(m.gid);
      const boxes = col.querySelectorAll(".mg-day");
      const box = boxes[boxes.length - 1];
      const node = base.renderMsg(m, false);
      let ref = null;
      const walk = (n) => {
        n.children.forEach((c) => {
          if (!ref && c.classList.contains("msg") && Number(c.dataset.ts) > Number(m.ts)) ref = c;
          walk(c);
        });
      };
      if (box) { walk(box); }
      if (ref) ref.parentNode.insertBefore(node, ref);
      else if (box) box.appendChild(node);
      base.S.mgSeq.push({
        node, m, prev: base.S.mgLast[m.gid] || null, gid: Number(m.gid),
        ord: base.S.mergeGids.findIndex((x) => Number(x) === Number(m.gid)), ts: Number(m.ts),
      });
      base.lateMids.push(String(m.mid));
      return true;
    },
    mgPlaceAndRegroup: (seq) => {
      base.placed.push(seq.slice());
      return { bottoms: {}, lastTop: 0, lastBottom: 0, lastGid: null };
    },
    hookMgImages: () => {},
    scheduleMgSettle: (ms) => base.settleMs.push(ms || 0),
    mgObserveAll: () => {},
    scheduleSticky: () => {},
    renderMergeCols: () => { base.renderCalls += 1; },
    msgOfNode: (node) => base.S.items.find((m) => String(m.mid) === String(node.dataset.mid)) || null,
    mgLastUserInput: 0,
    CSS: { escape: (s) => String(s) },
    console,
  };
  const head = new FakeEl("div", "mg-head");
  [111, 222].forEach((g) => {
    const h = new FakeEl("div", "mg-h");
    const cnt = new FakeEl("span", "cnt");
    cnt.dataset.g = String(g);
    h.appendChild(cnt); head.appendChild(h);
  });
  base.listEl.appendChild(head);
  const body = new FakeEl("div", "mg-body");
  base.listEl.appendChild(body);
  const cols = {};
  [111, 222].forEach((g) => {
    const c = new FakeEl("div", "mg-col");
    c.dataset.gid = String(g);
    body.appendChild(c); cols[g] = c;
  });
  base.col = (g) => cols[Number(g)];
  const ctx = vm.createContext(base);
  ["pad", "dayKey", "dayStartMs", "sameGroup", "isSysKind", "lastRunEl", "mgBuildOrd",
   "mgOrdOf", "mgIdOf", "mgMidOf", "mgSortKey", "mgCmp", "mgSummaryNodes", "mgSummarySeq",
   "mgSeqPrune", "mgRelocateAll", "mgLedgerStale", "mgAppendNewNodes", "appendMergeCols"]
    .forEach((n) => vm.runInContext(extract(n), ctx));
  return base;
}

function seedMerge(c, list) {
  const col = c.col(111);
  const dayBox = new FakeEl("div", "mg-day");
  const sep = new FakeEl("div", "mg-dsep");
  dayBox.appendChild(sep);
  const run = new FakeEl("div", "msg-run");
  dayBox.appendChild(run);
  const recs = [];
  let prev = null;
  list.forEach((m) => {
    const node = c.renderMsg(m, prev === null);
    run.appendChild(node);
    recs.push({ node, m, prev, gid: 111, ord: 0, ts: Number(m.ts) });
    prev = m;
  });
  col.appendChild(dayBox);
  c.S.items = list.slice();
  c.S.mids = new Set(list.map((m) => String(m.mid)));
  c.S.mgSeq = [{ node: sep, isSep: true, gid: 111, ord: 0, ts: c.dayStartMs(list[0].ts) }].concat(recs);
  const last = list[list.length - 1];
  c.S.mgLast = { 111: last };
  c.S.mgDay = { 111: c.dayKey(last.ts) };
  c.S.mgLastReal = { 111: last };
  c.S.mgSysSince = { 111: false };
  c.S.mgSinceOther = { 111: false, 222: false };
  // 假节点量出来的底边恒为 0：账本也记 0，否则 mgLedgerStale 会把每次追加都判成“脏几何”
  c.S.mgBottom = { 111: 0 };
  return { dayBox, run, sep };
}

test("appendMergeCols：同批迟到+新消息全部并入 S.mgSeq，各 mid 恰好一次", () => {
  const c = makeMergeCtx();
  const T = new Date(2026, 10, 27, 12, 0, 0).getTime();
  const a1 = mmsg(111, T, "a1"), a2 = mmsg(111, T + 1000, "a2");
  seedMerge(c, [a1, a2]);
  const late = mmsg(111, T - 500, "a0"), fresh = mmsg(111, T + 2000, "a3");
  c.S.items = [a1, a2, late, fresh];      // 调用方（appendItems）已经把整批并入 S.items
  const ret = c.appendMergeCols([late, fresh]);
  assert.strictEqual(ret, true, "迟到分支处理完返回 true（调用方不要再回填滚动）");
  const domMsgs = c.listEl.querySelectorAll(".msg");
  assert.deepStrictEqual(domMsgs.map((n) => n.dataset.mid).sort(), ["a0", "a1", "a2", "a3"],
                         "DOM 里每个 mid 恰好一次");
  assert.deepStrictEqual(c.S.items.map((m) => String(m.mid)).sort(), ["a0", "a1", "a2", "a3"],
                         "S.items 里每个 mid 恰好一次");
  const seqMsgs = c.S.mgSeq.filter((s) => !s.isSep);
  // 迟到分支现在整表重建定位序列（数组由 vm 内生成）：摊回本 realm 再比，
  // 否则 deepStrictEqual 会因为跨 realm 的原型差异报“结构相同但不是同一个引用”
  assert.deepStrictEqual([...seqMsgs.map((s) => String(s.m.mid)).sort()], ["a0", "a1", "a2", "a3"],
                         "新消息的定位记录必须并入 S.mgSeq");
  seqMsgs.forEach((s) => assert.ok(domMsgs.includes(s.node), "序列节点必须就是 DOM 节点（复用）"));
  const placed = c.placed[c.placed.length - 1];
  assert.deepStrictEqual([...placed.filter((s) => !s.isSep).map((s) => String(s.m.mid)).sort()],
                         ["a0", "a1", "a2", "a3"], "本轮布局必须拿到全部 4 条");
});

test("appendMergeCols：迟到+新消息跨天补日期分隔，折叠汇总条只进序列一次", () => {
  const c = makeMergeCtx();
  const T = new Date(2026, 10, 27, 12, 0, 0).getTime();
  const DAY = 24 * 3600 * 1000;
  const b1 = mmsg(111, T, "b1"), b2 = mmsg(111, T + 1000, "b2");
  const seeded = seedMerge(c, [b1, b2]);
  const summary = new FakeEl("div", "compact-summary");
  summary.dataset.ts = String(b1.ts);
  seeded.dayBox.insertBefore(summary, seeded.run);      // 已存在的折叠汇总条（挂在整组前）
  const late = mmsg(111, T - 500, "b0");
  const nextDay = mmsg(111, T + DAY, "b3");             // 次日 → 追加时要新开日期分隔
  c.S.items = [b1, b2, late, nextDay];
  c.appendMergeCols([late, nextDay]);
  assert.strictEqual(c.listEl.querySelectorAll(".mg-dsep").length, 2, "跨天要补一个日期分隔");
  assert.deepStrictEqual(c.listEl.querySelectorAll(".msg").map((n) => n.dataset.mid).sort(),
                         ["b0", "b1", "b2", "b3"]);
  assert.deepStrictEqual([...c.S.mgSeq.filter((s) => !s.isSep).map((s) => String(s.m.mid)).sort()],
                         ["b0", "b1", "b2", "b3"]);
  assert.strictEqual(c.S.mgSeq.filter((s) => s.isSep && s.node.classList.contains("mg-dsep")).length,
                     2, "两个日期分隔都要在定位序列里");
  assert.strictEqual(c.S.mgSeq.filter((s) => s.node === summary).length, 1, "汇总条不能重复");
  const placed = c.placed[c.placed.length - 1];
  assert.strictEqual(placed.filter((s) => s.node === summary).length, 1, "布局里汇总条也只出现一次");
  assert.strictEqual(placed.filter((s) => s.isSep && s.node.classList.contains("mg-dsep")).length, 2);
});

test("appendMergeCols：跨天整表兜底不重复追加新消息", () => {
  const c = makeMergeCtx();
  const T = new Date(2026, 10, 27, 12, 0, 0).getTime();
  const a1 = mmsg(111, T, "c1");
  seedMerge(c, [a1]);
  const late = mmsg(111, T - 86400000, "c0");
  const fresh = mmsg(111, T + 1000, "c2");
  c.S.items = [a1, late, fresh];
  c.mgInsertLate = () => false;            // 跨天插入失败 → 整表兜底
  const ret = c.appendMergeCols([late, fresh]);
  assert.strictEqual(ret, true);
  assert.strictEqual(c.renderCalls, 1, "兜底只整表渲染一次");
  assert.strictEqual(c.listEl.querySelectorAll(".msg").length, 1,
                     "兜底路径不能再把 newItems 追加一遍（会重复）");
  const mids = c.S.items.map((m) => String(m.mid));
  assert.strictEqual(new Set(mids).size, mids.length);
  assert.deepStrictEqual(mids.sort(), ["c0", "c1", "c2"]);
});

test("fileViewable：PDF/HTML 走新标签打开，zip/epub 直接下载", () => {
  const ctx = vm.createContext({});
  vm.runInContext(extract("fileViewable"), ctx);
  ["日报261129.pdf", "看板.HTML", "a.htm", "说明.txt", "图.png", "录音.mp3", "视频.mp4"]
    .forEach((n) => assert.strictEqual(ctx.fileViewable(n), true, n + " 应内联打开"));
  ["书.epub", "包.zip", "报告.docx", "表.xlsx", "a.apk", "备份.7z", ""]
    .forEach((n) => assert.strictEqual(ctx.fileViewable(n), false, n + " 应直接下载"));
});

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log("ok   " + name);
    } catch (e) {
      failed += 1;
      console.error("FAIL " + name + "\n     " + (e && e.message));
    }
  }
  console.log("\nfrontend: " + (tests.length - failed) + "/" + tests.length + " passed");
  process.exit(failed ? 1 : 0);
})();
