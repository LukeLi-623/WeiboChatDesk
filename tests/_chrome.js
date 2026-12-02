// 跨机器定位 Chromium/Chrome（浏览器像素回归测试共用）。
// 优先级：CHROME_BIN → LOCALAPPDATA 下的 Playwright 浏览器 → 常见安装路径 → PATH。
// 找不到时抛出带操作说明的错误，不依赖任何机器专属用户名。
const fs = require("fs");
const path = require("path");

const EXE_RE = /^(chrome-headless-shell|headless_shell|chrome|chromium|msedge)(\.exe)?$/i;

function walk(dir, depth, out) {
  if (depth < 0) return;
  let ents;
  try {
    ents = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    return;
  }
  for (const ent of ents) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      walk(p, depth - 1, out);
    } else if (ent.isFile() && EXE_RE.test(ent.name)) {
      out.push(p);
    }
  }
}

function collectPlaywright() {
  const roots = [];
  if (process.env.LOCALAPPDATA) roots.push(path.join(process.env.LOCALAPPDATA, "ms-playwright"));
  if (process.env.PLAYWRIGHT_BROWSERS_PATH) roots.push(process.env.PLAYWRIGHT_BROWSERS_PATH);
  const found = [];
  for (const r of roots) {
    if (fs.existsSync(r)) walk(r, 4, found);
  }
  // 优先 headless shell（CI 环境更常见、启动更快）
  found.sort((a, b) => {
    const score = (p) => (/headless/i.test(path.basename(p)) ? 0 : 1);
    return score(a) - score(b);
  });
  return found;
}

function collectCommon() {
  const out = [];
  const bases = [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"],
                 process.env.LOCALAPPDATA].filter(Boolean);
  const rels = [
    ["Google", "Chrome", "Application", "chrome.exe"],
    ["Microsoft", "Edge", "Application", "msedge.exe"],
    ["Chromium", "Application", "chrome.exe"],
  ];
  for (const b of bases) {
    for (const rel of rels) out.push(path.join(b, ...rel));
  }
  return out;
}

function collectPath() {
  const names = ["chrome-headless-shell.exe", "chrome-headless-shell", "chrome.exe",
                 "chrome", "chromium.exe", "chromium", "msedge.exe"];
  const out = [];
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    for (const n of names) out.push(path.join(dir, n));
  }
  return out;
}

function findChrome() {
  const explicit = process.env.CHROME_BIN;
  if (explicit && fs.existsSync(explicit)) return explicit;
  for (const p of [...collectPlaywright(), ...collectCommon(), ...collectPath()]) {
    try {
      if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
    } catch (e) { /* ignore */ }
  }
  throw new Error(
    "找不到 Chromium/Chrome，浏览器像素回归无法运行。\n" +
    "  解决办法（任选其一）：\n" +
    "   1) 安装 Playwright 浏览器：npx playwright install chromium\n" +
    "   2) 设置环境变量 CHROME_BIN，指向 chrome-headless-shell.exe 或 chrome.exe\n" +
    "   3) 安装 Chrome/Edge 并确保其在标准安装目录或 PATH 中");
}

module.exports = { findChrome };
