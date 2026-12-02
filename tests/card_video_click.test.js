// 卡片内视频（转发的原博视频）画面点击语义回归：不需要浏览器。
// 从 app.js 抽出 bindCardVideo / toggleVideoFullscreen 真身，喂一个假的 video + document。
//
// 背景：这类 <video> 挂在 <a class="m-card" target="_blank"> 里面。以前只做了
// stopPropagation，拦不住浏览器对 <a> 的默认激活 —— 点画面（尤其播完后再点、
// 全屏里单击/双击）会新开一条微博标签页。这里守住 preventDefault 这条底线，
// 以及补回来的「单击播放/暂停、播完重播、双击全屏」。
// 运行：node tests/card_video_click.test.js
"use strict";
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const SRC = fs.readFileSync(path.join(__dirname, "..", "frontend", "app.js"), "utf8");

// —— 与 frontend_scope.test.js / pubtime.test.js 相同的抽函数工具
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
  return SRC.slice(head, blockEnd(SRC, bodyOpen));
}

function makeEvent() {
  return {
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() { this.propagationStopped = true; },
  };
}

function fakeVideo(init) {
  const listeners = Object.create(null);
  const v = Object.assign({
    paused: true,
    ended: false,
    currentTime: 12.5,
    isConnected: true,
    plays: 0,
    pauses: 0,
    fullscreenRequests: 0,
    addEventListener(type, fn) { (listeners[type] || (listeners[type] = [])).push(fn); },
    play() { v.plays++; v.paused = false; v.ended = false; return Promise.resolve(); },
    pause() { v.pauses++; v.paused = true; },
    requestFullscreen() { v.fullscreenRequests++; return Promise.resolve(); },
    fire(type, ev) {
      const e = ev || makeEvent();
      (listeners[type] || []).forEach((fn) => fn(e));
      return e;
    },
  }, init || {});
  return v;
}

function makeCtx() {
  const doc = {
    fullscreenElement: null,
    webkitFullscreenElement: null,
    exits: 0,
    exitFullscreen() { doc.exits++; doc.fullscreenElement = null; return Promise.resolve(); },
  };
  const ctx = vm.createContext({ console: console, document: doc, Promise: Promise });
  vm.runInContext(extract("toggleVideoFullscreen"), ctx);
  vm.runInContext(extract("bindCardVideo"), ctx);
  return { ctx, doc };
}

let n = 0;
function ok(cond, label) {
  assert(cond, label);
  n++;
}

// 1. 单击画面必须 preventDefault：否则外层 <a class="m-card"> 会新开微博标签页
{
  const { ctx } = makeCtx();
  const v = fakeVideo({ paused: false });
  vm.runInContext("bindCardVideo", ctx)(v);
  const e = v.fire("click");
  ok(e.defaultPrevented, "单击画面没有 preventDefault —— 会把外层卡片链接的微博打开");
  ok(e.propagationStopped, "单击画面没有 stopPropagation");
}

// 2. 单击 = 播放/暂停
{
  const { ctx } = makeCtx();
  const v = fakeVideo({ paused: false });
  vm.runInContext("bindCardVideo", ctx)(v);
  v.fire("click");
  ok(v.paused && v.pauses === 1, "播放中单击画面应当暂停");
  v.fire("click");
  ok(!v.paused && v.plays === 1, "暂停时单击画面应当继续播放");
}

// 3. 播完后再点：从头重播，而不是什么都不做 / 跳微博
{
  const { ctx } = makeCtx();
  const v = fakeVideo({ paused: true, ended: true, currentTime: 172 });
  vm.runInContext("bindCardVideo", ctx)(v);
  const e = v.fire("click");
  ok(e.defaultPrevented, "播完后单击也要 preventDefault");
  ok(v.currentTime === 0, "播完后单击应回到片头，实得 currentTime=" + v.currentTime);
  ok(v.plays === 1 && !v.paused, "播完后单击应重新播放");
}

// 4. 双击 = 全屏 / 退出全屏
{
  const { ctx, doc } = makeCtx();
  const v = fakeVideo({ paused: false });
  vm.runInContext("bindCardVideo", ctx)(v);
  const e = v.fire("dblclick");
  ok(e.defaultPrevented, "双击没有 preventDefault");
  ok(v.fullscreenRequests === 1, "双击应进入全屏");
  doc.fullscreenElement = v;
  v.fire("dblclick");
  ok(doc.exits === 1, "全屏中双击应退出全屏");
}

// 5. mousedown / pointerdown 只挡冒泡，不 preventDefault（保住焦点与原生控制条）
{
  const { ctx } = makeCtx();
  const v = fakeVideo();
  vm.runInContext("bindCardVideo", ctx)(v);
  for (const type of ["mousedown", "pointerdown"]) {
    const e = v.fire(type);
    ok(!e.defaultPrevented && e.propagationStopped,
      type + " 应当只 stopPropagation、不 preventDefault");
  }
}

// 6. 断开后（切群/重渲染）单击不再操作已移除的播放器
{
  const { ctx } = makeCtx();
  const v = fakeVideo({ paused: true, isConnected: false });
  vm.runInContext("bindCardVideo", ctx)(v);
  v.fire("click");
  ok(v.plays === 0, "已脱离文档的视频不应再被 play");
}

console.log(`cardVideoClick: ${n} 项全部通过`);
