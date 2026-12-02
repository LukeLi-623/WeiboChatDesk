// 实况照片悬停对齐 · 真实 DOM 像素回归（离线 headless Chromium）
// ---------------------------------------------------------------------------
// 用真实 frontend/app.js + frontend/style.css，后端/媒体全部用假数据
// （tests/fixtures/live_harness.js：内联 SVG 图片 + 视频元数据桩），
// 不连微博、不碰真实数据库、不开 8766、不加载真实图片/视频。
//
// 每个用例单独加载一次页面：--dump-dom + --virtual-time-budget，
// 页面把测量结果写进 <pre id="mg-result">，这里解析后断言。
//
// 运行：node tests/live_photo.browser.test.js [--dump]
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
const TOL = 1;      // 像素容差（整数舍入）

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
               ".css": "text/css; charset=utf-8" };

function patchedIndex() {
  let html = fs.readFileSync(path.join(ROOT, "frontend", "index.html"), "utf8");
  html = html.replace('<link rel="stylesheet" href="/assets/style.css">',
                      '<link rel="stylesheet" href="/frontend/style.css">');
  html = html.replace('<script src="/assets/app.js"></script>',
                      '<script src="/fixtures/live_harness.js"></script>\n'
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
  if (DUMP) console.log("\n───── " + name + " raw ─────\n" + dom.slice(0, 6000));
  const r = parseResult(dom);
  if (!r) throw new Error(`[${name}] 页面没写回结果（脚本异常/超时）`);
  if (r.error) throw new Error(`[${name}] 页面内异常:\n${r.error}`);
  if (r.errors && r.errors.length) throw new Error(`[${name}] 页面内 JS 错误: ${r.errors.join(" | ")}`);
  return r.data;
}

const checks = [];
function check(name, fn) { checks.push([name, fn]); }
function same(label, a, b) {
  assert(a && b, `${label}：矩形缺失 ${JSON.stringify([a, b])}`);
  for (const k of ["x", "y", "w", "h"]) {
    assert(Math.abs(a[k] - b[k]) <= TOL,
      `${label}：${k} 不吻合（图片 ${JSON.stringify(a)} vs 视频 ${JSON.stringify(b)}）`);
  }
}
function inside(label, inner, outer) {
  assert(inner && outer, `${label}：矩形缺失`);
  assert(inner.x >= outer.x - TOL && inner.y >= outer.y - TOL
      && inner.right <= outer.right + TOL && inner.bottom <= outer.bottom + TOL,
    `${label}：${JSON.stringify(inner)} 超出 ${JSON.stringify(outer)}`);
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
  const profileRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wcd-live-"));
  const R = {};
  const names = ["landscapeWide", "rotations", "resizeDuringHover", "errorRestore",
                 "playReject", "detachedDuringHover", "lateReject"];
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

    // ── 横图 + 宽栏 ────────────────────────────────────────
    check("landscapeWide: 夹具能重现旧错位（grid 比图片宽出一截）", () => {
      const d = R.landscapeWide; assert(d, "用例未跑");
      assert.strictEqual(d.ready, true, "图片没加载（夹具问题）");
      assert(d.oldExtraPx > 20,
        `夹具没能重现旧错位：grid ${d.gridBefore.w}px vs 图片 ${d.imgBefore.w}px`);
    });
    check("landscapeWide: 视频像素边界与图片一致（不按 grid 铺）", () => {
      const d = R.landscapeWide;
      same("横图视频", d.vid, d.imgBefore);
      assert.strictEqual(d.vidTransform, "none", `横图不该旋转：${d.vidTransform}`);
      assert.strictEqual(d.playing, true, "悬停图片后视频应当开始播放");
    });
    check("landscapeWide: 实况徽标落在图片内左下角", () => {
      const d = R.landscapeWide;
      inside("徽标", d.badge, d.imgBefore);
      assert(d.badge.x - d.imgBefore.x <= 10, `徽标左边距 ${d.badge.x - d.imgBefore.x}px`);
      assert(d.imgBefore.bottom - d.badge.bottom <= 10, `徽标底边距 ${d.imgBefore.bottom - d.badge.bottom}px`);
    });
    check("landscapeWide: 悬停图像外的空白不播放，退出恢复图片", () => {
      const d = R.landscapeWide;
      assert.strictEqual(d.afterLeaveDisplay, "none", "mouseleave 后视频没有收起");
      assert.strictEqual(d.imgVisibleAfterLeave, true, "退出后图片不可见");
      assert.strictEqual(d.blankEnterDisplay, "none", "悬停 grid 空白带也开始了播放");
      assert.strictEqual(d.blankPlaying, false, "悬停 grid 空白带时视频仍在播放");
    });
    check("landscapeWide: 点击图片仍能进灯箱", () => {
      const d = R.landscapeWide;
      assert.strictEqual(d.lightboxOpen, true, "点击实况图片没有打开灯箱");
      assert.strictEqual(d.lightboxVideoShown, true, "灯箱没有显示实况视频层");
    });

    // ── 旋转（竖图）与正方形 ───────────────────────────────
    check("rotations: 竖图按比例纠正旋转，转后外接矩形与图片重合", () => {
      const d = R.rotations; assert(d, "用例未跑");
      assert.strictEqual(d.portrait.transform, "rotate(90deg)",
        `竖图没有旋转纠正：${d.portrait.transform}`);
      same("竖图视频", d.portrait.vid, d.portrait.img);
    });
    check("rotations: 正方形视频不被误转，边界仍与图片重合", () => {
      const d = R.rotations;
      assert.strictEqual(d.square.transform, "none", `正方形被误转：${d.square.transform}`);
      same("正方形视频", d.square.vid, d.square.img);
    });

    // ── 悬停期间尺寸变化 ──────────────────────────────────
    check("resizeDuringHover: 悬停中栏宽/窗口变化后重新校准到图片边界", () => {
      const d = R.resizeDuringHover; assert(d, "用例未跑");
      same("初始", d.first.vid, d.first.img);
      same("拉宽后", d.grown.vid, d.grown.img);
      same("收窄后", d.shrunk.vid, d.shrunk.img);
      assert(d.grown.img.w > d.first.img.w + 20, `左栏拉宽后图片没变大（夹具问题：${d.first.img.w} → ${d.grown.img.w}）`);
    });
    check("resizeDuringHover: 图片加载完成（盒子变化）后也重新校准", () => {
      const d = R.resizeDuringHover; assert(d, "用例未跑");
      assert(d.afterImgLoad.img.w < d.shrunk.img.w - 20,
        `夹具没改到图片尺寸（${d.shrunk.img.w} → ${d.afterImgLoad.img.w}）`);
      same("加载完成后", d.afterImgLoad.vid, d.afterImgLoad.img);
    });
    check("resizeDuringHover: 观察器只在悬停期间存在，退出即断开", () => {
      const d = R.resizeDuringHover;
      assert(d.roDuringHover > 0, "悬停期间没有挂观察器（尺寸变化无法重新校准）");
      assert.strictEqual(d.roAfterLeave, 0, `退出悬停后仍挂着 ${d.roAfterLeave} 个观察器（泄漏）`);
      assert.strictEqual(d.displayAfterLeave, "none", "退出后视频没有收起");
      assert.strictEqual(d.imgVisible, true, "退出后图片不可见");
    });

    // ── 出错恢复 ──────────────────────────────────────────
    check("errorRestore: 视频出错后移除覆盖层、图片仍可见、观察器断开", () => {
      const d = R.errorRestore; assert(d, "用例未跑");
      assert.strictEqual(d.videos, 0, `出错后仍残留 ${d.videos} 个视频元素`);
      assert.strictEqual(d.imgDisplay !== "none", true, `出错后图片被隐藏（display=${d.imgDisplay}）`);
      assert.strictEqual(d.imgVisibleFn, true, "出错后图片不可见");
      assert.strictEqual(d.roLive, 0, `出错后仍挂着 ${d.roLive} 个观察器`);
      inside("徽标（出错后仍在图片内）", d.badge, d.img);
    });

    // ── play() 拒绝 / 节点移除 / 迟到拒绝 ─────────────────
    check("playReject: play() 拒绝且无 error 事件时收起覆盖层、下一轮可正常播放", () => {
      const d = R.playReject; assert(d, "用例未跑");
      assert.strictEqual(d.videosAfterReject, 0, "播放被拒绝后仍残留覆盖层");
      assert.strictEqual(d.roAfterReject, 0, "播放被拒绝后观察器没有断开");
      assert.strictEqual(d.imgVisible, true, "播放被拒绝后图片不可见");
      inside("播放被拒绝后的徽标", d.badge, d.img);
      assert.strictEqual(d.videosNextRound, 1, "下一轮悬停没有重新创建视频");
      assert.notStrictEqual(d.nextRoundDisplay, "none", "下一轮视频被上一轮拒绝误伤隐藏");
      assert.strictEqual(d.nextRoundPlaying, true, "下一轮视频没有播放");
    });
    check("detachedDuringHover: 切群移除节点后（无 mouseleave）hide + disarm", () => {
      const d = R.detachedDuringHover; assert(d, "用例未跑");
      assert(d.roDuringHover > 0, "悬停期间没有挂观察器（夹具无效）");
      assert.strictEqual(d.imgConnected, false, "夹具没把节点移除");
      assert.strictEqual(d.gridConnected, false, "夹具没把节点移除");
      assert.strictEqual(d.roAfterDetach, 0, `节点移除并 resize 后仍挂着 ${d.roAfterDetach} 个观察器`);
      assert.strictEqual(d.displayAfterDetach, "none", "节点移除后覆盖层仍显示");
      assert.strictEqual(d.pausedAfterDetach, true, "节点移除后视频仍在播放");
    });
    check("lateReject: 迟到的 play() 拒绝不误伤新一轮播放", () => {
      const d = R.lateReject; assert(d, "用例未跑");
      assert(d.pending > 0, "夹具没有挂起 play() Promise");
      assert.strictEqual(d.videos, 1, `新一轮视频被释放（剩余 ${d.videos} 个）`);
      assert.notStrictEqual(d.displayAfterLateReject, "none", "迟到拒绝把新视频隐藏了");
      assert.strictEqual(d.playingAfterLateReject, true, "迟到拒绝让新视频停止播放");
      assert(d.roAfterLateReject > 0, "新一轮播放的观察器被迟到拒绝断开");
      assert.strictEqual(d.displayAfterLeave, "none", "退出悬停后视频没有收起");
    });

  } finally {
    srv.close();
    try { fs.rmSync(profileRoot, { recursive: true, force: true }); } catch (e) {}
  }

  let pass = 0, fail = 0;
  for (const [name, fn] of checks) {
    try { fn(); console.log("  PASS  " + name); pass++; }
    catch (e) {
      console.log("  FAIL  " + name + "\n        " + String(e.message).replace(/\n/g, "\n        "));
      fail++;
    }
  }
  console.log(`\n${pass} passed, ${fail} failed, ${failed} 用例执行失败`);
  if (DUMP) console.log("\n=== 原始数据 ===\n" + JSON.stringify(R, null, 1));
  process.exit(fail || failed ? 1 : 0);
})();
