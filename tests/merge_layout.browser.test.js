// 双栏消息气泡纵向定位 · 真实 DOM 像素回归（离线 headless Chromium）
// ---------------------------------------------------------------------------
// 用真实 frontend/app.js + frontend/style.css，后端/实时通道全部用假响应
// （tests/fixtures/mg_harness.js），不连微博、不碰真实数据库、不开 8766。
//
// 每个用例单独加载一次页面：--dump-dom + --virtual-time-budget，
// 页面把测量结果写进 <pre id="mg-result">，这里解析后断言。
//
// 运行：node tests/merge_layout.browser.test.js [--dump]
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const assert = require("assert");
const { spawn } = require("child_process");
const { findChrome } = require("./_chrome");

const ROOT = path.join(__dirname, "..");
// 跨机器定位浏览器：优先 CHROME_BIN，其次自动发现 Playwright / 常见安装 / PATH。
let CHROME = process.env.CHROME_BIN || "";
const DUMP = process.argv.includes("--dump");

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
               ".css": "text/css; charset=utf-8" };

function patchedIndex() {
  let html = fs.readFileSync(path.join(ROOT, "frontend", "index.html"), "utf8");
  html = html.replace('<link rel="stylesheet" href="/assets/style.css">',
                      '<link rel="stylesheet" href="/frontend/style.css">');
  html = html.replace('<script src="/assets/app.js"></script>',
                      '<script src="/fixtures/mg_harness.js"></script>\n'
                      + '<script src="/frontend/app.js"></script>');
  return html;
}

function serve() {
  const html = patchedIndex();
  const srv = http.createServer((req, res) => {
    const u = decodeURIComponent((req.url || "/").split("?")[0]);
    if (u === "/" || u === "/index.html") {
      res.writeHead(200, { "Content-Type": MIME[".html"] });
      res.end(html);
      return;
    }
    let file = null;
    if (u.startsWith("/frontend/")) file = path.join(ROOT, "frontend", u.slice("/frontend/".length));
    else if (u.startsWith("/fixtures/")) file = path.join(ROOT, "tests", "fixtures", u.slice("/fixtures/".length));
    if (!file || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404); res.end("not found"); return;
    }
    res.writeHead(200, { "Content-Type": MIME[path.extname(file)] || "application/octet-stream" });
    res.end(fs.readFileSync(file));
  });
  return new Promise((r) => srv.listen(0, "127.0.0.1", () => r(srv)));
}

function runChrome(url, profileDir) {
  return new Promise((resolve, reject) => {
    const args = [
      "--dump-dom",
      "--virtual-time-budget=25000",
      "--user-data-dir=" + profileDir,
      "--no-first-run", "--no-default-browser-check", "--disable-gpu",
      "--hide-scrollbars", "--window-size=1280,900",
      "--disable-extensions", "--disable-background-networking",
      "--disable-component-update", "--disable-sync", "--metrics-recording-only",
      "--no-sandbox", "--disable-dev-shm-usage",
      url,
    ];
    const ch = spawn(CHROME, args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    ch.stdout.on("data", (d) => { out += d; });
    ch.stderr.on("data", (d) => { err += d; });
    const t = setTimeout(() => { try { ch.kill(); } catch (e) {} reject(new Error("chrome 超时\n" + err.slice(-2000))); }, 90000);
    ch.on("error", (e) => { clearTimeout(t); reject(e); });
    ch.on("close", () => { clearTimeout(t); resolve(out); });
  });
}

function parseResult(dom) {
  const m = /<pre id="mg-result">([\s\S]*?)<\/pre>/.exec(dom);
  if (!m) return null;
  const txt = m[1].replace(/&quot;/g, '"').replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#39;/g, "'");
  return JSON.parse(txt);
}

async function runScenario(port, name, profileRoot) {
  const prof = path.join(profileRoot, name);
  fs.mkdirSync(prof, { recursive: true });
  const dom = await runChrome(`http://127.0.0.1:${port}/?s=${encodeURIComponent(name)}`, prof);
  if (DUMP) {
    console.log("\n───── " + name + " raw ─────\n" + dom.slice(0, 6000));
  }
  const r = parseResult(dom);
  if (!r) throw new Error(`[${name}] 页面没写回结果（脚本异常/超时）`);
  if (r.error) throw new Error(`[${name}] 页面内异常:\n${r.error}`);
  // 页面里的 JS 报错不能当没事：空跑出来的“通过”是假的
  if (r.errors && r.errors.length) throw new Error(`[${name}] 页面内 JS 错误: ${r.errors.join(" | ")}`);
  return r.data;
}

// ── 断言小工具 ─────────────────────────────────────────────
const checks = [];
function check(name, fn) { checks.push([name, fn]); }
function noOverlap(label, ov) {
  assert.deepStrictEqual(ov || [], [], `${label}：发现纵向重叠 ${JSON.stringify(ov)}`);
}
function yAsc(label, ms, mids) {
  for (let i = 1; i < mids.length; i++) {
    const a = ms[mids[i - 1]], b = ms[mids[i]];
    assert(a && b && !a.missing && !b.missing, `${label}：节点缺失 ${JSON.stringify([a, b])}`);
    assert(b.top >= a.bottom - 1, `${label}：${mids[i]} 没有排在 ${mids[i - 1]} 之后（${JSON.stringify([a, b])}）`);
  }
}

(async () => {
  if (!CHROME || !fs.existsSync(CHROME)) {
    try {
      CHROME = findChrome();
    } catch (e) {
      console.error(e.message);
      process.exit(2);
    }
  }
  const srv = await serve();
  const port = srv.address().port;
  const profileRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wcd-mg-"));
  const R = {};
  const names = ["emptyColNew", "emptyColLate", "emptyAll", "asyncHeightTail",
                 "settleBound", "settleScrolling", "anchor", "systemAnchor", "foldAffectsOld",
                 "foldLateSummary", "summarySameTs", "tailAppendPerf", "emptySwitch",
                 "lateBareGreet"];
  let failed = 0;
  try {
    for (const n of names) {
      try {
        R[n] = await runScenario(port, n, profileRoot);
        console.log("· " + n + " ok");
      } catch (e) {
        R[n] = null;
        console.log("✗ " + n + "\n  " + String(e.message).split("\n")[0]);
        failed++;
      }
    }

    // ── 断言：单空栏 + 新消息 ──────────────────────────────
    check("emptyColNew: 占位在收到首条消息后消失", () => {
      const d = R.emptyColNew; assert(d, "用例未跑");
      assert.strictEqual(d.emptyBefore, true, "右栏本来应当是空栏占位");
      assert.strictEqual(d.emptyAfter, false, "新消息落地后 .mg-empty 占位必须移除");
      assert(d.dsepAfter >= 1, "新消息落地后必须创建日期分隔");
    });
    check("emptyColNew: 立即无重叠、顺序正确、登记完整", () => {
      const d = R.emptyColNew;
      noOverlap("新消息立即", d.overlapNow);
      noOverlap("新消息沉降后", d.overlapSettled);
      yAsc("新消息沉降后", d.settled, d.expectOrder);
      assert.strictEqual(d.seqNow.detached, 0, "定位序列里不能有 detached 节点");
      assert.strictEqual(d.seqNow.missingInSeq, 0, "DOM 里的消息必须都登记进定位序列");
      assert.strictEqual(d.seqSettled.missingInSeq, 0, "沉降后 DOM 与定位序列仍须一致");
    });

    // ── 断言：单空栏 + 迟到消息 ────────────────────────────
    check("emptyColLate: 占位移除 + 日期分隔创建 + 登记", () => {
      const d = R.emptyColLate; assert(d, "用例未跑");
      assert.strictEqual(d.emptyBefore, true, "右栏本来应当是空栏占位");
      assert.strictEqual(d.emptyAfter, false, "迟到首条落地后必须移除 .mg-empty");
      assert(d.dsepAfter >= 1, "迟到首条必须创建日期分隔");
      assert.strictEqual(d.seqNow.detached, 0, "定位序列不能有 detached 节点");
    });
    check("emptyColLate: 迟到首条不与已有消息重叠（现算与沉降后都算）", () => {
      const d = R.emptyColLate;
      noOverlap("迟到立即", d.overlapNow);
      noOverlap("迟到沉降后", d.overlapSettled);
      yAsc("迟到沉降后", d.settled, d.expectOrder);   // A(1s) → B(2s) → C(3s)
      assert.strictEqual(d.seqSettled.missingInSeq, 0, "迟到消息必须登记进定位序列");
      assert(d.seqSettled.seps >= 1, "定位序列里必须有日期分隔记录");
    });

    // ── 断言：空整表 → 第一条消息 ──────────────────────────
    check("emptyAll: 空表早返清账本，再来消息能正常上屏", () => {
      const d = R.emptyAll; assert(d, "用例未跑");
      assert.strictEqual(d.renderedEmpty, true, "空表的空状态没渲染");
      assert.strictEqual(d.msgCount, 1, `空→非空第一条没渲染（msgCount=${d.msgCount}）`);
      assert.strictEqual(d.cols, 2, "空→非空后应重建双栏");
      assert.strictEqual(d.emptyStateLeft, false, "空状态提示要清掉");
      assert.strictEqual(d.seqNow.missingInSeq, 0, "定位序列必须覆盖新消息");
      assert(d.pos && !d.pos.missing, "新消息节点不存在");
      noOverlap("空→首条", d.overlapSettled);
    });

    // ── 断言：异步长高 + 尾追加 ────────────────────────────
    check("asyncHeightTail: 撑高后立刻尾追加不得重叠", () => {
      const d = R.asyncHeightTail; assert(d, "用例未跑");
      assert(d.grownH > 150, "A 没被撑高（夹具问题）: " + d.grownH);
      noOverlap("撑高后立即追加", d.overlapNow);
      noOverlap("撑高后沉降", d.overlapSettled);
      const mids = Object.keys(d.now);
      yAsc("撑高后立即", d.now, mids);
    });

    // ── 断言：沉降有界 ─────────────────────────────────────
    check("settleBound: 持续事件下沉降不能被无限推迟", () => {
      const d = R.settleBound; assert(d, "用例未跑");
      assert(d.settlesDuring > d.settlesBefore,
        `持续 1.5s 重新调度期间一次沉降都没跑（before=${d.settlesBefore}, during=${d.settlesDuring}）`);
      noOverlap("沉降有界", d.overlapSettled);
    });

    // ── 断言：锚点 ─────────────────────────────────────────
    check("anchor: 迟到插入不得抢走视口锚点", () => {
      const d = R.anchor; assert(d, "用例未跑");
      assert(d.anchorMid, "没抓到锚点（夹具问题）");
      assert(Math.abs(d.anchorOffAfter - d.anchorOff) <= 2,
        `锚点漂移 ${d.anchorOff} → ${d.anchorOffAfter}`);
      assert(Math.abs(d.anchorOffSettled - d.anchorOff) <= 2,
        `沉降后锚点漂移 ${d.anchorOff} → ${d.anchorOffSettled}`);
      noOverlap("锚点用例", d.overlapAfter);
    });
    check("systemAnchor: 锚点是系统胶囊时也要还原", () => {
      const d = R.systemAnchor; assert(d, "用例未跑");
      assert(d.found, "没把系统胶囊滚到视口顶部（夹具问题）");
      assert(Math.abs(d.anchorOffAfter - d.anchorOff) <= 2,
        `系统胶囊锚点漂移 ${d.anchorOff} → ${d.anchorOffAfter}`);
    });

    // ── 断言：持续用户 input 下沉降仍须有上限 ──────────────
    check("settleScrolling: 用户持续滚动时沉降到上限也要定位，且不抢 scrollTop", () => {
      const d = R.settleScrolling; assert(d, "用例未跑");
      assert(d.settlesDuring > d.settlesBefore,
        `持续滚动 1.5s 内一次沉降都没跑（before=${d.settlesBefore}, during=${d.settlesDuring}）`);
      assert(Math.abs(d.scrollAfter - d.scrollBefore) <= 2,
        `沉降不应显式改 scrollTop（${d.scrollBefore} → ${d.scrollAfter}）`);
      noOverlap("滚动中沉降", d.overlapSettled);
    });

    // ── 断言：折叠 + 迟到插入不会重复/残留汇总条 ───────────
    check("foldLateSummary: 迟到补入后汇总条只有一条、无重叠、整组不被顶下去", () => {
      const d = R.foldLateSummary; assert(d, "用例未跑");
      assert.strictEqual(d.sumsBefore, 1, `初始应有 1 条汇总条（实际 ${d.sumsBefore}）`);
      assert.strictEqual(d.sumsNow, 1, `迟到插入后汇总量出现 ${d.sumsNow} 条（同一个 key 不能重复）`);
      assert.strictEqual(d.sumsSettled, 1, `沉降后汇总量 ${d.sumsSettled} 条`);
      assert.strictEqual(new Set(d.forSettled).size, d.forSettled.length, "汇总条 key 不能重复");
      assert.strictEqual(d.sumRecs, 1, `定位序列里汇总条记录 ${d.sumRecs} 条（应为 1）`);
      assert.strictEqual(d.msgCount, d.expectCount, `消息数 ${d.msgCount} != ${d.expectCount}`);
      noOverlap("迟到立即", d.overlapNow);
      noOverlap("迟到沉降后", d.overlapSettled);
      yAsc("迟到沉降后", d.pos, d.expectOrder);
      assert.strictEqual(d.hiddenH, 0, "折叠中的招呼消息应当是隐藏的（夹具检查）");
      assert.strictEqual(d.sumsExpanded, 1, `展开后汇总条 ${d.sumsExpanded} 条（应为 1）`);
      yAsc("展开后", d.posExpanded, [d.expectOrder[0], d.expectOrder[1], d.expectOrder[2], d.forSettled[0]]);
      noOverlap("展开后", d.overlapExpanded);
      assert.strictEqual(d.seqExpanded.dup, 0, `展开后定位序列重复登记了 ${d.seqExpanded.dup} 个节点`);
      assert.strictEqual(d.seqExpanded.missingInSeq, 0, "展开后 DOM 与定位序列不一致");
      assert.strictEqual(d.seqNow.detached, 0, "定位序列不能有 detached 记录");
      assert.strictEqual(d.seqNow.dup, 0, `定位序列重复登记了 ${d.seqNow.dup} 个节点`);
      assert.strictEqual(d.seqSettled.dup, 0, `沉降后定位序列重复登记了 ${d.seqSettled.dup} 个节点`);
      assert.strictEqual(d.seqSettled.missingInSeq, 0, "沉降后 DOM 与定位序列不一致");
    });

    // ── 断言：折叠影响已有节点 ─────────────────────────────
    check("foldAffectsOld: 折叠产生/删除都要就地重定位", () => {
      const d = R.foldAffectsOld; assert(d, "用例未跑");
      assert.strictEqual(d.summariesAfter, 1, "打开折叠没有产生汇总条");
      noOverlap("折叠后", d.overlapFolded);
      noOverlap("折叠沉降后", d.overlapFoldedSettled);
      noOverlap("取消折叠后", d.overlapOff);
      assert.strictEqual(d.summariesOff, 0, "关闭折叠后汇总条没删除");
      assert.strictEqual(d.seqFolded.detached, 0, "折叠后定位序列残留 detached 记录");
      assert.strictEqual(d.seqOff.detached, 0, "取消折叠后定位序列残留 detached 记录");
      assert.strictEqual(d.seqOff.missingInSeq, 0, "取消折叠后 DOM 与定位序列不一致");
      assert(d.sumRec && d.sumRec.isSep && d.sumRec.beforeMid === d.sumNextMid,
        `汇总记录的排序锚点 ${d.sumRec && d.sumRec.beforeMid} 与 DOM 下一组首 ${d.sumNextMid} 不一致`);
      assert(d.sumNextTop == null || d.sumPos.bottom <= d.sumNextTop + 1,
        `汇总条没有贴在其下一可见块之上: ${JSON.stringify([d.sumPos, d.sumNextTop])}`);
    });

    // ── 断言：普通尾追加的性能（不做整表重定位） ───────────
    check("tailAppendPerf: 无高度变化的尾追加不走整表重定位且不错位", () => {
      const d = R.tailAppendPerf; assert(d, "用例未跑");
      assert.strictEqual(d.relocates, 0, `普通尾追加触发了 ${d.relocates} 次整表重定位（性能回退）`);
      assert.strictEqual(d.count, d.expect, `消息数不对：${d.count} != ${d.expect}`);
      noOverlap("尾追加", d.overlapNow);
      noOverlap("尾追加沉降后", d.overlapSettled);
      assert(d.last && !d.last.missing, "最后一条没渲染");
      // 纯尾追加只登记一次：定位序列里同一节点不能出现两次
      assert.strictEqual(d.seq.dup, 0, `定位序列重复登记了 ${d.seq.dup} 个节点`);
      assert.strictEqual(d.seq.detached, 0, "定位序列不能有 detached 记录");
      assert.strictEqual(d.seq.missingInSeq, 0, "尾追加后 DOM 与定位序列不一致");
    });

    // ── 断言：切窗口的空状态 ───────────────────────────────
    check("emptySwitch: 空合并视图切窗口回来仍能上屏", () => {
      const d = R.emptySwitch; assert(d, "用例未跑");
      assert.strictEqual(d.emptyRendered, true, "空合并视图没有空状态");
      assert.strictEqual(d.emptyAfterSwitch, true, "切回合并的空视图应当仍是空状态");
      assert.strictEqual(d.colsAfterMessage, 2, `切窗口回来后没有重建双栏（cols=${d.colsAfterMessage}）`);
      assert.strictEqual(d.msgCount, 1, `切窗口回来后第一条消息漏渲（msgCount=${d.msgCount}）`);
      assert.strictEqual(d.seqNow.missingInSeq, 0, "定位序列没有覆盖新消息");
      noOverlap("切窗口空状态", d.overlapSettled);
      // 真的切了群、真的切回合并（只看 DOM 数量会被残留空状态骗过）
      assert.strictEqual(Number(d.currentAfterSelect), 111, `select(G1) 没切过去（current=${d.currentAfterSelect}）`);
      assert.strictEqual(d.mergeAfterSelect, false, "切单群后 merge 仍为真");
      assert.strictEqual(d.mergeAfterMerge, true, "merge() 没有切回合并视图");
      assert.deepStrictEqual(d.mergeGidsAfterMerge, [111, 222], `合并群不对：${JSON.stringify(d.mergeGidsAfterMerge)}`);
    });

    // ── 断言：同秒汇总排序 ────────────────────────────────
    check("summarySameTs: 汇总记录绑定其 DOM 下一组首的完整排序键", () => {
      const d = R.summarySameTs; assert(d, "用例未跑");
      assert.strictEqual(d.hasSum, true, "没有产生汇总条");
      assert(d.sumRec && d.sumRec.isSep, "汇总记录必须按分隔条参与定位");
      assert.strictEqual(d.sumRec.beforeMid, d.nextMid,
        `汇总记录的排序锚点 ${d.sumRec && d.sumRec.beforeMid} 与 DOM 下一组首 ${d.nextMid} 不一致`);
      assert(d.sum && d.next && d.sum.bottom <= d.next.top + 1,
        "汇总条没有排在其锚定消息之前");
      noOverlap("同秒汇总", d.overlap);
    });
    // ── 断言：裸节点续条并回问候所在组 ─────────────────────
    check("lateBareGreet: 正常消息并进问候同组、成可见组首、序列唯一、无重叠", () => {
      const d = R.lateBareGreet; assert(d, "用例未跑");
      assert.strictEqual(d.compact, true, "折叠没打开（夹具问题）");
      assert(d.sumsNow >= 1, `问候没有被折叠（汇总条 ${d.sumsNow} 条）`);
      assert(d.nExists && d.hExists, `节点缺失 ${JSON.stringify({ n: d.nExists, h: d.hExists }, null, 0)}`);
      assert.strictEqual(d.nBare, false, `正常消息仍裸挂在栏里（DOM: ${JSON.stringify(d.dom)}）`);
      assert.strictEqual(d.sameRun, true, `正常消息没有和问候同组（DOM: ${JSON.stringify(d.dom)}）`);
      assert.strictEqual(d.sameRunSettled, true, `沉降后正常消息又脱离问候组（DOM: ${JSON.stringify(d.dom)}）`);
      assert.strictEqual(d.nGfirstSettled, "1", `沉降后正常消息不是可见组首（gfirst=${d.nGfirstSettled}）`);
      for (const [k, s] of [["立即", d.seqNow], ["沉降后", d.seqSettled]]) {
        assert.strictEqual(s.dup, 0, `${k}定位序列重复登记 ${s.dup} 个节点`);
        assert.strictEqual(s.detached, 0, `${k}定位序列有 detached 记录`);
        assert.strictEqual(s.missingInSeq, 0, `${k} DOM 与定位序列不一致`);
      }
      noOverlap("裸节点续条立即", d.overlapNow);
      noOverlap("裸节点续条沉降后", d.overlapSettled);
    });

  } finally {
    srv.close();
    try { fs.rmSync(profileRoot, { recursive: true, force: true }); } catch (e) {}
  }

  // ── 汇总 ───────────────────────────────────────────────
  let pass = 0, fail = 0;
  for (const [name, fn] of checks) {
    try { fn(); console.log("  PASS  " + name); pass++; }
    catch (e) {
      console.log("  FAIL  " + name + "\n        " + String(e.message).replace(/\n/g, "\n        "));
      fail++;
    }
  }
  console.log(`\n${pass} passed, ${fail} failed, ${failed} 用例执行失败`);
  if (DUMP) {
    console.log("\n=== 原始数据 ===\n" + JSON.stringify(R, null, 1));
  }
  process.exit(fail || failed ? 1 : 0);
})();
