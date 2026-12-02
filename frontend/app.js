/* WeiboChatDesk 前端逻辑（原生 JS，无构建步骤） */
(function () {
  "use strict";

  // ── 状态 ────────────────────────────────────────────────
  const S = {
    groups: [],
    current: null,          // 当前 gid
    mode: "live",           // live | context
    items: [],              // 当前渲染的消息数组（升序）
    mids: new Set(),
    renderedLast: null,     // 最后一条已渲染消息（分组用）
    lastReal: null,         // 单群：最后一条「真人」消息（系统胶囊不参与连发分组）
    sysSince: false,        // 单群：自上一段以来是否插过系统胶囊（续段不重复头像）
    renderedFirstEl: null,
    hasMore: true,
    hasMoreDown: true,      // 上下文模式：下方（更晚方向）是否还有消息可加载
    loadingNewer: false,    // 触底续载进行中（与 S.loading 独立，便于底部提示）
    loading: false,
    read: {},
    live: null,
    ws: null,
    wsRetry: 2000,
    wsTimer: null,
    pingTimer: null,
    emoji: {},
    notif: localStorage.getItem("wcd.notif") === "1",
    theme: localStorage.getItem("wcd.theme") || "light",
    searchCursor: null,
    panel: null,
    sendingRead: false,
    groupCache: {},         // gid -> {items, mids, hasMore, scrollTop, atBottom, anchorMid, anchorDelta, pending}
    compact: localStorage.getItem("wcd.compact") !== "0",   // 低信息量消息精简（默认开）
    compactOpen: new Set(), // 已展开的折叠组（key=首条 mid / 红包消息 mid）
    hideFraud: localStorage.getItem("wcd.hidefraud") !== "0",  // 隐藏粉丝群防诈提醒（默认开）
    noticeReveal: new Set(),  // 搜索跳转时放行的防诈提醒 mid
    linkPreviews: new Map(),  // url -> Promise<预览数据>（会话级缓存）
    rtvCache: new Map(),      // 原博链接 -> /api/rtvideo 结果（会话级；非视频也缓存，避免反复探测）
    ptime: localStorage.getItem("wcd.ptime") !== "0",  // 精确时间显示（默认开）
    bubble: localStorage.getItem("wcd.bubble") !== "0",  // 消息气泡样式（默认开）
    attitude: localStorage.getItem("wcd.attitude") !== "0",  // 消息表态显示（默认开）
    nameColor: localStorage.getItem("wcd.namecolor") === "gray" ? "gray" : "color",  // 人名颜色：color 彩色 / gray 深灰
    attOv: new Map(),         // mid -> 最新表态（WS 推送覆盖）
    jumpStack: [],            // 引用跳转返回栈（帧=来源视图快照：items/锚点/模式/气泡状态）
    owners: {},               // gid -> 群主 uid（bootstrap 下发）
    aiConf: null,             // {configured, tavily, model}（bootstrap 下发）
    send: null,               // 发送能力 {enabled, own_uid, own_name, max_*}（bootstrap 下发）
    merge: false,             // 双群合并视图开关
    mergeGids: [],            // 参与合并的群 gid（bootstrap 后按 watch 配置填充）
    mgc: {},                  // gid -> 合并视图配色
    mgBottom: {},             // 双栏：每栏内容底部（定位游标）
    mgDay: {},                // 双栏：每栏当前日期
    mgLast: {},               // 双栏：每栏最后一条消息（分组用）
    mgLastReal: {},           // 双栏：每栏最后一条「真人」消息（系统胶囊不参与连发分组）
    mgSysSince: {},           // 双栏：每栏自上一段以来是否插过系统胶囊
    mgLastTop: 0,             // 双栏：上一条消息的顶部（分隔线参考）
    mgLastBottom: 0,          // 双栏：上一条消息的底部（严格时序排布基准）
    mgLastGid: null,          // 双栏：上一条消息所属群（判断跨栏）
    mgSeq: null,              // 双栏：当前定位序列（沉降修正用）
    mgLate: null,             // 双栏：本次补录插入的节点集合（只在本批恢复滚动时排除锚点，不永久标记）
    userAwayBottom: false,    // 用户主动上滚脱离底部（实时跟读用）
    // 自动跟读：新消息到达时是否把视图滚到最新。默认关（用户要求：停在原处，靠“N 条新消息”胶囊自己滑）
    follow: localStorage.getItem("wcd.follow") === "1",
    restoring: false,         // 正在恢复缓存位置：期间不要因为瞬时贴底误判而开启自动跟读
  };

  const $ = (id) => document.getElementById(id);
  const sc = $("msg-scroll");
  const listEl = $("msg-list");
  const groupListEl = $("group-list");
  let viewGen = 0;   // 视图代次：切群/进出上下文时递增，作废旧视图遗留的贴底/恢复滚动定时器
  // 阅读导航代次：就地引用跳转、切换发送目标等「用户还在读/还在操作」的意图。
  // 单独于 viewGen：只让迟到的发送/上传放弃自动贴底、返回实时，不打断在途加载
  // （loadOlder/gapSync）和引用返回栈。
  let readGen = 0;
  let lastScrollTop = 0;   // 上一次 scroll 位置（判断用户是否向上滚，含滚动条拖动）

  // ── 工具 ────────────────────────────────────────────────
  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  function pad(n) { return n < 10 ? "0" + n : "" + n; }
  function fmtTime(ts) { const d = new Date(ts); return pad(d.getHours()) + ":" + pad(d.getMinutes()); }
  function fmtTimeSec(ts) { const d = new Date(ts); return pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds()); }
  const WEEK = ["日", "一", "二", "三", "四", "五", "六"];
  function dayKey(ts) { const d = new Date(ts); return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()); }
  function fmtDay(ts) {
    const d = new Date(ts), now = new Date();
    const k = dayKey(ts), kn = dayKey(now.getTime());
    const yd = new Date(now.getTime() - 86400000);
    let label = `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 星期${WEEK[d.getDay()]}`;
    if (k === kn) label = "今天 · " + label;
    else if (k === dayKey(yd.getTime())) label = "昨天 · " + label;
    return label;
  }
  function fmtShort(ts) {
    if (!ts) return "";
    const d = new Date(ts), now = new Date();
    if (dayKey(ts) === dayKey(now.getTime())) return fmtTime(ts);
    if (dayKey(ts) === dayKey(now.getTime() - 86400000)) return "昨天";
    if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日`;
    return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
  }
  function fullTime(ts) {
    const d = new Date(ts);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${fmtTime(ts)}`;
  }
  // 撤回存档等需要精确到秒的场合（微博 created_at 本身是毫秒级）
  function fullTimeSec(ts) {
    const d = new Date(ts);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${fmtTimeSec(ts)}`;
  }
  // 分享的微博/公众号博文发布时间。三种来源格式并存：
  //   库内 url_objects.status.created_at = "Fri Jun 26 13:06:05 +0800 2026"（微博开放接口原样）
  //   联网补全（m.weibo.cn）          = "2026-06-26 13:06:05"
  //   公众号文章                     = 秒级时间戳字符串
  // 返回「6月26日 13:06」，跨年补年份；解析不出就返回空串（不显示，别编时间）。
  function pubTimeText(s) {
    // 微博开放接口的月份缩写（英文三字母，大小写敏感）
    const MON3 = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    s = String(s == null ? "" : s).trim();
    if (!s) return "";
    let d = null;
    if (/^\d{9,13}$/.test(s)) {
      d = new Date(Number(s) * (s.length > 12 ? 1 : 1000));
    } else {
      let m = /^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(s);
      if (m) {
        d = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
      } else {
        m = /^\w{3} (\w{3}) (\d{1,2}) (\d{2}):(\d{2}):(\d{2}) ([+-])(\d{2})(\d{2}) (\d{4})$/.exec(s);
        const mon = m ? MON3.indexOf(m[1]) : -1;
        if (mon >= 0) {
          const off = (m[6] === "-" ? -1 : 1) * (+m[7] * 60 + +m[8]);   // 分钟
          d = new Date(Date.UTC(+m[9], mon, +m[2], +m[3], +m[4], +m[5]) - off * 60000);
        }
      }
    }
    if (!d || isNaN(d.getTime()) || d.getFullYear() < 2000) return "";
    const y = d.getFullYear() !== new Date().getFullYear() ? d.getFullYear() + "年" : "";
    return `${y}${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  function colorFor(id) {
    const hues = [210, 268, 340, 20, 130, 180, 40, 300, 235, 95];
    const n = Number(id || 0) % hues.length;
    return `hsl(${hues[n]} 55% 52%)`;
  }
  function initials(name) {
    name = (name || "?").trim();
    return name ? name[0].toUpperCase() : "?";
  }
  function previewText(m) {
    if (!m) return "";
    if (m.kind === "image") return (m.live && m.live.video) ? "[实况照片]" : "[图片]";
    if (m.kind === "file") return "[文件] " + ((m.file && m.file.name) || "");
    if (m.kind === "video") return (m.video && m.video.play) ? "[视频]" : ((m.video && m.video.href) ? ("[链接] " + (m.video.title || "")) : "[视频]");
    if (m.kind === "voice") return "[语音]";
    if (m.kind === "redpacket") return "[红包]";
    if (m.kind === "card" || m.kind === "minicard") return "[链接] " + (((m.cards || [])[0] || {}).title || "");
    if (m.kind === "system" || m.kind === "recall") return (m.system_text || m.text || "").slice(0, 50);
    let t = m.own_text || m.text || "";
    if (!t && m.quote) t = "「" + (m.quote.text || "").slice(0, 40) + "」";
    return String(t).replace(/\n/g, " ").slice(0, 70);
  }
  function toast(msg, ms) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(el._t);
    el._t = setTimeout(() => el.classList.add("hidden"), ms || 2600);
  }
  // 浏览器能直接展示的类型（PDF 查看器 / HTML / 文本 / 图片 / 音视频）：
  // 点击在新标签打开；其余类型直接下载，避免先弹一个空白标签页再关掉。
  function fileViewable(name) {
    return /\.(pdf|html?|xhtml|txt|md|markdown|log|json|jsonl|xml|svg|png|jpe?g|gif|webp|bmp|ico|mp3|wav|ogg|m4a|flac|mp4|webm|m4v|mov)$/i
      .test(String(name || "").trim());
  }
  // ── 视频 / 链接分享 ─────────────────────────────────────────
  function videoCard(m, v) {
    const d = el("div", "m-video-card");
    const cover = el("div", "v-cover");
    if (v.cover) {
      // 用 <img> 而不是 CSS 背景图：只有这样才能读到 naturalWidth/naturalHeight。
      // 微博的封面就是视频首帧，比例与视频一致（竖屏 1080×1920 的视频，封面是 540×960），
      // 所以点开前就能把卡片撑成正确比例，不再把竖屏视频显示成横屏。
      const img = new Image();
      img.alt = "";
      img.decoding = "async";
      img.onload = () => {
        const w = img.naturalWidth, h = img.naturalHeight;
        if (!w || !h) return;
        if (h > w) {
          d.classList.add("portrait");
          d.style.width = "min(232px, 100%)";
        }
        cover.style.aspectRatio = `${w} / ${h}`;
        cover.style.height = "auto";
        // 把比例留给播放器：否则 video 在元数据到达前按默认 300×150 排版，
        // 宽撑满后只有 ~170 高，拿到真实比例才撑开——看起来就是"画面突然变大又变回去"。
        d.dataset.ratio = `${w} / ${h}`;
      };
      img.onerror = () => { cover.classList.add("noimg"); img.remove(); };
      img.src = v.cover;
      cover.appendChild(img);
    } else {
      cover.classList.add("noimg");
    }
    // 时长角标：15 分钟的片子和 15 秒的短片一眼分得开（mt=10 的库内视频没有时长，不显示）
    const dur = Number(v.duration) || 0;
    if (dur > 1) cover.appendChild(el("span", "v-dur", fmtDur(dur)));
    cover.appendChild(el("span", "v-play", "▶"));
    d.appendChild(cover);
    // 不再加「视频 · 点击在线播放」那行：中间的 ▶ 已经足够说明这是可播放的视频，
    // 少一行文字卡片更干净，封面高度也正好等于视频高度（点开后不会变高变矮）。
    d.addEventListener("click", () => {
      // 已经有播放器就别再重建：否则点一下画面/进度条就会把 video 整个换掉、进度归零，
      // 30 秒的视频看起来就像「播完又自动从头开始」。
      if (d.querySelector("video")) return;
      startVideo(d, v, m);
    });
    return d;
  }
  function startVideo(card, v, m) {
    if (!card.isConnected) return;
    if (card.querySelector("video")) return;   // 已经在播放，别重建
    // 点开前的内容高度（不含卡片自身 1px 边框）：清空卡片的瞬间用它占位。
    // 用 offsetHeight 会把边框也算进去，卡片就会比原来高 2px —— 正是残留的"跳一下"。
    const prevH = card.clientHeight;
    const vid = document.createElement("video");
    vid.controls = true;
    vid.autoplay = true;
    vid.playsInline = true;
    vid.preload = "auto";
    vid.src = v.play;
    // 用封面比例先占好位：视频元数据到达前浏览器按 300×150 默认比例排版，
    // 那一瞬间画面会先"小"一下再撑开（用户看到的是"变大又变回去"）。
    if (card.dataset.ratio) vid.style.aspectRatio = card.dataset.ratio;
    const box = el("div", "m-video-box");
    // 高度直接钉死（不是 min-height）：视频在元数据到达前按 300×150 排版、到达后按真实比例，
    // 这个"从小撑大"的过程一旦让容器跟着变高，下面的消息就会跳一下。
    // 钉死后容器高度恒定，画面只在框内变化。
    if (prevH > 0) box.style.height = prevH + "px";
    // 用封面图垫底：点开后封面立刻被移除、视频还没出画面，这一瞬间区域里是空的，
    // 视觉上像"闪了一下"。把封面留作背景，视频就绪后淡入覆盖，过渡就平滑了。
    if (v.cover) box.style.background = `#000 url("${v.cover}") center/cover no-repeat`;
    vid.style.opacity = "0";
    vid.style.transition = "opacity .18s ease";
    // 全屏时 UA 给 video 加 position:fixed，元素脱离文档流 → 父容器高度塌陷 →
    // 列表整体变矮、内容上移（就是"右边消息往上蹦一下"）。把非全屏时的实际高度
    // 记成 min-height，进出全屏都能保住这块占位。
    const lockBoxHeight = () => {
      if (!vid.isConnected || document.fullscreenElement) return;
      const h = vid.getBoundingClientRect().height;
      if (h <= 0) return;
      // 高度已钉死，这里只兜底「视频比封面还高」的极端情况（避免被裁掉内容）
      const cur = parseFloat(box.style.height || "0") || 0;
      if (h > cur + 1) box.style.height = h.toFixed(2) + "px";
    };
    vid.addEventListener("loadeddata", lockBoxHeight, { once: true });
    // 播放器自身的点击（暂停/拖动进度条）不要冒泡回 card：
    // card 上挂着「点击播放」的重建逻辑，冒泡过去会把 video 整个重建、进度归零。
    ["click", "mousedown", "pointerdown"].forEach((ev) =>
      vid.addEventListener(ev, (e) => e.stopPropagation()));
    const loading = el("div", "v-loading");
    loading.innerHTML = '<span class="v-spin"></span> 正在加载视频…';
    box.appendChild(loading);
    vid.addEventListener("loadeddata", () => {
      if (loading.isConnected) loading.remove();
      // 淡入前若已经播过一小段，退回起点，保证用户看到的是开头而不是中间帧
      if (vid.currentTime > 0.35) { try { vid.currentTime = 0; } catch (e) {} }
      vid.style.opacity = "1";          // 首帧就绪后再淡入，避免"封面消失→黑块→画面"的闪烁
    }, { once: true });
    vid.addEventListener("error", () => {
      if (loading.isConnected) loading.remove();
      if (!box.isConnected) return;
      box.innerHTML = "";
      // 说明文字与操作链接分成两组：inline-flex 里直接混排时空间不够会把
      // 「重试」「在浏览器打开」逐字折成竖排（实测）
      const f = el("div", "v-fail");
      f.appendChild(el("span", "v-msg", "视频加载失败（可能已过期或网络不通）"));
      const acts = el("span", "v-acts");
      const r = el("span", "v-retry", "重试");
      r.addEventListener("click", (e) => {
        e.stopPropagation();
        const fresh = videoCard(m, v);
        if (card.parentNode) { card.parentNode.replaceChild(fresh, card); startVideo(fresh, v, m); }
      });
      acts.appendChild(r);
      // 解析不到可播地址（视频被删 / 仅限地区 / 已过期）时至少还能回原站：
      // 分享视频的 href 就是 video.weibo.com/show?fid=…（链接卡片时代点开的就是它）
      if (v.href) {
        const a = el("a", "v-open", "在浏览器打开");
        a.href = v.href; a.target = "_blank"; a.rel = "noopener";
        a.addEventListener("click", (e) => e.stopPropagation());
        acts.appendChild(a);
      }
      f.appendChild(acts);
      box.appendChild(f);
    });
    box.appendChild(vid);
    attachQuality(box, vid, v);
    // 同步记下滚动位置，替换 DOM 后立刻校正：卡片替换会让滚动锚定有机会挪一下视口，
    // 哪怕只有 1~2px，看起来就是"下方的消息动了一下"。
    const stBefore = sc.scrollTop;
    card.innerHTML = "";
    card.appendChild(box);
    if (Math.abs(sc.scrollTop - stBefore) > 0.5) sc.scrollTop = stBefore;
    try { vid.play().catch(() => {}); } catch (e) {}
  }

  // 清晰度角标（分享的微博视频才有 oid；mt=10 的库内视频只有一个源，不给入口）
  // 只有一档时整个角标不出现；点击按 480P→720P→1080P 循环，
  // 换源保留当前进度与播放状态（否则切一下就得从头看）。
  function attachQuality(box, vid, v) {
    if (!v || !v.oid) return;
    const chip = el("span", "v-q", "");
    chip.hidden = true;
    box.appendChild(chip);
    let qs = [], cur = "";
    const label = () => {
      chip.textContent = String(cur || "").toUpperCase();
      chip.title = `切换清晰度（当前 ${String(cur).toUpperCase()}）`;
    };
    const switchTo = (q) => {
      const t = vid.currentTime;
      const playing = !vid.paused;
      chip.classList.add("switching");
      const onReady = () => {
        if (Number.isFinite(t) && t > 0.2) { try { vid.currentTime = t; } catch (e) {} }
        if (playing) { try { vid.play().catch(() => {}); } catch (e) {} }
        chip.classList.remove("switching");
      };
      vid.addEventListener("loadeddata", onReady, { once: true });
      cur = q;
      label();
      vid.src = "/api/video?oid=" + encodeURIComponent(v.oid) + "&q=" + encodeURIComponent(q);
      try { vid.load(); } catch (e) {}
      try { vid.play().catch(() => {}); } catch (e) {}
    };
    fetch("/api/videoinfo?oid=" + encodeURIComponent(v.oid))
      .then((r) => r.json())
      .then((j) => {
        if (!j || !j.ok || !Array.isArray(j.qualities) || j.qualities.length < 2) return;
        qs = j.qualities.slice();
        cur = j.default || qs[qs.length - 1];
        label();
        chip.hidden = false;
        chip.addEventListener("click", (e) => {
          e.stopPropagation();
          const i = qs.indexOf(cur);
          switchTo(qs[(i + 1) % qs.length]);
        });
      })
      .catch(() => {});
  }

  // ── 语音消息（media_type=4；后端 AMR → MP3） ───────────────
  const VOICE_BARS = 26;
  function fmtSec(s) {
    s = Math.max(0, Math.round(s || 0));
    return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
  }
  // 视频时长角标：超过 1 小时带小时位（15:00 / 1:05:12）
  function fmtDur(s) {
    s = Math.max(0, Math.round(s || 0));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
    return (h ? h + ":" + String(m).padStart(2, "0") : String(m)) + ":" + String(ss).padStart(2, "0");
  }
  function voiceCard(m) {
    const v = m.voice || {};
    const card = el("div", "m-voice");
    if (!v.play) {
      card.classList.add("disabled");
      card.innerHTML = '<span class="v-dis">🎤 语音（未保存，可在微博客户端收听）</span>';
      return card;
    }
    const btn = el("button", "v-btn");
    btn.type = "button";
    btn.title = "播放语音";
    const ico = () => btn.querySelector(".v-ico");
    btn.innerHTML = '<span class="v-ico">▶</span>';
    const track = el("div", "v-track");
    track.title = "点击跳转播放位置";
    const bars = [];
    let seed = (Number(String(m.mid).slice(-5)) || 7) % 233280;
    for (let i = 0; i < VOICE_BARS; i++) {
      seed = (seed * 9301 + 49297) % 233280;
      const h = 5 + Math.round((seed / 233280) * 13);
      const b = el("span", "v-bar");
      b.style.height = (i % 2 ? h : Math.max(5, h - 2)) + "px";
      track.appendChild(b);
      bars.push(b);
    }
    const time = el("span", "v-time", "语音");
    card.append(btn, track, time);
    let au = null, failed = false;
    function paint() {
      const dur = au && isFinite(au.duration) && au.duration > 0 ? au.duration : 0;
      const cur = au ? au.currentTime : 0;
      const on = dur ? Math.round((cur / dur) * VOICE_BARS) : 0;
      bars.forEach((b, i) => b.classList.toggle("on", i < on));
      time.textContent = dur ? fmtSec(dur) : (failed ? "加载失败" : "语音");
    }
    function reset() {
      if (au) { try { au.pause(); } catch (e) {} au.removeAttribute("src"); try { au.load(); } catch (e) {} }
      au = null;
    }
    function fail() {
      failed = true;
      card.classList.remove("loading", "playing");
      ico().textContent = "▶";
      card.title = "加载失败，点击重试";
      paint();
      if (v.raw && !card.querySelector(".v-dl")) {
        const a = el("a", "v-dl", "下载");
        a.href = v.raw;
        a.title = "下载原始语音（AMR）";
        card.appendChild(a);
      }
    }
    function start() {
      failed = false;
      card.classList.add("loading");
      paint();
      au = new Audio();
      au.preload = "auto";
      au.src = v.play;
      au.addEventListener("loadedmetadata", () => { card.classList.remove("loading"); paint(); });
      au.addEventListener("timeupdate", paint);
      au.addEventListener("play", () => { card.classList.add("playing"); ico().textContent = "❚❚"; });
      au.addEventListener("pause", () => { card.classList.remove("playing"); ico().textContent = "▶"; });
      au.addEventListener("ended", () => { card.classList.remove("playing"); ico().textContent = "▶"; paint(); });
      au.addEventListener("error", fail);
      au.play().catch(() => { card.classList.remove("loading"); paint(); });
    }
    function toggle() {
      if (failed) { reset(); start(); return; }
      if (!au) { start(); return; }
      if (au.paused) au.play().catch(() => {}); else au.pause();
    }
    btn.addEventListener("click", toggle);
    track.addEventListener("click", (e) => {
      if (!au || !isFinite(au.duration)) { toggle(); return; }
      const r = track.getBoundingClientRect();
      const p = Math.min(1, Math.max(0, (e.clientX - r.left) / Math.max(1, r.width)));
      au.currentTime = p * au.duration;
      paint();
    });
    return card;
  }
  function linkShareCard(v) {
    const a = el("a", "m-share-card");
    a.href = v.href;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    let host = "";
    try { host = new URL(v.href).hostname; } catch (e) {}
    a.innerHTML = `<span class="s-ico">🔗</span><span class="s-main">`
      + `<span class="s-title">${esc(v.title || host || v.href)}</span>`
      + `<span class="s-url">${esc(host)} · 点击在浏览器打开</span></span>`;
    return a;
  }
  async function api(url, opts) {
    const r = await fetch(url, opts);
    if (!r.ok) {
      // 后端错误带 {error, code}：把中文原因带给界面（发送失败时尤其重要，
      // 只显示 "502 /api/send" 用户看不出是 cookie 过期还是文件太大）
      let msg = `${r.status} ${url}`;
      let code = "";
      try {
        const j = await r.json();
        if (j && j.error) msg = j.error;
        if (j && j.code) code = String(j.code);   // 发送结果未确认等要单独提示
      } catch (e) {}
      const err = new Error(msg);
      err.status = r.status;
      if (code) err.code = code;
      throw err;
    }
    return r.json();
  }

  // ── 富文本渲染（转义 → 表情 → 链接 → @） ─────────────────
  function emojiImg(url, alt, big) {
    const src = "/api/proxy?u=" + encodeURIComponent(url);
    return `<img class="emoji${big ? " emoji-lg" : ""}" src="${esc(src)}" alt="${esc(alt)}" loading="lazy">`;
  }
  function richText(text, opts) {
    opts = opts || {};
    let s = esc(text);
    // 微博编号表情 [/eeXXXX.png]（十进制/十六进制编号，如 ee8592 / ee8caa）→ inline 图片
    s = s.replace(/\[\/(ee[0-9A-Za-z]+\.png)\]/g,
      (m0, code) => emojiImg("https://img.t.sinajs.cn/t4/appstyle/expression/emimage/" + code, code, opts.big));
    // 表情（[短语] 与遗留 :code 两种风格）
    s = s.replace(/\[[^\[\]\n]{1,24}\]/g, (m) => {
      const u = S.emoji[m];
      return u ? emojiImg(u, m, opts.big) : m;
    });
    s = s.replace(/:([a-zA-Z_][a-zA-Z0-9_]{0,24})(?![a-zA-Z0-9_])/g, (m0, name) => {
      const u = S.emoji["[" + name + "]"];
      return u ? emojiImg(u, name, opts.big) : m0;
    });
    // 链接
    s = s.replace(/(https?:\/\/[^\s<>"'）)】]+)/g,
      '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>');
    // @提及
    s = s.replace(/(^|[\s（(【「，。；;!！?？:：])@([\u4e00-\u9fa5A-Za-z0-9_\-.]{1,24})/g,
      (m0, pre, name) => `${pre}<span class="mention">@${opts.mention ? opts.mention(name) : name}</span>`);
    return s;
  }
  function isEmojiOnly(text) {
    if (!text) return false;
    const stripped = text.replace(/\[[^\[\]\n]{1,24}\]/g, "").replace(/:[a-zA-Z_][a-zA-Z0-9_]*/g, "").trim();
    return stripped === "" && /(\[|:)/.test(text);
  }
  function proxyPic(u) {
    if (!u) return "";
    if (u.startsWith("http")) return "/api/proxy?u=" + encodeURIComponent(u);
    return u;
  }

  // ── 图片尺寸预取 ──────────────────────────────────────────
  // <img> 在加载完成前高度是 0，加载后突然变成 max-height(250px) —— 这会把
  // 它下面的所有消息往下推（滚动时看到的“跳变”第二大来源，实测 236~248px）。
  // 渲染前先把这一批消息里的图片用 Image() 预取一遍（走 /api/proxy，本地缓存，
  // 通常几十毫秒），拿到 naturalWidth/Height 后写进 width/height 属性，浏览器
  // 就能在图片到达前按真实宽高比预留空间，加载完成时高度不再变化。
  const IMG_DIMS = new Map();        // url -> {w,h} | null
  const IMG_DIM_WAIT = new Map();    // url -> true（预取中）
  function collectImageUrls(items) {
    const out = [];
    (items || []).forEach((m) => {
      (m.images || []).forEach((u) => { if (u) out.push(u); });
    });
    return out;
  }
  function preloadImageDims(items, timeout) {
    const todo = [], seen = new Set();
    collectImageUrls(items).forEach((u) => {
      if (IMG_DIMS.has(u) || IMG_DIM_WAIT.has(u) || seen.has(u)) return;
      seen.add(u); todo.push(u);
    });
    if (!todo.length) return Promise.resolve();
    const cap = todo.slice(0, 48);          // 单批最多预取 48 张，防止整页图片拖慢首屏
    return Promise.all(cap.map((u) => new Promise((res) => {
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        IMG_DIM_WAIT.delete(u);
        res();
      };
      IMG_DIM_WAIT.set(u, true);
      const im = new Image();
      im.onload = () => {
        if (im.naturalWidth && im.naturalHeight) IMG_DIMS.set(u, { w: im.naturalWidth, h: im.naturalHeight });
        finish();
      };
      im.onerror = () => { if (!IMG_DIMS.has(u)) IMG_DIMS.set(u, null); finish(); };
      im.src = u;
      setTimeout(finish, timeout || 800);   // 超时先渲染，迟到的尺寸只对下次渲染生效
    })));
  }
  function applyImgDims(img, u) {
    const d = IMG_DIMS.get(u);
    if (d && d.w && d.h) { img.width = d.w; img.height = d.h; }
    return img;
  }

  // ── 消息渲染 ────────────────────────────────────────────
  function el(tag, cls, html) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (html != null) e.innerHTML = html;
    return e;
  }

  // 引用里的媒体占位：平台只复制了「图片/视频/语音…」这类类型名，没有原文（也就没有缩略图）。
  // 裸文字在灰条里像个无名标签，配个图标才读得出「引用的是一张图片」。
  const Q_MEDIA_ICON = {
    "图片": "🖼", "[图片]": "🖼", "分享图片": "🖼",
    "视频": "🎬", "[视频]": "🎬", "分享视频": "🎬",
    "语音": "🎙", "[语音]": "🎙", "分享语音": "🎙",
    "文件": "📄", "[文件]": "📄", "分享文件": "📄",
    "链接": "🔗", "[链接]": "🔗", "网页链接": "🔗", "分享链接": "🔗",
    "动画表情": "😊", "[动画表情]": "😊", "表情": "😊",
    "位置": "📍", "[位置]": "📍", "名片": "👤", "[名片]": "👤",
    "红包": "🧧", "[红包]": "🧧", "转账": "💰", "[转账]": "💰",
  };
  // 引用块：ctx={gid,mid,ts} 供"跳转到原消息"使用；每层带独立跳转按钮
  // 每层结构（与原始文本顺序一致）：更内层的引用（被引用的消息）在上，本层作者+正文在下
  function quoteHtml(q, depth, ctx) {
    if (!q || depth > 5) return "";
    const qid = `${ctx.mid}:${depth}`;
    const inner = quoteHtml(q.quote, depth + 1, ctx);
    const author = q.author ? `<span class="q-author">${esc(q.author)}：</span>` : "";
    const qraw = String(q.text || "");
    const mic = Q_MEDIA_ICON[qraw.trim()];
    const body = mic
      ? `<span class="q-media"><span class="q-mi">${mic}</span>${esc(qraw.trim())}</span>`
      : richText(qraw);
    // 截断状态显式交给后端：qlen 是引用正文的真实长度，qell=1 表示微博自己用「…」截过。
    // 末尾没有省略号也可能已经被我们 300 字/接口 200 字截断 —— 后端按 qlen 判断，不靠猜。
    const qcp = Array.from(String(q.text || ""));   // 码点数组：与后端 Python len() 同口径，emoji 不会多数
    const qtext = qcp.join("");
    const ell = /(?:…|\.\.\.)\s*$/.test(qtext) ? 1 : 0;
    const peek = qtext.replace(/\s+/g, " ").trim().slice(0, 16);
    const who = q.author ? `（${q.author}）` : "";
    const jtitle = `跳转到这一层的原消息${who}：${peek}${qcp.length > 16 ? "…" : ""}`;
    // qtext 给匹配用（最多 300 码点，不 split emoji）；qfull 只在超过 300 时带全文，供缓存键用
    const qattr = qcp.slice(0, 300).join("");
    const qfull = qcp.length > 300 ? qtext : "";
    const jbtn = (qtext.trim().length >= 4)
      ? `<button type="button" class="q-jump" data-qid="${esc(qid)}" data-qtext="${esc(qattr)}" ` +
        `data-qlen="${qcp.length}" data-qell="${ell}" data-qfull="${esc(qfull)}" ` +
        `data-qts="${ctx.ts}" data-qgid="${ctx.gid}" data-qsrc="${esc(String(ctx.mid))}" ` +
        `title="${esc(jtitle)}" aria-label="${esc(jtitle)}">↩</button>`
      : "";
    return `<div class="quote-block${(mic && !q.author) ? " q-media-only" : ""}" data-qid="${esc(qid)}">${inner}` +
      `<div class="q-body">${jbtn}${author}<span class="q-text">${body}</span></div></div>`;
  }

  function avatarEl(name, avatar, id, sizeCls) {
    if (avatar) {
      const img = el("img", sizeCls);
      img.src = avatar; img.alt = name || ""; img.loading = "lazy";
      img.onerror = function () { this.replaceWith(initAvatar(name, id, sizeCls)); };
      return img;
    }
    return initAvatar(name, id, sizeCls);
  }
  function initAvatar(name, id, sizeCls) {
    const d = el("div", sizeCls + " init");
    d.textContent = initials(name);
    d.style.background = colorFor(id);
    return d;
  }

  function renderMsg(m, groupFirst, isTarget) {
    const daySet = groupFirst === undefined;
    const wrap = el("div", "msg" + (groupFirst ? "" : " grouped") + (isTarget ? " target" : ""));
    wrap.dataset.mid = m.mid;
    wrap.dataset.ts = String(m.ts || 0);   // 双栏折叠汇总条定位需要
    // 悬浮头像用：连发消息只有第一条有头像 → 记住是否组首、发件人信息
    wrap.dataset.gfirst = groupFirst === undefined ? "0" : (groupFirst ? "1" : "0");
    wrap.dataset.sname = m.sender_name || "";
    wrap.dataset.sid = String(m.sender_id || 0);
    wrap.dataset.savatar = m.avatar || "";
    wrap.dataset.kind = m.kind || "normal";   // 供双栏「重新署名」判断：图片/视频/文件高度不稳，不参与间距判定
    const ownerId = S.owners[String(m.gid)];
    const isOwner = !!ownerId && Number(m.sender_id) === Number(ownerId);

    if (m.kind === "system" || m.kind === "recall" || m.kind === "redpacket") {
      wrap.className = "msg-system" + (isTarget ? " target" : "");
      const inner = el("div", "sys-inner");
      let txt;
      if (m.kind === "recall") txt = richText(m.system_text || m.text || ((String(m.sender_name || "").trim() ? `${String(m.sender_name).trim()} 撤回了一条消息` : "撤回了一条消息")));
      else if (m.kind === "redpacket") {
        const who = String(m.sender_name || "").trim();
        txt = who ? `🧧 ${esc(who)} 发了一个红包` : "🧧 红包消息";
      }
      else txt = richText(m.system_text || m.text || m.msg_type_name);
      // 系统通知里的可点链接（如防诈提醒的「查看案例」）
      if (m.system_link && m.system_link.url) {
        const label = esc(m.system_link.text || "");
        if (label && txt.includes(label)) {
          txt = txt.replace(label,
            `<a href="${esc(m.system_link.url)}" target="_blank" rel="noopener noreferrer">${label}</a>`);
        }
      }
      inner.innerHTML = txt;
      // 撤回通知：可查看被撤回消息的存档内容
      if (m.kind === "recall" && m.recall_mids && m.recall_mids.length) {
        const btn = el("span", "recall-btn");
        btn.dataset.mids = m.recall_mids.join(",");
        btn.textContent = m.recall_mids.length > 1 ? `查看被撤回的 ${m.recall_mids.length} 条消息` : "查看被撤回的消息";
        inner.appendChild(btn);
      }
      // 344 历史撤回通知：抓取时原文就已经被服务端替换成这条通知，
      // **它就是那条被撤回的消息**（raw 里不带原消息 id，也没有别的消息可关联）。
      // 所以直接给它自己打「已撤回」标记，不再去找"被撤回的是哪一条"。
      // 文案同时去掉重复的「撤回」动词：「已撤回」+「某群友 的一条消息」。
      if (m.kind === "recall" && m.recall_self) {
        txt = txt.replace(/撤回了一条(成员)?消息/, "的一条$1消息");
        inner.innerHTML = txt;
        const tg = el("span", "recalled-tag self");
        tg.textContent = "已撤回";
        tg.title = "这条通知就是被撤回的那条消息：原文在服务端已被替换，本地没有抓到内容";
        inner.insertBefore(tg, inner.firstChild);
        wrap.classList.add("recalled-self");
      }
      wrap.appendChild(inner);
      wrap.appendChild(el("span", "m-ptime", fmtTimeSec(m.ts)));
      if (m.kind === "system" && Number(m.sender_id) === FRAUD_SENDER_ID
          && FRAUD_RE.test(String(m.system_text || m.text || ""))) {
        wrap.dataset.hideable = "antifraud";
      }
      return wrap;
    }

    if (isOwner) wrap.classList.add("owner");
    wrap.appendChild(el("span", "m-ptime", fmtTimeSec(m.ts)));

    // 头像：组首头像统一由 .msg-run > .run-av 提供（在滚动内容里、能 sticky 吸顶），
    // 消息内只留 36px 空位。**双栏以前还渲染一份内联头像**，静止时与 .run-av 像素级重合，
    // 一旦开始吸顶，内联那份跟着消息往上滚 → 同时看到两个头像（用户 2026-11-03 报），已去掉。
    const avWrap = el("div", "m-avatar-wrap");
    avWrap.appendChild(el("div", "m-avatar-placeholder"));
    wrap.appendChild(avWrap);

    const body = el("div", "m-body");
    if (groupFirst) body.appendChild(msgHeadEl(m, m.sender_id, m.sender_name, m.ts, m.gid));

    // 引用块 + 正文包进同一气泡容器（气泡模式下整块呈现为一个气泡）
    let bubble = null;
    if (m.quote) {
      bubble = el("div", "m-bubble");
      bubble.insertAdjacentHTML("beforeend", quoteHtml(m.quote, 0, m));
      body.appendChild(bubble);
    }
    // 引用消息的所有内容都进同一个气泡：只把文字放进去、卡片/图片留在外面时，
    // 引用块和正文分属两个视觉块，读者会当成两条消息（用户 2026-11-23 报
    // 「引用了图片 + 正文是一条链接」看不出引用关系）。
    const pbody = bubble || body;   // 引用消息的正文容器

    // 文本
    let text = m.own_text != null ? m.own_text : m.text;
    // 纯链接消息已在下方以卡片呈现，避免重复展示裸 URL
    if ((m.kind === "card" || m.kind === "minicard") && m.cards && m.cards.length
        && text && /^\s*https?:\/\/\S+\s*$/.test(text)) {
      text = "";
    }
    // 动画表情（media_type=15）：表情图已在下方单独渲染，"[动画表情]"占位文本不再重复显示
    if (m.media_type === 15 && m.images && m.images.length && text.trim() === "[动画表情]") {
      text = "";
    }
    if (m.kind === "normal" || m.kind === "card" || m.kind === "minicard") {
      if (text && text.trim()) {
        const emojiOnly = isEmojiOnly(text);
        const tdiv = el("div", "m-text", richText(text, { big: false }));
        if (emojiOnly) wrap.classList.add("emoji-only"), tdiv.innerHTML = richText(text, { big: true });
        pbody.appendChild(tdiv);
      }
    }

    // 图片
    if (m.images && m.images.length) {
      const grid = el("div", "m-images");
      const liveV = (m.live && m.live.video && m.images.length === 1) ? m.live.video : null;
      m.images.forEach((u) => {
        const img = el("img", "m-image" + (m.kind === "image" ? "" : " emoji-pic"));
        img.src = u; img.loading = "lazy"; img.alt = "[图片]";
        applyImgDims(img, u);            // 预留真实宽高比，加载完成时不再撑高
        if (liveV) img.dataset.live = liveV;
        img.addEventListener("click", () => showLightbox(u, liveV, img));
        grid.appendChild(img);
      });
      if (liveV) attachLive(grid, liveV);
      pbody.appendChild(grid);
    }

    // 文件
    if (m.kind === "file" && m.file) {
      const f = m.file;
      const a = el("a", "m-file");
      const viewable = fileViewable(f.name);
      if (f.url) {
        a.href = f.url;
        if (viewable) {
          a.target = "_blank"; a.rel = "noopener";
        } else {
          // 直接下载：download 属性 + 不设 target，Chrome 就不会先开空白标签页
          // （开了再被下载关掉，看起来像闪一下新窗口）
          a.setAttribute("download", f.name || "download");
        }
      } else { a.classList.add("disabled"); }
      const ext = (f.name.split(".").pop() || "?").toUpperCase().slice(0, 4);
      const hint = !f.url ? "文件尚未保存到本地"
        : viewable ? (f.local ? "本地文件 · 点击在浏览器中打开" : "在线获取 · 点击在浏览器中打开")
        : (f.local ? "本地文件 · 点击下载" : "在线获取 · 点击下载");
      a.innerHTML = `<span class="f-icon">${esc(ext)}</span>
        <span><div class="f-name">${esc(f.name)}</div>
        <div class="f-hint">${hint}</div></span>`;
      if (f.url && !viewable) a.addEventListener("click", () => toast(`开始下载：${f.name}`));
      pbody.appendChild(a);
    }

    // 链接卡片
    if ((m.kind === "card" || m.kind === "minicard") && m.cards && m.cards.length) {
      m.cards.slice(0, 2).forEach((c) => {
        const a = el("a", "m-card");
        if (c.url) { a.href = c.url; a.target = "_blank"; a.rel = "noopener"; }
        const cardPics = (c.pics || []).filter((p) => p && p.thumb);
        if (cardPics.length) a.classList.add("has-pics");
        const pic = (!cardPics.length && c.pic)
          ? `<img class="c-pic" src="${esc(proxyPic(c.pic))}" loading="lazy" onerror="this.style.display='none'">` : "";
        let host = "";
        try { host = c.url ? new URL(c.url).hostname : ""; } catch (e) {}
        const isWb = c.kind === "weibo" || /weibo\.(com|cn)$/i.test(host);
        const isWx = c.kind === "wechat" || /(^|\.)mp\.weixin\.qq\.com$/i.test(host);
        const badge = isWb ? "微博" : (isWx ? "微信公众号" : (host || "链接"));
        const badgeCls = isWb ? " wb" : (isWx ? " wx" : "");
        const byline = c.account || c.author
          || (isWb || isWx ? "" : (c.title && c.title !== host ? c.title : ""));
        // 博文发布时间：只有微博卡片能拿到（库内 status.created_at / 联网补全），解析不出不显示
        const pub = isWb ? pubTimeText(c.created) : "";
        a.innerHTML = `<div class="c-main">
            <div class="c-top"><span class="c-badge${badgeCls}">${esc(badge)}</span>${byline ? `<span class="c-byline">${esc(byline)}</span>` : ""}${pub ? `<span class="c-time">${esc(pub)}</span>` : ""}</div>
            ${!isWb && c.title && c.title !== byline ? `<div class="c-title">${esc(c.title)}</div>` : ""}
            ${c.desc && !(c.rt && c.desc.trim() === "转发微博") ? `<div class="c-desc">${esc(c.desc)}</div>` : ""}
            ${picsHTML(cardPics)}
            ${rtHTML(c.rt)}
            ${host ? `<div class="c-url">${esc(host)}</div>` : ""}
          </div>${pic}`;
        bindThumbs(a);
        const rtl = a.querySelector(".c-rt-link");
        if (rtl) rtl.addEventListener("click", (e) => {
          e.preventDefault(); e.stopPropagation();
          window.open(rtl.dataset.rtUrl, "_blank", "noopener");
        });
        const rtv = a.querySelector(".c-rt-video");
        if (rtv) rtv.addEventListener("click", (e) => {
          e.preventDefault(); e.stopPropagation();
          rtPlayVideo(rtv);
        });
        pbody.appendChild(a);
        if (!SC_STATIC) {      // 卡片是静态快照：不做链接预览/视频探测，避免出图前 DOM 还在变
          enhanceCard(a, c, isWb);
          probeRtVideos(a);   // 原博视频 chip：先探明再决定显不显示
        }
      });
    }

    // 视频 / 链接分享
    if (m.kind === "video") {
      const v = m.video || {};
      if (v.play) pbody.appendChild(videoCard(m, v));
      else if (v.href) pbody.appendChild(linkShareCard(v));
      else pbody.appendChild(el("div", "m-video-note", "🎬 视频（未保存到本地，可在微博客户端查看）"));
    }

    // 语音消息（media_type=4）
    if (m.kind === "voice" && m.voice) pbody.appendChild(voiceCard(m));

    // 表态（态度/点赞）chips
    const atts = S.attOv.get(String(m.mid)) || m.attitudes || [];
    if (atts && atts.length) {
      const d = el("div", "m-atts");
      d.innerHTML = atts.slice(0, 12).map(attChipHtml).join("");
      body.appendChild(d);
    }

    // 低信息量消息标记（渲染后由 applyCompaction 统一折叠/精简）
    if (m.kind === "normal" && !m.quote && !(m.images && m.images.length)
        && !(m.cards && m.cards.length) && !m.file) {
      const ot = m.own_text != null ? String(m.own_text) : "";
      if (m.media_type === 0 && isGreeting(ot)) {
        wrap.dataset.compact = "greet";
      } else if (ot) {
        const rp = RP_THANKS_RE.exec(ot.trim());
        if (rp) {
          wrap.dataset.compact = "rp";
          wrap.dataset.compactLabel = `抢到了 ${rp[2]} 的 ${rp[1]} 元红包`;
        }
      }
    }

    if (m.recalled) {
      wrap.classList.add("recalled");
      wrap.appendChild(recalledTagEl(m.recalled_by || ""));   // 绝对定位：右上角精确时间正下方
    }

    wrap.appendChild(body);
    scheduleQuoteResolve();
    return wrap;
  }

  // 被撤回消息：弱化显示 + "已撤回"标记
  function recalledTagEl(who) {
    const tg = el("span", "recalled-tag");
    tg.textContent = "已撤回";
    tg.title = who ? `已被 ${who} 撤回（本地保留了原文）` : "已被撤回（本地保留了原文）";
    return tg;
  }
  function markRecalledNode(mid, who) {
    const node = listEl.querySelector(`.msg[data-mid="${CSS.escape(String(mid))}"]`);
    if (!node) return;
    node.classList.add("recalled");
    let tg = node.querySelector(".recalled-tag");
    if (!tg) {
      tg = recalledTagEl(who);
      node.appendChild(tg);   // 绝对定位：右上角精确时间正下方
    } else if (who) {
      tg.title = `已被 ${who} 撤回（本地保留了原文）`;
    }
  }
  // 331 撤回到达时同步改内存与各群缓存：只在 DOM 上打标不够——目标消息不在视口
  //（在别的群/上下文模式/断线补齐后）时 markRecalledNode 找不到节点，切群缓存恢复
  // 或重新渲染后「已撤回」标签就丢了，看起来像撤回通知没关联到消息。
  function markRecalledData(mid, who) {
    const ms = String(mid);
    const apply = (arr) => {
      if (!Array.isArray(arr)) return;
      for (const m of arr) {
        if (m && String(m.mid) === ms) {
          m.recalled = true;
          if (who) m.recalled_by = who;
        }
      }
    };
    apply(S.items);
    for (const k in S.groupCache) {
      const c = S.groupCache[k];
      if (c && c.items !== S.items) apply(c.items);
    }
  }

  // 博文配图缩略图：经本地代理按需加载（浏览到才加载，不预存/不落媒体库），点击开大图灯箱
  function picsHTML(list) {
    if (!list || !list.length) return "";
    return `<div class="c-pics">` + list.map((p) =>
      `<img class="c-thumb" src="${esc(proxyPic(p.thumb))}" data-large="${esc(proxyPic(p.large || p.thumb))}" loading="lazy" decoding="async" alt="[图片]">`
    ).join("") + `</div>`;
  }

  // 转发微博：被转发的原博（作者 + 正文 + 配图），点「原博」在新标签打开
  function rtHTML(rt) {
    if (!rt || (!rt.text && !rt.author)) return "";
    const pics = (rt.pics || []).filter((p) => p && p.thumb);
    const hasTcn = /https?:\/\/t\.cn\/\w+/.test(rt.text || "");   // 视频原博通常带 t.cn 视频链接
    // 这个 chip 默认藏着：渲染后由 probeRtVideos() 去探一下，确认是视频才显示。
    // 只凭「正文里有 t.cn」就当视频会骗人（实测 24 条里 10 条不是视频：文章/已删/无权限）。
    const acts = (hasTcn && rt.url ? `<span class="c-rt-video" hidden data-rt-url="${esc(rt.url)}" title="解析并播放原博视频">▶ 原博视频</span>` : "") +
      (rt.url ? `<span class="c-rt-link" data-rt-url="${esc(rt.url)}" title="在新标签打开原博">原博 ↗</span>` : "");
    const rtPub = pubTimeText(rt.created);
    return `<div class="c-rt">` +
      `<div class="c-rt-head"><span class="c-rt-by">@${esc(rt.author || "")}</span>` +
      (rtPub ? `<span class="c-rt-time">${esc(rtPub)}</span>` : "") +
      (acts ? `<span class="c-rt-acts">${acts}</span>` : "") +
      `</div>` +
      (rt.text ? `<div class="c-rt-desc">${esc(rt.text)}</div>` : "") +
      picsHTML(pics) +
      `</div>`;
  }

  // 原博视频 chip 的「先探测再显示」：队列 + 4 并发，别一次打十几个请求
  const RTV_QUEUE = [];
  let RTV_RUNNING = 0;
  function probeRtVideos(root) {
    root.querySelectorAll(".c-rt-video[hidden]").forEach((chip) => {
      if (chip.dataset.q) return;
      chip.dataset.q = "1";
      RTV_QUEUE.push(chip);
    });
    if (RTV_QUEUE.length) setTimeout(rtvPump, 60);
  }
  function rtvPump() {
    while (RTV_RUNNING < 4 && RTV_QUEUE.length) {
      const chip = RTV_QUEUE.shift();
      if (!chip.isConnected || !chip.hidden) continue;
      RTV_RUNNING++;
      rtvProbe(chip).finally(() => {
        RTV_RUNNING--;
        if (RTV_QUEUE.length) setTimeout(rtvPump, 40);
      });
    }
  }
  async function rtvProbe(chip) {
    const url = chip.dataset.rtUrl;
    if (!url) return;
    const apply = (r) => {
      if (!chip.isConnected || !r || !r.video || !r.play) return;   // 不是视频：chip 一直藏着
      const dur = Math.floor(Number(r.duration) || 0);
      if (dur) chip.title = `播放原博视频（${Math.floor(dur / 60)}:${String(dur % 60).padStart(2, "0")}）`;
      chip.hidden = false;
    };
    if (S.rtvCache.has(url)) return apply(S.rtvCache.get(url));
    try {
      const r = await fetch("/api/rtvideo?u=" + encodeURIComponent(url)).then((x) => x.json());
      S.rtvCache.set(url, r);     // 非视频也存：下次渲染直接按结论藏起来，不再探测
      apply(r);
    } catch (e) { /* 网络抖动：不缓存，下次渲染再试 */ }
  }

  // 卡片内视频的画面点击语义。
  // 这类播放器挂在 <a class="m-card" target="_blank"> 里面：stopPropagation 只拦监听器，
  // 拦不住浏览器对 <a> 的「激活」默认行为 —— 实测点画面依旧会新开一条微博标签页
  //（播完再点、全屏里单击/双击都一样）。必须 preventDefault 才截得住；代价是原生
  //「单击播放/暂停、双击全屏」也一起被取消，所以这两条在这里自己补回来。
  // 控制条是 UA 影子 DOM，它的点击不会派发到 <video> 上，因此不受影响。
  function bindCardVideo(v) {
    // 拖进度条、按控制条按钮不冒泡到外层卡片；不 preventDefault，保住焦点与原生交互。
    ["mousedown", "pointerdown"].forEach((ev) =>
      v.addEventListener(ev, (e) => e.stopPropagation()));
    v.addEventListener("click", (e) => {
      e.preventDefault();     // 关键：否则外层 <a> 在同一次点击里打开微博
      e.stopPropagation();
      if (!v.isConnected) return;
      if (v.ended) {          // 播完后再点画面 = 从头重播（与控制条上的重播按钮一致）
        try { v.currentTime = 0; } catch (err) {}
        const p = v.play();
        if (p && p.catch) p.catch(() => {});
        return;
      }
      if (v.paused) { const p = v.play(); if (p && p.catch) p.catch(() => {}); }
      else v.pause();
    });
    // 双击：全屏 / 退出全屏。两次单击的播放状态切换会互相抵消，和原生双击一致。
    v.addEventListener("dblclick", (e) => {
      e.preventDefault();
      e.stopPropagation();
      toggleVideoFullscreen(v);
    });
  }
  function toggleVideoFullscreen(v) {
    const d = document;
    if (d.fullscreenElement || d.webkitFullscreenElement) {
      const ex = d.exitFullscreen || d.webkitExitFullscreen;
      if (ex) { const p = ex.call(d); if (p && p.catch) p.catch(() => {}); }
      return;
    }
    // webkitEnterFullscreen（旧 iOS）是同步接口、不返回 Promise
    const req = v.requestFullscreen || v.webkitRequestFullscreen
      || v.webkitEnterFullscreen || v.msRequestFullscreen;
    if (!req) return;
    try {
      const p = req.call(v);
      if (p && p.catch) p.catch(() => {});
    } catch (err) { /* 没有用户手势或被策略拒绝：保持原状 */ }
  }

  // 原博视频：点击「原博视频」→ 后端联网解析 mp4 → 在卡片内就地播放
  async function rtPlayVideo(chip) {
    if (chip.dataset.busy) return;
    const box = chip.closest(".c-rt");
    const url = chip.dataset.rtUrl;
    const label = chip.textContent;
    chip.dataset.busy = "1";
    chip.textContent = "解析中…";
    const reset = (txt, ms) => {
      chip.textContent = txt;
      setTimeout(() => { chip.textContent = label; delete chip.dataset.busy; }, ms || 1800);
    };
    try {
      const r = await fetch("/api/rtvideo?u=" + encodeURIComponent(url)).then((x) => x.json());
      if (!r || !r.ok || !r.video || !r.play) {
        // chip 只在探明是视频时才显示，走到这里基本是「刚被删/权限变了」→ 打开原博兜底
        const tgt = (r && r.page_url) || url;
        try { window.open(tgt, "_blank", "noopener"); } catch (e) {}
        reset("已打开原博", 1500);
        return;
      }
      const v = el("video", "c-rt-player");
      v.controls = true;
      v.autoplay = true;
      v.playsInline = true;
      v.preload = "auto";
      v.src = r.play;
      if (r.cover) v.poster = r.cover;
      if (r.orientation === "vertical") v.classList.add("vertical");
      bindCardVideo(v);   // 画面点击只管播放/全屏，不再冒泡去开微博
      chip.remove();
      box.appendChild(v);
    } catch (e) {
      reset("解析失败");
    }
  }
  function bindThumbs(root) {
    root.querySelectorAll(".c-thumb").forEach((img) => {
      if (img.dataset.bound) return;
      img.dataset.bound = "1";
      img.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        showLightbox(img.dataset.large || img.src, null, img);
      });
      img.addEventListener("mouseenter", () => {
        const pre = new Image();   // 悬停预取大图，点击秒开
        pre.src = img.dataset.large || img.src;
      }, { once: true });
      img.addEventListener("error", () => { img.style.display = "none"; });
    });
  }

  // 链接卡片正文预览：微博博文（后端从库内 status 提取 / 联网补全）、普通网页（og+正文）
  function enhanceCard(cardEl, c, isWb) {
    if (!c.url || !/^https?:/i.test(c.url)) return;
    const need = !isWb || !c.desc || c.truncated; // 微博卡片缺正文或长文截断时才联网
    if (!need) return;
    let p = S.linkPreviews.get(c.url);
    if (!p) {
      p = fetch("/api/linkpreview?u=" + encodeURIComponent(c.url))
        .then((r) => r.json())
        .catch(() => ({ ok: false }));
      S.linkPreviews.set(c.url, p);
    }
    p.then((data) => {
      if (!data || !data.ok || !cardEl.isConnected) return;
      const main = cardEl.querySelector(".c-main");
      if (!main) return;
      const text = isWb ? (data.text || "") : (data.text || data.desc || "");
      if (text) {
        let descEl = main.querySelector(".c-desc");
        if (!descEl) {
          descEl = el("div", "c-desc");
          const urlEl = main.querySelector(".c-url");
          main.insertBefore(descEl, urlEl || null);
        }
        descEl.textContent = text;
      }
      if (!isWb && data.title) {
        let t = main.querySelector(".c-title");
        if (!t) {
          t = el("div", "c-title");
          const top = main.querySelector(".c-top");
          main.insertBefore(t, top ? top.nextSibling : main.firstChild);
        }
        t.textContent = data.title;
      }
      // 微信公众号：徽标 + 公众号名（官方样式：不代表微博，也不该显示域名）
      if (data.kind === "wechat") {
        const badge = main.querySelector(".c-badge");
        if (badge) { badge.textContent = "微信公众号"; badge.classList.add("wx"); }
        if (data.account) {
          let by = main.querySelector(".c-byline");
          if (!by) {
            by = el("span", "c-byline");
            const top = main.querySelector(".c-top");
            (top || main).appendChild(by);
          }
          by.textContent = data.account;
        }
        cardEl.classList.add("wxcard");
      }
      // 微博卡片：博主名。t.cn 分享的 url_objects 里常常没有作者（info.title/description 都为空，
      // 也没有 status 子对象），只能靠联网预览补；不补的话卡片上就只剩正文和域名。
      if (data.kind === "weibo" && data.author) {
        let by = main.querySelector(".c-byline");
        if (!by) {
          by = el("span", "c-byline");
          const top = main.querySelector(".c-top");
          (top || main).appendChild(by);
        }
        if (!by.textContent.trim()) by.textContent = data.author;
      }
      // 微博卡片：发布时间（离线卡片没有 created 时由联网预览补）
      if (data.kind === "weibo" && !main.querySelector(".c-time")) {
        const pub = pubTimeText(data.created);
        if (pub) {
          const sp = el("span", "c-time");
          sp.textContent = pub;
          (main.querySelector(".c-top") || main).appendChild(sp);
        }
      }
      // 通用外链的封面图（og:image / 公众号封面）：补成卡片右侧缩略图（没有配图行时）
      if (data.image && !cardEl.querySelector(".c-pic") && !cardEl.querySelector(".c-pics")) {
        cardEl.insertAdjacentHTML("beforeend",
          `<img class="c-pic" src="${esc(proxyPic(data.image))}" loading="lazy" alt="" onerror="this.remove()">`);
      }
      // 联网补到的博文配图：注入缩略图行（已有则不重复）
      const dpics = (data.pics || []).filter((p) => p && p.thumb);
      if (dpics.length && !main.querySelector(".c-pics")) {
        cardEl.classList.add("has-pics");
        const urlEl = main.querySelector(".c-url");
        (urlEl || main).insertAdjacentHTML(urlEl ? "beforebegin" : "beforeend", picsHTML(dpics));
        bindThumbs(main);
        const oldPic = cardEl.querySelector(".c-pic");
        if (oldPic) oldPic.remove();
      }
      cardEl.classList.add("enhanced");
    });
  }

  // 表态 chip：名称映射到微博表情图（[名称] 键），无映射时回退文字
  function attChipHtml(a) {
    const u = S.emoji["[" + (a.name || "") + "]"];
    const cnt = a.count > 1 ? ` <b>${a.count}</b>` : "";
    if (u) {
      return `<span class="att-chip" title="${esc(a.name)}">` +
        `<img class="emoji" src="${esc("/api/proxy?u=" + encodeURIComponent(u))}" loading="lazy" alt="${esc(a.name)}">${cnt}</span>`;
    }
    return `<span class="att-chip">${esc(a.name)}${cnt}</span>`;
  }

  // 表态更新后刷新已渲染消息的 chips
  function updateAttitudeDom(mid) {
    const node = listEl.querySelector(`.msg[data-mid="${mid}"]`);
    if (!node) return;
    const atts = S.attOv.get(mid) || [];
    let d = node.querySelector(".m-atts");
    if (!atts.length) { if (d) d.remove(); return; }
    if (!d) {
      d = el("div", "m-atts");
      const body = node.querySelector(".m-body") || node;
      body.appendChild(d);
    }
    d.innerHTML = atts.slice(0, 12).map(attChipHtml).join("");
  }

  function daySepEl(ts) {
    return el("div", "day-sep", `<span>${esc(fmtDay(ts))}</span>`);
  }

  function sameGroup(a, b) {
    return a && b
      && a.gid === b.gid
      && a.sender_id === b.sender_id
      && a.kind !== "system" && b.kind !== "system"
      && a.kind !== "recall" && b.kind !== "recall"
      && dayKey(a.ts) === dayKey(b.ts)
      && (b.ts - a.ts) < 5 * 60 * 1000;
  }

  // ── 渲染主入口 ─────────────────────────────────────────
  // 连发组容器：组首头像放在这里，用 CSS sticky 吸顶（浏览器合成器负责，滚动零延迟）
  // 这三类消息渲染成 .msg-system（居中胶囊），不进“连发组”，也没有头像
  function isSysKind(m) { return m.kind === "system" || m.kind === "recall" || m.kind === "redpacket"; }
  // 连发分组只看「真人消息」：系统胶囊（防诈提醒/撤回通知/红包）插在同一个人两条消息中间，
  // 不打断这一段——后一条仍然是续条（无头像、无昵称）。
  // 胶囊是独立的居中元素，不能塞进 .msg-run（会破坏组容器的 sticky 头像与折叠逻辑），
  // 所以后一条要另开一个**不带头像的续段容器** `.msg-run.cont`（cont 段没有 .run-av，
  // syncRunHeads/applyRunAv 都会跳过它）。
  function avatarNode(m) {
    const av = avatarEl(m.sender_name, m.avatar, m.sender_id, "m-avatar");
    av.setAttribute("aria-label", m.sender_name || "");   // 用 aria-label 代替 title：头像已有画像卡，别再让浏览器弹原生 tooltip 方块
    av.dataset.uid = String(m.sender_id);
    av.addEventListener("click", () => onAvatarClick(m.sender_id, m.sender_name));
    av.addEventListener("mouseenter", (e) => pfCardHover(m.sender_id, m.sender_name, e));
    av.addEventListener("mousemove", (e) => { pfCardX = e.clientX; pfCardY = e.clientY; pfCardMoveQueued(); });
    av.addEventListener("mouseleave", () => pfCardLater());
    return av;
  }
  function runAvEl(m) {
    const ra = el("div", "run-av");
    ra.dataset.uid = String(m.sender_id);   // 挂在容器上：图挂了被替换成首字色块时仍然有效
    ra.appendChild(avatarNode(m));
    return ra;
  }
  function runEl(m, cont) {
    const run = el("div", cont ? "msg-run cont" : "msg-run");
    if (cont) return run;
    run.appendChild(runAvEl(m));
    return run;
  }
  // 组头像必须永远属于组内第一条消息。迟到插入/切组会让消息在组容器之间搬动，
  // 而 .run-av 里的 <img> 是建组时按当时的组首画的——不校验就会出现
  // 「A 的发言挂着 B 的头像、署名却是 A」（2026-11-26 实测：迟到插入插到别人组最前面）。
  function msgDataOfNode(node) {
    return msgOfNode(node) || {
      sender_id: Number(node.dataset.sid || 0),
      sender_name: node.dataset.sname || "",
      avatar: node.dataset.savatar || "",
    };
  }
  function runAvMatches(ra, node) {
    if (!ra || !node) return false;
    const uid = ra.dataset.uid != null ? ra.dataset.uid : ((ra.querySelector("[data-uid]") || {}).dataset || {}).uid;
    if (uid == null) return false;
    if (String(uid) !== String(node.dataset.sid || "0")) return false;
    const img = ra.querySelector("img");
    // 图挂掉时头像已回落成「首字色块」（颜色由 uid 决定）：视为已经对上，别每轮重建、反复发请求
    if (!img) return true;
    return (img.getAttribute("src") || "") === (node.dataset.savatar || "");
  }
  function ensureRunAv(run, node) {
    const ra = runAvOf(run);
    if (!ra || !node) return ra;
    if (runAvMatches(ra, node)) return ra;
    const nr = runAvEl(msgDataOfNode(node));
    nr.className = ra.className;      // 保留 run-av-off / pinnable 等状态类
    ra.replaceWith(nr);
    return nr;
  }
  function runAvOf(run) { return run ? run.querySelector(":scope > .run-av") : null; }
  function lastRunEl(list) {
    const kids = list.children;
    for (let i = kids.length - 1; i >= 0; i--) if (kids[i].classList.contains("msg-run")) return kids[i];
    return null;
  }

  // ── 连发组「可见组首」────────────────────────────────────
  // 折叠/展开、精简开关、防诈隐藏、补录插入都只改变消息的可见性；
  // 头像和昵称永远挂在组内**第一条可见消息**上，不靠各条隐藏路径自己维护。
  function msgHeadEl(m, sid, name, ts, gid) {
    const head = el("div", "m-head");
    const nm = el("span", "m-name", esc(name));
    nm.dataset.sid = String(sid || 0);
    if (S.nameColor === "color") nm.style.color = colorFor(sid);
    nm.addEventListener("click", () => openMemberSearch(sid, name));
    head.appendChild(nm);
    const ownerId = S.owners[String((m && m.gid) || gid || 0)];
    if (ownerId && Number(sid) === Number(ownerId)) head.appendChild(el("span", "m-owner-tag", "群主"));
    const t = el("span", "m-time", fmtTime(ts));
    t.title = fullTime(ts);
    head.appendChild(t);
    return head;
  }

  function msgOfNode(node) {
    const mid = String(node.dataset.mid || "");
    if (!mid) return null;
    const items = S.items || [];
    for (let i = items.length - 1; i >= 0; i--) if (String(items[i].mid) === mid) return items[i];
    return null;
  }

  function promoteMsg(node) {
    const body = node.querySelector(":scope > .m-body");
    if (!body) return;
    const head = body.querySelector(":scope > .m-head");
    const clean = !node.classList.contains("grouped") && node.dataset.gfirst === "1" && head && head.style.display !== "none";
    if (clean) return;
    node.classList.remove("grouped");
    node.dataset.gfirst = "1";
    if (head) { head.style.display = ""; return; }
    const m = msgOfNode(node);
    const sid = Number(node.dataset.sid || (m && m.sender_id) || 0);
    const name = node.dataset.sname || (m && m.sender_name) || "";
    const ts = Number(node.dataset.ts || (m && m.ts) || 0);
    let gid = m && m.gid;
    if (!gid) {
      const col = node.closest(".mg-col");
      gid = col ? Number(col.dataset.gid) : Number(S.current) || 0;
    }
    body.insertBefore(msgHeadEl(m, sid, name, ts, gid), body.firstChild);
  }

  function demoteMsg(node) {
    const head = node.querySelector(":scope > .m-body > .m-head");
    if (node.classList.contains("grouped") && node.dataset.gfirst === "0" && !head) return;
    node.classList.add("grouped");
    node.dataset.gfirst = "0";
    if (head) head.remove();
  }

  function syncRunHeads() {
    if (!listEl) return;
    // 先只读（getClientRects 会触发布局），再统一写，避免每栏各排一次
    const plan = [];
    listEl.querySelectorAll(".msg-run").forEach((run) => {
      const ra = runAvOf(run);
      if (!ra) return;
      const msgs = [...run.children].filter((n) => n.classList.contains("msg"));
      if (!msgs.length) return;
      const vis = msgs.filter((n) => n.getClientRects().length);
      plan.push({ run, ra, msgs, head: vis[0] || null });
    });
    plan.forEach(({ run, ra, msgs, head }) => {
      // 头像是组的身份：先按组内第一条消息校正（迟到插入会把别人组的头像留在原地）
      ra = ensureRunAv(run, msgs[0]) || ra;
      if (!head) {
        ra.classList.add("run-av-off");
        ra.classList.remove("pinnable");
        return;
      }
      ra.classList.remove("run-av-off");
      msgs.forEach((n) => { if (n === head) promoteMsg(n); else demoteMsg(n); });
      if (ra.nextElementSibling !== head) run.insertBefore(ra, head);
    });
  }

  function renderAll(items) {
    if (SHARE.on) exitSharePick();     // 整表重建（切群/跳日期/进上下文）：勾选状态作废
    if (S.merge) return renderMergeCols(items);   // 合并视图：左右双栏
    listEl.classList.remove("merged-cols");
    S.mgSeq = null;
    closeRecallPop();          // 列表整体重建：撤回存档气泡的锚点没了，直接收掉
    listEl.innerHTML = "";
    if (!items.length) {
      // 空库/新群：不能只留一片空白（首次启动补抓要几秒，用户会以为工具没数据）
      listEl.innerHTML = `<div class="empty-state chat-empty">这个群还没有本地消息` +
        `<span>首次启动会自动回补最近约 1000 条；也可以点右上角 ⟳ 立即同步。` +
        `更早的历史运行 backfill.py --hours N（见 README）。</span></div>`;
      S.renderedLast = null; S.renderedFirstEl = null;
      S.lastReal = null; S.sysSince = false;
      return;
    }
    let prev = null, curRun = null, lastReal = null, sysSince = false;
    items.forEach((m) => {
      if (!prev || dayKey(prev.ts) !== dayKey(m.ts)) {
        listEl.appendChild(daySepEl(m.ts));
        prev = null; curRun = null; lastReal = null; sysSince = false;
      }
      if (isSysKind(m)) {
        listEl.appendChild(renderMsg(m, true, m._target));
        prev = m; curRun = null; sysSince = true; return;
      }
      // 分组只看上一个真人消息：被系统胶囊隔开（sysSince）时另开续段容器，不重复头像/昵称
      const first = !lastReal || !sameGroup(lastReal, m);
      if (first) { curRun = runEl(m); listEl.appendChild(curRun); }
      else if (sysSince || !curRun) { curRun = runEl(m, true); listEl.appendChild(curRun); }
      curRun.appendChild(renderMsg(m, first, m._target));
      prev = m; lastReal = m; sysSince = false;
    });
    S.lastReal = lastReal; S.sysSince = sysSince;
    S.renderedLast = items.length ? items[items.length - 1] : null;
    S.renderedFirstEl = listEl.children.length ? listEl.children[listEl.children.length - 1] : null;
    applyCompaction();
  }

  function appendItems(items) {
    if (S.merge) return appendMergeCols(items);   // 合并视图：按栏追加
    let prev = S.renderedLast, curRun = lastRunEl(listEl);
    let lastReal = S.lastReal || null, sysSince = !!S.sysSince;
    items.forEach((m) => {
      if (!prev || dayKey(prev.ts) !== dayKey(m.ts)) {
        listEl.appendChild(daySepEl(m.ts));
        prev = null; curRun = null; lastReal = null; sysSince = false;
      }
      if (isSysKind(m)) {
        listEl.appendChild(renderMsg(m, true, m._target));
        prev = m; curRun = null; sysSince = true; return;
      }
      const first = !lastReal || !sameGroup(lastReal, m);
      if (first) { curRun = runEl(m); listEl.appendChild(curRun); }
      else if (sysSince || !curRun) { curRun = runEl(m, true); listEl.appendChild(curRun); }
      curRun.appendChild(renderMsg(m, first, m._target));
      prev = m; lastReal = m; sysSince = false;
    });
    S.lastReal = lastReal; S.sysSince = sysSince;
    S.renderedLast = items.length ? items[items.length - 1] : S.renderedLast;
    applyCompaction();
  }

  // 实时追加消息的统一入口：不跟读时把滚动位置钉回原处。
  // 坑：浏览器原生滚动锚定在“视口正好贴底”的状态下会把视口连同新内容一起顶上去（实测某群 +125px，
  // 且没有任何 JS 调用 scrollToBottom），所以 stick=false 时还要显式回填一次；
  // 同一任务里改 scrollTop 才会在绘制前生效（实测不会看到跳动）。
  function appendLive(items, stick) {
    const st0 = sc.scrollTop;
    // 合并视图的「迟到插入」会自己按锚点补滚动位置（返回值 true）；
    // 这时不能再回填 st0，否则刚补好的位置会被这一行原样撤销（实测历史视图里回退 151px）。
    const selfScrolled = appendItems(items);
    if (!selfScrolled && !stick && Math.abs(sc.scrollTop - st0) > 0.5) sc.scrollTop = st0;
  }

  function prependItems(items, oldFirstMsg, oldFirstNode) {
    // 在列表顶部插入；先按“连发组”切好，再修正与原有首条的分组/日期边界
    const frag = document.createDocumentFragment();
    let prev = null, curRun = null, lastReal = null, sysSince = false;
    items.forEach((m) => {
      const newDay = !prev || dayKey(prev.ts) !== dayKey(m.ts);
      if (newDay) { frag.appendChild(daySepEl(m.ts)); curRun = null; lastReal = null; sysSince = false; }
      // 合并视图不走这里（loadOlder 在 S.merge 时整栏 renderMergeCols 重建），
      // 原来这里调用的 grpSepEl() 从来没定义过（初始提交起就缺），删掉避免再次调用到未定义函数。
      if (isSysKind(m)) { frag.appendChild(renderMsg(m, true, m._target)); prev = m; curRun = null; sysSince = true; return; }
      const first = !lastReal || !sameGroup(lastReal, m);
      if (first) { curRun = runEl(m); frag.appendChild(curRun); }
      else if (sysSince || !curRun) { curRun = runEl(m, true); frag.appendChild(curRun); }
      curRun.appendChild(renderMsg(m, first, m._target));
      prev = m; lastReal = m; sysSince = false;
    });
    if (oldFirstMsg && oldFirstNode) {
      const oldRun = oldFirstNode.closest(".msg-run");
      const oldHead = runAvOf(oldRun);
      const anchorAfter = oldRun ? oldRun.nextElementSibling : null;
      // 顶部旧分隔（日期/群切换）先清掉，按新边界统一重建
      let cut = oldRun ? oldRun.previousElementSibling : null;
      while (cut && (cut.classList.contains("day-sep") || cut.classList.contains("grp-sep"))) {
        const prevEl = cut.previousElementSibling;
        cut.remove();
        cut = prevEl;
      }
      const sameDay = prev && dayKey(prev.ts) === dayKey(oldFirstMsg.ts);
      const sameRun = lastReal && sameGroup(lastReal, oldFirstMsg);
      if (sameRun && !sysSince) {
        // 旧首条变成上翻批次的连发续条：搬进最后一个组里，旧组自己的头像去掉
        const regrouped = renderMsg(oldFirstMsg, false, oldFirstMsg._target);
        regrouped.dataset.gfirst = "0";
        oldFirstNode.replaceWith(regrouped);
        curRun.appendChild(regrouped);
        // 旧组里剩的续条也一起搬过去：只搬组首会让它们留在没有头像的旧组里
        if (oldRun) {
          [...oldRun.children].forEach((n) => { if (n.classList.contains("msg")) curRun.appendChild(n); });
        }
        if (oldHead) oldHead.remove();
        if (oldRun && oldRun.isConnected) oldRun.remove();
      } else if (sameRun && sysSince) {
        // 系统胶囊挡在批次末尾与旧首条之间：不能并进上面的组（会跑到胶囊前面、顺序错），
        // 按「胶囊不打断连发」另开一个不带头像的续段容器，放在胶囊后面（旧组的位置）。
        demoteMsg(oldFirstNode);
        const cont = runEl(null, true);
        if (oldRun) [...oldRun.children].forEach((n) => { if (n.classList.contains("msg")) cont.appendChild(n); });
        if (oldHead) oldHead.remove();
        frag.appendChild(cont);
        if (oldRun && oldRun.isConnected) oldRun.remove();
      } else {
        oldFirstNode.replaceWith(renderMsg(oldFirstMsg, true, oldFirstMsg._target));
      }
      const ref = (oldRun && oldRun.isConnected) ? oldRun : anchorAfter;
      listEl.insertBefore(frag, ref || null);
      if (prev && !sameDay) listEl.insertBefore(daySepEl(oldFirstMsg.ts), ref || null);
    } else {
      listEl.insertBefore(frag, listEl.firstChild);
    }
    applyCompaction();
    scheduleSticky(0);     // 补历史后组高变了：沿用现有的防抖调度重算吸顶头像
  }

  // ── 连发消息「吸附头像」────────────────────────────────
  // ── 组内吸顶头像 ─────────────────────────────────────────
  // 头像现在在 .msg-run 里（滚动内容中），用 CSS position:sticky 吸顶：
  // 位置由浏览器合成器负责，滚动帧里没有任何 JS → 不会再慢一帧。
  // 这里只负责判定“哪些组需要吸顶”（B 规则：这一段高过可视区才需要），
  // 以及双栏下把 sticky 的 top 让到群名条 + 日期条下面。
  let runAvT = 0, runAvRAF = 0;
  function applyRunAv() {
    if (!listEl || !listEl.isConnected) return;
    const H = sc.clientHeight;
    const merge = S.merge && listEl.classList.contains("merged-cols");
    // sticky 的 top 相对滚动区“内容盒”（#msg-scroll 有 8px padding-top），要扣掉
    const padTop = parseFloat(getComputedStyle(sc).paddingTop) || 0;
    let target = 6;
    if (merge) {
      const scRect = sc.getBoundingClientRect();
      const hd = listEl.querySelector(".mg-head");
      const dsep = listEl.querySelector(".mg-dsep");
      const headBottom = hd ? hd.getBoundingClientRect().bottom : scRect.top;
      target = Math.max(6, Math.round(headBottom - scRect.top) + (dsep ? dsep.offsetHeight : 0) + 4);
    }
    listEl.style.setProperty("--run-av-top", Math.round(target - padTop) + "px");
    // 先量后写：判定与 class 切换分开，避免每个组各触发一次同步布局
    const pending = [];
    listEl.querySelectorAll(".msg-run").forEach((run) => {
      const ra = runAvOf(run);
      if (!ra) return;
      let last = null, n = 0;
      run.querySelectorAll(".msg").forEach((el) => { if (el.getClientRects().length) { last = el; n++; } });
      // 判据：同一人连发的「一组」≥ 2 条就一直跟着（组有多高就钉多高）；
      // 单条消息只有高过一屏才值得钉（一条普通消息钉个头像没意义）。
      const need = !!last && (n >= 2 || (last.getBoundingClientRect().bottom - run.getBoundingClientRect().top) >= H);
      if (ra.classList.contains("pinnable") !== need) pending.push([ra, need]);
    });
    pending.forEach(([ra, need]) => ra.classList.toggle("pinnable", need));
  }
  function scheduleSticky(ms) {
    clearTimeout(runAvT);
    runAvT = setTimeout(() => {
      if (runAvRAF) return;
      runAvRAF = requestAnimationFrame(() => { runAvRAF = 0; applyRunAv(); });
    }, ms == null ? 60 : ms);
  }
  // 判据（段高 ≥ 可视区）两边都会变：窗口/侧栏改变可视区高度，图片晚加载、折叠开关改变组高。
  // pinnable 只是给头像加/去一个 class，**不重算就会一直保持旧结论** —— 窗口从小变大后，
  // 一堆不到一屏的组仍在吸顶，头像跟着整组一路走（用户 2026-11-02 报“头像向下跟了太多消息”）。
  // RO 回调里只排一个延时的 scheduleSticky，不直接读写布局，避免 RO 循环告警。
  try { new ResizeObserver(() => scheduleSticky(120)).observe(sc); } catch (e) {}
  try { new ResizeObserver(() => scheduleSticky(120)).observe(listEl); } catch (e) {}
  window.addEventListener("resize", () => scheduleSticky(120), { passive: true });
  function hideSticky() { /* 头像已在滚动内容内，灯箱/加载期间无需额外处理 */ }

  // ── 单群滚动锚点（后备层）──
  // 主要的同帧补偿由浏览器原生滚动锚定完成（CSS #msg-scroll{overflow-anchor:auto}，
  // 在布局阶段就把 scrollTop 调好，不晚帧）。这里只是兜底：原生锚定帮不上（锚点节点
  // 被替换、或浏览器不支持）时，按"顶部可见消息屏幕位置不变"再补一次。
  // 原生锚定生效时 singleAnch.st 已被它改过 → 本函数会重新采样并返回，不会双补。
  let singleAnch = null;
  function anchorCapture() {
    if (S.merge) return;
    const r0 = sc.getBoundingClientRect();
    const lx = listEl.getBoundingClientRect().left + 40;
    let node = null;
    for (let dy = 2; dy <= 40 && !node; dy += 4) {
      const e = document.elementFromPoint(lx, r0.top + dy);
      node = e && e.closest ? e.closest(".msg, .msg-system") : null;
    }
    if (!node) { singleAnch = null; return; }
    singleAnch = {
      mid: node.dataset.mid || "",
      off: node.getBoundingClientRect().top - r0.top,
      st: sc.scrollTop,
    };
  }
  function anchorRestore() {
    if (S.merge || !singleAnch) return;
    if (S.restoring) return;   // 恢复缓存位置期间由 restoreScroll 负责，别抢
    if (bootPin) { sc.scrollTop = sc.scrollHeight; return; }   // 初始贴底：高度变化一律继续贴底
    if (S.loading || listEl.classList.contains("jump-stabilize")) return;
    if (S.mode === "live" && (S.follow || pinActive()) && !S.userAwayBottom) {
      sc.scrollTop = sc.scrollHeight;   // 跟读模式 / 刚加载的贴底窗口：内容长高（图片/新消息）就继续贴底
      return;
    }
    if (Math.abs(sc.scrollTop - singleAnch.st) > 0.5) { anchorCapture(); return; }  // 用户自己滚过了
    const node = singleAnch.mid ? listEl.querySelector(`[data-mid="${CSS.escape(singleAnch.mid)}"]`) : null;
    if (!node) { anchorCapture(); return; }
    const off = node.getBoundingClientRect().top - sc.getBoundingClientRect().top;
    const d = off - singleAnch.off;
    if (Math.abs(d) > 0.5) {
      sc.scrollTop += d;
      singleAnch.st = sc.scrollTop;
    }
  }
  try {
    S.singleRO = new ResizeObserver(() => {
      if (S.merge) return;   // 双栏有自己的 mgOnResize / mgSettle
      anchorRestore();
    });
    S.singleRO.observe(listEl);
  } catch (e) {}
  sc.addEventListener("scroll", anchorCapture, { passive: true });
  ["wheel", "touchstart", "pointerdown"].forEach((t) =>
    sc.addEventListener(t, bootPinUserEnd, { passive: true }));
  window.addEventListener("keydown", bootPinUserEnd);

  // ── 合并视图：左右双栏（共用时间轴）────────────────────
  // 规则：① 单栏内尽可能紧凑（贴靠、零间隙起步，如同单群视图）；
  //      ② 从上往下扫两栏合并后时间必须递增——密集侧把稀疏侧往下挤；
  //      ③ 总高度 = 两栏中更低者的底（由更密的一侧决定）。
  const MG_MIN_GAP = 0;            // 单栏内连发消息最小间隙（贴靠）
  const MG_MIN_GAP_NEW = 8;        // 单栏内换人/首条最小间隙
  // 说明：同人连发「是否被断开」不再用像素阈值判断，改为在分组阶段看全局顺序里
  // 有没有夹着对面群的消息（见 renderMergeCols 的 interrupted）。间距只是结果，
  // 会随图片加载/字号/缩放漂移，2026-11-05 因此误判过。

  function dayStartMs(ts) {
    const d = new Date(ts);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }

  function mgGapFloor(prev, m) {
    return (!prev || !sameGroup(prev, m)) ? MG_MIN_GAP_NEW : MG_MIN_GAP;
  }

  // 全局顺序定位：两栏节点按时间顺序统一测量 + 就位。
  // 规则（严格时序/拉链）：每条消息都接在「时间上的上一条」之后——
  //   ① 同群连发：顺位贴紧上一条（零间隙，同单群模式）；
  //   ② 跨群：放到上一条消息的下方（跨栏也严格往下走，绝不与上一条并排同高）；
  //   ③ 若本栏内容更靠下，则以本栏为准（取二者更深者）。
  function mgPlaceGlobal(seq, startBottoms, lastTop0, lastBottom0, lastGid0) {
    // 用小数高度（offsetHeight 会取整）：长列表里每条 ±0.5px 的误差会累积成整栏漂移，
    // 而跨栏定位拿 lastBottom 当基准，漂移会吃掉 8px 余量 → 出现跨栏倒挂。
    const heights = seq.map((s) => s.node.getBoundingClientRect().height);
    const bottoms = Object.assign({}, startBottoms);
    let lastTop = lastTop0 || 0;         // 上一条消息的顶（仅分隔线参考）
    let lastBottom = lastBottom0 || 0;   // 上一条消息的底（严格时序基准）
    let lastGid = lastGid0 || null;      // 上一条消息所在群（判断跨栏）
    const trace = [];   // DEBUG
    const lastPlaced = {};               // 每栏最后一条“真实参与布局”的节点（账本再锚定用）
    let lastNode = null;                 // 全局最后一条
    seq.forEach((s, i) => {
      if (!s.node.getClientRects().length) { s.node.style.marginTop = "0px"; return; }   // display:none（如被隐藏的防诈提醒）不参与布局
      const b = bottoms[s.gid] || 0;
      const gap = s.isSep ? 8 : mgGapFloor(s.prev, s.m);
      const ownFloor = b > 0 ? b + gap : 0;   // 栏首从 0 开始
      let target;
      if (s.isSep) {
        target = Math.max(ownFloor, lastTop);   // 分隔线/汇总条：贴本栏，不推挤对栏
      } else {
        const cross = lastGid !== null && s.gid !== lastGid;
        const anchor = lastBottom > 0 ? lastBottom + (cross ? MG_MIN_GAP_NEW : 0) : 0;
        target = Math.max(ownFloor, anchor);
      }
      const mrg = Math.max(0, Math.round((target - b) * 100) / 100);
      s.node.style.marginTop = mrg + "px";
      // 组首：头像占的 39px（36 + 3）由**这条消息的负 margin** 拉回来，头像自己保持正常盒高。
      // 不能给 sticky 头像加负 margin-bottom：吸附范围按外边距盒高度算，头像会被推到组盒子外面
      // （实测 mrg=706 的组，头像落到组底下方 710px 的空白里，看起来“悬空”）。
      // 只有「组容器的第一条消息」才决定组首头像的位置（往组中间补的头像
      // 署名节点也是 gfirst=1，若它也来写头像外边距，会把组首头像拽到组中间（错人）。
      if (s.node.dataset.gfirst === "1") {
        const run = s.node.parentNode && s.node.parentNode.classList.contains("msg-run")
          ? s.node.parentNode : null;
        const ra = run ? runAvOf(run) : null;
        if (ra && ra.nextElementSibling === s.node) {
          // 正常组首：头像顶 = 消息内边距线（+3）；消息用 -42 抵消「头像 36 + 底部 3px 退出余量 + 3」。
          // 重新署名的组首：名字标签贴在消息上方 -17px，头像要跟它同高 → 头像上移到 -17，
          // 消息的负 margin 变成 -(36 + 3 - 17) = -22，抵消后消息仍然正好落在账本 target 上。
          const signed = s.node.dataset.regroup === "1";
          ra.style.marginTop = (mrg + (signed ? -17 : 3)) + "px";
          ra.style.marginBottom = "0px";
          s.node.style.marginTop = (signed ? -22 : -42) + "px";
        }
      }
      trace.push({mid: s.isSep ? "SEP" : String(s.m.mid), gid: s.gid, b: Math.round(b), gap,
                  own: Math.round(ownFloor), lastB: Math.round(lastBottom), tgt: Math.round(target), mrg, h: heights[i]});
      bottoms[s.gid] = target + heights[i];
      lastPlaced[s.gid] = s.node;
      if (!s.isSep) { lastTop = target; lastBottom = target + heights[i]; lastGid = s.gid; lastNode = s.node; }
    });
    // 账本再锚定：一次实测，把每栏的底与全局底拉回真实值。
    // 上面的账本是「模型值」，只要模型与真实布局有 1px 级出入（CSS 边距、取整、隐藏节点），
    // 逐条累积后跨栏处就会吃掉 8px 余量。以最后一次实测为准，误差不跨次累积。
    if (seq.length) {
      const realBottom = (node) => {
        // sticky 元素的 rect 是“吸附后”的位置（.mg-dsep 滚到顶部时贴在上沿），不能拿来记账
        if (getComputedStyle(node).position === "sticky") return null;
        const col = node.closest(".mg-col") || listEl;
        return node.getBoundingClientRect().bottom - col.getBoundingClientRect().top;
      };
      Object.keys(lastPlaced).forEach((g) => {
        const n = lastPlaced[g];
        if (!n.isConnected) return;
        const rb = realBottom(n);
        if (rb != null) bottoms[g] = rb;
      });
      if (lastNode && lastNode.isConnected) {
        const rb = realBottom(lastNode);
        if (rb != null) lastBottom = rb;
      }
    }
    window.__mgTrace = trace;   // DEBUG
    return { bottoms, lastTop, lastBottom, lastGid };
  }


  // 定位 → 重新署名 → 再定位（补上的头像/昵称会改变高度，需要重排吸收）
  // 现在分组阶段就用「有没有被对面群插话」判定了，不再需要事后按距离补救，
  // 因此这里只做一次全局定位（图片加载后的重排仍由 mgSettle 负责）。
  function mgPlaceAndRegroup(seq, startBottoms, lastTop0, lastBottom0, lastGid0) {
    return mgPlaceGlobal(seq, startBottoms, lastTop0, lastBottom0, lastGid0);
  }

  // ── 合并视图的唯一排序口径：先时间，再栏序（同毫秒时左栏在前）──
  // 分组（谁带头像/名字）和排版（谁在上面）必须共用这一套顺序。微博时间戳只到秒，
  // 两个群在同一秒各说一句就是精确同毫秒；两套口径不一致时（分组按入库顺序、排版按栏序），
  // 排版会把对面那条插进两人中间，分组却仍算作一段 → 屏幕上「连发被插开了却没重新署名」。
  // 实测两个群近 7 天同秒撞车 66 次、其中 27 次两套顺序相反。
  let mgOrdMap = {};
  function mgBuildOrd() {
    mgOrdMap = {};
    (S.mergeGids || []).forEach((g, i) => { mgOrdMap[Number(g)] = i; });
    return mgOrdMap;
  }
  function mgOrdOf(s) {
    if (s && typeof s.ord === "number") return s.ord;
    const g = Number(s && (s.gid != null ? s.gid : (s.m && s.m.gid)));
    return mgOrdMap[g] != null ? mgOrdMap[g] : 999;
  }
  function mgMidOf(s) {
    if (!s) return "";
    if (s.mid != null) return String(s.mid);
    if (s.m && s.m.mid != null) return String(s.m.mid);
    return "";
  }
  function mgIdOf(s) {
    if (!s) return 0;
    const v = s.id != null ? s.id : (s.m && s.m.id);
    return Number(v) || 0;
  }
  // 排序键：{ts, ord, id, mid}，附一个 pre 位区分「同一条消息之前的标记」。
  // 汇总条（折叠）不是「同 ts 一律排最前」：它绑定在 DOM 上紧随其后的那条消息的完整键上，
  // 只排在那一条之前。否则同秒时它会插到同栏更早的普通消息前面（marginTop 写在组前，
  // 组却被排到别处 → 整组错位），而且 isSep 的 -1/+1 比较本身也不满足确定性。
  function mgSortKey(s) {
    if (s && s.isSep && s.before) {
      const b = s.before;
      return { ts: Number(b.ts) || 0, ord: b.ord == null ? 0 : Number(b.ord) || 0,
               id: Number(b.id) || 0, mid: b.mid == null ? "" : String(b.mid), pre: -1,
               sord: Number(s.sord) || 0 };
    }
    return { ts: Number(s && s.ts) || 0, ord: mgOrdOf(s), id: mgIdOf(s), mid: mgMidOf(s), pre: 0,
             sord: 0 };
  }
  function mgCmp(a, b) {
    const x = mgSortKey(a), y = mgSortKey(b);
    const d = x.ts - y.ts;
    if (d) return d;
    const o = x.ord - y.ord;
    if (o) return o;
    // 同栏同秒：按入库顺序（后端 ORDER BY created_at, id）。原先这里返回 0 靠 sort 的稳定性，
    // 增量插入时「后来的一条」会被当成更新的消息排到后面 → 与整表渲染的顺序不一致。
    const i = x.id - y.id;
    if (i) return i;
    if (x.mid !== y.mid) return x.mid < y.mid ? -1 : 1;
    if (x.pre !== y.pre) return x.pre - y.pre;
    // 多条汇总条绑定同一个组首：按 DOM 先后（顺序放在组首），不靠 sort 的稳定性
    return x.sord - y.sord;
  }

  // ── 连发组的「局部重排」：迟到/乱序插入后按最终全局排序修正署名 ──────────
  // 分组是全局顺序的纯函数（ts → 栏序 → 入库顺序，再看对面群有没有插话）。
  // 只要插入改变了全局顺序，就要按同一套口径重算；下面只改「判定变了」的那几条，
  // 真正拆分/合并 .msg-run，消息节点原地复用（不重建、不重载图片）。
  function mgFrameOf(node) {
    const run = node && node.parentElement;
    return run && run.classList.contains("msg-run") ? run : null;
  }
  // node 成为组首：新容器（带头像）+ 名字行；node 后面的兄弟一起搬过去
  function mgMakeRunStart(node) {
    const run = mgFrameOf(node);
    const m = msgOfNode(node) || {};
    if (!run) {
      // 裸节点（迟到插入直接挂在日盒里）：就地包一个带头像的新组
      const nr = runEl(m);
      node.parentNode.insertBefore(nr, node);
      nr.appendChild(node);
      promoteMsg(node);
      return true;
    }
    const msgs = [...run.children].filter((n) => n.classList.contains("msg"));
    const isFirst = msgs[0] === node;
    const hasAv = !!runAvOf(run);
    if (isFirst && hasAv) { ensureRunAv(run, node); promoteMsg(node); return true; }      // 已经是独立组的组首（头像仍要校验：可能刚被别人插到组前）
    if (isFirst && !hasAv) {
      // 跨系统胶囊的续段容器（.msg-run.cont）升级成真组：换成带头像的容器，节点原样搬过去
      const nr = runEl(m);
      run.parentNode.insertBefore(nr, run);
      while (run.firstChild) nr.appendChild(run.firstChild);
      run.remove();
      promoteMsg(node);
      return true;
    }
    const nr = runEl(m);
    // 新容器先挂到本组后面，再把 node 及其后面的兄弟搬进去（node 在组内，不能直接拿它当参照插到组外）
    run.parentNode.insertBefore(nr, run.nextElementSibling);
    let cur = node;
    while (cur && cur.classList.contains("msg")) {
      const nxt = cur.nextElementSibling;
      nr.appendChild(cur);
      cur = nxt;
    }
    promoteMsg(node);
    if (![...run.children].some((n) => n.classList.contains("msg"))) run.remove();
    return true;
  }
  // 把 node 之后（同组内）的消息切到新的续段容器里，node 成为旧组的末条。
  // 返回新容器；node 本来就是组末时返回 null。系统胶囊要插进两人中间时用这个先腾出位置。
  function mgSplitRunAfter(node) {
    const run = mgFrameOf(node);
    if (!run) return null;
    if (!node.nextElementSibling) return null;
    const nr = el("div", "msg-run cont");
    run.parentNode.insertBefore(nr, run.nextElementSibling);
    let cur = node.nextElementSibling;
    while (cur) { const nxt = cur.nextElementSibling; nr.appendChild(cur); cur = nxt; }
    return nr;
  }
  // node 变回续条：并进上一组（前面是系统胶囊/日期条时保留无头像的续段容器）
  function mgMakeContinuation(node) {
    const run = mgFrameOf(node);
    if (!run) {
      // 裸节点：能并进上一组就并，否则包一个无头像的续段容器
      demoteMsg(node);
      // 汇总条是展示标记、不是系统分隔：跳过它再判断上一组
      let prev = node.previousElementSibling;
      while (prev && prev.classList.contains("compact-summary")) prev = prev.previousElementSibling;
      if (prev && prev.classList.contains("msg-run")) { prev.appendChild(node); return true; }
      const nr = el("div", "msg-run cont");
      node.parentNode.insertBefore(nr, node);
      nr.appendChild(node);
      return true;
    }
    const msgs = [...run.children].filter((n) => n.classList.contains("msg"));
    if (msgs[0] !== node) { demoteMsg(node); return true; }        // 组内非首条：本来就是续条
    // 汇总条是展示标记、不是系统分隔：跳过它再判断上一组
    let prev = run.previousElementSibling;
    while (prev && prev.classList.contains("compact-summary")) prev = prev.previousElementSibling;
    const prevRun = prev && prev.classList.contains("msg-run") ? prev : null;
    if (prevRun) {
      demoteMsg(node);
      msgs.forEach((n) => prevRun.appendChild(n));
      run.remove();
      return true;
    }
    demoteMsg(node);
    const ra = runAvOf(run);
    if (ra) ra.remove();
    run.classList.add("cont");
    return true;
  }
  // 按最终顺序算出每条真人消息该不该带头像/昵称（与 renderMergeCols 完全同一套口径）
  function mgFirstFlags(items) {
    const gids = (S.mergeGids || []).map(Number);
    const ordered = (items || []).filter((m) => gids.includes(Number(m.gid))).slice().sort(mgCmp);
    const sinceOther = {}, lastReal = {}, day = {};
    gids.forEach((g) => { sinceOther[g] = false; lastReal[g] = null; day[g] = null; });
    const flags = new Map();
    ordered.forEach((m) => {
      const g = Number(m.gid);
      const dk = dayKey(m.ts);
      const newDay = day[g] !== dk;
      day[g] = dk;
      for (const k of Object.keys(sinceOther)) if (Number(k) !== g) sinceOther[k] = true;
      const interrupted = !!sinceOther[g];
      sinceOther[g] = false;
      if (isSysKind(m)) { if (newDay) lastReal[g] = null; return; }
      const prev = newDay ? null : lastReal[g];
      flags.set(String(m.mid), newDay || interrupted || !prev || !sameGroup(prev, m));
      lastReal[g] = m;
    });
    return flags;
  }
  // 只动「结构不对」的那几条（按文档顺序）：该成组的必须有带头像的组，该续条的必须并回上一组。
  // 注意判据是**容器结构**，不是 dataset.gfirst —— 折叠/隐藏会让 syncRunHeads 把署名挂到
  // 组内第一条可见消息上（gfirst=1 但并非数据意义上的组首），只看 gfirst 会漏掉该拆的组。
  function mgApplyFirstFlags(flags) {
    let changed = 0;
    (S.mergeGids || []).forEach((gg) => {
      const col = listEl.querySelector(`.mg-col[data-gid="${gg}"]`);
      if (!col) return;
      const nodes = [...col.querySelectorAll(".msg")];
      nodes.forEach((node) => {
        const f = flags.get(String(node.dataset.mid || ""));
        if (f === undefined) return;
        const run = mgFrameOf(node);
        const msgs = run ? [...run.children].filter((n) => n.classList.contains("msg")) : [];
        const isFirst = !!run && msgs[0] === node;
        const cont = !!run && run.classList.contains("cont");
        if (f) {
          // 该独立成组：必须是「带头像的组」的组首
          if (!(isFirst && !cont && runAvOf(run))) { mgMakeRunStart(node); changed++; }
        } else if (!run || (isFirst && !cont)) {
          // 该是续条：并进上一组（跨系统胶囊时降级成无头像续段）
          mgMakeContinuation(node); changed++;
        }
      });
      // 结构落定后再对齐署名：只有「带头像组的组首」带名字行。
      // （compaction 之后 syncRunHeads 还会按“组内第一条可见”再调一次，这里只管数据口径。）
      nodes.forEach((node) => {
        const run = mgFrameOf(node);
        if (!run) return;
        const msgs = [...run.children].filter((n) => n.classList.contains("msg"));
        const want = msgs[0] === node && !run.classList.contains("cont");
        if (want && node.dataset.gfirst !== "1") { promoteMsg(node); changed++; }
        else if (!want && node.dataset.gfirst === "1") { demoteMsg(node); changed++; }
      });
    });
    return changed;
  }
  // 把「上次分组用到的尾巴状态」同步成最终状态，后续纯追加才不会又按旧口径算
  function mgRefreshTailState() {
    const gids = (S.mergeGids || []).map(Number);
    const ordered = (S.items || []).filter((m) => gids.includes(Number(m.gid))).slice().sort(mgCmp);
    const lastReal = {}, sysSince = {}, day = {}, last = {}, sinceOther = {};
    gids.forEach((g) => { lastReal[g] = null; sysSince[g] = false; day[g] = null; last[g] = null; sinceOther[g] = false; });
    ordered.forEach((m) => {
      const g = Number(m.gid);
      if (!(g in sysSince)) return;
      for (const k of Object.keys(sinceOther)) if (Number(k) !== g) sinceOther[k] = true;
      sinceOther[g] = false;
      const dk = dayKey(m.ts);
      if (day[g] !== dk) { day[g] = dk; lastReal[g] = null; sysSince[g] = false; }
      if (isSysKind(m)) sysSince[g] = true;
      else { lastReal[g] = m; sysSince[g] = false; }
      last[g] = m;
    });
    S.mgLastReal = lastReal;
    S.mgSysSince = sysSince;
    S.mgDay = day;
    S.mgLast = last;
    S.mgSinceOther = sinceOther;
  }
  // 迟到插入之后统一调用：按最终全局排序重算分组 + 同步尾巴状态
  function mgApplyGrouping() {
    if (!S.merge || !listEl.classList.contains("merged-cols")) return 0;
    mgBuildOrd();
    return mgApplyFirstFlags(mgFirstFlags(S.items));
  }
  function mgRegroupAll() {
    const changed = mgApplyGrouping();
    if (S.merge) mgRefreshTailState();
    return changed;
  }

  // ── 定位序列的账本卫生 ──────────────────────────────────
  // 折叠汇总条每轮都从 DOM 重新构造（它的锚点是「DOM 下一组首」，会随折叠开合/插入漂移），
  // 脱离文档的记录一律丢弃：留着它们会让 mgPlaceGlobal 拿 detached 节点量高度（0），
  // 后续每一条都被顶到栏首。
  function mgSummaryNodes() {
    return [...listEl.querySelectorAll(".compact-summary")].filter((n) => n.getClientRects().length);
  }
  function mgSeqPrune() {
    const out = [], seen = new Set();
    (S.mgSeq || []).forEach((s) => {
      if (!s || !s.node || !s.node.isConnected) return;                                // detached
      if (s.node.classList && s.node.classList.contains("compact-summary")) return;      // 汇总条：下面重建
      if (seen.has(s.node)) return;
      seen.add(s.node); out.push(s);
    });
    mgSummarySeq().forEach((s) => {
      if (s && s.node && !seen.has(s.node)) { seen.add(s.node); out.push(s); }
    });
    return out.sort(mgCmp);
  }
  // 整表就地重定位：节点全部复用（不重建、不重载图片），只重写 marginTop。
  let mgRelocN = 0;                 // DEBUG：整表就地重定位次数（普通尾追加不应触发）
  function mgRelocateAll() {
    if (!S.merge || !listEl.classList.contains("merged-cols")) return false;
    mgRelocN++;
    const seq = mgSeqPrune();
    S.mgSeq = seq;
    const placed = mgPlaceAndRegroup(seq, {}, 0, 0, null);
    S.mgBottom = placed.bottoms;
    S.mgLastTop = placed.lastTop;
    S.mgLastBottom = placed.lastBottom;
    S.mgLastGid = placed.lastGid;
    return true;
  }
  // 账本是否已经不成立：节点异步变高（图片/长文/字体）后，本栏最后一条实测底边
  // 会和账本对不上。栏内任何一条变高都会把它之后的消息一起推下去，所以量「每栏最后一条」
  // 就能发现全部脏几何（O(栏数) 次测量）。增量尾追加若基于陈旧账本定位，后面那条
  // 就会骑到对栏的消息身上（实测重叠 181～196px），直到下一次沉降才恢复。
  function mgLedgerStale() {
    const seq = S.mgSeq || [];
    if (!seq.length) return true;
    const lastOfCol = {};
    seq.forEach((s) => {
      if (!s || !s.node || !s.node.isConnected) return;
      if (s.isSep) return;                              // 日期条/汇总条是标记，不记账
      if (!s.node.getClientRects().length) return;      // 隐藏节点不参与布局
      lastOfCol[s.gid] = s;
    });
    let stale = false;
    Object.keys(lastOfCol).forEach((g) => {
      const s = lastOfCol[g];
      const col = s.node.closest(".mg-col");
      if (!col) { stale = true; return; }
      const rb = s.node.getBoundingClientRect().bottom - col.getBoundingClientRect().top;
      const rec = S.mgBottom[g];
      if (rec == null || Math.abs(rb - rec) > 1) stale = true;
    });
    return stale;
  }

  function renderMergeCols(items) {
    listEl.classList.add("merged-cols");
    closeRecallPop();          // 整表重建：撤回存档气泡的锚点没了
    listEl.innerHTML = "";
    // 账本归零：整表重建（含「空表早返」）必须把上一轮的定位账本/观测集合清干净。
    // 否则「空整表 → 再来第一条消息」时 appendMergeCols 拿着陈旧 mgBottom/mgSeq 走增量路径，
    // 而 DOM 里连 .mg-col 都没有 → 节点落空、count=0 的漏渲。
    S.mgSeq = null;
    S.mgBottom = {};
    S.mgLastTop = 0;
    S.mgLastBottom = 0;
    S.mgLastGid = null;
    S.mgLast = {};
    S.mgDay = {};
    S.mgLastReal = {};
    S.mgSysSince = {};
    S.mgSinceOther = {};
    S.mgLate = null;
    mgObservedReset();
    mgSettleReset();          // 视图失效：丢掉上一视图的沉降 deadline / 挂起定时器
    if (!items.length) {
      listEl.innerHTML = `<div class="empty-state chat-empty">这两个群还没有本地消息` +
        `<span>首次启动会自动回补最近约 1000 条；也可以点右上角 ⟳ 立即同步。</span></div>`;
      return;
    }
    S.mgSinceOther = {};                 // 每个群"自上次发言以来有没有被别的群插话"
    S.mergeGids.forEach((g) => { S.mgSinceOther[Number(g)] = false; });
    const gids = S.mergeGids.filter((g) => S.groups.some((x) => Number(x.gid) === Number(g)));
    const gOrder = mgBuildOrd();
    // 分组前先按「排版口径」排一遍：分组和排版必须是同一个顺序（见 mgCmp 注释）。
    const ordered = items.slice().sort(mgCmp);
    // 吸附顶栏：每栏群名 + 窗口内条数
    const head = el("div", "mg-head");
    head.innerHTML = gids.map((g) => {
      const grp = groupById(g);
      return `<div class="mg-h" style="--mgc:${mgColor(g)}"><span class="dot"></span>` +
             `<span class="nm">${esc(grp ? grp.name : String(g))}</span>` +
             `<span class="cnt" data-g="${g}"></span></div>`;
    }).join("");
    listEl.appendChild(head);
    const body = el("div", "mg-body");
    listEl.appendChild(body);
    const cols = {};
    gids.forEach((g) => {
      const c = el("div", "mg-col");
      c.dataset.gid = String(g);
      body.appendChild(c);
      cols[g] = c;
    });

    // 1) 分栏收集（记录每栏前一条用于同人分组；标记日期分隔位置）
    //    interrupted：自本栏上一条消息以来，全局顺序里是否出现过别的群的消息。
    //    这就是「连发是否被打断」的唯一依据——同一个人连着说话，中间没人插话就是一段；
    //    被对面群插了话就断开、重新署名。不需要任何像素距离阈值。
    const per = {};
    gids.forEach((g) => { per[g] = { seq: [], cnt: 0, day: null, prev: null }; });
    const sinceOther = {};
    gids.forEach((g) => { sinceOther[Number(g)] = false; });
    ordered.forEach((m) => {
      const g = Number(m.gid);
      const P = per[g];
      if (!P) return;
      const dk = dayKey(m.ts);
      const needSep = P.day !== dk;
      P.day = dk;
      // 这条消息对"其他群"来说是一次插入；对本群来说，消化掉之前的插入标记
      for (const k of Object.keys(sinceOther)) {
        if (Number(k) !== g) sinceOther[k] = true;
      }
      const interrupted = !!sinceOther[g];
      sinceOther[g] = false;
      P.seq.push({ m, needSep, prev: P.prev, interrupted });
      P.prev = m;
      P.cnt += 1;
    });

    // 2) 分栏组装 DOM（先入文档流，稍后统一定位）
    const all = [];
    gids.forEach((g) => {
      const c = cols[g];
      const P = per[g];
      const frag = document.createDocumentFragment();
      let dayBox = null, curRun = null, lastReal = null, sysSince = false;
      // 分组只看上一个「真人」消息：系统胶囊（防诈提醒/撤回/红包）插在同一个人两条消息之间
      // 不打断连发——后一条接在续段容器（无头像）里，不再重复头像和昵称。
      P.seq.forEach((s) => {
        if (s.needSep) {
          dayBox = el("div", "mg-day");
          const sep = el("div", "mg-dsep", `<span>${esc(fmtDay(s.m.ts))}</span>`);
          dayBox.appendChild(sep);
          frag.appendChild(dayBox);
          curRun = null; lastReal = null; sysSince = false;
          all.push({ node: sep, isSep: true, gid: g, ord: gOrder[g], ts: dayStartMs(s.m.ts) });
        }
        if (!dayBox) { dayBox = el("div", "mg-day"); frag.appendChild(dayBox); }
        const sys = isSysKind(s.m);
        let node;
        if (sys) {
          node = renderMsg(s.m, true, s.m._target);
          dayBox.appendChild(node);
          curRun = null; sysSince = true;
          all.push({ node, m: s.m, prev: s.prev, gid: g, ord: gOrder[g], ts: Number(s.m.ts) || 0 });
          return;
        }
        const acrossSys = sysSince;
        // 被对面群插过话（interrupted）→ 断开成新的一段，自己带头像和名字
        const first = s.needSep || s.interrupted || !lastReal || !sameGroup(lastReal, s.m);
        if (first) { curRun = runEl(s.m); dayBox.appendChild(curRun); }
        else if (acrossSys || !curRun) { curRun = runEl(s.m, true); dayBox.appendChild(curRun); }
        node = renderMsg(s.m, first, s.m._target);
        curRun.appendChild(node);
        // 跨过胶囊的续条按「上一个真人消息」算间距（隐藏的胶囊不占高度，续条应贴紧上一条）
        all.push({ node, m: s.m, prev: acrossSys ? lastReal : s.prev, gid: g, ord: gOrder[g], ts: Number(s.m.ts) || 0 });
        lastReal = s.m; sysSince = false;
      });
      S.mgLastReal[g] = lastReal;
      S.mgSysSince[g] = sysSince;
      if (!P.seq.length) frag.appendChild(el("div", "mg-empty", "这一段没有消息"));
      c.appendChild(frag);
      S.mgDay[g] = P.day;
      const cntEl = head.querySelector(`.cnt[data-g="${g}"]`);
      if (cntEl) cntEl.textContent = P.cnt + " 条";
    });

    // 3) 全局顺序定位（跨栏时间对齐）——先应用隐藏类（防诈等），再测量定位
    applyCompaction();
    all.push(...mgSummarySeq());
    all.sort(mgCmp);
    window.__mgLast = all.map((x) => [Number(x.ts) || 0, x.isSep ? "SEP" : String(x.m.mid)]);   // DEBUG
    const placed = mgPlaceAndRegroup(all, {}, 0, 0, null);
    S.mgBottom = placed.bottoms;
    S.mgLastTop = placed.lastTop;
    S.mgLastBottom = placed.lastBottom;
    S.mgLastGid = placed.lastGid;
    S.mgSeq = all;                    // 沉降修正用（图片加载后就地重定位）
    hookMgImages();
    scheduleMgSettle(220);
    mgObserveAll();

    S.mgLast = {};
    gids.forEach((g) => { S.mgLast[g] = per[g].prev; });
    S.renderedLast = items.length ? items[items.length - 1] : null;
  }

  // 把「补录/乱序」消息插到它真正的时间位置：只插入这一条，不整表重渲染
  // （整表重渲染会丢掉已加载图片/卡片的高度，页面先变矮再长高，同样会跳）。
  // 这里**不判断署名**——插完之后由 mgRegroupAll() 按最终全局排序统一修（真正拆/并 .msg-run）。
  function mgInsertLate(m) {
    const g = Number(m.gid);
    const col = listEl.querySelector(`.mg-col[data-gid="${g}"]`);
    if (!col) return true;
    // 空栏占位：补录进来的是本栏第一条消息时，占位必须先移除。
    // 否则它留在栏首把整栏顶下去一个占位高（实测 68px），跨栏处就会和对面那条压在一起。
    const ph = col.querySelector(":scope > .mg-empty");
    if (ph) ph.remove();
    const ord = S.mergeGids.findIndex((x) => Number(x) === g);
    // 本栏内的前后邻居按 mgCmp：同秒也要按「栏序 + 入库顺序」，只比时间戳会把顺序排反
    let prevS = null, nextS = null;
    for (const s of (S.mgSeq || [])) {
      if (!s || s.isSep || !s.m || Number(s.gid) !== g) continue;
      const c = mgCmp(s, m);
      if (c < 0) { if (!prevS || mgCmp(s, prevS) > 0) prevS = s; }
      else if (c > 0) { if (!nextS || mgCmp(s, nextS) < 0) nextS = s; }
    }
    const prevM = prevS ? prevS.m : null;
    const nextNode = nextS ? nextS.node : null;
    if (nextS && dayKey(nextS.m.ts) !== dayKey(m.ts)) return false;   // 跨天：回退整表（极少）
    if (prevM && dayKey(prevM.ts) !== dayKey(m.ts)) return false;

    const node = renderMsg(m, false, m._target);   // 先按续条渲染，署名交给 mgRegroupAll
    if (!S.mgLate) S.mgLate = new Set();
    S.mgLate.add(node);        // 只在本批恢复滚动时排除锚点（用户原本在看上面的内容），不永久标记
    const sysM = isSysKind(m);
    // 日盒：优先用「下一条」所在的（跨天已排除）；没有下一条就用本栏最后一个。
    // 本栏还没有任何日盒（空栏的第一条补录消息）时，必须连日期分隔一起建出来并登记进
    // 定位序列：只建空日盒会让这条消息没有日期条（左右栏日期不对齐），也不参与排序。
    let box = null;
    let newSep = null;
    if (nextNode) box = nextNode.closest(".mg-day") || col;
    else {
      const boxes = col.querySelectorAll(".mg-day");
      box = boxes.length ? boxes[boxes.length - 1] : null;
      if (!box) {
        box = el("div", "mg-day");
        const sep = el("div", "mg-dsep", `<span>${esc(fmtDay(m.ts))}</span>`);
        box.appendChild(sep);
        col.appendChild(box);
        newSep = { node: sep, isSep: true, gid: g, ord: Math.max(0, ord), ts: dayStartMs(m.ts) };
      }
    }
    if (!box) return false;
    if (newSep) { if (!S.mgSeq) S.mgSeq = []; S.mgSeq.push(newSep); }
    if (sysM) {
      // 系统胶囊不能塞进组容器：插到「上一条消息之后」的位置（组里还有后话时把这组就地切开）
      const prevNode = prevS ? prevS.node : null;
      if (prevNode && prevNode.parentNode) {
        const run = mgFrameOf(prevNode);
        if (run) {
          const after = mgSplitRunAfter(prevNode);      // null = 本来就是组末
          const ref = after || run.nextElementSibling;
          if (ref && ref.parentNode) ref.parentNode.insertBefore(node, ref);
          else run.parentNode.appendChild(node);
        } else if (prevNode.nextElementSibling) {
          prevNode.parentNode.insertBefore(node, prevNode.nextElementSibling);
        } else {
          prevNode.parentNode.appendChild(node);
        }
      } else if (nextNode && nextNode.parentNode) {
        // 本栏还没有前一条消息：系统通知不能跟着下一条钻进真人组容器，
        // 要作为日盒里的独立节点插在「下一条所在的组」之前（日期分隔条之后）。
        const run = mgFrameOf(nextNode);
        const anchor = run || nextNode;
        const host = anchor.parentNode || box;
        host.insertBefore(node, anchor);
      } else {
        const firstContent = [...box.children].find((c) => !c.classList.contains("mg-dsep"));
        if (firstContent) box.insertBefore(node, firstContent); else box.appendChild(node);
      }
    } else if (nextNode) {
      // 先插进下一条所在的容器（组容器内就插在该节点前），随后 regroup 会把不同发送者切出来。
      // 但**不能插到别人组的最前面**：组容器的 .run-av 是建组时按组首画的，插进去的那一刻
      // 组首就换人了、头像却还是原来那个人的 →「A 的发言挂着 B 的头像」。
      // 这种位置改成插「裸节点」到组容器之前，交给 mgApplyGrouping 重新分组（会新建带头像的组）。
      const nextRun = mgFrameOf(nextNode);
      const nextMsgs = nextRun ? [...nextRun.children].filter((n) => n.classList.contains("msg")) : [];
      if (nextRun && nextMsgs[0] === nextNode && nextRun.parentNode) {
        nextRun.parentNode.insertBefore(node, nextRun);
      } else {
        const host = nextNode.parentNode || box;
        host.insertBefore(node, nextNode);
      }
    } else {
      // 本栏最后：单独开一个无头像的临时组，别并进别人的组（否则头像会挂错人）
      const nr = el("div", "msg-run cont");
      box.appendChild(nr);
      nr.appendChild(node);
    }

    S.mgSeq.push({ node, m, prev: prevM, gid: g, ord, ts: Number(m.ts) || 0 });
    if (nextS) nextS.prev = m;
    if (!S.mgLast[g] || mgCmp(m, S.mgLast[g]) > 0) {
      S.mgLast[g] = m;
      S.mgDay[g] = dayKey(m.ts);
    }
    const cntEl = listEl.querySelector(`.mg-head .cnt[data-g="${g}"]`);
    if (cntEl) cntEl.textContent = ((parseInt(cntEl.textContent, 10) || 0) + 1) + " 条";
    return true;
  }

  // 把一批「新消息」按栏目追加成节点：只落 DOM + 收集定位序列，不做折叠/重排。
  // 分组判断用的是**调用前的尾状态**：增量路径直接用它；混合批次则在整批节点落地后
  // 由 mgApplyGrouping() 统一按最终顺序修正（不能提前把本批新消息算进尾状态）。
  function mgAppendNewNodes(items) {
    const seqs = {};
    // 同一批次里若含「两个群同一秒」的消息，也必须按排版口径先排一遍，
    // 否则分组按到达顺序、排版按栏序，又会出现「被插开了却没重新署名」。
    items.forEach((m) => {
      const g = Number(m.gid);
      if (!S.mergeGids.some((x) => Number(x) === g)) return;
      if (!seqs[g]) seqs[g] = [];
      const dk = dayKey(m.ts);
      const needSep = S.mgDay[g] !== dk;
      S.mgDay[g] = dk;
      // 与整表渲染同一套判断：对面群在这两条之间说过话，就算被打断
      for (const k of S.mergeGids) {
        if (Number(k) !== g) S.mgSinceOther[Number(k)] = true;
      }
      const interrupted = !!S.mgSinceOther[g];
      S.mgSinceOther[g] = false;
      seqs[g].push({ m, needSep, prev: S.mgLast[g], interrupted });
      S.mgLast[g] = m;
    });
    const all = [];
    const gOrder = mgOrdMap;
    Object.keys(seqs).forEach((g) => {
      const c = listEl.querySelector(`.mg-col[data-gid="${g}"]`);
      if (!c) return;
      // 空栏占位：本栏第一条消息落地时必须移除，否则整栏被占位高度顶下去（实测 68px），
      // 与对栏的消息在时间轴上压在一起，而且沉降也不会自己消失。
      const ph = c.querySelector(":scope > .mg-empty");
      if (ph) ph.remove();
      let dayBox = (c.lastElementChild && c.lastElementChild.classList.contains("mg-day"))
        ? c.lastElementChild : null;
      let curRun = dayBox ? lastRunEl(dayBox) : null;
      let lastReal = S.mgLastReal[g] || null, sysSince = !!S.mgSysSince[g];
      seqs[g].forEach((s) => {
        if (s.needSep) {
          dayBox = el("div", "mg-day");
          const sep = el("div", "mg-dsep", `<span>${esc(fmtDay(s.m.ts))}</span>`);
          dayBox.appendChild(sep);
          c.appendChild(dayBox);
          curRun = null; lastReal = null; sysSince = false;
          all.push({ node: sep, isSep: true, gid: Number(g), ord: gOrder[Number(g)], ts: dayStartMs(s.m.ts) });
        }
        if (!dayBox) { dayBox = el("div", "mg-day"); c.appendChild(dayBox); }
        const sys = isSysKind(s.m);
        let node;
        if (sys) {
          node = renderMsg(s.m, true, s.m._target);
          dayBox.appendChild(node);
          curRun = null; sysSince = true;
          all.push({ node, m: s.m, prev: s.prev, gid: Number(g), ord: gOrder[Number(g)], ts: Number(s.m.ts) || 0 });
          return;
        }
        const acrossSys = sysSince;
        // 被对面群插过话（interrupted）→ 断开成新的一段，自己带头像和名字；
        // 只被系统胶囊隔开（acrossSys）→ 仍算同一段，接进无头像的续段容器。
        const first = s.needSep || s.interrupted || !lastReal || !sameGroup(lastReal, s.m);
        if (first) { curRun = runEl(s.m); dayBox.appendChild(curRun); }
        else if (acrossSys || !curRun) { curRun = runEl(s.m, true); dayBox.appendChild(curRun); }
        node = renderMsg(s.m, first, s.m._target);
        curRun.appendChild(node);
        all.push({ node, m: s.m, prev: acrossSys ? lastReal : s.prev, gid: Number(g), ord: gOrder[Number(g)], ts: Number(s.m.ts) || 0 });
        lastReal = s.m; sysSince = false;
      });
      S.mgLastReal[g] = lastReal;
      S.mgSysSince[g] = sysSince;
      const cntEl = listEl.querySelector(`.mg-head .cnt[data-g="${g}"]`);
      if (cntEl) {
        const n = (parseInt(cntEl.textContent, 10) || 0) + seqs[g].length;
        cntEl.textContent = n + " 条";
      }
    });
    return all;
  }

  function appendMergeCols(items) {
    // 空表/空状态（renderMergeCols([]) 或切窗口后没有栏）不能走增量路径：没有 .mg-col 时
    // mgAppendNewNodes 会直接 return，节点落地后谁都不认（实测 count=0、mgSeq 却涨到 3），
    // 而陈旧的 mgBottom 又让它误以为“增量可行”。这类情况一律回退整表渲染。
    if (!S.mgSeq || !S.mgSeq.length || !S.mgBottom || !listEl.classList.contains("merged-cols")
        || !listEl.querySelector(".mg-col")) {
      renderMergeCols(S.items);
      return false;
    }
    mgBuildOrd();   // 与整表渲染同一套排序口径（见 mgCmp）
    // 补录/乱序消息：不能先按“最新”塞到栏底 —— 220ms 后 mgSettle 按 ts 排回中间，
    // 用户会看到消息在底部闪一下、再跳上去（2026-10-19 报）。改为直接插到正确的时间位置。
    const inScope = (m) => S.mergeGids.some((g) => Number(g) === Number(m.gid));
    const orderedAll = items.filter(inScope).slice().sort(mgCmp);
    // 当前全局尾巴按 mgCmp（完整顺序）而不是只看 ts：同秒跨栏时，左栏那条虽然时间戳不更晚，
    // 按最终排序仍应排在右栏那条之前 —— 只比 ts 会把它当成“新消息”追加到栏底，顺序与整表渲染相反。
    let tailS = null;
    (S.mgSeq || []).forEach((s) => {
      if (s && !s.isSep && s.m && (!tailS || mgCmp(s, tailS) > 0)) tailS = s;
    });
    const lateItems = tailS ? orderedAll.filter((m) => mgCmp(m, tailS) < 0) : [];
    // 同一批里可能既有迟到消息又有新消息（补抓/同步 + 实时同时到达）：旧实现只处理迟到
    // 那部分就 return，同批的新消息被整批丢掉（漏渲染）。
    const newItems = tailS ? orderedAll.filter((m) => mgCmp(m, tailS) >= 0) : orderedAll;

    if (lateItems.length) {
      const wasBottom = S.follow && nearBottom();
      const r0 = sc.getBoundingClientRect();
      let anchorMid = null, anchorOff = 0, anchorSys = false, anchorNode = null;
      if (!wasBottom) {
        let bestTop = Infinity;
        for (const el of listEl.querySelectorAll(".msg, .msg-system")) {
          if (!el.getClientRects().length) continue;            // 隐藏（折叠/防诈）不参与锚点
          const r = el.getBoundingClientRect();
          if (r.bottom <= r0.top + 8) continue;                 // 视口上方
          if (r.top >= r0.bottom) continue;                     // 视口下方（含不在视口的节点）
          const t = r.top - r0.top;
          if (t < bestTop) {
            bestTop = t; anchorMid = el.dataset.mid; anchorOff = t;
            anchorSys = el.classList.contains("msg-system");
            anchorNode = el;
          }
        }
      }
      const keepTop = sc.scrollTop;
      const ui0 = mgLastUserInput;
      const restoreScroll = () => {
        if (wasBottom) { sc.scrollTop = sc.scrollHeight; return; }
        // 用户在本批插入期间自己滚过：位置归用户，抢回来反而会跟手势打架
        if (mgLastUserInput > ui0 && Math.abs(sc.scrollTop - keepTop) > 2) return;
        if (!anchorMid) { sc.scrollTop = keepTop; return; }
        // 锚点可能是系统胶囊：必须按同类选择器找，找不到再退回「任意带这个 mid 的元素」，
        // 都找不到就回填原 scrollTop（旧实现只查 .msg，遇到 .msg-system 直接不动 → 视口被抢走）
        const midSel = `[data-mid="${CSS.escape(anchorMid)}"]`;
        const n = listEl.querySelector((anchorSys ? ".msg-system" : ".msg") + midSel)
          || listEl.querySelector(".msg" + midSel)
          || (anchorNode && anchorNode.isConnected ? anchorNode : null);
        let dbg = { found: !!n, d: null };
        if (n && n.getClientRects().length) {
          const d = (n.getBoundingClientRect().top - sc.getBoundingClientRect().top) - anchorOff;
          dbg.d = Math.round(d * 100) / 100;
          if (Math.abs(d) > 2) sc.scrollTop += d;
        } else {
          // 锚点被折叠/移走（display:none 时 rect 全 0）或已不在文档里：
          // 不能用它的假 rect 去算偏移，退回原 scrollTop
          dbg.fallback = "keepTop";
          if (Math.abs(sc.scrollTop - keepTop) > 0.5) sc.scrollTop = keepTop;
        }
        window.__mgLastLate.restore = dbg;
        window.__mgLastLate.stAfter = Math.round(sc.scrollTop);
      };
      let ok = true;
      for (const m of lateItems) { if (!mgInsertLate(m)) { ok = false; break; } }
      S.items.sort(mgCmp);
      window.__mgLastLate = { n: lateItems.length, wasBottom, anchorMid, anchorOff, keepTop };   // DEBUG
      if (!ok) {
        // 兜底：S.items 里已经包含整批（迟到 + 新），整表渲染一次成型。
        // 这里**不能**再追加 newItems —— 它们已经渲染过，会重复出现。
        renderMergeCols(S.items);
        restoreScroll();
        scheduleSticky(0);
        return true;
      }
      // 整批节点全部落地后再统一处理：先插迟到、再追加新消息（此时尾状态仍是本批之前的），
      // 然后按最终全局顺序重算分组、刷新尾状态、折叠、定位。
      // 顺序不能反：先用 S.items 刷新尾状态会让同批的新消息「把自己当成上一个人」→
      // 判成续条、丢昵称、挂到别人的头像组下。
      if (newItems.length) {
        // 同批的「新消息」也要上屏。mgAppendNewNodes 返回的是这一批刚落地的定位记录
        // （含新开的日期分隔），必须并进 S.mgSeq：旧实现只调不接返回值，节点虽然
        // 在 DOM 里，却不参与本轮定位，也不会被后续 mgSettle 重排 → 新消息停在栏底、
        // 其余内容按旧序列错位。按 node 去重，迟到分支里已经登记过的不会重复。
        const added = mgAppendNewNodes(newItems) || [];
        const seq0 = S.mgSeq || (S.mgSeq = []);
        const known0 = new Set(seq0.map((s) => s && s.node).filter(Boolean));
        added.forEach((s) => {
          if (s && s.node && !known0.has(s.node)) { seq0.push(s); known0.add(s.node); }
        });
      }
      mgApplyGrouping();
      mgRefreshTailState();
      applyCompaction();
      // 折叠在这一步会新增/移动/删除汇总条：旧记录里 `before` 绑的是当时 DOM 上的组首，
      // 迟到插入后就过期了。只按「已知 node」去重继续用旧记录 → 旧汇总条排在旧位置、
      // 新汇总条又插一条（同一个 key 两条），整组被顶下去一个汇总条高。
      // 迟到分支一律按最终 DOM 重建定位序列（mgSeqPrune 会重建汇总条记录并保留 compactOpen），
      // 整表就地重新定位——节点全部复用，不重建 DOM、不重载图片。
      mgRelocateAll();
      hookMgImages();
      scheduleMgSettle(220);
      mgObserveAll();
      restoreScroll();
      if (S.mgLate) S.mgLate.clear();     // 本批插入结束：迟到的节点不再永久排除在锚点之外
      scheduleSticky(0);
      return true;        // 迟到插入已按锚点补过滚动位置，调用方不要再回填
    }
    const all = mgAppendNewNodes(newItems);
    if (all.length) {
      // 折叠会就地生成/挪动/删除汇总条，同时改变已有节点的高度：先记下汇总条集合
      const sumBefore = mgSummaryNodes();
      applyCompaction();   // 先应用隐藏类，再测量定位
      const sumAfter = mgSummaryNodes();
      const sumChanged = sumBefore.length !== sumAfter.length
        || sumBefore.some((n, i) => n !== sumAfter[i]);
      // 账本是否还成立（图片/长文在两次渲染之间撑高了某条 → 旧 mgBottom 已经过期）。
      // 过期时**不能**接着旧账本做尾定位：新消息会对齐到“想象中的栏底”，
      // 压到对栏那条身上（实测重叠 181px）。此时改走整表就地重定位（节点复用）。
      // 注意：必须在把本批新记录并进 S.mgSeq **之前**判断（新记录还没定位，量出来必然对不上）。
      const stale = sumChanged || mgLedgerStale();
      // 先登记一次（按 node 去重）：整表重定位要从 S.mgSeq 里拿到这批新节点，
      // 增量路径则只把「还没登记过的」接在旧账本之后。旧实现先 push(all) 再 concat(tail)，
      // 同一批节点被登记两遍 → 定位序列重复、排序被破坏。
      const seq0 = (S.mgSeq || (S.mgSeq = []));
      const seen = new Set(seq0.map((s) => s && s.node).filter(Boolean));
      const tail = [];
      all.forEach((s) => {
        if (!s || !s.node || seen.has(s.node)) return;
        seen.add(s.node); tail.push(s); seq0.push(s);
      });
      if (stale) {
        mgRelocateAll();
      } else {
        // 只把"本次新产生"的折叠汇总条并入定位序列，并接在旧账本之后定位
        mgSummarySeq().forEach((s) => { if (s && s.node && !seen.has(s.node)) { tail.push(s); seen.add(s.node); } });
        tail.sort(mgCmp);
        const placed = mgPlaceAndRegroup(tail, S.mgBottom || {}, S.mgLastTop || 0, S.mgLastBottom || 0, S.mgLastGid || null);
        S.mgBottom = placed.bottoms;
        S.mgLastTop = placed.lastTop;
        S.mgLastBottom = placed.lastBottom;
        S.mgLastGid = placed.lastGid;
      }
      hookMgImages();
      scheduleMgSettle(220);
      mgObserveAll();
    }
    S.renderedLast = newItems.length ? newItems[newItems.length - 1] : S.renderedLast;
    return false;
  }

  // ── 布局变化检测（ResizeObserver）──
  // 这里只负责"高度变了 → 稍后重跑定位/初始贴底"，**不再直接改 scrollTop**：
  // 在 ResizeObserver 里改 scrollTop 要等到下一帧的滚动步进才生效，浏览器会先把
  // 错位的那一帧画出来（实测 95~250px 的可见跳变）；同帧补偿交给原生滚动锚定
  // （#msg-scroll{overflow-anchor:auto}，在布局阶段完成）。
  function mgOnResize(entries) {
    if (!S.merge || !listEl.classList.contains("merged-cols")) return;
    let needPin = false;
    for (const en of entries) {
      const node = en.target;
      const h = en.contentRect.height;
      const prev = node._mgH;
      node._mgH = h;
      if (prev === null || prev === undefined) {
        if (bootPin) needPin = true;    // 首次量到真实高度：初始加载也贴底
        continue;
      }
      if (Math.abs(h - prev) < 1) continue;
      scheduleMgSettle(250);            // 高度晚增长（头像/图片/字体）→ 稍后重跑定位，维持严格时序
    }
    if (needPin) sc.scrollTop = sc.scrollHeight;   // 仅初始加载兜底（其余交给原生锚定）
  }
  function mgObserveAll() {
    if (!S.merge) return;
    try {
      if (!S.mgRO) S.mgRO = new ResizeObserver(mgOnResize);
      // 只观测**新节点**：以前每次都 disconnect + 把全部 _mgH 置空，等于把「上次高度」
      // 全部忘掉——紧接着发生的一次真实变高会被当成“首次量到”而吞掉（不触发重排）。
      const seen = S.mgObsSet || (S.mgObsSet = new WeakSet());
      listEl.querySelectorAll(".msg, .msg-system").forEach((n) => {
        if (seen.has(n)) return;
        seen.add(n);
        n._mgH = null;             // 新节点：第一次量到的高度只作为基准
        S.mgRO.observe(n);
      });
      // 双栏整体高度变化：仅初始加载阶段兜底贴底；其余情况由原生滚动锚定在布局期补偿
      if (!S.mgBodyRO) {
        S.mgBodyRO = new ResizeObserver(() => {
          if (!S.merge || !listEl.classList.contains("merged-cols")) return;
          if (bootPin) sc.scrollTop = sc.scrollHeight;
        });
      }
      S.mgBodyRO.disconnect();
      const mgBody = listEl.querySelector(".mg-body");
      if (mgBody) S.mgBodyRO.observe(mgBody);
    } catch (e) { /* 环境不支持 ResizeObserver：忽略，位置由浏览器原生锚定负责 */ }
  }

  function mgObservedReset() {
    // 整表重建：DOM 全部换新，观测集合与旧高度基线一起作废
    S.mgObsSet = new WeakSet();
    try { if (S.mgRO) S.mgRO.disconnect(); } catch (e) {}
  }
  // ── 沉降修正：图片异步加载会改变消息高度，加载完成后就地重跑定位 ──
  let mgSettleT = null;
  let mgSettleFrom = 0;             // 本集沉降的起点（首次请求时刻，0 = 当前没有待办）
  const MG_SETTLE_MAX_WAIT = 600;   // 一次沉降最多被推迟这么久
  let mgSettleN = 0, mgPromoN = 0;   // DEBUG：沉降/重新署名次数（只统计真正定位的次数）
  let mgKeepRAF = null, mgKeepUntil = 0, mgLastUserInput = 0;
  // 视图失效（整表重建/切视图）：丢掉本集的 deadline 基准与挂起的定时器，
  // 否则新视图的第一次请求会被上一个视图留下的 deadline 逼成立即定位。
  function mgSettleReset() {
    clearTimeout(mgSettleT);
    mgSettleT = null;
    mgSettleFrom = 0;
  }
  // 定时器到点后必须保留 mgSettleFrom：它是这一集的 deadline 基准。
  // 旧实现在这里清零，随后 mgSettle 每次都按“新的一集”重算上限 → 持续滚动时永远到不了上限。
  function armMgSettle(delay) {
    clearTimeout(mgSettleT);
    mgSettleT = setTimeout(() => { mgSettleT = null; mgSettle(); }, Math.max(0, delay));
  }
  // 合并同一集里的多次请求；但整集最多推迟 MG_SETTLE_MAX_WAIT。
  // 旧实现每次都 clearTimeout 重约，图片陆续加载 / 频繁 push / 连续 resize 可以无限推迟沉降
  // （实测持续 push 时一次都不跑），脏几何就一直在屏幕上。
  function scheduleMgSettle(ms) {
    if (!S.merge) return;
    const now = performance.now();
    if (!mgSettleFrom) mgSettleFrom = now;           // 新的一集：记住首次请求（保留到真正定位/视图失效）
    const cap = Math.max(0, mgSettleFrom + MG_SETTLE_MAX_WAIT - now);
    armMgSettle(Math.min(Math.max(0, ms || 250), cap));
  }
  // mgSettle 内部「这次还不能排」（全屏切换中）时用：不重置限界基准，但至少隔 120ms 再试
  function deferMgSettle(ms) {
    if (!S.merge) return;
    const now = performance.now();
    if (!mgSettleFrom) mgSettleFrom = now;
    const cap = Math.max(0, mgSettleFrom + MG_SETTLE_MAX_WAIT - now);
    armMgSettle(Math.max(120, Math.min(Math.max(0, ms || 250), cap)));
  }
  function mgAtBottomish() {
    // 跟随开关关掉时只有“刚加载完的贴底窗口”内才算在底部；其余一律按锚定处理，
    // 内容变高/新消息到达都不改动视口。
    return S.mode === "live" && (bootPin || (!S.userAwayBottom &&
           (pinActive() || (S.follow && (sc.scrollHeight - sc.scrollTop - sc.clientHeight < 900)))));
  }
  // 视口锚定：以"布局变化量"补偿（Δ偏移+Δ滚动=上方内容变化量），
  // 用户滚动过程当中也能补偿，且绝不与用户的滚动相冲突。
  // 注意：ResizeObserver 可用时以它为准（同帧修正、更早），本循环仅作后备。
  function startMgKeeper(ms) {
    if (S.mgRO) return;
    if (!S.merge || !listEl.classList.contains("merged-cols")) return;
    if (mgAtBottomish()) return;   // 底部跟读走"回贴底"逻辑，不需要锚定
    mgKeepUntil = Math.max(mgKeepUntil, performance.now() + (ms || 1100));
    if (mgKeepRAF) return;
    const r0 = sc.getBoundingClientRect();
    let anchor = null;
    for (const el of listEl.querySelectorAll(".msg, .msg-system")) {
      if (!el.getClientRects().length) continue;                 // 隐藏（折叠/防诈）节点不当锚点
      const r = el.getBoundingClientRect();
      if (r.top >= r0.bottom) continue;                          // 视口下方
      if (r.bottom > r0.top + 8) { anchor = el; break; }
    }
    if (!anchor) return;
    let lastSt = sc.scrollTop;
    let lastOff = anchor.getBoundingClientRect().top - r0.top;
    const tick = () => {
      mgKeepRAF = null;
      if (!S.merge || !anchor.getClientRects().length || mgAtBottomish()) return;
      const st = sc.scrollTop;
      const off = anchor.getBoundingClientRect().top - sc.getBoundingClientRect().top;
      const layoutShift = (off - lastOff) + (st - lastSt);   // 上方内容的高度变化量
      lastSt = st; lastOff = off;
      if (Math.abs(layoutShift) > 1) sc.scrollTop += layoutShift;
      if (performance.now() < mgKeepUntil) mgKeepRAF = requestAnimationFrame(tick);
    };
    mgKeepRAF = requestAnimationFrame(tick);
  }
  function hookMgImages() {
    listEl.querySelectorAll("img").forEach((img) => {
      if (img._mgHooked) return;
      img._mgHooked = true;
      img.addEventListener("load", () => {
        if (pinActive()) pinBottomWindow(1800);          // 还在贴底窗口且图片陆续到位：顺延窗口，别停在半路
        scheduleMgSettle(300); startMgKeeper(1100);
      }, { once: true });
      img.addEventListener("error", () => {
        if (pinActive()) pinBottomWindow(1800);
        scheduleMgSettle(300); startMgKeeper(1100);
      }, { once: true });
    });
  }
  // 双栏：把折叠汇总条收集为定位序列项（isSep 语义：不推挤对栏、不更新 lastTop）
  function mgSummarySeq() {
    const out = [];
    if (!S.merge || !listEl.classList.contains("merged-cols")) return out;
    listEl.querySelectorAll(".compact-summary").forEach((n, idx) => {
      if (!n.getClientRects().length) return;
      const col = n.closest(".mg-col");
      const gid = col ? Number(col.dataset.gid) : 0;
      let ord = 0;
      try { ord = Math.max(0, S.mergeGids.findIndex((x) => Number(x) === gid)); } catch (e) {}
      // 汇总条 DOM 上挂在「整组之前」，dataset.ts 是第一条被折叠打招呼的时间；
      // 同一组里可能先有一条正常消息（ts 更早）才跟打招呼。用 dataset.ts 排序会把汇总条
      // 排到组首消息之后，可它的 marginTop 仍写在组前 → 整组被顶下去一个汇总条高（实测 32px）。
      // 排序键必须取「紧随其后的组内第一条消息」，与 DOM 位置一致。
      // 并且要取那条消息的**完整**键（ts/栏序/入库 id/mid）绑定成 before-message：
      // 只按 ts 比较会让同秒的汇总条抢到同栏更早的普通消息前面。
      let ts = 0, before = null;
      // 同一个组首前可能排着多条汇总条（多段折叠）：它们不是消息，找真正的组首时必须跳过
      let nx = n.nextElementSibling;
      while (nx && nx.classList && nx.classList.contains("compact-summary")) nx = nx.nextElementSibling;
      if (nx) {
        const firstMsg = nx.classList.contains("msg-run")
          ? nx.querySelector(".msg")
          : (nx.classList.contains("msg") ? nx : nx.querySelector(".msg"));
        ts = Number(firstMsg && firstMsg.dataset.ts) || 0;
        if (firstMsg) {
          const gm = msgOfNode(firstMsg);       // 取入库 id（同秒同栏的次级键）
          before = { ts: ts, gid: gid, ord: ord,
                     id: gm ? Number(gm.id) || 0 : 0,
                     mid: String(firstMsg.dataset.mid || "") };
        }
      }
      if (!ts) ts = Number(n.dataset.ts) || 0;
      // sord：DOM 顺序。多条汇总条绑定同一个组首时（同 ts/同栏/同 id），比较结果是 0，
      // 排序就不再稳定；按 DOM 先后兜底，保证“顺序放在组首”。
      out.push({ node: n, isSep: true, gid, ord, ts, before, sord: idx });
    });
    return out;
  }
  let fsSwitchAt = 0;                 // 最近一次全屏切换的时刻（切换动画期间不做双栏重排）
  let fsScrollBefore = 0;             // 进全屏前的滚动位置，退出时还原
  function onFullscreenChange() {
    fsSwitchAt = performance.now();
    const entering = !!document.fullscreenElement;
    if (entering) fsScrollBefore = sc.scrollTop;
    // 视频进出全屏时尺寸会骤变：原生滚动锚定会跟着调 scrollTop，
    // 双栏定位又会重算所有 top —— 两者叠加就会先画出一帧错位再被修正。
    // 切换期间先关掉锚定、推迟重排，等动画结束一次性校准。
    sc.classList.add("fs-switching");
    setTimeout(() => {
      sc.classList.remove("fs-switching");
      fsSwitchAt = 0;
      if (entering) { scheduleMgSettle(60); return; }
      // 退出全屏：全屏期间用户滚不了列表，位置应当原样还原。
      // 注意顺序——先重排（它会重新写每条消息的 top），再在重排完成后校正滚动位置，
      // 否则 60ms 后的那次 mgSettle 又会把位置挤偏 1~2px。
      const target = fsScrollBefore;
      if (Math.abs(sc.scrollTop - target) > 0.5) sc.scrollTop = target;
      scheduleMgSettle(60);
      setTimeout(() => {
        if (Math.abs(sc.scrollTop - target) > 0.5) sc.scrollTop = target;
      }, 160);
      setTimeout(() => {
        if (Math.abs(sc.scrollTop - target) > 0.5) sc.scrollTop = target;
      }, 320);
    }, 600);
  }
  document.addEventListener("fullscreenchange", onFullscreenChange);
  document.addEventListener("webkitfullscreenchange", onFullscreenChange);

  function mgSettle() {
    if (!S.merge || !S.mgSeq || !S.mgSeq.length || !listEl.classList.contains("merged-cols")) { mgSettleFrom = 0; return; }
    const now = performance.now();
    if (fsSwitchAt && now - fsSwitchAt < 600) { deferMgSettle(300); return; }   // 全屏切换保护：稍后再排（唯一允许无限推迟的例外）
    if (!mgSettleFrom) mgSettleFrom = now;
    // 到上限就必须定位，即使还在滚动（否则持续滚动会把沉降无限推迟，脏几何一直留在屏幕上）
    const overdue = now - mgSettleFrom >= MG_SETTLE_MAX_WAIT - 1;
    const scrolling = now - mgLastUserInput < 400;                             // 用户正在滚动
    if (!overdue && scrolling) { deferMgSettle(MG_SETTLE_MAX_WAIT - (now - mgSettleFrom)); return; }
    mgSettleN++;                                                              // 只有真正定位才计数
    mgSettleFrom = 0;                                                          // 本集结束
    const quiet = scrolling && overdue;                                        // 达上限但仍在滚动：只重定位，不抢 scrollTop
    const wasAtBottom = !quiet && mgAtBottomish();
    // 非底部：先记录视口锚点，重排后把用户正在看的位置恢复回去
    let anchor = null, anchorOff = 0;
    if (!quiet && !wasAtBottom && !bootPin && !mgKeepRAF) {
      const r0 = sc.getBoundingClientRect();
      for (const el of listEl.querySelectorAll(".msg, .msg-system")) {
        // 本批刚补录插进来的消息不作为锚点（用户原本在看上面的内容）；批次结束即失效，
        // 不再用 dataset.late 永久排除
        if (S.mgLate && S.mgLate.has(el)) continue;
        if (!el.getClientRects().length) continue;
        const r = el.getBoundingClientRect();
        if (r.bottom <= r0.top + 8) continue;             // 在视口上方
        if (r.top >= r0.bottom) continue;                 // 在视口下方：隐藏/不在视口的节点不当锚点
        const t = r.top - r0.top;
        if (!anchor || t < anchorOff) { anchor = el; anchorOff = t; }
      }
    }
    // 定位序列每轮都从 DOM 重建汇总条记录、丢掉 detached 记录，再统一排序
    S.mgSeq = mgSeqPrune();
    const seq = S.mgSeq;
    const placed = mgPlaceAndRegroup(seq, {}, 0, 0, null);
    S.mgBottom = placed.bottoms;
    S.mgLastTop = placed.lastTop;
    S.mgLastBottom = placed.lastBottom;
    S.mgLastGid = placed.lastGid;
    if (quiet) {                                                              // 滚动中达上限：绝不显式改 scrollTop
      scheduleSticky(60);
      return;
    }
    if (wasAtBottom || bootPin) {
      scrollToBottom(false, bootPin);
    } else if (anchor && anchor.getClientRects().length) {
      const r1 = sc.getBoundingClientRect();
      const d = (anchor.getBoundingClientRect().top - r1.top) - anchorOff;
      if (Math.abs(d) > 2) sc.scrollTop += d;
    }
    scheduleSticky(60);
  }

  // ── 低信息量消息精简 ─────────────────────────────────
  // 参考「微博聊天-整合增强版」userscript：打招呼消息折叠 + 红包感谢语精简
  // 打招呼匹配：主干 早/早早/早早早/早早早早/早上好/早安；可选 hi·hello·嗨·哈喽 前缀；
  // 可选 呀啊哈鸭哇啦 语气词与 w/v 尾巴；结尾标点与结尾表情（[太阳]/[咖啡]）忽略，大小写无关。
  // 例：早上好 / 早上好！ / 早上好呀～ / 早[太阳] / 早早W / 早早vv / hi，早上好！ → 全部折叠。
  const GREET_RE = /^(?:(?:hi|hello|嗨|哈喽|哈啰)[，,\s、]*)?(?:早早早早|早早早|早早|早上好|早安|早)(?:[呀啊哈鸭哇啦嘿]+)?[wv]*$/i;
  function greetKey(s) {
    let t = String(s == null ? "" : s).trim();
    for (let k = 0; k < 4; k++) {          // 标点与表情可能交替出现，剥到稳定为止
      const before = t;
      t = t.replace(/[\s!！~～。.…，,、?？]+$/g, "")
           .replace(/(?:\[[^\[\]]{1,8}\])+$/g, "");
      if (t === before) break;
    }
    return t;
  }
  function isGreeting(s) {
    return GREET_RE.test(greetKey(s));
  }
  const RP_THANKS_RE = /^(\d+(?:\.\d{1,2})?)元[，,]\s*@([^\s@]+)\s+\S[\s\S]*$/;
  const FRAUD_SENDER_ID = 5394206608; // 「粉丝群」系统账号
  const FRAUD_RE = /(诈骗|开盒|隐私泄露)/;

  function applyCompaction() {
    // 防诈提醒：隐藏（开关）+ 搜索跳转放行
    listEl.querySelectorAll('[data-hideable="antifraud"]').forEach((n) => {
      n.classList.toggle("notice-hidden",
        S.hideFraud && !S.noticeReveal.has(String(n.dataset.mid)));
    });
    // 容器：单群=#msg-list 直接子级；双栏=各 .mg-day 盒（消息挂在盒内，不再是 listEl 直接子级）
    const boxes = (S.merge && listEl.classList.contains("merged-cols"))
      ? [...listEl.querySelectorAll(".mg-day")]
      : [listEl];
    boxes.forEach((box) => {
      // 消息可能包在 .msg-run 里：摊平成“消息 / 分隔条”序列，分隔条用来打断连续段。
      // 已有汇总条既不是消息也不是分隔：它可能因为迟到插入离开了原来的组首，
      // 若当成 null 处理，一段本来连续的打招呼就会被劈成两段（旧汇总残留 + 新汇总重复）。
      const flat = [];
      [...box.children].forEach((c) => {
        if (c.classList && c.classList.contains("compact-summary")) return;
        if (c.classList.contains("msg-run")) {
          [...c.children].forEach((k) => { if (k.classList.contains("msg")) flat.push(k); });
        } else if (c.classList.contains("msg")) {
          flat.push(c);
        } else {
          flat.push(null);
        }
      });
      const runs = [];
      let i = 0;
      while (i < flat.length) {
        const n = flat[i];
        if (!n) { i++; continue; }
        const kind = n.dataset.compact;
        if (kind === "greet" && S.compact) {
          const run = [n];
          let j = i + 1;
          while (j < flat.length && flat[j] && flat[j].dataset.compact === "greet") { run.push(flat[j]); j++; }
          runs.push(run);
          i = j;
          continue;
        }
        if (kind === "rp") applyRpCompact(n, S.compact);
        i++;
      }
      foldGreetRuns(runs, box);
    });
    if (!S.compact) {
      listEl.querySelectorAll(".compact-summary").forEach((s) => s.remove());
      listEl.querySelectorAll(".msg.compact-hidden, .m-text.compact-hidden")
        .forEach((n) => n.classList.remove("compact-hidden"));
    }
    // 所有可见性变化都落定后，统一把头像/昵称挂到组内第一条可见消息
    syncRunHeads();
    // 双栏：折叠开合改变布局 → 触发重排（汇总条会并入定位序列）
    if (S.merge && listEl.classList.contains("merged-cols")) scheduleMgSettle(30);
    scheduleSticky(40);   // 折叠/隐藏改变高度 → 悬浮头像重新定位
    requestAnimationFrame(anchorCapture);   // 重新记录滚动锚点（布局已稳定）
  }

  function mkGreetSummary() {
    const summary = el("div", "compact-summary");
    summary.addEventListener("click", () => {
      const k = summary.dataset.for;
      if (!k) return;
      if (S.compactOpen.has(k)) S.compactOpen.delete(k); else S.compactOpen.add(k);
      applyCompaction();
    });
    return summary;
  }

  // 一个日盒内的全部连续打招呼段：按「段首 key」复用汇总条（保留展开态），
  // 把复用到的/新建的汇总条移动/放到段首之前，并删掉本轮不再需要的汇总条。
  // 迟到插入会把某一段拆开/合并（段的首条 mid 变化、位置后移），旧实现只看
  // anchor.previousElementSibling 就地复用 → 旧汇总留在原地、新汇总又插一条，
  // 结果同一个 key 出现两条汇总条，且整组被顶下去一个汇总条高。
  function foldGreetRuns(runs, box) {
    const pool = new Map();                 // key → 盒内现有汇总条（按 DOM 顺序）
    [...box.children].forEach((c) => {
      if (!(c.classList && c.classList.contains("compact-summary"))) return;
      const k = String(c.dataset.for || "");
      if (!pool.has(k)) pool.set(k, []);
      pool.get(k).push(c);
    });
    const used = new Set();
    const lastAt = new Map();               // 组首节点 → 已放进该组的最后一条汇总条
    runs.forEach((run) => {
      const first = run[0];
      const key = String(first.dataset.mid);
      const expanded = S.compactOpen.has(key);
      const anchor = first.closest(".msg-run") || first;   // 汇总条挂在整组前面
      const parent = anchor.parentNode || box;             // 双栏下挂在 .mg-day 盒内
      let summary = null;
      const cand = pool.get(key);
      if (cand && cand.length) {
        summary = cand.shift();
        // 同 key 的多余汇总条（历史遗留的重复）：直接清掉，别留在原地
        cand.forEach((dup) => { used.add(dup); dup.remove(); });
        pool.set(key, []);
      }
      if (!summary) summary = mkGreetSummary();
      used.add(summary);
      // 位置：紧贴组首之前；同一组首已有别的段的汇总条时顺序排在它们之后（都在组首）
      const prev = lastAt.get(anchor) || null;
      const okPos = prev
        ? (summary.parentNode === parent && summary.previousElementSibling === prev)
        : (summary.parentNode === parent && summary.nextElementSibling === anchor);
      if (!okPos) {
        if (prev && prev.parentNode === parent) parent.insertBefore(summary, prev.nextSibling);
        else parent.insertBefore(summary, anchor);
      }
      lastAt.set(anchor, summary);
      summary.dataset.for = key;
      summary.dataset.ts = first.dataset.ts || "";
      summary.textContent = expanded
        ? `收起 ${run.length} 条打招呼信息`
        : `🙈 隐藏了 ${run.length} 条打招呼信息（点击展开）`;
      run.forEach((n) => {
        n.classList.toggle("compact-hidden", !expanded);
      });
    });
    // 清理：本轮没有任何段再需要它的汇总条（折叠段消失/合并到别的 key）
    pool.forEach((list) => list.forEach((n) => { if (!used.has(n)) n.remove(); }));
  }

  function applyRpCompact(node, enabled) {
    const mid = String(node.dataset.mid);
    const body = node.querySelector(".m-body");
    const textEl = body && body.querySelector(".m-text");
    if (!body || !textEl) return;
    if (!enabled) {
      const old = body.querySelector(".rp-summary");
      if (old) old.remove();
      textEl.classList.remove("compact-hidden");
      return;
    }
    const expanded = S.compactOpen.has(mid);
    let chip = body.querySelector(".rp-summary");
    if (!chip) {
      chip = el("span", "rp-summary");
      chip.addEventListener("click", () => {
        if (S.compactOpen.has(mid)) S.compactOpen.delete(mid); else S.compactOpen.add(mid);
        applyCompaction();
      });
      body.insertBefore(chip, textEl);
    }
    chip.innerHTML = `<span class="rp-emoji">🧧</span>${esc(node.dataset.compactLabel || "红包感谢")}`;
    chip.title = expanded ? "点击收起原文" : "点击查看原文";
    textEl.classList.toggle("compact-hidden", !expanded);
  }

  // ── 滚动与翻页 ─────────────────────────────────────────
  // 初始贴底（刷新 / 首次加载最新页）：首次渲染时图片、卡片、双栏 mgPlaceGlobal 都还没稳定，
  // 若先按估算高度画出来，随后几次重排会把“最新消息”顶出视口（用户看到闪一下再上跳）。
  // 这段时间：① 列表先隐藏；② 每次布局变化都强制贴底；③ 用户一动手就立即交还控制权。
  let bootPin = false, bootPinTimer = 0;
  let bootUnreadMid = null;        // 首屏要定位的「第一条未读」mid（null = 正常贴底）
  // 视图刚加载（切群/合并加载最新页）后的短暂贴底窗口：这段时间里图片、卡片、双栏定位还会陆续
  // 把内容撑高，需要继续贴住底部才不会停在“离最新还有几百 px”的地方。窗口结束（或新消息到达时提前结束）
  // 后就把控制权交还用户——新消息只计数、不滚动（自动跟读关闭时的行为）。
  let pinUntil = 0;
  function pinBottomWindow(ms) { pinUntil = Math.max(pinUntil, performance.now() + (ms || 3000)); }
  function pinActive() { return !S.userAwayBottom && performance.now() < pinUntil; }
  function bootPinStart() {
    bootPin = true;
    S.userAwayBottom = false;
    listEl.classList.add("boot-hide");
    clearTimeout(bootPinTimer);
  }
  function bootPinArm(ms) {
    clearTimeout(bootPinTimer);
    bootPinTimer = setTimeout(bootPinEnd, ms || 3000);
  }
  function bootPinEnd() {
    bootPin = false;
    clearTimeout(bootPinTimer);
    listEl.classList.remove("boot-hide");
  }
  function bootPinUserEnd() { if (bootPin) bootPinEnd(); }
  function bootReveal() {
    // 先在同一帧里贴到底，再把列表显示出来
    requestAnimationFrame(() => {
      if (!bootPin) return;
      // 有待定位的未读：直接停在它上面，别再贴底
      if (bootUnreadMid) {
        const node = pillNode(bootUnreadMid);
        if (node) {
          pinUntil = 0;                 // 关掉“图片继续撑高就贴底”，否则会被拉回最新
          scrollToMsg(node, { top: true });
          bootPinEnd();
          node.classList.add("flash");
          setTimeout(() => node.classList.remove("flash"), 1900);
          bootUnreadMid = null;
          return;
        }
        bootUnreadMid = null;           // 节点没渲染出来就退回贴底
      }
      scrollToBottom(false, true);
      listEl.classList.remove("boot-hide");
    });
  }
  function nearBottom() {
    return sc.scrollHeight - sc.scrollTop - sc.clientHeight < 140;
  }
  // 自动跟读总开关：关闭时（默认）新消息只计入「N 条新消息」胶囊，绝不改动滚动位置；
  // 首屏加载（bootPin）期间例外——列表此时是隐藏的，内容高度也还没稳定，必须继续贴底。
  function autoFollowOn() { return S.follow || bootPin; }
  const SCROLL_LOG = [];              // DEBUG: 最近 200 次 scrollToBottom 调用（含调用栈），排查“不该滚时滚了”
  function scrollToBottom(smooth, force) {
    SCROLL_LOG.push({
      t: Math.round(performance.now()), smooth: !!smooth, force: !!force,
      follow: !!S.follow, boot: bootPin, away: !!S.userAwayBottom, mode: S.mode,
      stack: String((new Error()).stack || "").split("\n").slice(1, 4).join(" | ").slice(0, 400),
    });
    if (SCROLL_LOG.length > 200) SCROLL_LOG.shift();
    const gen = viewGen;
    if (force || bootPin) S.userAwayBottom = false;   // 明确要求回到底部 / 初始贴底：忽略“已上滚”标记
    sc.scrollTo({ top: sc.scrollHeight, behavior: smooth ? "smooth" : "auto" });
    // 内容高度会随图片/卡片加载漂移 → 收敛式修正（不追已经离得很远的用户，也不跟正在看历史的用户抢）
    let tries = 0;
    const tick = () => {
      if (gen !== viewGen) return;    // 已经切到别的群/视图，旧定时器作废
      if (!force && !bootPin && S.userAwayBottom) return;   // 用户已主动上滚，停止贴底
      const delta = sc.scrollHeight - sc.scrollTop - sc.clientHeight;
      if (delta > 20 && (force || bootPin || delta < 1500) && tries < 12) {
        tries += 1;
        sc.scrollTop = sc.scrollHeight;
        setTimeout(tick, 160);
      }
    };
    setTimeout(tick, smooth ? 300 : 40);
  }

  // ── 每群浏览位置记忆 ───────────────────────────────────
  function saveViewState() {
    if ((!S.current && !S.merge) || S.mode !== "live" || !S.items.length) return;
    const scrollTop = sc.scrollTop;
    // 以视口顶部第一条可见消息为锚点（比裸 scrollTop 更抗高度估算漂移）
    let anchorMid = null, anchorDelta = 0;
    for (const el of listEl.querySelectorAll(".msg")) {
      if (el.offsetTop + el.offsetHeight > scrollTop + 4) {
        anchorMid = el.dataset.mid;
        anchorDelta = el.offsetTop - scrollTop;
        break;
      }
    }
    S.groupCache[S.merge ? "merge" : S.current] = {
      items: S.items,
      mids: S.mids,
      hasMore: S.hasMore,
      scrollTop: scrollTop,
      atBottom: nearBottom(),
      anchorMid: anchorMid,
      anchorDelta: anchorDelta,
      pending: pillCount,
      pendingMids: Array.from(pillPending),
    };
  }

  function restoreScroll(cache) {
    const gen = viewGen;
    let expect = null;
    S.restoring = true;
    clearTimeout(S._restoreT);
    S._restoreT = setTimeout(() => { S.restoring = false; }, 1400);
    const apply = () => { sc.scrollTop = Math.min(cache.scrollTop, sc.scrollHeight); expect = sc.scrollTop; };
    apply();
    requestAnimationFrame(apply);
    const fix = () => {
      if (gen !== viewGen) return;   // 已经切走，别在别的群上执行旧修正
      // 用户在这期间自己滚动过（含拖滚动条）→ 不要再把他拽回旧位置
      if (expect !== null && Math.abs(sc.scrollTop - expect) > 3) return;
      if (!cache.anchorMid) { return; }
      const el = listEl.querySelector(`.msg[data-mid="${CSS.escape(String(cache.anchorMid))}"]`);
      if (!el) return;
      const target = el.offsetTop - (cache.anchorDelta || 0);
      if (Math.abs(target - sc.scrollTop) > 30) sc.scrollTop = target;
      expect = sc.scrollTop;
    };
    setTimeout(fix, 400);
    setTimeout(fix, 1100);
  }
  async function loadOlder() {
    if (S.loading || !S.hasMore || !S.current || !S.items.length) return;
    const scope0 = scopeQS();          // 请求发起时的视图（单群 gid / 合并 gids）
    const gen0 = viewGen;              // 期间跳转/切群 → 这一页不再属于当前视图
    S.loading = true;
    $("btn-load-top").textContent = "加载中…";
    const first = S.items[0];
    try {
      const d = await api(`/api/messages?${scope0}&before_ts=${first.ts}&before_id=${first.id}&limit=60`);
      // 迟到的响应：期间切了群 / 进了上下文 / 进出合并视图 → 这一页不属于当前
      // 视图，整页丢弃（否则 A 群的「更早消息」会被追加到 B 群的列表里）。
      if (scopeQS() !== scope0 || gen0 !== viewGen) return;
      if (d.items.length < 60) { S.hasMore = false; }
      const items = d.items.filter((m) => !S.mids.has(String(m.mid)));
      if (items.length) {
        await preloadImageDims(items);       // 预取宽高后再插入，避免插入后图片加载又撑一次
        const prevH = sc.scrollHeight, prevTop = sc.scrollTop;
        const oldFirstMsg = S.items[0];
        const oldFirstNode = listEl.querySelector(`.msg[data-mid="${CSS.escape(String(oldFirstMsg.mid))}"]`);
        items.forEach((m) => S.mids.add(String(m.mid)));
        S.items = items.concat(S.items);
        if (S.merge) {
          // 双栏：整栏重建后，用「重建前的顶部消息」为锚，在同一个任务里补 scrollTop
          // （同任务设置才会在绘制前生效；直接按 scrollHeight 差补在重建场景会偏）。
          const aSel = `.msg[data-mid="${CSS.escape(String(oldFirstMsg.mid))}"]`;
          const aNode = listEl.querySelector(aSel);
          const aTop = aNode ? aNode.getBoundingClientRect().top : null;
          renderMergeCols(S.items);          // 双栏：整栏重建（时间轴前移）
          const nNode = aTop !== null ? listEl.querySelector(aSel) : null;
          if (nNode) sc.scrollTop += nNode.getBoundingClientRect().top - aTop;
          else sc.scrollTop = sc.scrollHeight - prevH + prevTop;
        } else {
          // 单群：插入后在**同一个任务里**补 scrollTop。scrollTop 只有和 DOM 变更同任务设置
          // 才会在绘制前生效；放到 RO/rAF/setTimeout 里补会晚一帧（实测插入 60 条约 4400px 错位）。
          // （原来的 anchorRestore() 在 S.loading=true 期间直接 return，等于从来没补过。）
          prependItems(items, oldFirstMsg, oldFirstNode);
          sc.scrollTop = sc.scrollHeight - prevH + prevTop;
        }
      }
    } catch (e) { toast("加载失败：" + e.message); }
    finally {
      S.loading = false;
      $("btn-load-top").textContent = "加载更早的消息";
      updateLoadTop();
    }
  }
  function updateLoadTop() {
    const box = $("load-top");
    $("btn-load-top").classList.toggle("hidden", !S.hasMore);
    $("load-top-done").classList.toggle("hidden", S.hasMore);
  }
  function updateLoadBottom() {
    const showLoading = S.loadingNewer;
    const showDone = S.mode === "context" && !S.hasMoreDown && !S.loadingNewer;
    $("load-bottom-loading").classList.toggle("hidden", !showLoading);
    $("load-bottom-done").classList.toggle("hidden", !showDone);
    $("load-bottom").classList.toggle("hidden", !(showLoading || showDone));
  }
  async function loadNewer() {
    // 上下文模式：触底自动续载更晚的消息（live 模式底部由 WS 实时推送负责，不走这里）
    if (S.loading || S.loadingNewer || S.mode !== "context" ||
        !S.hasMoreDown || !S.current || !S.items.length) return;
    const scope0 = scopeQS();
    const gen0 = viewGen;              // 期间跳转/切群 → 这一页不能再往新窗口里塞
    S.loadingNewer = true;
    updateLoadBottom();
    const last = S.items[S.items.length - 1];
    try {
      // 游标带 id：同一毫秒有多条时只用 after_ts 会把同一批反复返回，页面停在原地
      const d = await api(`/api/newer?${scope0}&after_ts=${last.ts}&after_id=${last.id || 0}&limit=60`);
      // 迟到的响应：期间切了群 / 离开上下文视图 → 丢弃（不能追加到别的群）
      if (scopeQS() !== scope0 || gen0 !== viewGen || S.mode !== "context") return;
      const raw = d.items || [];
      if (raw.length < 60) S.hasMoreDown = false;   // 后端按 >= after_ts 取，含边界重复，仍可靠收敛
      const items = raw.filter((m) => !S.mids.has(String(m.mid)));
      if (!items.length) S.hasMoreDown = false;      // 返回的全是已见消息 → 没有后续了（防死循环）
      if (items.length) {
        items.forEach((m) => S.mids.add(String(m.mid)));
        S.items.push(...items);
        appendItems(items);
      }
    } catch (e) { toast("加载失败：" + e.message); }
    finally {
      S.loadingNewer = false;
      updateLoadBottom();
    }
    // append 后不会再触发滚动事件：仍贴在底部且还有后续时主动续拉
    if (S.mode === "context" && S.hasMoreDown && nearBottom()) setTimeout(loadNewer, 30);
  }
  sc.addEventListener("scroll", () => {
    const stNow = sc.scrollTop;
    if (!bootPin && !S.restoring && !S.loading) {   // 加载/重排期间的滚动是程序行为，不能当成“用户上滚”
      if (stNow < lastScrollTop - 1) S.userAwayBottom = true;   // 任何方式向上滚（含拖滚动条）→ 脱离底部跟读
      if (nearBottom()) S.userAwayBottom = false;               // 回到底部附近：恢复跟读
    }
    lastScrollTop = stNow;
    if (stNow < 80 && S.hasMore && !S.loading) loadOlder();
    if (nearBottom()) {
      // 不再无脑清空：按“顶边是否已进入视口”逐条判定（关掉跟读时，末尾几条可能还没真正翻到）
      pillRefreshSoon();
      if (S.mode === "live") scheduleMarkRead();
      else if (S.mode === "context") loadNewer();   // 上下文模式触底续载更晚消息
    } else if (pillPending.size) {
      pillRefreshSoon();   // 向下翻动：按阅读进度逐步减少“新消息”计数
    }
  });
  // 底部吸附：用户主动上滚/按键才脱离（内容变高不误判）
  sc.addEventListener("wheel", (e) => {
    if (e.deltaY < 0) S.userAwayBottom = true;
    S.restoring = false; mgLastUserInput = performance.now();
  }, { passive: true });
  sc.addEventListener("touchmove", () => { S.userAwayBottom = true; mgLastUserInput = performance.now(); }, { passive: true });
  sc.addEventListener("keydown", (e) => {
    if (["ArrowUp", "PageUp", "Home"].includes(e.key)) S.userAwayBottom = true;
    mgLastUserInput = performance.now();
  });

  // 新消息浮标（计数 = 仍在视口下方、还没翻到的“新消息”条数；
  // 向下翻动时随阅读进度逐条递减，全部翻到即自动消失）
  let pillCount = 0;
  const pillPending = new Set();      // 待读新消息的 mid 集合
  // mid → 节点缓存。原实现对**每条未读**都做一次 listEl.querySelector（全表扫描），
  // 成本 = O(未读数 × 消息数)：实测 1650 条 + 210 条未读时单次 pillRefresh 要 111~226ms，
  // 而它挂在每个 scroll 事件上 —— 这就是「开久了滚动慢半拍」的主因。
  // 缓存后单次刷新是 O(未读数)；新到的 mid 用一次 querySelectorAll 补齐（每条消息只多几毫秒），
  // 之后滚动零扫描。节点被重渲染替换（isConnected=false）时自动丢掉重建。
  const pillNodes = new Map();
  let pillPassN = 0;                  // DEBUG：全表补齐次数（正常应≈未读批次，不应随滚动增长）
  function setPill(n) {
    pillCount = Math.max(0, n);
    if (pillCount <= 0) { $("new-pill").classList.add("hidden"); return; }
    $("new-pill-n").textContent = pillCount;
    $("new-pill").classList.remove("hidden");
  }
  function pillAdd(items) {
    (items || []).forEach((m) => { if (m && m.mid != null) pillPending.add(String(m.mid)); });
    pillRefresh();
  }
  function pillRefresh() {
    if (!pillPending.size) { pillNodes.clear(); setPill(0); return; }
    // 有缓存缺失/失效才做一次全表遍历（一次 querySelectorAll + Set 判定），
    // 而不是「每条未读一次 querySelector」
    let missing = false;
    pillPending.forEach((mid) => {
      const node = pillNodes.get(mid);
      if (!node) { missing = true; return; }
      if (!node.isConnected) { pillNodes.delete(mid); missing = true; }
    });
    if (missing) {
      pillPassN++;
      listEl.querySelectorAll(".msg[data-mid], .msg-system[data-mid]").forEach((node) => {
        const mid = node.dataset.mid;
        if (mid && pillPending.has(mid) && !pillNodes.has(mid)) pillNodes.set(mid, node);
      });
    }
    const fold = sc.getBoundingClientRect().bottom;
    let n = 0;
    pillPending.forEach((mid) => {
      const node = pillNodes.get(mid);
      let seen = true;                                          // 不在当前列表 / 被精简隐藏 → 不占计数
      if (node) {
        const rects = node.getClientRects();
        // 整条消息都进了视口才算读到：关掉自动跟读后，停在底部时新消息的“顶边”往往已经在
        // 视口里（列表底部有 30px 内边距），按顶边判定会让胶囊直接不出现。
        if (rects.length) seen = rects[0].bottom <= fold + 1;
      }
      if (seen) { pillPending.delete(mid); pillNodes.delete(mid); } else n += 1;
    });
    setPill(n);
  }
  // 滚动中每个 scroll 事件都同步重算没有意义：合并到下一帧只跑一次
  let pillRaf = 0;
  function pillRefreshSoon() {
    if (pillRaf) return;
    pillRaf = requestAnimationFrame(() => { pillRaf = 0; pillRefresh(); });
  }
  function hidePill() { pillPending.clear(); pillNodes.clear(); setPill(0); }
  // 最早的一条未读：按当前视图的时间序挑（同一秒内保持列表顺序），
  // 不用 Set 的插入顺序——双栏合并时两组消息是交错到达的。
  function pillOldest() {
    let best = null, bestTs = Infinity;
    for (const m of S.items) {
      if (!m || !pillPending.has(String(m.mid))) continue;
      const ts = Number(m.ts) || 0;
      if (ts < bestTs) { best = m; bestTs = ts; }
    }
    return best;
  }
  function pillNode(mid) {
    const k = String(mid);
    const cached = pillNodes.get(k);
    if (cached && cached.isConnected) return cached;
    return listEl.querySelector(
      `.msg[data-mid="${CSS.escape(k)}"], .msg-system[data-mid="${CSS.escape(k)}"]`);
  }
  // 目标被“低信息量精简 / 防诈提醒”折叠时没有可视盒：先就地展开（与 contextJump 同一套规则）
  function pillReveal(mid) {
    let node = pillNode(mid);
    if (!node || node.getClientRects().length) return node;
    if (node.classList.contains("compact-hidden")) {
      let probe = node;
      while (probe.previousElementSibling
             && probe.previousElementSibling.classList
             && probe.previousElementSibling.classList.contains("msg")
             && probe.previousElementSibling.dataset.compact === "greet") {
        probe = probe.previousElementSibling;
      }
      S.compactOpen.add(String(probe.dataset.mid));
    }
    if (node.classList.contains("notice-hidden")) S.noticeReveal.add(String(node.dataset.mid));
    applyCompaction();
    node = pillNode(mid);
    return node && node.getClientRects().length ? node : null;
  }
  function jumpToFirstUnread() {
    const m = pillOldest();
    const node = m ? pillReveal(m.mid) : null;
    if (!node) {          // 目标不在当前列表（切群 / 缓存边界）→ 退回原来的“跳到最新”
      hidePill();
      scrollToBottom(true, true);
      if (S.mode === "live") scheduleMarkRead();
      return;
    }
    scrollToMsg(node, { top: true });   // 顶部对齐：第一条未读贴在吸顶区下面，剩下的接着往下读
    node.classList.add("flash");
    setTimeout(() => node.classList.remove("flash"), 1900);
    pillRefresh();                      // 跳到之后已进入视口的那几条立即从计数里扣掉
  }
  $("new-pill-first").addEventListener("click", jumpToFirstUnread);
  $("new-pill-latest").addEventListener("click", () => {
    hidePill();
    scrollToBottom(true, true);
    if (S.mode === "live") scheduleMarkRead();
  });

  // ── 已读 ───────────────────────────────────────────────
  let readTimer = null;
  function scheduleMarkRead() {
    clearTimeout(readTimer);
    readTimer = setTimeout(doMarkRead, 700);
  }
  // 当前视图里「用户实际浏览到」的位置，按群分组：
  //   停在底部 → 各群列表末尾那条；停在历史里 → 视口内已看到的最大 ts。
  // 合并视图必须按群分别算：用列表末尾的 ts 会把两个群的未读一起清零
  // （用户停在上面 → 窗口重新获得焦点时尤其明显）。
  function readPositionsByGid() {
    const out = new Map();
    if (!S.items.length) return out;
    const bump = (m) => {
      const g = Number(m.gid) || Number(S.current) || 0;
      if (!g) return;
      const ts = Number(m.ts) || 0;
      if (ts > (out.get(g) || 0)) out.set(g, ts);
    };
    if (nearBottom()) {
      // 停在底部：已加载的最后一条视作"看到了"。但浮标里还没真正进入视口的
      // （返回后合并进来的新消息常常就落在视口下方几像素）不能算已读 ——
      // 否则"返回原位 + 浮标显示 1 条"会立刻把这条标成已读。
      S.items.forEach((m) => {
        if (pillPending.has(String(m.mid))) return;
        bump(m);
      });
      return out;
    }
    const box = sc.getBoundingClientRect();
    for (const m of S.items) {
      const n = pillNode(m.mid);
      if (!n) continue;
      if (n.getBoundingClientRect().top < box.bottom - 24) bump(m);
    }
    return out;
  }
  async function doMarkRead() {
    if (S.mode !== "live" || !S.current || S.sendingRead) return;
    const pos = readPositionsByGid();
    if (!pos.size) return;
    // 合并视图：两个群各自推进；单群：只提交自己
    const targets = S.merge ? Array.from(pos.entries())
                            : [[Number(S.current), pos.get(Number(S.current)) || 0]];
    const todo = targets.filter(([g, ts]) => g && ts > (S.read[g] || 0));
    if (!todo.length) return;
    S.sendingRead = true;
    try {
      for (const [g, ts] of todo) {
        const before = Number(S.read[g] || 0);
        const r = await api("/api/read", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ gid: g, ts: ts }),
        });
        // 按「发起请求时的群」写回结果：期间切群了也不能把 A 群的已读水位
        // 记到 B 群头上（旧代码用 S.current，迟到的响应会覆盖新群的页面状态）
        S.read[g] = r.ts;
        // 本次真正读过的条数 = 已加载列表里 ts 落在 (旧水位, 新水位] 的条数
        let readNow = 0;
        const upto = Number(r.ts || 0);
        for (const m of S.items) {
          const mg = Number(m.gid) || Number(S.current) || 0;
          const mt = Number(m.ts) || 0;
          if (mg === g && mt > before && mt <= upto) readNow += 1;
        }
        applyUnreadRead(g, readNow);
      }
    } catch (e) { /* 忽略 */ }
    finally { S.sendingRead = false; }
  }
  window.addEventListener("focus", () => scheduleMarkRead());
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      scheduleMarkRead();
      // 后台期间 ResizeObserver 不回调，引用作者/图片等晚增长没进双栏账本；
      // 回到前台先补一次重排（留 120ms 让浏览器完成一次布局/图片解码）。
      if (S.merge) scheduleMgSettle(120);
    }
  });

  // ── 群列表 ─────────────────────────────────────────────
  function groupById(gid) { return S.groups.find((g) => Number(g.gid) === Number(gid)); }

  // ── 合并视图辅助 ────────────────────────────────────────
  function mgColor(gid) { return S.mgc[String(gid)] || "#8a8f98"; }
  function scopeQS(sep = "&") {
    // 当前视图的查询作用域：合并模式 → gids=a,b；单群 → gid=x
    return S.merge ? "gids=" + S.mergeGids.join(",") : "gid=" + S.current;
  }
  function mergeNames() {
    return S.groups.filter((g) => S.mergeGids.includes(Number(g.gid))).map((g) => g.name);
  }

  function setBadge(gid, n) {
    const g = groupById(gid);
    if (!g) return;
    g.unread = n;
    renderGroups();
  }
  function renderGroups() {
    groupListEl.innerHTML = "";
    // 合并时间线条目（≥2 个群时显示）
    if (S.mergeGids.length >= 2) {
      const mgs = S.groups.filter((g) => S.mergeGids.includes(Number(g.gid)));
      const item = el("div", "group-item merged-item" + (S.merge ? " active" : ""));
      const avs = mgs.slice(0, 2).map((g, i) => g.avatar
        ? `<img class="g-avatar mg-av mg-av${i}" src="${esc(proxyPic(g.avatar))}" loading="lazy">`
        : `<div class="g-avatar init mg-av mg-av${i}">${esc(initials(g.name))}</div>`).join("");
      const unread = mgs.reduce((s, g) => s + (g.unread || 0), 0);
      const lastTs = Math.max(...mgs.map((g) => g.last_ts || 0));
      item.innerHTML = `<div class="mg-avs">${avs}</div>
        <div class="g-main">
          <div class="g-row1"><span class="g-name">合并时间线</span>
            ${lastTs ? `<span class="g-time">${esc(fmtShort(lastTs))}</span>` : ""}</div>
          <div class="g-row2"><span class="g-preview">${esc(mgs.map((g) => g.name).join(" + "))}</span>
            ${unread ? `<span class="g-badge">${unread > 999 ? "999+" : unread}</span>` : ""}</div>
        </div>`;
      item.addEventListener("click", () => selectMerge());
      groupListEl.appendChild(item);
    }
    S.groups.forEach((g) => {
      const item = el("div", "group-item"
        + (!S.merge && Number(g.gid) === Number(S.current) ? " active" : ""));
      const av = g.avatar
        ? `<img class="g-avatar" src="${esc(proxyPic(g.avatar))}" loading="lazy" onerror="this.replaceWith(Object.assign(document.createElement('div'),{className:'g-avatar init',textContent:'${esc(initials(g.name))}'}))">`
        : "";
      item.innerHTML = `${av || `<div class="g-avatar init" style="background:${colorFor(g.gid)}">${esc(initials(g.name))}</div>`}
        <div class="g-main">
          <div class="g-row1"><span class="g-name">${esc(g.name)}</span>
            <span class="g-time">${esc(fmtShort(g.last_ts))}</span></div>
          <div class="g-row2"><span class="g-preview">${esc(g.preview || "暂无消息")}</span>
            ${g.unread ? `<span class="g-badge">${g.unread > 999 ? "999+" : g.unread}</span>` : ""}</div>
        </div>`;
      item.addEventListener("click", () => selectGroup(g.gid));
      groupListEl.appendChild(item);
    });
  }

  function updateChatHeader() {
    if (S.merge) {
      const names = mergeNames();
      const total = S.groups.filter((g) => S.mergeGids.includes(Number(g.gid)))
        .reduce((s, g) => s + (g.total || 0), 0);
      $("chat-name").textContent = "合并时间线";
      $("chat-sub").textContent = `${names.join(" + ")} · 本地共 ${total.toLocaleString()} 条消息`;
      const av = $("chat-avatar"), ini = $("chat-avatar-init");
      av.hidden = true;
      ini.classList.remove("hidden");
      ini.textContent = "合";
      ini.style.background = "linear-gradient(135deg, #4f8cff, #2fb37e)";
      refreshComposer();
      return;
    }
    const g = groupById(S.current);
    if (!g) { refreshComposer(); return; }
    $("chat-name").textContent = g.name;
    $("chat-sub").textContent = `${g.member_count ? g.member_count + " 位成员 · " : ""}本地共 ${g.total.toLocaleString()} 条消息`;
    const av = $("chat-avatar"), ini = $("chat-avatar-init");
    if (g.avatar) {
      av.src = proxyPic(g.avatar); av.hidden = false; ini.classList.add("hidden");
      av.onerror = () => { av.hidden = true; ini.classList.remove("hidden"); };
    } else {
      av.hidden = true; ini.classList.remove("hidden");
      ini.textContent = initials(g.name);
      ini.style.background = colorFor(g.gid);
    }
    refreshComposer();
  }

  // 视图代次：切群/进出上下文时递增，用于取消上一视图还没跑完的贴底/恢复滚动定时器
  const NAV_LOG = [];               // DEBUG: 导航轨迹（谁把视图切走了）
  function navLog() {
    try { NAV_LOG.push([Date.now() % 100000, ...arguments].join(" ")); if (NAV_LOG.length > 200) NAV_LOG.shift(); } catch (e) {}
  }

  async function selectGroup(gid, opts = {}) {
    navLog("selectGroup", gid, "from", S.current, "merge", S.merge, "mode", S.mode, "reason", opts.reason || "user");
    if (!takeOverJumpNav((opts.reason || "user") === "user")) return;
    gid = Number(gid);
    if ((opts.reason || "user") === "user") clearJumpStack();   // 用户切群：作废返回链
    if (!S.merge && gid === Number(S.current) && S.mode === "live" && !opts.force && S.items.length) return; // 已在该群视图（空列表时允许重载）
    viewGen++;
    // 保存当前群的浏览位置（切回来后精确还原）
    saveViewState();
    hidePill();
    bootPinEnd();

    S.merge = false;
    S.current = gid;
    S.mode = "live";
    S.userAwayBottom = false;
    S.restoring = false;
    localStorage.setItem("wcd.gid", String(gid));
    hideBanner();
    updateChatHeader(); renderGroups(); updateLoadBottom();

    const cache = opts.force ? null : S.groupCache[gid];
    if (cache && cache.items.length) {
      // ── 恢复缓存的视图（含离开期间收到的消息）────────────
      S.items = cache.items;
      S.mids = cache.mids;
      S.hasMore = cache.hasMore;
      S.userAwayBottom = !cache.atBottom;
      renderAll(S.items);
      updateLoadTop();
      if (cache.atBottom) {
        scrollToBottom(false);
      } else {
        restoreScroll(cache);
        if (cache.pendingMids && cache.pendingMids.length) {
          const _ps = new Set(cache.pendingMids);
          pillAdd(cache.items.filter((m) => _ps.has(String(m.mid))));
        } else if (cache.pending > 0) {
          pillAdd(cache.items.slice(-cache.pending));
        }
      }
      // 上次没看完：直接定位到第一条未读，别停在最新、也别停在旧位置
      if (pillPending.size) {
        requestAnimationFrame(() => { if (pillPending.size) jumpToFirstUnread(); });
      } else {
        scheduleMarkRead();
      }
      return;
    }

    // ── 无缓存：加载最新一页 ──────────────────────────────
    bootPinStart();
    S.loading = true;
    showCtxLoading("正在加载消息…");
    try {
      S.items = []; S.mids = new Set(); S.hasMore = true;
      const d = await api(`/api/messages?gid=${gid}&limit=80`);
      await preloadImageDims(d.items);          // 先拿到图片宽高，渲染时就预留好空间
      S.items = d.items;
      d.items.forEach((m) => S.mids.add(String(m.mid)));
      S.hasMore = d.items.length >= 80;
      renderAll(d.items);
      updateLoadTop();
      scrollToBottom(false, true);                        // 置底（含估算漂移修正；明确加载最新 → 强制到底）
      requestAnimationFrame(() => scrollToBottom(false, true));
      bootPinArm(3000);
      pinBottomWindow(3000);
      // 打开群时优先定位到「第一条未读」，而不是直接跳到最新
      const readTs = Number((S.read || {})[gid]) || 0;
      let unreadMsg = null;
      if (readTs) {
        unreadMsg = d.items.find((m) => Number(m.ts) > readTs) || null;
        // 这一页全都比水位新 → 未读比一屏还多，就停在已加载的最旧一条，往上继续翻
        if (!unreadMsg && d.items.length >= 80) unreadMsg = d.items[0];
      }
      bootUnreadMid = unreadMsg ? String(unreadMsg.mid) : null;
      bootReveal();                                       // 贴底/定位后再显示，避免先画在中间再跳
      if (bootUnreadMid) S.userAwayBottom = true;          // 停在未读处，别自动跟到最新
      else scheduleMarkRead();
      saveViewState();                              // 建立/刷新该群缓存
    } catch (e) {
      listEl.innerHTML = `<div class="empty-state">加载失败：${esc(e.message)}</div>`;
      bootPinEnd();
    } finally { hideCtxLoading(); }
    S.loading = false;
    prefetchSenders(gid);        // 空闲时预热成员下拉，点开搜索即用
  }

  // ── 合并时间线（多个群共用一个时间轴）──────────────────
  async function selectMerge(opts = {}) {
    navLog("selectMerge", "merge", S.merge, "mode", S.mode, "reason", opts.reason || "user");
    if (!takeOverJumpNav((opts.reason || "user") === "user")) return;
    if (S.mergeGids.length < 2) { toast("至少需要配置两个群才能合并显示"); return; }
    if ((opts.reason || "user") === "user") clearJumpStack();   // 用户切换视图：作废返回链
    if (S.merge && S.mode === "live" && !opts.force) return;   // 已在该视图
    viewGen++;
    saveViewState();
    hidePill();
    bootPinEnd();

    S.merge = true;
    S.mode = "live";
    S.userAwayBottom = false;
    S.restoring = false;
    if (!S.current) S.current = S.mergeGids[0];
    localStorage.setItem("wcd.gid", "merge");
    hideBanner();
    updateChatHeader(); renderGroups(); updateLoadBottom();

    const cache = opts.force ? null : S.groupCache["merge"];
    if (cache && cache.items.length) {
      // ── 恢复缓存的合并视图 ──────────────────────────────
      S.items = cache.items;
      S.mids = cache.mids;
      S.hasMore = cache.hasMore;
      S.userAwayBottom = !cache.atBottom;
      renderAll(S.items);
      updateLoadTop();
      if (cache.atBottom) {
        scrollToBottom(false);
      } else {
        restoreScroll(cache);
        if (cache.pendingMids && cache.pendingMids.length) {
          const _ps = new Set(cache.pendingMids);
          pillAdd(cache.items.filter((m) => _ps.has(String(m.mid))));
        } else if (cache.pending > 0) {
          pillAdd(cache.items.slice(-cache.pending));
        }
      }
      // 上次没看完：直接定位到第一条未读，别停在最新、也别停在旧位置
      if (pillPending.size) {
        requestAnimationFrame(() => { if (pillPending.size) jumpToFirstUnread(); });
      } else {
        scheduleMarkRead();
      }
      return;
    }

    S.loading = true;
    showCtxLoading("正在加载合并时间线…");
    bootPinStart();
    try {
      S.items = []; S.mids = new Set(); S.hasMore = true;
      const d = await api(`/api/messages?gids=${S.mergeGids.join(",")}&limit=80`);
      await preloadImageDims(d.items);
      S.items = d.items;
      d.items.forEach((m) => S.mids.add(String(m.mid)));
      S.hasMore = d.items.length >= 80;
      renderAll(d.items);
      updateLoadTop();
      scrollToBottom(false, true);
      requestAnimationFrame(() => scrollToBottom(false, true));
      bootPinArm(3000);
      pinBottomWindow(3000);
      bootReveal();
      scheduleMarkRead();
      saveViewState();
    } catch (e) {
      listEl.innerHTML = `<div class="empty-state">加载失败：${esc(e.message)}</div>`;
      bootPinEnd();
    } finally { hideCtxLoading(); }
    S.loading = false;
  }

  // ── 实时 WebSocket ─────────────────────────────────────
  function setLive(stateInfo) {
    S.live = stateInfo || S.live;
    const badge = $("live-badge"), dot = $("live-dot"), txt = $("live-text");
    const st = S.live || {};
    badge.classList.remove("on", "warn");
    if (st.cookie_warn) {
      badge.classList.add("warn");
      txt.textContent = "Cookie 已过期，等待更新";
      badge.title = st.last_error || "";
    } else if (st.connected) {
      badge.classList.add("on");
      const who = st.own_name ? `（${st.own_name}）` : "";
      txt.textContent = "实时接收中" + who;
      badge.title = "已连接微博推送通道" + (st.connected_at ? "，连接于 " + fullTime(st.connected_at) : "");
    } else {
      txt.textContent = st.state === "connecting" ? "正在连接…" : "实时通道未连接";
      badge.title = st.last_error || "";
    }
  }
  $("live-badge").addEventListener("click", async () => {
    try { const d = await api("/api/status"); setLive(d.live); } catch (e) {}
    const st = S.live || {};
    toast(`状态：${st.state || "?"} · 已收实时消息 ${st.pushed || 0} 条${st.last_error ? " · " + st.last_error : ""}`, 4000);
  });

  function connectWS() {
    const proto = location.protocol === "https:" ? "wss" : "ws";
    let ws;
    try { ws = new WebSocket(`${proto}://${location.host}/ws`); } catch (e) { return retryWS(); }
    S.ws = ws;
    ws.onopen = () => {
      const reconnected = !!S.wsEverOpen;
      S.wsEverOpen = true;
      S.wsRetry = 2000;
      clearInterval(S.pingTimer);
      S.pingTimer = setInterval(() => { if (ws.readyState === 1) ws.send("ping"); }, 25000);
      // 断线重连（非首次）：补齐断开期间遗漏的消息
      if (reconnected) setTimeout(gapSync, 600);
    };
    ws.onmessage = (e) => {
      let ev; try { ev = JSON.parse(e.data); } catch (err) { return; }
      handleEvent(ev);
    };
    ws.onclose = () => { clearInterval(S.pingTimer); setLive({ ...(S.live || {}), connected: false, state: "reconnecting" }); retryWS(); };
    ws.onerror = () => { try { ws.close(); } catch (e) {} };
  }
  function retryWS() {
    clearTimeout(S.wsTimer);
    S.wsTimer = setTimeout(connectWS, S.wsRetry);
    S.wsRetry = Math.min(S.wsRetry * 1.6, 30000);
  }

  // 页面 ↔ 本地服务连接恢复后：拉取断线期间遗漏的消息（仅"实时流"模式）
  async function gapSync(opts = {}) {
    if (S.loading || !S.current || S.mode !== "live") return;
    const scope0 = scopeQS();          // 请求发起时的视图；切群后响应必须整批丢弃
    if (!S.items || !S.items.length) return;
    const last = S.items[S.items.length - 1];
    let afterTs = Number(last.ts || 0);
    let afterId = Number(last.id || 0);
    if (!afterTs) return;
    const PAGE = 300, MAX_PAGES = 20;  // 积压超过单次上限时继续补载（最多 6000 条）
    const items = [];
    const seen = new Set();
    try {
      for (let i = 0; i < MAX_PAGES; i++) {
        const d = await api(`/api/newer?${scope0}&after_ts=${afterTs}` +
                            (afterId ? `&after_id=${afterId}` : "") + `&limit=${PAGE}`);
        // 迟到的响应：期间切了群 / 离开实时视图 → 这批消息不属于当前视图，丢弃
        if (scopeQS() !== scope0 || S.mode !== "live") return;
        const raw = d.items || [];
        raw.forEach((m) => {
          const k = String(m.mid);
          if (S.mids.has(k) || seen.has(k)) return;
          seen.add(k); items.push(m);
        });
        if (raw.length < PAGE) break;                    // 没有更多积压了
        const t = raw[raw.length - 1];
        const nt = Number(t.ts || 0), ni = Number(t.id || 0);
        if (!nt || (nt === afterTs && ni === afterId)) break;   // 游标没推进 → 防死循环
        afterTs = nt; afterId = ni;
      }
    } catch (e) { return; }             // 静默失败，下次重连再试
    if (!items.length) return;
    // 采集期间实时通道可能已经把同一批里的消息推上屏（S.mids 变了）。
    // 合并前必须按**当前** S.mids 再过滤一次，否则同一条会进列表两次。
    const fresh = items.filter((m) => !S.mids.has(String(m.mid)));
    if (!fresh.length) return;
    fresh.forEach((m) => S.mids.add(String(m.mid)));
    S.items.push(...fresh);
    pinUntil = 0;   // 新消息一到就结束“初始贴底窗口”：此后视图只跟随用户，不自动上顶
    const stick = autoFollowOn() && (bootPin || (!S.userAwayBottom && nearBottom()));   // 只有确实在底部才跟读，滚到历史里不抢视线
    appendLive(fresh, stick);
    if (stick) { scrollToBottom(!bootPin); scheduleMarkRead(); }
    else pillAdd(fresh);
    // 更新相关群的头像列表预览信息
    fresh.forEach((m) => {
      const g = groupById(m.gid);
      if (g) { g.preview = previewText(m); g.last_ts = m.ts; }
    });
    renderGroups();
    if (!opts.silent) toast(`连接恢复，已补齐 ${fresh.length} 条消息`);
  }

  // 补抓/同步还可能把消息插进「已经显示的窗口内部」：页面先加载了第 1、3 条，
  // 同步把第 2 条补进库 —— 只查「第 3 条之后」永远看不到它。这里重新拉一遍当前
  // 窗口（最新 N 条），按 (ts,id) 归并补洞，并保持视口位置。
  let windowResyncing = false;
  async function resyncWindow() {
    // 单条窗口没有「区间」可补（更早的都是历史，滚动到位再加载）
    if (S.mode !== "live" || !S.current || S.items.length < 2 || windowResyncing) return 0;
    const scope0 = scopeQS();
    windowResyncing = true;
    try {
      // 范围按「窗口最早一条的位置」定，而不是「列表条数」：
      // 用条数去拉最新 N 条，一旦有人在窗口开头补进了消息，窗口整体上移，
      // 最早那几条就被挤出查询范围。
      // /api/messages 只有 before 游标，所以从「最新已加载」往回翻，
      // 一直翻到覆盖窗口最早一条为止；上限按窗口大小 + 余量保护请求数。
      const newest = S.items[S.items.length - 1];
      const oldest = S.items[0];
      const maxTs = Number(newest.ts || 0), maxId = Number(newest.id || 0);
      const minTs = Number(oldest.ts || 0), minId = Number(oldest.id || 0);
      if (!maxTs || !minTs) return 0;
      const MAX = Math.min(2000, Math.max(200, S.items.length + 120));
      const fetched = [];
      let beforeTs = maxTs, beforeId = maxId;
      while (fetched.length < MAX) {
        const lim = Math.min(300, MAX - fetched.length);
        const d = await api(`/api/messages?${scope0}&before_ts=${beforeTs}&before_id=${beforeId}&limit=${lim}`);
        if (scopeQS() !== scope0 || S.mode !== "live") return 0;
        const raw = d.items || [];
        if (!raw.length) break;
        fetched.push(...raw);
        const first = raw[0];
        const nt = Number(first.ts || 0), ni = Number(first.id || 0);
        if (!nt || (nt === beforeTs && ni === beforeId)) break;    // 游标没推进
        beforeTs = nt; beforeId = ni;
        if (nt < minTs || (nt === minTs && ni <= minId)) break;     // 已翻到窗口最早一条
        if (raw.length < lim) break;
      }
      const seenFresh = new Set();
      const fresh = fetched.filter((m) => {
        const ts = Number(m.ts || 0);
        if (ts < minTs || ts > maxTs) return false;    // 只看窗口区间，别把更早的历史灌进来
        const k = String(m.mid);
        if (S.mids.has(k) || seenFresh.has(k)) return false;
        seenFresh.add(k); return true;
      });
      if (!fresh.length) return 0;
      const atBottom = nearBottom();
      const box = sc.getBoundingClientRect();
      let anchor = null;
      for (const n of listEl.querySelectorAll(".msg[data-mid], .msg-system[data-mid]")) {
        const r = n.getBoundingClientRect();
        if (r.bottom > box.top + 1) { anchor = { mid: n.dataset.mid, top: r.top }; break; }
      }
      fresh.forEach((m) => S.mids.add(String(m.mid)));
      S.items = S.items.concat(fresh)
        .sort((a, b) => ((a.ts || 0) - (b.ts || 0)) || ((a.id || 0) - (b.id || 0)));
      if (S.merge) renderMergeCols(S.items); else renderAll(S.items);
      if (atBottom) {
        scrollToBottom(false, true);
      } else if (anchor) {
        const sel = `.msg[data-mid="${CSS.escape(anchor.mid)}"], ` +
                    `.msg-system[data-mid="${CSS.escape(anchor.mid)}"]`;
        const node = listEl.querySelector(sel);
        if (node) sc.scrollTop += node.getBoundingClientRect().top - anchor.top;
      }
      return fresh.length;
    } catch (e) { return 0; }
    finally { windowResyncing = false; }
  }

  // 补抓（启动/重连/手动同步）只写库，不经过实时推送 → 主动把当前视图补上。
  // 空列表时整页重载（首次安装的典型场景）；已有列表只追加更新的消息，不动滚动位置。
  let syncReloadTimer = null;
  function refreshAfterSync(gid, n) {
    if (S.mode !== "live" || !n) return;
    const inView = S.merge ? S.mergeGids.includes(Number(gid))
                           : Number(gid) === Number(S.current);
    if (!inView) return;
    if (syncReloadTimer) clearTimeout(syncReloadTimer);
    const run = (tries) => {
      syncReloadTimer = null;
      // 首屏加载还在进行时 selectGroup/gapSync 都会直接返回，等它结束再补
      if (S.loading && tries < 8) {
        syncReloadTimer = setTimeout(() => run(tries + 1), 300);
        return;
      }
      if (!S.items.length) {
        if (S.merge) selectMerge({ force: true, reason: "auto" });
        else selectGroup(S.current, { force: true, reason: "auto" });
      } else {
        // gapSync 只追加「末尾之后」的消息；补抓也可能把消息插进窗口内部，
        // 所以再对一次当前窗口（见 resyncWindow）
        gapSync({ silent: true }).then(() => resyncWindow());
      }
    };
    syncReloadTimer = setTimeout(() => run(0), 120);
  }

  // 已读水位推进后按「这次真正读过几条」递减徽标：不能直接清零 ——
  // 只读了 2 条里的第 1 条时，剩下的 1 条仍然是未读（实测徽标会被误清零）。
  function applyUnreadRead(gid, readCount) {
    const g = groupById(gid);
    if (!g) return;
    g.unread = Math.max(0, Number(g.unread || 0) - Math.max(0, Number(readCount || 0)));
    renderGroups();
  }

  // 自动同步提示文案（partial 不能看起来像「补齐了」；抽成纯函数便于回归测试）
  function syncToastText(ev) {
    if (!ev || !ev.new) return "";
    return ev.status === "partial"
      ? `已自动补齐 ${ev.new} 条，更早的还没补完（点 ⟳ 继续）`
      : `已自动补齐 ${ev.new} 条消息`;
  }
  function handleEvent(ev) {
    if (ev.type === "hello") { setLive(ev.status); return; }
    if (ev.type === "status") { setLive(ev.status);
      if (ev.status && ev.status.just_connected) toast("实时通道已连接");
      return; }
    if (ev.type === "read") {
      if (ev.gid !== S.current) setBadge(ev.gid, 0);
      return;
    }
    if (ev.type === "sync") {
      const tip = ev.auto ? syncToastText(ev) : "";
      if (tip) toast(tip, ev.status === "partial" ? 5200 : 3000);
      // 补抓/启动回补可能把更早的历史写进库：引用反查结果（尤其"未找到"）作废，
      // 并重新解析当前视口里的引用（清缓存同时会作废在途请求，见 clearQuoteCache）。
      if (ev.new) { clearQuoteCache(); setTimeout(scheduleQuoteResolve, 400); }
      refreshAfterSync(ev.gid, ev.new);
      return;
    }
    if (ev.type === "attitude") {
      const mid = String(ev.mid || "");
      if (mid) {
        S.attOv.set(mid, ev.attitudes || []);
        updateAttitudeDom(mid);
      }
      return;
    }
    if (ev.type === "messages") {
      const gid = Number(ev.gid);
      // 撤回通知到达：把已在视口中的被撤消息立刻标记（无需重新加载）
      // 同时写回 S.items 与各群缓存，否则切群/重渲染后标签丢失（只剩通知胶囊）
      (ev.items || []).forEach((m) => {
        if (m && m.kind === "recall" && Array.isArray(m.recall_mids)) {
          m.recall_mids.forEach((mid) => {
            // 撤回人用后端给的 recall_by：缺 recall_text 的推送不署名
            //（from_uid 可能是收件人自己），此时只写「已被撤回」。
            const who = m.recall_by || "";
            markRecalledNode(String(mid), who);
            markRecalledData(String(mid), who);
          });
        }
      });
      const items = (ev.items || []).filter((m) => !S.mids.has(String(m.mid)));
      if (!items.length) return;
      const g = groupById(gid);
      if (g && items.length) {
        g.preview = previewText(items[items.length - 1]);
        g.last_ts = items[items.length - 1].ts;
      }
      const inView = S.merge ? S.mergeGids.includes(gid) : (gid === Number(S.current));
      if (inView && S.mode === "live") {
        items.forEach((m) => S.mids.add(String(m.mid)));
        S.items.push(...items);
        pinUntil = 0;   // 新消息一到就结束“初始贴底窗口”：此后视图只跟随用户，不自动上顶
        const stick = autoFollowOn() && (bootPin || (!S.userAwayBottom && nearBottom()));   // 不在底部就不滚动，避免正在阅读时被拉走
        appendLive(items, stick);
        if (stick) { scrollToBottom(!bootPin); scheduleMarkRead(); }
        else pillAdd(items);
        if (document.hidden && S.notif) notifyNew(items, gid);
      } else {
        // 非当前群：消息并入该群缓存（切回时直接可见）+ 更新徽标
        const cache = S.groupCache[gid];
        if (cache) {
          const fresh = items.filter((m) => !cache.mids.has(String(m.mid)));
          if (fresh.length) {
            fresh.forEach((m) => cache.mids.add(String(m.mid)));
            cache.items.push(...fresh);
            cache.pending = (cache.pending || 0) + fresh.length;
          }
        }
        // 合并视图缓存同步：合并模式下处于上下文等非实时视图时，保证切回合并时间线不缺消息
        if (S.merge && S.mergeGids.includes(gid)) {
          const mc = S.groupCache["merge"];
          if (mc) {
            const mf = items.filter((m) => !mc.mids.has(String(m.mid)));
            if (mf.length) {
              mf.forEach((m) => mc.mids.add(String(m.mid)));
              mc.items.push(...mf);
              mc.pending = (mc.pending || 0) + mf.length;
            }
          }
        }
        if (g) setBadge(gid, (g.unread || 0) + items.length);
        if (document.hidden && S.notif) notifyNew(items, gid);
        renderGroups();
      }
    }
  }

  function notifyNew(items, gid) {
    if (!S.notif || typeof Notification === "undefined" || Notification.permission !== "granted") return;
    const g = groupById(gid);
    const m = items[items.length - 1];
    try {
      const n = new Notification(`${g ? g.name : "微博群聊"} · ${m.sender_name}`, {
        body: previewText(m).slice(0, 120),
        tag: `${gid}:${m.mid}`,
        silent: false,
      });
      n.onclick = () => { window.focus(); selectGroup(gid); };
    } catch (e) {}
  }

  // ── 上下文 / 日期跳转 ──────────────────────────────────
  function showBanner(text) {
    $("context-text").textContent = text;
    $("context-banner").classList.remove("hidden");
  }
  function hideBanner() { $("context-banner").classList.add("hidden"); }
  $("context-exit").addEventListener("click", () => {
    if (S.merge) selectMerge({ force: true });
    else selectGroup(S.current, { force: true });
  });

  let stabRAF = null, stabWheelAbort = null;
  function scrollToMsg(el, opts = {}) {
    // jump-stabilize 是历史类名（早期用来临时关闭 content-visibility，现已移除该 CSS）；
    // 保留它是为了给 scrollToMsg 一个可识别的“跳转中”状态。真正保证落点稳定的是下面
    // 1.4s 的锚定循环：每帧把目标钉在固定视口位置，抵消上方图片/折叠引起的后期高度漂移。
    // opts.top=true：目标贴到视口顶部（吸顶区下面），用于“跳到第一条未读”；默认居中。
    listEl.classList.add("jump-stabilize");
    if (stabRAF) cancelAnimationFrame(stabRAF);
    if (stabWheelAbort) stabWheelAbort();
    try { el.scrollIntoView({ block: "center" }); } catch (e) {}
    const topAlign = !!opts.top;
    const gen = viewGen;          // 跳转期间的视图代次：返回/切群后立刻停止锚定，别把视口拽回去
    // 双栏顶部有吸顶区（8px padding + 群名条 32px + 每栏日期条），目标不能停在它们下面被盖住；
    // 高度实测而不是写死常量：字号/换行变了也能自己贴合。
    const topInset = () => {
      if (!S.merge) return 12;
      const hh = listEl.querySelector(".mg-head");
      const dd = listEl.querySelector(".mg-dsep");
      const pad = parseFloat(getComputedStyle(sc).paddingTop) || 0;
      return pad + (hh ? hh.offsetHeight : 32) + (dd ? dd.offsetHeight : 26) + 8;
    };
    const center = () => {
      // 用视口矩形计算（双栏等布局下 offsetTop 不可靠）
      const r = el.getBoundingClientRect(), sr = sc.getBoundingClientRect();
      const off = topAlign ? topInset() : Math.max(80, (sc.clientHeight - r.height) / 2);
      const top = sc.scrollTop + (r.top - sr.top) - off;
      sc.scrollTop = Math.max(0, Math.min(top, sc.scrollHeight - sc.clientHeight));
    };
    requestAnimationFrame(() => {
      center();
      const scTop = () => sc.getBoundingClientRect().top;
      let anchor = el.getBoundingClientRect().top - scTop();
      const t0 = performance.now();
      let aborted = false;
      const abort = () => { aborted = true; };
      sc.addEventListener("wheel", abort, { passive: true, once: true });
      sc.addEventListener("touchstart", abort, { passive: true, once: true });
      sc.addEventListener("keydown", abort, { once: true });
      stabWheelAbort = () => { aborted = true; };
      const tick = () => {
        if (aborted || gen !== viewGen) { listEl.classList.remove("jump-stabilize"); stabWheelAbort = null; return; }
        const cur = el.getBoundingClientRect().top - scTop();
        if (Math.abs(cur - anchor) > 1) sc.scrollTop += (cur - anchor);
        if (performance.now() - t0 < 1400) {
          stabRAF = requestAnimationFrame(tick);
        } else {
          listEl.classList.remove("jump-stabilize");
          stabWheelAbort = null;
        }
      };
      stabRAF = requestAnimationFrame(tick);
    });
  }

  // 加载提示胶囊：延迟 150ms 显示（快请求不闪），保留旧内容避免白屏
  let ctxLoadTimer = null;
  function showCtxLoading(text) {
    clearTimeout(ctxLoadTimer);
    ctxLoadTimer = setTimeout(() => {
      const el2 = $("ctx-loading");
      if (!el2) return;
      if (text) el2.textContent = text;
      el2.classList.remove("hidden");
    }, 150);
  }
  function hideCtxLoading() {
    clearTimeout(ctxLoadTimer);
    const el2 = $("ctx-loading");
    if (el2) el2.classList.add("hidden");
  }

  async function contextJump(gid, mid, opts = {}) {
    const reason = opts.reason || "user";
    if (!takeOverJumpNav(reason === "user")) return false;
    if (reason === "user") clearJumpStack();     // 用户主动跳转：作废旧返回链
    const gen = ++viewGen;
    const merge0 = !!S.merge;                    // 请求期间的视图范围以发起时为准
    saveViewState();
    bootPinEnd();
    S.loading = true;
    showCtxLoading("正在加载上下文…");
    try {
      const scope = merge0 ? `gids=${S.mergeGids.join(",")}` : `gid=${gid}`;
      const d = await api(`/api/around?${scope}&mid=${encodeURIComponent(mid)}&before=40&after=40`);
      if (gen !== viewGen) return false;                       // 期间用户切走了：整批丢弃
      if (!d.items.length) { toast("未找到该消息"); return false; }   // 失败不改视图状态
      S.current = Number(gid);
      S.mode = "context";
      S.merge = merge0;
      updateChatHeader();
      await preloadImageDims(d.items);     // 上下文窗口里也可能有图片
      if (gen !== viewGen) return false;
      d.items.forEach((m) => { if (String(m.mid) === String(mid)) m._target = true; });
      S.items = d.items; S.mids = new Set(d.items.map((m) => String(m.mid)));
      S.hasMore = true;
      S.hasMoreDown = true;
      renderAll(d.items);
      updateLoadTop();
      updateLoadBottom();
      const target = listEl.querySelector(".msg.target, .msg-system.target");
      if (target && target.classList.contains("compact-hidden")) {
        // 目标在折叠组里：自动展开该组，保证能滚动定位
        let probe = target;
        while (probe.previousElementSibling
               && probe.previousElementSibling.classList
               && probe.previousElementSibling.classList.contains("msg")
               && probe.previousElementSibling.dataset.compact === "greet") {
          probe = probe.previousElementSibling;
        }
        S.compactOpen.add(String(probe.dataset.mid));
        applyCompaction();
      }
      if (target && target.classList.contains("notice-hidden")) {
        S.noticeReveal.add(String(target.dataset.mid));
        applyCompaction();
      }
      if (target) scrollToMsg(target);
      showBanner("正在查看历史上下文");
      return true;
    } catch (e) { toast("跳转失败：" + e.message); return false; }
    finally {
      hideCtxLoading();
      if (gen === viewGen) S.loading = false;   // 被用户导航抢占时不要动新的加载标志
    }
  }

  // ── 引用原文定位 / 跳转 / 返回 ────────────────────────────
  //
  // 返回栈里的"帧"是来源视图的轻量快照（消息对象复用、数组复制一份），
  // 这样后续追加/重渲染不会改到原窗口。返回时按快照恢复，不借用切群逻辑——
  // 否则会被"打开群定位到第一条未读"的规则带离原位。

  const Q_RES_CACHE = new Map();     // qid -> {v: origin|null, at: 时间戳}
  const Q_RES_PROMISES = new Map();  // qid -> Promise
  const Q_NEG_TTL = 10 * 60 * 1000;  // "未找到"10 分钟后重试（覆盖外部回补）
  let qResTimer = null;
  let qResEpoch = 0;                 // 清缓存代次：迟到的解析结果不得写回新缓存

  // 用户主动导航 vs 在途引用跳转：导航优先。返回 true = 可以继续这次导航。
  function takeOverJumpNav(isUser) {
    if (!S.loading) return true;
    if (!isUser || !jumpPending) return false;
    jumpEpoch++; viewGen++;
    S.loading = false;       // 交接：在途跳转会在 gen 校验处丢弃结果，不再碰这个标志
    jumpPending = false;
    return true;
  }

  const JUMP_MAX = 8;                // 返回栈上限（帧）
  let jumpBusy = false;              // 解析/跳转进行中（双击去重）
  let jumpPending = false;           // 引用跳转整体进行中（用户导航可以优先中断它）
  let jumpEpoch = 0;                 // 用户主动导航时 +1：作废在途的跳转

  function qItemFromBtn(btn) {
    return {
      qid: btn.dataset.qid || "",
      text: btn.dataset.qtext || "",          // 已经按码点截到 300，别再 slice（UTF-16 会拆 emoji）
      ts: Number(btn.dataset.qts || 0),
      gid: Number(btn.dataset.qgid || 0),
      exclude_mid: btn.dataset.qsrc || "",
      qlen: Number(btn.dataset.qlen || 0),
      ell: btn.dataset.qell === "1" ? 1 : 0,
      full: btn.dataset.qfull || "",
    };
  }

  function qCacheGet(qid) {
    const e = Q_RES_CACHE.get(qid);
    if (!e) return undefined;
    if (!e.v && Date.now() - e.at > Q_NEG_TTL) { Q_RES_CACHE.delete(qid); return undefined; }
    return e.v;
  }
  function qCacheSet(qid, v) { Q_RES_CACHE.set(qid, { v: v, at: Date.now() }); }

  function clearQuoteCache() {
    // 数据版本变了（同步/补抓）：结果与在途请求一起作废，防止迟到结果写回旧缓存。
    Q_RES_CACHE.clear();
    Q_RES_PROMISES.clear();
    qResEpoch++;
  }

  function resolveQuoteBatch(items) {
    if (!items.length) return Promise.resolve({});
    return fetch("/api/quote_resolve", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ gid: items[0].gid, items }),
    }).then((r) => r.json()).then((d) => d.results || {}).catch(() => null);
    // null = 请求失败（区别于服务端返回的空结果），失败时不写缓存
  }

  function resolveQuoteOne(btn) {
    const it = qItemFromBtn(btn);
    if (!it.qid || !it.text.trim()) return Promise.resolve(null);
    const cached = qCacheGet(it.qid);
    if (cached !== undefined) return Promise.resolve(cached);
    if (Q_RES_PROMISES.has(it.qid)) return Q_RES_PROMISES.get(it.qid);
    const ep = qResEpoch;
    const p = resolveQuoteBatch([it]).then((res) => {
      Q_RES_PROMISES.delete(it.qid);
      if (res === null) return null;
      const o = res[it.qid] || null;
      if (o && o.error) return null;          // 数据库异常 ≠ 未找到：不缓存，稍后重试
      if (ep === qResEpoch) { qCacheSet(it.qid, o); applyQuoteOrigin(it.qid, o); }
      return o;
    });
    Q_RES_PROMISES.set(it.qid, p);
    return p;
  }

  // 渲染后批量（分块）解析引用层级：补作者 + 标记跳转可达性。
  // 扫描 document 而不是 listEl —— 撤回存档气泡挂在 body 上，里面的引用也要解析。
  function scheduleQuoteResolve() {
    if (qResTimer) clearTimeout(qResTimer);
    qResTimer = setTimeout(() => {
      qResTimer = null;
      const seen = new Set(); const cand = [];
      document.querySelectorAll(".q-jump").forEach((b) => {
        const pop = b.closest(".recall-pop");
        if (pop && pop.hidden) return;                        // 气泡关着：不必解析
        const it = qItemFromBtn(b);
        if (!it.qid || seen.has(it.qid)) return;
        seen.add(it.qid);
        if (Q_RES_PROMISES.has(it.qid)) return;               // 解析进行中 → 等待即可
        if (Q_RES_CACHE.has(it.qid)) {                        // 已有结果 → 重新套用到当前 DOM
          applyQuoteOrigin(it.qid, Q_RES_CACHE.get(it.qid).v);
          return;
        }
        cand.push(it);
      });
      if (!cand.length) return;
      // 视口中心附近的引用优先解析（用户先看到的先出结果）
      const cy = window.innerHeight / 2;
      cand.forEach((it) => {
        const blk = document.querySelector(`.quote-block[data-qid="${CSS.escape(it.qid)}"]`);
        const r = blk ? blk.getBoundingClientRect() : null;
        it._pri = r ? Math.abs((r.top + r.bottom) / 2 - cy) : 1e9;
      });
      cand.sort((a, b) => a._pri - b._pri);
      for (let i = 0; i < cand.length; i += 8) {
        const chunk = cand.slice(i, i + 8);
        const ep = qResEpoch;
        const p = resolveQuoteBatch(chunk);
        chunk.forEach((it) => {
          Q_RES_PROMISES.set(it.qid, p.then((res) => {
            Q_RES_PROMISES.delete(it.qid);
            if (res === null) return null;
            const o = res[it.qid] || null;
            if (o && o.error) return null;                    // 数据库异常：不缓存
            if (ep !== qResEpoch) return o;                   // 期间清过缓存：丢弃
            qCacheSet(it.qid, o);
            applyQuoteOrigin(it.qid, o);
            return o;
          }));
        });
      }
    }, 300);
  }

  function applyQuoteOrigin(qid, origin) {
    // 同一条消息可能同时出现在消息列表和撤回存档气泡里 → 两处都要套用
    let grew = false;
    document.querySelectorAll(`.quote-block[data-qid="${CSS.escape(qid)}"]`).forEach((block) => {
      const body = block.querySelector(":scope > .q-body");
      const btn = body ? body.querySelector(":scope > .q-jump") : null;
      if (btn) {
        btn.classList.toggle("q-jump-none", !origin);
        const peek = String(btn.dataset.qtext || "").replace(/\s+/g, " ").trim().slice(0, 16);
        if (!origin) btn.title = `未找到这一层的原消息：${peek}…`;
        else {
          const who = origin.sender_name ? origin.sender_name + " " : "";
          btn.title = `跳转到 ${who}的原消息：${peek}${(btn.dataset.qtext || "").length > 16 ? "…" : ""}`;
        }
      }
      if (!origin) return;
      block.classList.add("q-resolved");
      if (body && !body.querySelector(":scope > .q-author")) {
        const a = el("span", "q-author q-inferred");
        a.textContent = (origin.sender_name || "未知") + "：";
        a.title = "根据历史消息定位到的原消息作者";
        const t = body.querySelector(":scope > .q-text");
        body.insertBefore(a, t || body.firstChild);
        if (listEl.contains(block)) grew = true;
      }
    });
    // 作者行是异步补的：补上后消息可能多折一行，双栏账本已经按旧高度排好。
    // 不能只靠 ResizeObserver（页面在后台时它不回调，偏移会一直留着），这里显式重排。
    if (grew && S.merge && listEl.classList.contains("merged-cols")) scheduleMgSettle(160);
  }

  function applyCachedQuoteOrigins() {
    document.querySelectorAll(".q-jump").forEach((b) => {
      const qid = b.dataset.qid;
      if (!qid) return;
      const e = Q_RES_CACHE.get(qid);
      if (e) applyQuoteOrigin(qid, e.v);
    });
  }

  function flashNode(node) {
    if (!node) return;
    node.classList.add("flash");
    setTimeout(() => { if (node.isConnected) node.classList.remove("flash"); }, 1900);
  }

  // 来源视图快照：消息对象复用（不再变），数组复制一份（后续追加不影响原窗口）
  function captureView() {
    const scrollTop = sc.scrollTop;
    let anchorMid = null, anchorDelta = 0;
    for (const n of listEl.querySelectorAll(".msg")) {
      if (n.offsetTop + n.offsetHeight > scrollTop + 4) {
        anchorMid = n.dataset.mid;
        anchorDelta = n.offsetTop - scrollTop;
        break;
      }
    }
    return {
      items: S.items.slice(), mids: new Set(S.mids),
      hasMore: S.hasMore, hasMoreDown: S.hasMoreDown,
      scrollTop, anchorMid, anchorDelta, atBottom: nearBottom(),
      pending: pillCount, pendingMids: Array.from(pillPending),
    };
  }

  function captureSource(btn) {
    const v = captureView();
    const it = btn ? qItemFromBtn(btn) : { qid: "", exclude_mid: "" };
    const inPop = !!(btn && btn.closest && btn.closest(".recall-pop"));
    return Object.assign(v, {
      gid: Number(S.current) || 0, merge: !!S.merge, mode: S.mode,
      gen: viewGen, epoch: jumpEpoch,
      mid: String(it.exclude_mid || ""), qid: it.qid,
      // 从撤回存档气泡里点出去的：返回时要把气泡按原状态打开
      recall: (inPop && RCL.btn)
        ? { mids: String(RCL.btn.dataset.mids || ""), scrollTop: RCL.body ? RCL.body.scrollTop : 0 }
        : null,
    });
  }

  const JUMP_LOG = [];               // DEBUG: 返回栈操作轨迹（排查"返回没生效"）
  function jumpLog() {
    try {
      JUMP_LOG.push([Date.now() % 100000, ...arguments].join(" "));
      if (JUMP_LOG.length > 200) JUMP_LOG.shift();
    } catch (e) {}
  }

  function pushJumpFrame(src) {
    jumpLog("push", String(src && src.mid), "depth", S.jumpStack.length + 1);
    S.jumpStack.push(src);
    if (S.jumpStack.length > JUMP_MAX) S.jumpStack.splice(0, S.jumpStack.length - JUMP_MAX);
    updateJumpBack();
  }

  // 用户主动导航：作废返回链 + 在途跳转（jumpEpoch）
  function clearJumpStack() {
    jumpEpoch++;
    if (!S.jumpStack.length) { updateJumpBack(); return; }
    S.jumpStack.length = 0;
    updateJumpBack();
  }

  function updateJumpBack() {
    const el2 = $("jump-back");
    if (!el2) return;
    if (!S.jumpStack.length) { el2.classList.add("hidden"); return; }
    el2.classList.remove("hidden");
    const n = $("jump-back-n");
    if (n) n.textContent = S.jumpStack.length > 1 ? String(S.jumpStack.length) : "";
  }

  function focusQuoteBtn(qid) {
    if (!qid) return;
    setTimeout(() => {
      const b = document.querySelector(`.q-jump[data-qid="${CSS.escape(qid)}"]`);
      if (b) { try { b.focus({ preventScroll: true }); } catch (e) {} }
    }, 60);
  }

  async function reopenRecall(rec) {
    if (!rec || !rec.mids) return;
    const btn = document.querySelector(`.recall-btn[data-mids="${CSS.escape(rec.mids)}"]`);
    if (!btn) return;
    await openRecallPop(btn);
    if (RCL.body && rec.scrollTop) RCL.body.scrollTop = rec.scrollTop;
  }

  // 按快照恢复来源视图。成功返回 true。
  function restoreJumpFrame(j) {
    jumpLog("restore", String(j && j.mid), "items", j && j.items && j.items.length);
    if (!j || !j.items || !j.items.length) return false;
    viewGen++;
    bootPinEnd();
    hidePill();
    const key = j.merge ? "merge" : j.gid;
    const items = j.items.slice();
    const mids = new Set(j.mids);
    const fresh = [];
    if (j.mode === "live") {
      const mergeIn = (arr) => {
        if (!Array.isArray(arr)) return;
        arr.forEach((m) => {
          const mid = String(m.mid);
          if (!mid || mids.has(mid)) return;
          mids.add(mid); items.push(m); fresh.push(m);
        });
      };
      // ① 离开期间（在上下文里）到达的消息进了群缓存
      mergeIn(S.groupCache[key] && S.groupCache[key].items);
      // ② "就地跳转"期间视图一直是 live，新消息只进了当前 S.items（缓存没更新）。
      //    只并同一范围/同一群的，别把别的群/别的窗口塞进来。
      const sameScope = S.mode === "live" && !!S.merge === !!j.merge &&
                        (S.merge || Number(S.current) === Number(j.gid));
      if (sameScope) mergeIn(S.items);
    }
    S.merge = !!j.merge;
    if (!S.merge && j.gid) S.current = Number(j.gid);
    S.mode = j.mode === "context" ? "context" : "live";
    S.items = items;
    S.mids = mids;
    S.hasMore = j.hasMore !== false;
    S.hasMoreDown = j.hasMoreDown !== false;
    S.userAwayBottom = !j.atBottom;
    S.restoring = false;
    updateChatHeader();
    renderGroups();
    if (S.mode === "live") hideBanner(); else showBanner("正在查看历史上下文");
    renderAll(items);
    applyCachedQuoteOrigins();   // 作者行先补齐：否则 300ms 后插进来会把恢复好的视口顶走
    updateLoadTop();
    updateLoadBottom();
    restoreScroll({ scrollTop: j.scrollTop, anchorMid: j.anchorMid, anchorDelta: j.anchorDelta });
    if (S.mode === "live") {
      // 浮标按"原来的待看 mid 集合"恢复（不能只按条数从末尾截，会漏掉更早的待看消息）
      const ps = new Set(j.pendingMids || []);
      if (ps.size) pillAdd(items.filter((m) => ps.has(String(m.mid))));
      else if (j.pending > 0 && items.length) pillAdd(items.slice(-j.pending));
      if (fresh.length) pillAdd(fresh);
      // 是否推进已读要看"恢复后是否真的在底部"，不能用跳转前的 atBottom：
      // 期间来的新消息会把列表撑高，视口其实停在它们上方。
      if (j.atBottom) setTimeout(() => { if (nearBottom()) scheduleMarkRead(); }, 80);
    }
    // 回到引处：闪一下来源消息，并尽量把焦点还给它的 ↩
    const srcNode = j.mid ? listEl.querySelector(`[data-mid="${CSS.escape(String(j.mid))}"]`) : null;
    flashNode(srcNode);
    focusQuoteBtn(j.qid);
    if (j.recall) setTimeout(() => { reopenRecall(j.recall); }, 80);
    return true;
  }

  async function jumpToQuote(btn) {
    if (S.loading || jumpBusy || jumpPending) return;
    jumpPending = true;
    try { await jumpToQuoteInner(btn); }
    finally { jumpPending = false; }
  }

  async function jumpToQuoteInner(btn) {
    const it = qItemFromBtn(btn);
    if (!it.text.trim()) { toast("引用内容为空，无法定位"); return; }
    // 来源信息必须在 await 之前固化：解析期间用户可能已经切群/清栈
    const src = captureSource(btn);
    let origin, ep0 = qResEpoch;
    for (let attempt = 0; attempt < 2; attempt++) {
      ep0 = qResEpoch;
      origin = qCacheGet(it.qid);
      if (origin === undefined) {
        jumpBusy = true;
        btn.classList.add("q-jump-loading");
        try { origin = await resolveQuoteOne(btn); }
        finally { jumpBusy = false; btn.classList.remove("q-jump-loading"); }
      }
      if (ep0 === qResEpoch) break;      // 期间没清缓存 → 结果可用
      origin = undefined;                // 清过（同步/补抓）：旧结果不可信，重新解析一次
    }
    if (ep0 !== qResEpoch) return;       // 仍未稳定：本次放弃，用户再点会重新解析
    if (src.gen !== viewGen || src.epoch !== jumpEpoch) return;   // 期间用户导航 → 作废
    if (!origin) { toast("未找到被引用的原消息（可能已撤回或不在本群）"); return; }

    // 原消息已经在本窗口：就地跳，保持当前实时/上下文模式，但照样压返回记录
    let node = listEl.querySelector(`[data-mid="${CSS.escape(String(origin.mid))}"]`);
    if (node && !node.getClientRects().length) {
      node = pillReveal(String(origin.mid)) || node;   // 折叠/防诈隐藏 → 先展开再定位
    }
    if (node) {
      // 用户主动就地跳到历史消息（没有切 viewGen）：作废在途发送/上传完成后的
      // 自动贴底和「返回实时」，否则刚跳过去的阅读位置会被拉走。只动 readGen，
      // 不碰 viewGen/jumpEpoch，在途加载与引用返回栈不受影响。
      readGen++;
      const r = node.getBoundingClientRect(), sr = sc.getBoundingClientRect();
      const dy = (r.top + r.bottom) / 2 - (sr.top + sr.bottom) / 2;
      const visible = r.top >= sr.top + 8 && r.bottom <= sr.bottom - 8;
      if (!visible || Math.abs(dy) > 80 || src.recall) {
        pushJumpFrame(src);
        scrollToMsg(node);
      }
      flashNode(node);
      if (src.recall) closeRecallPop();
      scheduleQuoteResolve();
      return;
    }

    const ok = await contextJump(origin.gid || it.gid, origin.mid, { reason: "jump" });
    if (!ok) return;                    // 失败不压栈：视图保持原样
    if (src.recall) closeRecallPop();
    pushJumpFrame(src);                 // 成功加载并定位之后才提交返回记录
    updateJumpBack();
  }

  async function jumpBack() {
    jumpLog("back-enter", "depth", S.jumpStack.length, "loading", S.loading, "busy", jumpBusy, "pending", jumpPending);
    if (S.loading || jumpBusy) return;
    const j = S.jumpStack[S.jumpStack.length - 1];   // peek：失败时保留记录可重试
    if (!j) return;
    jumpBusy = true;
    try {
      let ok = restoreJumpFrame(j);
      if (!ok) {
        // 快照异常（极老帧/空快照）→ 退回加载路径；失败则不 pop
        ok = await contextJump(j.gid, j.mid, { reason: "jump" });
      }
      if (!ok) { jumpLog("back-fail"); toast("返回失败，可再点一次重试"); return; }
      S.jumpStack.pop();
      jumpLog("back-pop", "depth", S.jumpStack.length);
      updateJumpBack();
    } finally { jumpBusy = false; }
  }

  // 引用跳转按钮统一在 document 上委托：消息列表和撤回存档气泡共用一套逻辑，
  // 一次点击只触发一次导航（jumpBusy 兜住双击/连点）。
  document.addEventListener("click", (e) => {
    const jb = e.target.closest && e.target.closest(".q-jump");
    if (!jb) return;
    e.preventDefault(); e.stopPropagation();
    jumpToQuote(jb);
  });

  $("jump-back").addEventListener("click", () => { jumpBack(); });

  // 调试钩子（排查引用解析状态）
  window.__wcd = window.__wcd || {};
  window.__wcd.qres = Q_RES_CACHE;
  window.__wcd.qprm = Q_RES_PROMISES;
  window.__wcd.clearQuotes = clearQuoteCache;
  window.__wcd.jumpStack = () => S.jumpStack;
  window.__wcd.jumpBack = jumpBack;
  window.__wcd.jumpQuote = (qid) => {
    const b = document.querySelector(`.q-jump[data-qid="${CSS.escape(qid)}"]`);
    if (b) jumpToQuote(b);
    return !!b;
  };
  window.__wcd.jumpLog = JUMP_LOG;
  window.__wcd.navLog = NAV_LOG;
  window.__wcd.jumpState = () => ({ depth: S.jumpStack.length, busy: jumpBusy, epoch: jumpEpoch,
    top: S.jumpStack.length ? { gid: S.jumpStack[S.jumpStack.length - 1].gid,
      mid: S.jumpStack[S.jumpStack.length - 1].mid,
      mode: S.jumpStack[S.jumpStack.length - 1].mode,
      merge: S.jumpStack[S.jumpStack.length - 1].merge,
      items: S.jumpStack[S.jumpStack.length - 1].items.length,
      recall: !!S.jumpStack[S.jumpStack.length - 1].recall } : null });
  window.__wcd.schedule = scheduleQuoteResolve;
  window.__wcd.gapSync = gapSync;
  window.__wcd.merge = () => selectMerge();
  window.__wcd.select = (g) => selectGroup(g, { force: true });
  window.__wcd.goto = (g) => selectGroup(g);              // DEBUG: 走缓存恢复路径切群（不强制重载）
  window.__wcd.state = () => S;
  window.__wcd.event = handleEvent;                          // DEBUG: 模拟 WS 事件（测试用）
  window.__wcd.ctx = (gid, mid) => contextJump(gid, mid);   // DEBUG: 跳到某条消息的上下文
  window.__wcd.lbgal = () => lbGal;                          // DEBUG: 灯箱图集状态
  window.__wcd.pillAdd = pillAdd;                            // DEBUG: 新消息浮标（模拟收到新消息）
  window.__wcd.follow = () => S.follow;                      // DEBUG: 自动跟读开关状态
  window.__wcd.bootPin = () => bootPin;                       // DEBUG: 首屏贴底标志
  window.__wcd.scrollLog = SCROLL_LOG;                        // DEBUG: scrollToBottom 调用记录
  window.__wcd.setFollow = (v) => { if (!!v !== !!S.follow) $("btn-follow").click(); return S.follow; };
  window.__wcd.pillRefresh = pillRefresh;                    // DEBUG: 浮标按阅读进度重算
  window.__wcd.pillDbg = () => ({ pending: pillPending.size, cached: pillNodes.size, passes: pillPassN });  // DEBUG: 胶囊节点缓存状态
  window.__wcd.pillPending = pillPending;                    // DEBUG: 待读新消息集合
  window.__wcd.pillJumpFirst = jumpToFirstUnread;            // DEBUG: 跳到第一条未读
  window.__wcd.pillOldest = pillOldest;                      // DEBUG: 当前最早的一条未读
  window.__wcd.emojiRefresh = refreshEmojiDom;               // DEBUG: 表情映射回填
  window.__wcd.emojiLoad = loadEmotions;                     // DEBUG: 拉取表情映射
  window.__wcd.aiSession = () => aiSession;                  // DEBUG: AI 解读会话状态
  window.__wcd.aiSel = () => aiSelInfo;                      // DEBUG: 当前划选信息
  window.__wcd.aiUpdate = updateAiTb;                        // DEBUG: 手动刷新选区按钮条
  window.__wcd.sticky = () => [...listEl.querySelectorAll(".msg-run")].map((r) => {   // DEBUG: 组内头像状态
    const a = runAvOf(r), b = a && a.getBoundingClientRect();
    const m = r.querySelector(".msg");
    return { on: !!(a && a.classList.contains("pinnable")), name: (m && m.dataset.sname) || "",
             mid: (m && m.dataset.mid) || "", x: b ? Math.round(b.left) : 0, y: b ? Math.round(b.top) : 0 };
  });
  window.__wcd.lbz = () => lbz;                              // DEBUG: 灯箱缩放状态
  window.__wcd.stickyUpdate = () => applyRunAv();            // DEBUG: 立即重算“哪些组要吸顶”
  window.__wcd.stickyRun = () => applyRunAv();               // DEBUG: 同上（同步）
  window.__wcd.renderMerge = () => { renderMergeCols(S.items); return true; };   // DEBUG: 整表重渲染（验收对照）
  window.__wcd.regroup = () => mgRegroupAll();               // DEBUG: 按最终全局排序重算署名
  window.__wcd.mgFlags = () => Object.fromEntries(mgFirstFlags(S.items));        // DEBUG: 期望署名表
  window.__wcd.stickyPerf = () => ({ n: 0, p50: 0, p95: 0, max: 0 });   // DEBUG: 已无每帧成本
  window.__wcd.stickyGeo = () => ({ dirty: false,                // DEBUG: 需要吸顶的组
    cols: [listEl.querySelectorAll(".msg-run").length], pool: 0,
    mids: [[...listEl.querySelectorAll(".msg-run")].filter((r) => {
      const a = runAvOf(r); return a && a.classList.contains("pinnable");
    }).map((r) => { const m = r.querySelector(".msg"); return m ? (m.dataset.mid || "") : ""; })] });
  window.__wcd.mgStats = () => ({ settles: mgSettleN, promos: mgPromoN, relocates: mgRelocN, merged: S.merge });  // DEBUG
  window.__wcd.mgSettle = () => mgSettle();                    // DEBUG
  window.__wcd.mgSchedule = (ms) => scheduleMgSettle(ms);      // DEBUG
  window.__wcd.syncRunHeads = syncRunHeads;                    // DEBUG: 头像/昵称挂到可见组首

  // ── 撤回存档：点击「查看被撤回的消息」弹出悬浮气泡 ─────────────
  // 旧实现把存档盒插进系统胶囊里，展开后整条消息变高、下方所有消息位置跟着跳。
  // 现在改成挂在 body 上的定位气泡：不进入消息流，不影响任何消息的高度/位置。
  const RCL = { el: null, card: null, body: null, btn: null, prevBtn: null, key: "", cache: new Map(), raf: 0 };

  function recallPopEnsure() {
    if (RCL.el && RCL.el.isConnected) return RCL.el;
    const pop = el("div", "recall-pop below");
    pop.hidden = true;
    pop.innerHTML = `<div class="rp-arrow"></div>` +
      `<div class="rp-card"><div class="rp-head"><span>被撤回的消息</span>` +
      `<button class="rp-x" type="button" title="关闭（Esc）">✕</button></div>` +
      `<div class="rp-body"></div></div>`;
    pop.addEventListener("click", (e) => { if (e.target.closest(".rp-x")) closeRecallPop(); });
    document.body.appendChild(pop);
    RCL.el = pop;
    RCL.card = pop.querySelector(".rp-card");
    RCL.body = pop.querySelector(".rp-body");
    return pop;
  }

  function recallPopPlace() {
    if (!RCL.el || RCL.el.hidden || !RCL.btn) return;
    const r = RCL.btn.getBoundingClientRect();
    const vw = window.innerWidth, vh = window.innerHeight;
    const cw = RCL.card.offsetWidth, ch = RCL.card.offsetHeight;
    let left = Math.min(Math.max(8, r.left - 12), Math.max(8, vw - cw - 8));
    let top = r.bottom + 10, above = false;
    if (top + ch > vh - 8 && r.top - ch - 10 >= 8) { top = r.top - ch - 10; above = true; }
    top = Math.min(Math.max(8, top), Math.max(8, vh - ch - 8));
    RCL.el.style.left = Math.round(left) + "px";
    RCL.el.style.top = Math.round(top) + "px";
    RCL.el.classList.toggle("above", above);
    RCL.el.classList.toggle("below", !above);
    const ax = Math.min(Math.max(16, r.left + r.width / 2 - left), Math.max(16, cw - 16));
    RCL.el.querySelector(".rp-arrow").style.left = Math.round(ax) + "px";
  }

  function recallPopOnScroll() {
    if (!RCL.el || RCL.el.hidden) return;
    cancelAnimationFrame(RCL.raf);
    RCL.raf = requestAnimationFrame(() => {
      if (!RCL.btn || !RCL.btn.isConnected) { closeRecallPop(); return; }
      const r = RCL.btn.getBoundingClientRect();
      const scR = sc.getBoundingClientRect();
      if (r.bottom < scR.top + 4 || r.top > scR.bottom - 4) { closeRecallPop(); return; }   // 锚点滚出视野
      recallPopPlace();
    });
  }

  function closeRecallPop() {
    if (!RCL.el || RCL.el.hidden) return;
    RCL.el.hidden = true;
    if (RCL.prevBtn) RCL.prevBtn.classList.remove("on");
    RCL.btn = null; RCL.prevBtn = null; RCL.key = "";
  }

  function renderRecallArchive(items) {
    const box = el("div", "recall-archive in-pop");   // 保留 .recall-archive：灯箱按它划"图集圈"
    if (!items.length) {
      box.textContent = "本地存档中没有找到这条消息（可能是归档开始前发出）";
      return box;
    }
    items.forEach((mm) => {
      const it = el("div", "ra-item");
      const hd = el("div", "ra-head");
      hd.innerHTML = `<b>${esc(mm.sender_name || "未知")}</b><span class="ra-time">${esc(fullTimeSec(mm.ts))}</span>`;
      it.appendChild(hd);
      const tx = String(mm.own_text != null && mm.own_text !== "" ? mm.own_text : (mm.text || "")).trim();
      if (mm.quote) {
        // 被撤原消息本身是引用消息：按引用结构渲染（引用块 + 正文）
        const bd = el("div", "ra-text");
        bd.innerHTML = quoteHtml(mm.quote, 0, mm) +
          (tx && String(mm.own_text || "").trim() ? `<div class="ra-own">${richText(String(mm.own_text).trim())}</div>` : "");
        it.appendChild(bd);
        scheduleQuoteResolve();
      } else if (tx) {
        const bd = el("div", "ra-text");
        bd.innerHTML = richText(tx);
        it.appendChild(bd);
      }
      if (mm.images && mm.images.length) {
        const g = el("div", "ra-imgs");
        mm.images.forEach((u) => {
          const img = el("img", "ra-img");
          img.src = u; img.loading = "lazy"; img.alt = "[图片]";
          img.addEventListener("click", () => showLightbox(u, null, img));
          g.appendChild(img);
        });
        it.appendChild(g);
      }
      box.appendChild(it);
    });
    return box;
  }

  async function openRecallPop(btn) {
    const mids = String(btn.dataset.mids || "").split(",").filter(Boolean);
    if (!mids.length) return;
    const key = mids.join(",");
    if (RCL.btn === btn && RCL.el && !RCL.el.hidden) { closeRecallPop(); return; }   // 再点一次收起
    recallPopEnsure();
    if (RCL.prevBtn && RCL.prevBtn !== btn) RCL.prevBtn.classList.remove("on");
    RCL.btn = btn; RCL.prevBtn = btn; RCL.key = key;
    btn.classList.add("on");
    RCL.el.hidden = false;
    RCL.body.innerHTML = '<div class="rp-loading">正在读取存档…</div>';
    recallPopPlace();
    let items = RCL.cache.get(key);
    if (!items) {
      try {
        const d = await api(`/api/bymids?mids=${encodeURIComponent(key)}`);
        items = d.items || [];
        RCL.cache.set(key, items);
      } catch (err) {
        if (RCL.key === key) RCL.body.textContent = "读取失败：" + err.message;
        return;
      }
    }
    if (RCL.key !== key) return;      // 期间换了另一条 / 已关闭
    RCL.body.innerHTML = "";
    RCL.body.appendChild(renderRecallArchive(items));
    recallPopPlace();
  }

  listEl.addEventListener("click", (e) => {
    const rb = e.target.closest(".recall-btn");
    if (!rb) return;
    e.preventDefault(); e.stopPropagation();
    openRecallPop(rb);
  });
  // 关气泡：点外面 / Esc / 锚点滚出视野
  document.addEventListener("mousedown", (e) => {
    if (!RCL.el || RCL.el.hidden) return;
    if (RCL.el.contains(e.target) || (RCL.btn && RCL.btn.contains(e.target))) return;
    closeRecallPop();
  }, true);
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !RCL.el || RCL.el.hidden) return;
    // 灯箱开着时 Esc 先关灯箱（灯箱 z-index 更高，视觉上在气泡上方）
    if (document.getElementById("lightbox") && !document.getElementById("lightbox").hidden) return;
    closeRecallPop();
  });
  sc.addEventListener("scroll", recallPopOnScroll, { passive: true });
  window.addEventListener("resize", () => { if (RCL.el && !RCL.el.hidden) recallPopPlace(); });

  $("date-jump").addEventListener("change", async (e) => {
    const date = e.target.value;
    if (!date || !S.current) return;
    if (!takeOverJumpNav(true)) return;
    clearJumpStack();                 // 用户主动跳日期：作废返回链
    viewGen++;
    saveViewState();
    S.loading = true;
    showCtxLoading("正在加载该日期…");
    const merge0 = !!S.merge;
    try {
      const d = await api(`/api/day?${scopeQS()}&date=${date}&limit=500`);
      S.mode = "context"; S.merge = merge0;
      if (!d.items.length) {
        listEl.innerHTML = '<div class="empty-state">这一天没有消息</div>';
        showBanner(date + " · 无消息");
        return;
      }
      S.items = d.items; S.mids = new Set(d.items.map((m) => String(m.mid)));
      S.hasMore = true;
      S.hasMoreDown = true;
      renderAll(d.items);
      updateLoadTop();
      updateLoadBottom();
      requestAnimationFrame(() => { sc.scrollTop = 0; });
      showBanner(`${date} · 共 ${d.total} 条（从当天开始显示）`);
    } catch (err) { toast("加载失败：" + err.message); }
    finally { hideCtxLoading(); S.loading = false; }
  });

  // ── 右侧面板 ───────────────────────────────────────────
  function openPanel(name) {
    if (S.merge && (name === "members" || name === "stats")) {
      toast("合并模式下暂不支持成员/统计面板，请先进入单个群");
      return;
    }
    S.panel = name;
    $("panel").classList.remove("hidden");
    ["search", "members", "stats", "profiles", "ai"].forEach((n) => {
      $("panel-" + n).classList.toggle("hidden", n !== name);
    });
    $("panel-title").textContent = { search: "搜索消息", members: "群成员", stats: "群统计", profiles: "人物档案", ai: "AI 解读" }[name];
    $("btn-search").classList.toggle("active", name === "search");
    $("btn-members").classList.toggle("active", name === "members");
    $("btn-stats").classList.toggle("active", name === "stats");
    $("btn-profiles").classList.toggle("active", name === "profiles");
    $("btn-ai").classList.toggle("active", name === "ai");
    if (name === "search") { loadSenders(); setTimeout(() => $("s-q").focus(), 60); }
    if (name === "members") loadMembers();
    if (name === "stats") loadStats();
    if (name === "profiles") pfOpenList();
    if (name === "ai") { if (aiSession) renderAiPanel(); else renderAiEmpty(); }
  }
  function closePanel() {
    S.panel = null;
    $("panel").classList.add("hidden");
    ["btn-search", "btn-members", "btn-stats", "btn-profiles", "btn-ai"].forEach((b) => $(b).classList.remove("active"));
  }
  $("panel-close").addEventListener("click", closePanel);
  $("btn-search").addEventListener("click", () => S.panel === "search" ? closePanel() : openPanel("search"));
  $("btn-members").addEventListener("click", () => S.panel === "members" ? closePanel() : openPanel("members"));
  $("btn-stats").addEventListener("click", () => S.panel === "stats" ? closePanel() : openPanel("stats"));
  $("btn-profiles").addEventListener("click", () => S.panel === "profiles" ? closePanel() : openPanel("profiles"));

  // 搜索 · 成员选择器
  // 原来是个 <select>：只能从固定名单里挑、不能输入、也不显示 UID。
  // 现在改成可输入的 combobox：输入即过滤（名字片段或 UID 数字都行），
  // 每项右侧显示 UID；选中后才写入隐藏域 s-sender（值仍是 sender_id，搜索逻辑不变）。
  // 数据来自后端 group_senders 汇总表，全量几百到一千多人，毫秒级返回。
  const _sendersCache = {};          // gid -> [{sender_id, name, count}]

  function senderList() { return _sendersCache[String(S.current || "")] || []; }

  function renderSenderMenu(filterText) {
    const menu = $("s-sender-menu");
    if (!menu) return;
    const q = String(filterText || "").trim().toLowerCase();
    const items = senderList();
    const hit = (q
      ? items.filter((s) => String(s.name || "").toLowerCase().includes(q)
                        || String(s.sender_id).includes(q))
      : items).slice(0, 300);
    let html = `<div class="combo-item" data-v="" data-label="全部成员"><span>全部成员</span><i class="uid">不限</i></div>`;
    if (hit.length) {
      html += hit.map((s) =>
        `<div class="combo-item" data-v="${s.sender_id}" data-label="${esc(s.name || s.sender_id)}">` +
        `<span>${esc(s.name || "(无名字)")}</span><i class="uid">${s.sender_id}</i></div>`).join("");
    } else if (q) {
      html += `<div class="combo-item empty">没有匹配的成员</div>`;
    }
    menu.innerHTML = html;
    menu.hidden = false;
  }

  function pickSender(value, label) {
    $("s-sender").value = value || "";
    $("s-sender-input").value = label || "";
    $("s-sender-menu").hidden = true;
    // 选了人但没输关键词时，直接按人筛选（保持原来的交互）
    if (value && !$("s-q").value.trim()) { S.searchCursor = null; runSearch(false); }
  }

  async function loadSenders() {
    const gid = String(S.current || "");
    if (!gid || gid === "merge") return;
    if (_sendersCache[gid]) return;
    const inp = $("s-sender-input");
    if (!inp) return;
    inp.placeholder = "正在加载成员…";
    inp.disabled = true;
    try {
      const d = await api(`/api/senders?gid=${S.current}`);
      _sendersCache[gid] = d.items || [];
      inp.placeholder = `全部成员（${_sendersCache[gid].length} 人，可输入名字或 UID）`;
    } catch (e) {
      inp.placeholder = "成员加载失败，可直接输入名字搜索";
    } finally {
      inp.disabled = false;
    }
  }

  (function bindSenderCombo() {
    const inp = $("s-sender-input");
    const menu = $("s-sender-menu");
    if (!inp || !menu) return;
    inp.addEventListener("focus", () => {
      loadSenders().then(() => {
        // 已经选定了某人时，聚焦仍然显示全量，方便改选
        renderSenderMenu("");
        inp.select();
      });
    });
    inp.addEventListener("input", () => {
      // 手打内容不再对应任何已选成员，先清掉隐藏值，避免拿旧 ID 搜索
      $("s-sender").value = "";
      renderSenderMenu(inp.value);
    });
    inp.addEventListener("keydown", (e) => {
      if (e.key === "Escape") { menu.hidden = true; inp.blur(); return; }
      if (e.key === "Enter") {
        const first = menu.querySelector(".combo-item:not(.empty)");
        if (first && !menu.hidden) { e.preventDefault(); pickSender(first.dataset.v, first.dataset.label); }
      }
    });
    menu.addEventListener("mousedown", (e) => {
      const it = e.target.closest(".combo-item:not(.empty)");
      if (!it) return;
      e.preventDefault();               // 防止 input 失焦导致菜单先消失
      pickSender(it.dataset.v, it.dataset.label);
    });
    document.addEventListener("click", (e) => {
      if (!e.target.closest("#sender-combo")) menu.hidden = true;
    });
  })();

  // 切群后空闲时预热，用户点开搜索就是瞬开
  function prefetchSenders(gid) {
    const key = String(gid || "");
    if (!key || key === "null" || key === "merge" || _sendersCache[key]) return;
    const idle = window.requestIdleCallback || ((fn) => setTimeout(fn, 300));
    idle(() => {
      if (_sendersCache[key]) return;
      api(`/api/senders?gid=${key}`)
        .then((d) => { _sendersCache[key] = d.items || []; })
        .catch(() => {});
    });
  }
  // 日期范围控件：空值时显示统一的「年/月/日」占位（原生占位随浏览器语言变，见 style.css）
  (function bindDatePlaceholders() {
    document.querySelectorAll(".date-box").forEach((box) => {
      const inp = box.querySelector("input[type=date]");
      if (!inp) return;
      const sync = () => box.classList.toggle("is-empty", !inp.value);
      inp.addEventListener("input", sync);
      inp.addEventListener("change", sync);
      sync();
    });
  })();
  async function runSearch(append) {
    if (!S.current) return;
    if (S._searchBusy) return;          // 滚动到底会连续触发，加锁避免重复请求同一页
    const q = $("s-q").value.trim();
    const sender = $("s-sender").value;
    const from = $("s-from").value, to = $("s-to").value;
    if (!q && !sender && !from && !to) { toast("输入关键词或选择筛选条件"); return; }
    S._searchBusy = true;
    const params = new URLSearchParams();
    if (S.merge) params.set("gids", S.mergeGids.join(","));
    else params.set("gid", S.current);
    if (q) params.set("q", q);
    if (sender) params.set("sender_id", sender);
    if (from) params.set("from", new Date(from + "T00:00:00+08:00").getTime());
    if (to) params.set("to", new Date(to + "T00:00:00+08:00").getTime() + 86400000);
    const order = ($("s-order") && $("s-order").value) || "desc";
    params.set("order", order);
    if (append && S.searchCursor) {
      params.set("cursor_ts", S.searchCursor.ts);
      if (S.searchCursor.id) params.set("cursor_id", S.searchCursor.id);
    }
    params.set("limit", "50");
    $("s-meta").textContent = "搜索中…";
    $("s-run").disabled = true;
    try {
      const d = await api("/api/search?" + params.toString());
      const box = $("s-results");
      if (!append) box.innerHTML = "";
      if (!append) S._searchCount = 0;
      S._searchCount += d.items.length;
      if (!d.items.length && !append) box.innerHTML = '<div class="empty-state">没有找到匹配消息</div>';
      d.items.forEach((m) => box.appendChild(searchResultEl(m, q)));
      const lastItem = d.items[d.items.length - 1];
      S.searchCursor = lastItem ? { ts: lastItem.ts, id: lastItem.id } : null;
      S._searchHasMore = d.items.length >= 50;
      $("s-meta").textContent = `已显示 ${S._searchCount} 条`
        + (S._searchHasMore ? "（继续下滑自动加载）" : "（已到底）");
    } catch (e) { toast("搜索失败：" + e.message); }
    finally { S._searchBusy = false; $("s-run").disabled = false; }
  }

  // 结果列表滚到底部附近自动加载下一页（没有按钮，纯滚动）
  // 注意：真正滚动的是 .panel-body（#panel-search），#s-results 是撑开的普通容器，
  // 监听它的 scroll 永远不会触发。
  (function bindSearchInfiniteScroll() {
    const box = $("panel-search");
    if (!box) return;
    box.addEventListener("scroll", () => {
      if (S._searchBusy || !S._searchHasMore) return;
      if (box.scrollTop + box.clientHeight < box.scrollHeight - 140) return;
      runSearch(true);
    }, { passive: true });
  })();

  // 切换排序：已有结果时立刻按新顺序重查
  $("s-order").addEventListener("change", () => {
    const hasCond = $("s-q").value.trim() || $("s-sender").value
      || $("s-from").value || $("s-to").value;
    if (!hasCond) return;
    S.searchCursor = null;
    runSearch(false);
  });
  function searchResultEl(m, q) {
    const item = el("div", "result-item");
    let snippet = m.own_text || m.text || "";
    if (m.quote) snippet = (snippet ? snippet + "  「引用：" : "「引用：") + (m.quote.text || "") + (snippet ? "」" : "」");
    if (!snippet && m.kind === "image") snippet = "[图片]";
    if (m.kind === "redpacket") snippet = m.sender_name ? "🧧 " + m.sender_name + " 的红包" : "🧧 红包消息";
    if (m.kind === "voice") snippet = "[语音]";
    snippet = snippet.replace(/\[\/ee[0-9A-Za-z]+\.png\]/g, "[表情]");  // 编号表情 token → 占位文本
    let hl = esc(snippet.slice(0, 300));
    if (q) {
      const safeQ = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      hl = hl.replace(new RegExp(safeQ, "gi"), (x) => `<mark>${x}</mark>`);
    }
    item.innerHTML = `<div class="result-head">
        <span class="r-sender">${esc(m.kind === "system" ? "系统通知" : m.sender_name)}</span>
        <span>${esc(fullTime(m.ts))}</span></div>
      <div class="result-text">${hl}</div>`;
    item.addEventListener("click", () => contextJump(m.gid, m.mid));
    return item;
  }
  $("s-run").addEventListener("click", () => { S.searchCursor = null; runSearch(false); });
  $("s-q").addEventListener("keydown", (e) => { if (e.key === "Enter") { S.searchCursor = null; runSearch(false); } });
  // 成员选择器的 change 不再需要监听：选中动作由 pickSender 直接触发筛选

  function openMemberSearch(senderId, senderName) {
    openPanel("search");
    loadSenders().then(() => {
      const hit = senderList().find((s) => String(s.sender_id) === String(senderId));
      pickSender(String(senderId), hit ? (hit.name || String(senderId)) : String(senderName || senderId));
      $("s-q").value = "";
      S.searchCursor = null;
      runSearch(false);
    });
  }

  // 成员
  async function loadMembers() {
    try {
      const d = await api(`/api/members?gid=${S.current}`);
      renderMembers(d.items);
    } catch (e) { toast("加载成员失败"); }
  }
  function renderMembers(items) {
    const box = $("member-list");
    const filter = ($("m-filter").value || "").trim();
    box.innerHTML = "";
    items.filter((m) => !filter || (m.sender_name || "").includes(filter)).forEach((m) => {
      const item = el("div", "member-item");
      item.innerHTML = `<div class="member-avatar" style="background:${colorFor(m.sender_id)}">${esc(initials(m.sender_name))}</div>
        <div class="member-name">${esc(m.sender_name || String(m.sender_id))}</div>
        <div class="member-count">${m.count.toLocaleString()} 条</div>`;
      item.addEventListener("click", () => openMemberSearch(m.sender_id, m.sender_name));
      box.appendChild(item);
    });
    if (!box.children.length) box.innerHTML = '<div class="empty-state">没有匹配的成员</div>';
  }
  $("m-filter").addEventListener("input", () => { loadMembers(); });

  // 统计
  async function loadStats() {
    try {
      const d = await api(`/api/stats?gid=${S.current}`);
      $("st-total").textContent = d.total.toLocaleString();
      const maxH = Math.max(...d.hours, 1);
      $("st-hours").innerHTML = d.hours.map((c, h) =>
        `<div class="hbar" title="${h}时：${c} 条"><div class="in" style="height:${Math.round(c / maxH * 100)}%"></div></div>`).join("");
      const maxD = Math.max(...d.days.map((x) => x.count), 1);
      $("st-days").innerHTML = d.days.map((x) =>
        `<div class="dbar" title="${x.date}：${x.count} 条" style="height:${Math.max(Math.round(x.count / maxD * 100), 2)}%"></div>`).join("");
      $("st-top").innerHTML = d.top.map((t, i) =>
        `<div class="top-item"><span class="t-rank">${i + 1}</span><span class="t-name">${esc(t.name)}</span><span class="t-count">${t.count.toLocaleString()}</span></div>`).join("");
    } catch (e) { toast("加载统计失败"); }
  }

  // ── 人物档案（profiles/<uid>.md 画像档案）──────────────
  let pfMap = null, pfPromise = null, pfFetchedAt = 0, pfInfo = null;
  const pfCard = $("pf-card");
  let pfCardUid = null, pfCardName = "", pfCardX = 0, pfCardY = 0;
  let pfShowTimer = null, pfHideTimer = null;
  let pfCardW = 0, pfCardH = 0, pfMoveRaf = 0;

  function loadProfiles(force) {
    if (pfMap && !force) return Promise.resolve(pfMap);
    if (pfPromise) return pfPromise;
    pfPromise = api("/api/profiles").then((d) => {
      pfInfo = { dir: d.dir || "", exists: !!d.exists, configured: !!d.configured };
      const m = new Map();
      (d.items || []).forEach((it) => m.set(String(it.uid), it));
      pfMap = m; pfFetchedAt = Date.now(); pfPromise = null;
      return m;
    }).catch((e) => { pfPromise = null; throw e; });
    return pfPromise;
  }

  function pfAvatar(it, sizeCls, name, uid) {
    if (it && it.avatar) {
      return `<img class="${sizeCls}" src="${esc(it.avatar)}" loading="lazy" alt="">`;
    }
    return `<div class="${sizeCls} init" style="background:${colorFor(uid)}">${esc(initials(name))}</div>`;
  }

  function pfOpenList() {
    $("pf-detail").classList.add("hidden");
    $("pf-list").classList.remove("hidden");
    renderProfileList();
  }

  async function renderProfileList() {
    const box = $("pf-list");
    if (!box.children.length) box.innerHTML = '<div class="empty-state">加载中…</div>';
    const stale = !pfFetchedAt || (Date.now() - pfFetchedAt > 10 * 60 * 1000);
    let map;
    try { map = await loadProfiles(stale); }
    catch (e) { box.innerHTML = '<div class="empty-state">画像加载失败</div>'; return; }
    const kw = ($("pf-filter").value || "").trim();
    const items = [...map.values()].filter((it) =>
      !kw || (it.name || "").includes(kw) || (it.intro || "").includes(kw)
      || (it.highlights || []).some((h) => h.includes(kw)));
    box.innerHTML = "";
    if (!items.length) {
      if (!map.size) {
        const dir = (pfInfo && pfInfo.dir) || "";
        const exists = pfInfo && pfInfo.exists;
        box.innerHTML = `
          <div class="pf-onboard">
            <div class="pf-onboard-t">还没有人物档案</div>
            <div>人物档案是按成员整理的小传：坐标、职业、口头禅、群内角色。
              本工具只负责展示，档案来自本地的 <code>&lt;uid&gt;.md</code> 文件。</div>
            <div class="pf-onboard-path">档案目录：<code>${esc(dir)}</code>${exists ? "" : "（目录还不存在）"}</div>
            <div>把文件放进这个目录后刷新页面即可；格式与生成方式见 <code>docs/PROFILES.md</code>。</div>
          </div>`;
      } else {
        box.innerHTML = '<div class="empty-state">没有匹配的人物</div>';
      }
      return;
    }
    items.forEach((it) => {
      const item = el("div", "pf-item");
      item.innerHTML = `${pfAvatar(it, "pf-avatar", it.name, it.uid)}
        <div class="pf-body">
          <div class="pf-name">${esc(it.name)}</div>
          <div class="pf-intro">${esc(it.intro || "")}</div>
          <div class="pf-meta">${it.last_update ? "更新 " + esc(it.last_update) : ""}${it.total ? " · 累计 " + it.total.toLocaleString() + " 条" : ""}</div>
        </div>`;
      item.addEventListener("click", () => openProfileDetail(it.uid));
      box.appendChild(item);
    });
  }
  $("pf-filter").addEventListener("input", () => { if (S.panel === "profiles") renderProfileList(); });

  async function openProfileDetail(uid) {
    pfCardHide();
    if (pfHideTimer) { clearTimeout(pfHideTimer); pfHideTimer = null; }
    if (S.panel !== "profiles") openPanel("profiles");
    $("pf-list").classList.add("hidden");
    const box = $("pf-detail");
    box.classList.remove("hidden");
    box.innerHTML = '<div class="empty-state">加载中…</div>';
    let d;
    try {
      d = await api(`/api/profile?uid=${encodeURIComponent(uid)}`);
    } catch (e) {
      box.innerHTML = '<div class="empty-state">这份档案不存在（可能已被移走）</div>';
      return;
    }
    renderProfileDetail(d);
  }

  function pfInline(s) {
    return esc(s).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>");
  }

  // 浓度标签：近 30 天两个群的发言占比 → 小标签体现“偏哪边”
  function concShort(n) {
    return String(n || "").replace(/^赛博/, "").replace(/w$/i, "").replace(/建筑师协会$/, "");
  }
  function concChip(conc) {
    if (!conc || !conc.total || !(conc.items || []).length) {
      return '<span class="pf-conc none" title="最近 30 天（两群）没有发言记录">近30天未发言</span>';
    }
    const top = conc.items[0];
    const c = colorFor(top.gid);
    const full = conc.items.map((x) => `${x.name} ${x.count} 条（${x.pct}%）`).join("，");
    return `<span class="pf-conc" style="color:${c};border-color:${c};background:color-mix(in srgb, ${c} 13%, transparent)"` +
      ` title="近30天发言：${esc(full)}">${esc(concShort(top.name))} ${top.pct}%` +
      (conc.items.length > 1 ? `<i> / ${esc(concShort(conc.items[1].name))} ${conc.items[1].pct}%</i>` : "") +
      `</span>`;
  }

  function renderProfileDetail(d) {
    const box = $("pf-detail");
    const secs = (d.sections || []).map((sec) => {
      const lines = (sec.body || "").split("\n").map((x) => x.trim()).filter(Boolean);
      let inner;
      if (lines.length && lines.every((x) => x.startsWith("- "))) {
        inner = `<ul>${lines.map((x) => `<li>${pfInline(x.slice(2))}</li>`).join("")}</ul>`;
      } else {
        inner = lines.map((x) => x.startsWith("- ")
          ? `<div class="pf-li">• ${pfInline(x.slice(2))}</div>`
          : (x.startsWith("> ")
            ? `<div class="pf-quote">${pfInline(x.slice(2))}</div>`
            : `<p>${pfInline(x)}</p>`)).join("");
      }
      return `<div class="pf-sec"><div class="pf-sec-title">${esc(sec.title)}</div>${inner}</div>`;
    }).join("");
    box.innerHTML = `
      <div class="pf-detail-head">
        <button id="pf-back" class="mini-btn">← 返回档案列表</button>
        <button id="pf-search-msg" class="mini-btn">搜 TA 的消息</button>
      </div>
      <div class="pf-detail-top">
        ${pfAvatar(d, "pf-detail-avatar", d.name, d.uid)}
        <div class="pf-detail-main">
          <div class="pf-detail-name">${esc(d.name)}${concChip(d.conc)}</div>
          <div class="pf-meta">${d.last_update ? "更新 " + esc(d.last_update) : ""}${d.total ? " · 累计 " + d.total.toLocaleString() + " 条" : ""}${d.created ? " · 创建于 " + esc(d.created) : ""}</div>
        </div>
      </div>
      ${d.intro ? `<div class="pf-intro-block">${pfInline(d.intro)}</div>` : ""}
      ${secs || '<div class="empty-state">档案还没有内容</div>'}`;
    $("pf-back").addEventListener("click", () => {
      $("pf-detail").classList.add("hidden");
      $("pf-list").classList.remove("hidden");
    });
    $("pf-search-msg").addEventListener("click", () => openMemberSearch(Number(d.uid), d.name));
  }

  // 指针悬浮简卡（跟随指针）
  function pfCardHover(uid, name, e) {
    pfCardX = e.clientX; pfCardY = e.clientY;
    if (pfHideTimer) { clearTimeout(pfHideTimer); pfHideTimer = null; }
    if (pfShowTimer) clearTimeout(pfShowTimer);
    pfShowTimer = setTimeout(() => pfCardBuild(uid, name), 90);
  }
  // 悬浮卡底部行：主体动作提示 + 微博主页链接（新标签打开）
  function pfcFoot(main, uid) {
    const url = "https://weibo.com/u/" + encodeURIComponent(String(uid || ""));
    return `<div class="pfc-foot"><span class="pfc-main">${main}</span>` +
      `<a class="pfc-link" href="${esc(url)}" target="_blank" rel="noopener noreferrer" ` +
      `title="在微博打开 TA 的主页">微博主页 ↗</a></div>`;
  }

  function pfCardBuild(uid, name) {
    loadProfiles().then((map) => {
      const it = map.get(String(uid));
      pfCardUid = String(uid); pfCardName = name;
      if (it) {
        const hl = (it.highlights || []).slice(0, 3)
          .map((x) => `<div class="pfc-li" title="${esc(x)}">${esc(x)}</div>`).join("");
        pfCard.innerHTML = `
          <div class="pfc-head">${pfAvatar(it, "pfc-av", name, uid)}<div class="pfc-name" title="${esc(it.name)}">${esc(it.name)}</div>${concChip(it.conc)}</div>
          ${it.intro ? `<div class="pfc-intro">${esc(it.intro)}</div>` : ""}
          ${hl ? `<div class="pfc-facts">${hl}</div>` : ""}
          ${pfcFoot("点击查看完整档案 ›", uid)}`;
      } else {
        pfCard.innerHTML = `
          <div class="pfc-head"><div class="pfc-av init" style="background:${colorFor(uid)}">${esc(initials(name))}</div><div class="pfc-name">${esc(name)}</div></div>
          <div class="pfc-intro pfc-none">还没有 TA 的人物档案</div>
          ${pfcFoot("点击搜索 TA 的消息 ›", uid)}`;
      }
      pfCard.classList.remove("hidden");
      // 尺寸只在这里量一次：pfCardMove 每次读 offsetWidth/offsetHeight 会强制同步布局，
      // 挂在 mousemove 上等于鼠标一动就 reflow 一次，消息多时就是"卡片半天不出来"。
      pfCardW = pfCard.offsetWidth; pfCardH = pfCard.offsetHeight;
      pfCardMove();
    }).catch(() => {});
  }
  function pfCardMove() {
    if (pfCard.classList.contains("hidden")) return;
    const w = pfCardW || pfCard.offsetWidth, h = pfCardH || pfCard.offsetHeight;
    let x = pfCardX + 18, y = pfCardY + 16;
    if (x + w > window.innerWidth - 10) x = Math.max(8, pfCardX - w - 18);
    if (y + h > window.innerHeight - 10) y = Math.max(8, pfCardY - h - 14);
    pfCard.style.left = x + "px";
    pfCard.style.top = y + "px";
  }
  // mousemove 每帧最多算一次位置，别让几十次/秒的布局读写把主线程占住
  function pfCardMoveQueued() {
    if (pfMoveRaf) return;
    pfMoveRaf = requestAnimationFrame(() => { pfMoveRaf = 0; pfCardMove(); });
  }
  function pfCardLater() {
    if (pfShowTimer) { clearTimeout(pfShowTimer); pfShowTimer = null; }
    if (pfHideTimer) clearTimeout(pfHideTimer);
    pfHideTimer = setTimeout(pfCardHide, 200);
  }
  function pfCardHide() {
    if (pfShowTimer) { clearTimeout(pfShowTimer); pfShowTimer = null; }
    if (pfHideTimer) { clearTimeout(pfHideTimer); pfHideTimer = null; }
    pfCard.classList.add("hidden");
    pfCardUid = null;
  }
  pfCard.addEventListener("mouseenter", () => {
    if (pfHideTimer) { clearTimeout(pfHideTimer); pfHideTimer = null; }
  });
  pfCard.addEventListener("mouseleave", () => pfCardLater());
  pfCard.addEventListener("click", (e) => {
    if (e.target && e.target.closest && e.target.closest(".pfc-link")) return;  // 微博主页链接：走默认新标签打开
    const uid = pfCardUid;
    pfCardHide();
    if (!uid) return;
    if (pfMap && pfMap.has(uid)) openProfileDetail(uid);
    else openMemberSearch(Number(uid), pfCardName);
  });
  $("msg-scroll").addEventListener("scroll", () => {
    if (!pfCard.classList.contains("hidden")) pfCardHide();
  }, { passive: true });

  async function onAvatarClick(senderId, senderName) {
    pfCardHide();
    if (pfHideTimer) { clearTimeout(pfHideTimer); pfHideTimer = null; }
    try { await loadProfiles(); } catch (e) {}
    if (pfMap && pfMap.has(String(senderId))) openProfileDetail(senderId);
    else openMemberSearch(senderId, senderName);
  }

  // ── AI 解读（选中部分文字 / 整条消息 + 上下文 → 流式解释）────
  const aiTb = $("ai-sel-tb");
  let aiSelTimer = null;
  let aiSelInfo = null;        // {text, mid, wholeable}
  let aiSession = null;        // {ctx, selection, mode, turns, busy, status}
  let aiAbort = null;
  let aiWebOn = false;         // 联网查证开关（记忆在 localStorage）

  try { aiWebOn = localStorage.getItem("wcd.aiweb") === "1"; } catch (e) {}
  function refreshAiWebBtn() {
    const b = $("ai-web");
    if (!b) return;
    b.classList.toggle("on", aiWebOn);
    b.title = aiWebOn
      ? "联网查证：已开启（点击关闭。每次回答前会先搜索一次网络资料）"
      : "联网查证：已关闭（点击开启。开启后 AI 会先搜索网络资料再回答）";
  }
  $("ai-web").addEventListener("click", () => {
    if (!aiWebOn && S.aiConf && !S.aiConf.tavily) {
      toast("未配置 Tavily API key，联网查证不可用（config.ai.tavily_api_key）", 5000);
      return;
    }
    aiWebOn = !aiWebOn;
    try { localStorage.setItem("wcd.aiweb", aiWebOn ? "1" : "0"); } catch (e) {}
    refreshAiWebBtn();
    toast(aiWebOn ? "联网查证：开" : "联网查证：关");
  });
  refreshAiWebBtn();

  function hideAiTb() { aiTb.classList.add("hidden"); }

  function updateAiTb() {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) { hideAiTb(); return; }
    const text = String(sel.toString() || "").trim();
    if (!text) { hideAiTb(); return; }
    const r = sel.getRangeAt(0);
    const sEl = r.startContainer.nodeType === 3 ? r.startContainer.parentElement : r.startContainer;
    const eEl = r.endContainer.nodeType === 3 ? r.endContainer.parentElement : r.endContainer;
    if (!sEl || !sEl.closest || !sEl.closest("#msg-list")) { hideAiTb(); return; }
    if (sEl.closest("input, textarea")) { hideAiTb(); return; }
    const sMsg = sEl.closest(".msg, .msg-system");
    aiSelInfo = {
      text: text.slice(0, 2000),
      mid: sMsg && sMsg.dataset.mid ? String(sMsg.dataset.mid) : "",
      wholeable: !!(sMsg && eEl && eEl.closest(".msg, .msg-system") === sMsg),
    };
    aiTb.querySelector('[data-ai-act="whole"]').classList.toggle("hidden", !aiSelInfo.wholeable);
    const rect = r.getBoundingClientRect();
    if (!rect || (!rect.width && !rect.height)) { hideAiTb(); return; }
    aiTb.classList.remove("hidden");
    const tw = aiTb.offsetWidth, th = aiTb.offsetHeight;
    let x = rect.left + rect.width / 2 - tw / 2;
    let y = rect.top - th - 8;
    if (y < 8) y = rect.bottom + 10;
    if (y + th > window.innerHeight - 8) y = Math.max(8, window.innerHeight - th - 8);
    x = Math.max(8, Math.min(x, window.innerWidth - tw - 8));
    aiTb.style.left = Math.round(x) + "px";
    aiTb.style.top = Math.round(y) + "px";
  }
  document.addEventListener("selectionchange", () => {
    if (aiSelTimer) clearTimeout(aiSelTimer);
    aiSelTimer = setTimeout(updateAiTb, 120);
  });
  aiTb.addEventListener("mousedown", (e) => e.preventDefault());   // 保住选区，别让点击清空它
  aiTb.addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b || !aiSelInfo) return;
    const act = b.dataset.aiAct;
    if (act === "copy") {
      const t = aiSelInfo.text;
      try {
        navigator.clipboard.writeText(t).then(() => toast("已复制"), () => fallbackCopy(t));
      } catch (err) { fallbackCopy(t); }
      hideAiTb();
      return;
    }
    startAiSession(aiSelInfo.mid, act === "whole" ? "whole" : "explain", aiSelInfo.text);
    const sel = window.getSelection();
    if (sel) sel.removeAllRanges();
    hideAiTb();
  });
  sc.addEventListener("scroll", hideAiTb, { passive: true });

  function fallbackCopy(t) {
    const ta = document.createElement("textarea");
    ta.value = t;
    ta.style.position = "fixed"; ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand("copy"); toast("已复制"); } catch (e) { toast("复制失败"); }
    ta.remove();
  }

  function aiGroupName(gid) {
    const g = groupById(gid);
    return S.merge && g ? (g.name || "") : "";
  }

  // 收集上下文：目标消息前后各若干条（同群/合并视图都按 S.items 的时间序）
  function buildAiContext(mid, mode) {
    const items = S.items || [];
    const idx = items.findIndex((m) => String(m.mid) === String(mid));
    const end = idx >= 0 ? Math.min(items.length, idx + 6) : items.length;
    const start = idx >= 0 ? Math.max(0, idx - 15) : Math.max(0, items.length - 24);
    const rows = [];
    for (let i = start; i < end; i++) {
      const m = items[i];
      if (!m) continue;
      const isTarget = String(m.mid) === String(mid);
      let t = String(isTarget ? (m.text || "") : (m.own_text || m.text || "")).trim();
      if (m.kind === "voice") t = "[语音]";
      if (!t) {
        if (m.kind === "redpacket") t = "[红包消息]";
        else if (m.kind === "recall") t = "[" + ((m.system_text || "某人撤回了一条消息")) + "]";
        else if (m.kind === "system") t = "[" + ((m.system_text || "系统通知")) + "]";
        else if (m.images && m.images.length) t = "[图片]";
        else if (m.cards && m.cards.length) t = "[" + ((m.cards[0] && m.cards[0].title) || "链接分享") + "]";
        else continue;
      }
      rows.push({
        sender: m.sender_name || "",
        ts: m.ts || 0,
        text: t.slice(0, 800),
        mark: isTarget,
        group: aiGroupName(m.gid),
      });
    }
    return rows;
  }

  function defaultAiQuestion(mode, selection) {
    let q = mode === "whole"
      ? "请解读 ◆ 标记的这条完整消息：它是什么意思？有没有黑话、缩写或梗？"
      : "请解读 ◆ 标记的消息。";
    if (selection) q += `\n我划选关注的具体文字是：「${String(selection).slice(0, 300)}」——优先解释这部分。`;
    return q;
  }

  function startAiSession(mid, mode, selection) {
    const ctx = buildAiContext(mid, mode);
    if (!ctx.length) { toast("没有可用于解读的消息"); return; }
    aiSession = {
      ctx,
      selection: String(selection || "").slice(0, 2000),
      mode: mode || "explain",
      turns: [],
      busy: false,
      status: "",
    };
    openPanel("ai");
    runAiTurn(null);   // 首问自动生成（含上下文块）
  }

  function renderAiEmpty() {
    $("ai-meta").textContent = "";
    const warn = (S.aiConf && !S.aiConf.configured)
      ? '<div class="ai-empty ai-warn">未配置 AI 服务：在 <code>config.json</code> 的 <code>ai</code> 段填写 <code>api_key</code>'
        + '（默认接 DeepSeek，任何 OpenAI 兼容接口都行），改完重启本工具。</div>'
      : "";
    $("ai-chat").innerHTML = warn +
      '<div class="ai-empty">用法：在消息里<b>划选要解读的文字</b>（一段话、一个词都行），'
      + '点浮出的「✨ AI 解读」；想解读整条消息就点「解读整条」。<br><br>'
      + 'AI 会连同这条消息前后的讨论（约 15 条）一起看，再解释其中的黑话、缩写、梗和上下文里省略的东西；'
      + '解读完还可以直接追问。</div>';
    $("ai-composer").classList.add("hidden");
    $("ai-status").classList.add("hidden");
  }

  function aiMdInline(s) {
    return esc(String(s || ""))
      .replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>")
      .replace(/`([^`\n]+)`/g, "<code>$1</code>");
  }

  function renderAiStatus() {
    const st = $("ai-status");
    const txt = aiSession && aiSession.busy ? (aiSession.status || "") : "";
    st.textContent = txt;
    st.classList.toggle("hidden", !txt);
  }

  function renderAiChatOnly() {
    const box = $("ai-chat");
    if (!box || !aiSession) return;
    const last = aiSession.turns[aiSession.turns.length - 1];
    const parts = [];
    aiSession.turns.forEach((t) => {
      if (t.q) {
        parts.push(`<div class="ai-msg user"><div class="ai-role">我</div>`
          + `<div class="ai-text">${aiMdInline(t.q)}</div></div>`);
      }
      if (t.a || t === last) {
        const cursor = (aiSession.busy && t === last) ? '<span class="ai-cursor">▍</span>' : "";
        let extra = "";
        if (t.searchQuery || (t.sources && t.sources.length) || t.searchError) {
          const links = (t.sources || []).map((r, i) => {
            let host = "";
            try { host = new URL(r.url).hostname.replace(/^www\./, ""); } catch (e) {}
            return `<a class="ai-src-a" href="${esc(r.url)}" target="_blank" rel="noopener noreferrer" title="${esc(r.title || r.url)}">[${i + 1}] ${esc(String(r.title || r.url || "").slice(0, 58))}<i>${esc(host)}</i></a>`;
          }).join("");
          const head = t.sources && t.sources.length
            ? `🌐 ${esc(t.searchQuery || "联网检索")} · ${t.sources.length} 条参考`
            : (t.searchQuery && /无需联网/.test(aiSession.status || "") ? "🌐 判断无需联网" : "");
          extra = head ? `<div class="ai-src"><div class="ai-src-h">${head}</div>${links}</div>` : "";
        }
        if (t.searchError) extra += `<div class="ai-src-err">⚠ ${esc(t.searchError)}</div>`;
        parts.push(`<div class="ai-msg assistant"><div class="ai-role">AI</div>`
          + `<div class="ai-text">${aiMdInline(t.a)}${cursor}</div>${extra}</div>`);
      }
    });
    box.innerHTML = parts.join("");
    box.scrollTop = box.scrollHeight;
  }

  function renderAiPanel() {
    if (!aiSession) { renderAiEmpty(); return; }
    const ctx = aiSession.ctx;
    const t0 = ctx[0] && ctx[0].ts ? fullTime(ctx[0].ts) : "";
    const t1 = ctx[ctx.length - 1] && ctx[ctx.length - 1].ts ? fullTime(ctx[ctx.length - 1].ts) : "";
    $("ai-meta").innerHTML = `上下文 ${ctx.length} 条消息` +
      (t0 ? `（${esc(t0.slice(5, 16))} – ${esc(t1.slice(5, 16))}）` : "") +
      (aiSession.selection ? ` · 附选文 ${aiSession.selection.length} 字` : "");
    renderAiChatOnly();
    $("ai-composer").classList.remove("hidden");
    $("ai-send").disabled = !!aiSession.busy;
    renderAiStatus();
  }

  function runAiTurn(question) {
    const s = aiSession;
    if (!s || s.busy) return;
    s.busy = true;
    s.status = aiWebOn ? "正在联网检索…" : "正在生成…";
    s.turns.push({ q: String(question || defaultAiQuestion(s.mode, s.selection)), a: "", sources: null, searchQuery: "", searchError: "" });
    const cur = s.turns[s.turns.length - 1];
    renderAiPanel();
    const body = {
      context: s.ctx,
      selection: s.selection,
      mode: s.mode,
      web: aiWebOn,
      turns: s.turns.map((t) => ({ q: t.q, a: t.a })),
    };
    (async () => {
      try {
        if (aiAbort) { try { aiAbort.abort(); } catch (e) {} }
        aiAbort = new AbortController();
        const resp = await fetch("/api/explain", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal: aiAbort.signal,
        });
        if (!resp.ok) {
          let msg = "请求失败（" + resp.status + "）";
          try {
            const d = await resp.json();
            if (d && d.error) msg = d.error;
          } catch (e) {}
          throw new Error(msg);
        }
        const reader = resp.body.getReader();
        const dec = new TextDecoder();
        let buf = "";
        let got = false;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          const parts = buf.split("\n\n");
          buf = parts.pop();
          for (const p of parts) {
            const line = p.split("\n").find((l) => l.startsWith("data:"));
            if (!line) continue;
            let ev = null;
            try { ev = JSON.parse(line.slice(5).trim()); } catch (e) { continue; }
            if (ev.delta) { cur.a += ev.delta; got = true; s.status = ""; renderAiChatOnly(); renderAiStatus(); }
            else if (ev.reasoning) { if (!got) { s.status = "模型思考中…"; renderAiStatus(); } }
            else if ("search" in ev) {
              if (ev.search) {
                cur.sources = ev.search.results || [];
                cur.searchQuery = ev.search.query || "";
                s.status = "已联网（" + cur.sources.length + " 条参考）· 正在生成…";
              } else {
                s.status = "无需联网 · 正在生成…";
              }
              renderAiChatOnly(); renderAiStatus();
            }
            else if (ev.search_error) {
              cur.searchError = ev.search_error;
              s.status = "正在生成…";
              renderAiChatOnly(); renderAiStatus();
            }
            else if (ev.error) { throw new Error(ev.error); }
          }
        }
        if (!got && !cur.a) cur.a = "（没有返回内容）";
      } catch (e) {
        if (e && e.name === "AbortError") { /* 被新请求取代 */ }
        else {
          cur.a += (cur.a ? "\n\n" : "") + "⚠ " + ((e && e.message) || String(e));
        }
      } finally {
        s.busy = false; s.status = "";
        renderAiPanel();
      }
    })();
  }

  function sendAiInput() {
    const ta = $("ai-input");
    const v = String(ta.value || "").trim();
    if (!v || !aiSession || aiSession.busy) return;
    ta.value = "";
    runAiTurn(v);
  }
  $("ai-send").addEventListener("click", sendAiInput);
  $("ai-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendAiInput(); }
  });
  $("btn-ai").addEventListener("click", () => {
    if (S.aiConf && !S.aiConf.configured) {
      toast("AI 未配置：在 config.json 的 ai 段填写 api_key（面板里有说明）", 5000);
    }
    if (S.panel === "ai") { closePanel(); return; }
    const sel = window.getSelection();
    const txt = sel && !sel.isCollapsed ? String(sel.toString() || "").trim() : "";
    if (txt && aiSelInfo && aiSelInfo.text) {
      startAiSession(aiSelInfo.mid, "explain", aiSelInfo.text);
      return;
    }
    openPanel("ai");
  });

  // ── 同步 / 主题 / 通知 ─────────────────────────────────
  $("btn-sync").addEventListener("click", async () => {
    const btn = $("btn-sync");
    btn.disabled = true;
    try {
      const d = await api("/api/sync", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      if (d && d.demo) {
        toast(d.message || "演示模式：不会连接微博或同步新消息。", 6000);
        btn.disabled = false;
        return;
      }
      const total = d.results.reduce((s, r) => s + (r.new || 0), 0);
      // 逐群看真实结果：失败 / 只补了一部分 都不能显示成「同步完成、新增 0 条」
      const errs = d.results.filter((r) => (r.status || (r.error ? "error" : "ok")) === "error");
      const partial = d.results.filter((r) => r.status === "partial");
      if (errs.length) {
        toast("同步失败：" + (errs[0].error || "未知错误") +
              (total ? `（已补 ${total} 条）` : ""), 6000);
      } else if (partial.length) {
        toast(`同步未完成：已补 ${total} 条，更早的消息还没补完` +
              (partial[0].error ? "（" + partial[0].error + "）" : "，可再点一次继续"), 6000);
      } else {
        toast(total ? `同步完成：新增 ${total} 条` : "同步完成：暂无新消息");
      }
      // 群列表里的总数要跟着涨，否则侧边栏一直显示旧数字
      d.results.forEach((r) => {
        const g = groupById(r.gid);
        if (g && r.new) g.total = (g.total || 0) + r.new;
      });
      // 同步只补归档，不代表「已读」：未读徽标只由已读水位决定，这里不再清零
      renderGroups();
      // 补抓只写库，不会像实时消息那样推过来：主动拉进当前视图
      // （否则界面只弹一句“新增 N 条”，列表纹丝不动）
      if (total && S.mode === "live") {
        clearQuoteCache();          // 手动同步可能补进更早的历史：引用反查结果作废
        if (!S.items.length) {
          if (S.merge) await selectMerge({ force: true, reason: "auto" });
          else await selectGroup(S.current, { force: true, reason: "auto" });
        } else {
          await gapSync({ silent: true });
          await resyncWindow();      // 同步可能把消息插进窗口内部（第 1、3 条之间补第 2 条）
        }
        setTimeout(scheduleQuoteResolve, 200);
      }
    } catch (e) { toast("同步失败：" + e.message); }
    btn.disabled = false;
  });

  function applyTheme(t) {
    S.theme = t;
    document.documentElement.dataset.theme = t;
    localStorage.setItem("wcd.theme", t);
  }
  $("btn-theme").addEventListener("click", () => applyTheme(S.theme === "light" ? "dark" : "light"));

  function refreshNotifyBtn() {
    $("btn-notify").classList.toggle("active", S.notif);
  }
  function refreshCompactBtn() {
    $("btn-compact").classList.toggle("active", S.compact);
  }
  $("btn-compact").addEventListener("click", () => {
    S.compact = !S.compact;
    localStorage.setItem("wcd.compact", S.compact ? "1" : "0");
    refreshCompactBtn();
    applyCompaction();
    toast(S.compact ? "已开启低信息量消息精简" : "已关闭精简，显示全部原始消息");
  });
  // 自动跟读开关：关（默认）= 新消息只计入「N 条新消息」胶囊，视图停在原处等你自己滑
  function refreshFollowBtn() {
    const b = $("btn-follow");
    if (!b) return;
    b.classList.toggle("active", !!S.follow);
    b.title = S.follow
      ? "自动跟读：已开启（新消息自动滚到最新，点击改为手动滑动）"
      : "自动跟读：已关闭（新消息不自动上顶，点右下角「N 条新消息」或自己往下滑）";
  }
  $("btn-follow").addEventListener("click", () => {
    S.follow = !S.follow;
    localStorage.setItem("wcd.follow", S.follow ? "1" : "0");
    refreshFollowBtn();
    if (S.follow) {
      S.userAwayBottom = false;
      if (nearBottom()) scrollToBottom(false, true);   // 已经在底部：立刻贴到底，恢复跟读
      pillRefresh();
    }
    toast(S.follow ? "已开启自动跟读：新消息自动滚到最新" : "已关闭自动跟读：新消息不再自动上顶，需手动滑动");
  });
  function refreshNoticeBtn() {
    const b = $("btn-notice");
    b.classList.toggle("active", S.hideFraud);
    b.title = S.hideFraud ? "防诈提醒已隐藏（点击显示）" : "防诈提醒显示中（点击隐藏）";
  }
  $("btn-notice").addEventListener("click", () => {
    S.hideFraud = !S.hideFraud;
    localStorage.setItem("wcd.hidefraud", S.hideFraud ? "1" : "0");
    refreshNoticeBtn();
    applyCompaction();
    toast(S.hideFraud ? "已隐藏防诈提醒" : "已恢复显示防诈提醒");
  });
  function refreshPtimeBtn() {
    $("btn-ptime").classList.toggle("active", S.ptime);
    listEl.classList.toggle("show-ptime", S.ptime);
  }
  $("btn-ptime").addEventListener("click", () => {
    S.ptime = !S.ptime;
    localStorage.setItem("wcd.ptime", S.ptime ? "1" : "0");
    refreshPtimeBtn();
    toast(S.ptime ? "已显示精确时间（右上角）" : "已隐藏精确时间");
  });
  function refreshBubbleBtn() {
    $("btn-bubble").classList.toggle("active", S.bubble);
    listEl.classList.toggle("show-bubble", S.bubble);
  }
  $("btn-bubble").addEventListener("click", () => {
    S.bubble = !S.bubble;
    localStorage.setItem("wcd.bubble", S.bubble ? "1" : "0");
    refreshBubbleBtn();
    toast(S.bubble ? "已开启消息气泡" : "已关闭消息气泡");
  });
  function refreshAttitudeBtn() {
    $("btn-attitude").classList.toggle("active", S.attitude);
    listEl.classList.toggle("show-attitude", S.attitude);
  }
  $("btn-attitude").addEventListener("click", () => {
    S.attitude = !S.attitude;
    localStorage.setItem("wcd.attitude", S.attitude ? "1" : "0");
    refreshAttitudeBtn();
    toast(S.attitude ? "已显示消息表态" : "已隐藏消息表态");
  });
  function refreshNameColorBtn() {
    const b = $("btn-namecolor");
    const on = S.nameColor === "color";
    b.classList.toggle("active", on);
    b.title = on ? "人名颜色：彩色（点击切换为深灰）" : "人名颜色：深灰（点击切换为彩色）";
  }
  function applyNameColor() {
    listEl.querySelectorAll(".msg .m-name[data-sid], .msg .m-regroup-tag[data-sid]").forEach((n) => {
      n.style.color = S.nameColor === "color" ? colorFor(n.dataset.sid) : "";
    });
  }
  $("btn-namecolor").addEventListener("click", () => {
    S.nameColor = S.nameColor === "color" ? "gray" : "color";
    localStorage.setItem("wcd.namecolor", S.nameColor);
    refreshNameColorBtn();
    applyNameColor();
    toast(S.nameColor === "color" ? "人名颜色：彩色" : "人名颜色：深灰");
  });
  // ── 左栏折叠 / 展开 ──────────────────────────────────
  function applySidebar() {
    const collapsed = localStorage.getItem("wcd.sidebar") === "collapsed";
    $("app").classList.toggle("side-collapsed", collapsed);
    $("side-expand").classList.toggle("hidden", !collapsed);
    scheduleSticky(60);   // 主区宽度变化后重算悬浮头像
  }
  $("side-collapse").addEventListener("click", () => {
    localStorage.setItem("wcd.sidebar", "collapsed");
    applySidebar();
    $("side-expand").title = "展开群列表";
  });
  $("side-expand").addEventListener("click", () => {
    localStorage.setItem("wcd.sidebar", "open");
    applySidebar();
  });
  $("btn-notify").addEventListener("click", async () => {
    if (S.notif) { S.notif = false; localStorage.setItem("wcd.notif", "0"); refreshNotifyBtn(); toast("已关闭桌面通知"); return; }
    if (typeof Notification === "undefined") { toast("当前浏览器不支持通知"); return; }
    const p = await Notification.requestPermission();
    if (p === "granted") { S.notif = true; localStorage.setItem("wcd.notif", "1"); toast("已开启桌面通知（页面隐藏时提醒）"); }
    else toast("浏览器未授权通知权限");
    refreshNotifyBtn();
  });

  // ── 搜索入口 / 快捷键 ──────────────────────────────────
  $("btn-load-top").addEventListener("click", loadOlder);
  $("global-search").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      openPanel("search");
      $("s-q").value = e.target.value;
      S.searchCursor = null;
      runSearch(false);
    }
  });
  document.addEventListener("keydown", (e) => {
    const lbOpen = !$("lightbox").classList.contains("hidden");
    if (lbOpen) {
      const act = document.activeElement;
      const tag = (act && act.tagName) || "";
      const typing = tag === "INPUT" || tag === "TEXTAREA" || !!(act && act.isContentEditable);
      const zoomOn = lbzActive();
      const inLong = zoomOn && lbz.long;
      if (!typing && inLong && (e.key === "ArrowUp" || e.key === "ArrowDown"
          || e.key === "PageUp" || e.key === "PageDown" || e.key === "Home" || e.key === "End")) {
        // 长图：上下方向键 / 翻页键直接滚图（原生滚动容器，滚轮也是它）
        const st = $("lb-stage");
        e.preventDefault();
        if (st) {
          if (e.key === "Home") st.scrollTop = 0;
          else if (e.key === "End") st.scrollTop = st.scrollHeight;
          else {
            const page = e.key === "PageUp" || e.key === "PageDown";
            const step = page ? st.clientHeight * 0.9 : 90;
            const up = e.key === "ArrowUp" || e.key === "PageUp";
            st.scrollTop += up ? -step : step;
          }
        }
      } else if (!typing && zoomOn && lbzZoomed() && String(e.key).indexOf("Arrow") === 0) {
        // 放大状态：方向键平移图片（Shift 加速）
        const step = e.shiftKey ? 240 : 90;
        const dx = e.key === "ArrowLeft" ? step : (e.key === "ArrowRight" ? -step : 0);
        const dy = e.key === "ArrowUp" ? step : (e.key === "ArrowDown" ? -step : 0);
        e.preventDefault();
        lbz.tx += dx; lbz.ty += dy;
        lbzClamp(); lbzPaint(false);
      } else if (!typing && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
        e.preventDefault();
        lbNav(e.key === "ArrowLeft" ? -1 : 1);
      }
      if (!typing && zoomOn && (e.key === "+" || e.key === "=" || e.key === "-" || e.key === "_" || e.key === "0")) {
        e.preventDefault();
        if (e.key === "0") lbzReset(true);
        else if (e.key === "+" || e.key === "=") lbzZoomTo(lbz.s * 1.35, window.innerWidth / 2, window.innerHeight / 2, true);
        else lbzZoomTo(lbz.s / 1.35, window.innerWidth / 2, window.innerHeight / 2, true);
      }
    }
    if (e.key === "Escape") {
      if (lbOpen) return closeLightbox();
      pfCardHide();
      if (S.panel) closePanel();
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      S.panel === "search" ? $("s-q").focus() : openPanel("search");
    }
  });

  // ── 灯箱 ───────────────────────────────────────────────
  let lbToken = 0, lbCtl = null, lbObjURL = "";
  // 灯箱图集：消息图片 / 微博链接附图 / 撤回存档各自成圈，左右翻页互不串联
  const lbGal = { items: [], idx: -1 };
  function lbBuildGallery(el) {
    let pool;
    if (el.classList.contains("c-thumb")) {
      pool = [...listEl.querySelectorAll(".c-thumb")];          // 微博链接附图圈
    } else if (el.classList.contains("ra-img")) {
      const box = el.closest(".recall-archive");                // 撤回存档圈（限于同一存档盒内）
      pool = box ? [...box.querySelectorAll(".ra-img")] : [el];
    } else {
      pool = [...listEl.querySelectorAll(".m-image")];          // 消息图片圈
    }
    pool = pool.filter((n) => n.getClientRects().length);       // 跳过被折叠/隐藏的
    // 按消息时间排序（合并双栏的 DOM 顺序是按栏分组的，需还原为时间顺序）
    const gts = (n) => {
      const m = n.closest(".msg, .msg-system");
      return m && m.dataset.ts ? Number(m.dataset.ts) : 0;
    };
    pool.sort((a, b) => gts(a) - gts(b));
    if (!pool.includes(el)) pool.push(el);
    lbGal.items = pool.map((n) => ({
      el: n,
      url: n.classList.contains("c-thumb") ? (n.dataset.large || n.src) : n.src,
      live: n.dataset.live || null,
    }));
    const i = lbGal.items.findIndex((x) => x.el === el);
    lbGal.idx = i >= 0 ? i : 0;
  }
  function lbUpdateChrome() {
    const n = lbGal.items.length, i = lbGal.idx;
    const multi = n > 1;
    $("lb-prev").classList.toggle("hidden", !multi);
    $("lb-next").classList.toggle("hidden", !multi);
    $("lb-prev").classList.toggle("disabled", i <= 0);
    $("lb-next").classList.toggle("disabled", i >= n - 1);
    const cnt = $("lb-count");
    cnt.classList.toggle("hidden", !multi);
    cnt.textContent = multi ? (i + 1) + " / " + n : "";
    const it = lbGal.items[i];
    $("lb-jump").classList.toggle("hidden", !(it && it.el && it.el.closest(".msg, .msg-system")));
  }
  function lbNav(d) {
    const i2 = lbGal.idx + d;
    if (i2 < 0 || i2 >= lbGal.items.length) return;
    lbGal.idx = i2;
    lbUpdateChrome();
    const it = lbGal.items[i2];
    if (it) lbLoad(it.url, it.live);
  }
  function lbJumpToMsg() {
    const it = lbGal.items[lbGal.idx];
    if (!it || !it.el) return;
    const msg = it.el.closest(".msg, .msg-system");
    if (!msg) return;
    closeLightbox();
    scrollToMsg(msg);
    msg.classList.add("flash");
    setTimeout(() => msg.classList.remove("flash"), 1900);
  }
  // ── 实况照片（live photo）：悬停预览 + 灯箱播放 ──────────────
  // 视频与徽标必须严格贴在**图片实际 border-box**上，不能按 grid 量：
  // `.m-images.has-live` 是 width:fit-content，但图片的 `max-width:min(300px,100%)`
  // 在固有尺寸计算时百分比退化成 auto，列够宽时 grid 会比图片宽出一截
  // （实测 360px 的正文容器里 grid=360、img=300），旧实现按 grid 铺视频右侧就多出 60px。
  function attachLive(grid, url) {
    grid.classList.add("has-live");
    const img = grid.querySelector("img.m-image") || grid.querySelector("img");
    const badge = el("span", "live-badge", "◉ 实况");
    grid.appendChild(badge);
    let vid = null, errs = 0, active = false, ro = null, gen = 0;
    if (!img) return;

    // 图片 border-box 相对 grid 内边（绝对定位的包含块原点）的偏移与尺寸
    const geom = () => {
      if (!img.isConnected) return null;
      const gr = grid.getBoundingClientRect(), ir = img.getBoundingClientRect();
      if (!ir.width || !ir.height) return null;
      return {
        x: ir.left - (gr.left + (grid.clientLeft || 0)),
        y: ir.top - (gr.top + (grid.clientTop || 0)),
        w: ir.width, h: ir.height,
        gh: grid.clientHeight,
      };
    };
    // 徽标同样贴图片左下角（测量口径一致）：没视频/没悬停时也要摆对，所以与 place 解耦
    const placeBadge = () => {
      const g = geom();
      if (!g) return;
      badge.style.left = (g.x + 8) + "px";
      badge.style.bottom = Math.max(0, g.gh - (g.y + g.h) + 8) + "px";
    };
    // 幂等、可重复调用：尺寸/旋转/偏移每次都按当前实测值整份写入（resize、图片加载、
    // 悬停中途换栏宽都会重新校准）。旋转判据用「照片自身」宽高比而不是容器比例。
    const place = () => {
      if (!vid || !active) return;
      const g = geom();
      if (!g) return;
      placeBadge();
      const vw = vid.videoWidth, vh = vid.videoHeight;
      const nw = img.naturalWidth, nh = img.naturalHeight;
      const cr = (nw && nh) ? nw / nh : g.w / g.h;   // 照片自身宽高比
      // 实况视频常带 rotation matrix（例如 -90°：存储 1728×1296 横着放，实际是竖屏拍摄）。
      // 部分浏览器（尤其 HEVC + 硬件解码）不会应用这个旋转，画面就被横着叠加到竖屏照片上。
      // 视频宽高比与照片互逆 ⇒ 浏览器没吃到旋转，用 CSS 转回来。
      // 正方形视频（如 1440×1440 + rotation -90）转 90° 尺寸不变、无从判断，一律不插手。
      let rot = false;
      if (vw && vh) {
        const vr = vw / vh;
        rot = Math.abs(vr - 1) >= 0.02 && Math.abs(vr * cr - 1) <= 0.12;
      }
      if (rot) {
        // 旋转 90°：元素自身宽高互换、绕图片中心摆放，旋转后的外接矩形正好等于图片矩形
        vid.style.width = g.h + "px";
        vid.style.height = g.w + "px";
        vid.style.left = (g.x + (g.w - g.h) / 2) + "px";
        vid.style.top = (g.y + (g.h - g.w) / 2) + "px";
        vid.style.transform = "rotate(90deg)";
      } else {
        vid.style.width = g.w + "px";
        vid.style.height = g.h + "px";
        vid.style.left = g.x + "px";
        vid.style.top = g.y + "px";
        vid.style.transform = "none";
      }
      vid.style.transformOrigin = "center center";
    };
    // 观察器只在「有效悬停」期间挂着：退出/出错立刻断开，不留监听泄漏
    const arm = () => {
      window.addEventListener("resize", sync);
      img.addEventListener("load", sync);
      if (typeof ResizeObserver === "function") {
        ro = new ResizeObserver(sync);
        ro.observe(img);
        ro.observe(grid);
      }
    };
    const disarm = () => {
      window.removeEventListener("resize", sync);
      img.removeEventListener("load", sync);
      if (ro) { ro.disconnect(); ro = null; }
    };
    // 播放失败/节点被切群移除时释放当前覆盖层（只动这一个视频，不影响下一轮）
    const release = () => {
      disarm();
      const v = vid;
      vid = null;
      if (!v) return;
      try { v.pause(); } catch (e) {}
      try { v.remove(); } catch (e) {}
    };
    // 切群/重渲染会把 img/grid 从 DOM 摘掉，且不会触发 mouseleave：
    // resize / RO 回调里一旦发现节点已断开，就收起并释放，避免后台继续播放。
    const sync = () => {
      if (!img.isConnected || !grid.isConnected) { hide(); return; }
      place();
    };
    if (img.complete) placeBadge();
    else img.addEventListener("load", placeBadge, { once: true });
    // 微博的实况视频是「照片 + 拍摄后的 1.5 秒」：照片本身对应第 0 帧。
    // 之前从 50% 处起播，那时镜头已经移动，画面会相对照片明显偏移。
    const show = () => {
      if (errs >= 2 || active) return;             // 防重入：一次悬停只起播一次
      if (!img.isConnected || !grid.isConnected) return;
      active = true;
      const my = ++gen;                            // 本轮播放的代号
      if (!vid) {
        vid = document.createElement("video");
        const v = vid;
        v.className = "live-overlay";
        v.muted = true; v.loop = true; v.playsInline = true; v.preload = "none";
        v.src = url;
        v.addEventListener("error", () => {
          errs++;
          if (v !== vid) { try { v.remove(); } catch (e) {} return; }  // 旧视频的迟到事件
          active = false;
          gen++;
          release();
        });
        v.addEventListener("loadedmetadata", place);
        grid.appendChild(v);
      }
      vid.style.display = "";
      place();
      if (vid.paused) {   // 每次（重新）开始播放：先回到照片对应时刻，保证首帧与图片完全重合
        try { vid.currentTime = 0; } catch (e) {}
      }
      let p = null;
      try { p = vid.play(); } catch (e) { p = null; }
      // play() 被拒绝（自动播放策略/解码失败）且没有 media error 事件时，
      // 旧实现会留下静止的覆盖层。只处理「本轮仍然是 active」的拒绝：
      // 若用户已移出、或已经开始了新一轮播放，就不能误伤新视频。
      if (p && p.catch) {
        p.catch(() => {
          if (my !== gen || !active) return;
          active = false;
          release();
        });
      }
      arm();
    };
    const hide = () => {
      active = false;
      gen++;                                       // 使上一轮 play() 的迟到拒绝失效
      disarm();
      if (!vid) return;
      try { vid.pause(); } catch (e) {}
      vid.style.display = "none";
    };
    // 只认图片本身：grid 比图片宽时（见上）右侧空白不该触发播放
    img.addEventListener("mouseenter", show);
    img.addEventListener("mouseleave", hide);
  }
  function lbVideoStop() {
    const v = $("lightbox-video");
    if (!v) return;
    try { v.pause(); } catch (e) {}
    try { v.onloadedmetadata = null; } catch (e) {}
    try { v.removeAttribute("src"); } catch (e) {}
    try { v.load(); } catch (e) {}
  }
  function showLightbox(url, liveUrl, el) {
    if (el) lbBuildGallery(el);
    else { lbGal.items = [{ el: null, url, live: liveUrl || null }]; lbGal.idx = 0; }
    if (!lbGal.items.length) { lbGal.items = [{ el: el || null, url, live: liveUrl || null }]; lbGal.idx = 0; }
    lbUpdateChrome();
    const it = lbGal.items[lbGal.idx];
    lbLoad(it.url, it.live);
  }
  // ── 灯箱大图解码缓存 ─────────────────────────────────────
  // 旧实现关灯箱时 revoke 掉 Blob URL，再点开同一张又要 fetch → 切块 → 建 Blob → 整张重新解码，
  // 48MP / 30MB 的图能明显“卡一下”（实测点开后 120–240ms 才有画面，中间是空白 + “加载中…”）。
  // 现在按 URL 缓存 Blob URL（LRU + 总字节封顶），关灯箱时保留 src 与 blob：
  // 同一张再点开直接命中，连 <img src> 都不用重设 —— 等于零传输、零解码、无空白帧。
  const LB_BLOBS = new Map();      // url -> {objUrl, bytes}
  let lbBlobBytes = 0;
  const LB_BLOB_MAX_BYTES = 96 * 1024 * 1024;   // 约 3 张 30MB 原图 / 十几张普通照片
  const LB_BLOB_MAX_N = 12;

  function lbBlobPick(url) {
    const hit = LB_BLOBS.get(url);
    if (!hit) return "";
    LB_BLOBS.delete(url);      // 命中即刷新 LRU 顺序（Map 保持插入序）
    LB_BLOBS.set(url, hit);
    return hit.objUrl;
  }

  function lbBlobKeep(url, objUrl, bytes) {
    if (!url || !objUrl) return;
    const old = LB_BLOBS.get(url);
    if (old) {
      if (old.objUrl === objUrl) return;
      try { URL.revokeObjectURL(old.objUrl); } catch (e) {}
      lbBlobBytes -= old.bytes;
      LB_BLOBS.delete(url);
    }
    LB_BLOBS.set(url, { objUrl, bytes: bytes || 0 });
    lbBlobBytes += bytes || 0;
    const shown = lbzImg ? lbzImg.getAttribute("src") : "";
    for (const [k, v] of LB_BLOBS) {
      if ((lbBlobBytes <= LB_BLOB_MAX_BYTES && LB_BLOBS.size <= LB_BLOB_MAX_N) || LB_BLOBS.size <= 1) break;
      if (v.objUrl === shown) continue;          // 正在显示的那张不回收
      try { URL.revokeObjectURL(v.objUrl); } catch (e) {}
      lbBlobBytes -= v.bytes;
      LB_BLOBS.delete(k);
    }
  }

  async function lbLoad(url, liveUrl) {
    const box = $("lightbox"), img = $("lightbox-img");
    const prog = $("lightbox-progress"), pct = $("lightbox-pct"), bar = $("lightbox-bar");
    const my = ++lbToken;
    if (lbCtl) { try { lbCtl.abort(); } catch (e) {} }
    const ctl = (lbCtl = new AbortController());
    clearTimeout(lbCloseTimer);
    // 命中解码缓存：不 fetch、不重建 Blob、不重新解码；同一张连 src 都不重设（无空白帧）
    const hitBlob = liveUrl ? "" : lbBlobPick(url);
    if (hitBlob) {
      lbObjURL = hitBlob;
      hideSticky();
      if (lbz.long) {
        lbz.long = false;
        box.classList.remove("lb-long");
        img.style.width = ""; img.style.maxWidth = "";
      }
      $("lightbox-open").href = url;
      box.classList.remove("hidden");
      prog.classList.add("hidden");
      // 上一张可能是实况照片（视频层盖在图片上）：命中缓存这条早退路径也必须收掉视频、恢复图片可见
      const lvid2 = $("lightbox-video");
      if (lvid2) lvid2.classList.add("hidden");
      lbVideoStop();
      img.classList.remove("hidden");
      if (lbzImg && lbzImg.getAttribute("src") === hitBlob && lbzImg.naturalWidth > 0) {
        lbzSetup();                       // 已经解码好，直接摆位
      } else {
        img.onload = () => { if (my !== lbToken) return; prog.classList.add("hidden"); lbzSetup(); };
        img.src = hitBlob;
      }
      return;
    }
    if (lbObjURL) lbObjURL = "";          // 只丢指针，Blob URL 由 LB_BLOBS 统一回收
    img.removeAttribute("src");
    hideSticky();   // 灯箱打开时不显示列表的悬浮头像
    // 上一张可能是长图：先退回普通布局，否则新图会按长图样式闪一下
    if (lbz.long) {
      lbz.long = false;
      box.classList.remove("lb-long");
      img.style.width = ""; img.style.maxWidth = "";
    }
    lbzReset(false);
    lbzShow(false);
    $("lightbox-open").href = liveUrl || url;
    box.classList.remove("hidden");
    const lvid = $("lightbox-video");
    if (liveUrl) {
      // 实况照片：灯箱直接播放短视频（点击图片是用户手势，允许带声自动播放）
      // 从视频中段（照片对应时刻）开始，首帧即与图片重合
      lbVideoStop();
      img.classList.add("hidden");
      prog.classList.add("hidden");
      if (lvid) {
        lvid.classList.remove("hidden");
        lvid.src = liveUrl;
        lvid.onloadedmetadata = () => {
          try { lvid.currentTime = 0; } catch (e) {}   // 照片 = 第 0 帧，从头播才与静图对齐
        };
        try { const p = lvid.play(); if (p && p.catch) p.catch(() => {}); } catch (e) {}
      }
      return;
    }
    if (lvid) lvid.classList.add("hidden");
    lbVideoStop();
    img.classList.remove("hidden");
    // 工具条/提示条等图load完由 lbzSetup() 再显示：长图不该先闪一下缩放条
    prog.classList.remove("hidden");
    prog.classList.add("indet");
    bar.style.width = "";
    pct.textContent = "加载中…";
    let lastPct = -1;
    const showPct = (n) => {
      if (n === lastPct) return;
      lastPct = n;
      prog.classList.remove("indet");
      bar.style.width = n + "%";
      pct.textContent = n + "%";
    };
    img.onload = () => {
      if (my !== lbToken) return;
      prog.classList.add("hidden");
      lbzSetup();          // 定模式（长图走滚动，普通图走缩放）+ 复位
    };
    img.onerror = () => {
      if (my !== lbToken) return;
      prog.classList.add("hidden");
    };
    try {
      const resp = await fetch(url, { signal: ctl.signal });
      if (!resp.ok) throw new Error("HTTP " + resp.status);
      const total = parseInt(resp.headers.get("Content-Length") || "0", 10) || 0;
      const ctype = resp.headers.get("Content-Type") || "image/jpeg";
      if (!resp.body || !resp.body.getReader || !total) {
        // 未知长度：不确定进度，整体拿完再显示
        const blob = await resp.blob();
        if (my !== lbToken) return;
        lbObjURL = URL.createObjectURL(blob);
        img.src = lbObjURL;
        return;
      }
      const reader = resp.body.getReader();
      const chunks = [];
      let got = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (my !== lbToken) { try { reader.cancel(); } catch (e) {} return; }
        if (done) break;
        chunks.push(value);
        got += value.length;
        showPct(Math.min(99, Math.round((got / total) * 100)));
      }
      if (my !== lbToken) return;
      showPct(100);
      const blob = new Blob(chunks, { type: ctype });
      lbObjURL = URL.createObjectURL(blob);
      lbBlobKeep(url, lbObjURL, blob.size);
      img.src = lbObjURL;
    } catch (e) {
      if (my !== lbToken || (e && e.name === "AbortError")) return;
      // 回退：交给 img 直载（可能命中缓存），保持不确定进度
      prog.classList.add("indet");
      pct.textContent = "加载中…";
      bar.style.width = "";
      img.src = url;
    }
  }
  // ── 灯箱缩放 / 平移 ─────────────────────────────────────
  // 交互按业界常规：滚轮以光标为中心缩放、放大后拖动平移、双击切换 1:1、
  // 右下角 − / % / + 按钮，键盘 +/-、0、方向键（放大时平移，未放大时翻页）。
  // 缩放口径：lbz.s = 原图像素比（1 = 100%，即 1 个原图像素对 1 个 CSS 像素）。
  // 打开时 s = lbz.fit（"适应窗口"的比例）——长图这里会是个位百分比，这才是实话：
  // 旧实现把"适应窗口"当 100%，一张 1179×14288 的长截图显示 66px 宽也写 100%，
  // 且放大上限按 fit 算 8 倍 → 最大 526px，永远到不了原图像素（用户报"点开是小图"）。
  const LBZ_MAX_ABS = 4;       // 普通图最大放到原图 400%
  const LBZ_MAX_FIT = 8;       // 但要保证相对"适应窗口"至少能放 8 倍（小图放得更大）
  const LB_LONG_RATIO = 2.5;   // 高/宽 ≥ 2.5 且高过一屏 → 当长图：适应宽度 + 原生滚动
  const lbz = { s: 1, fit: 1, zoomMax: 8, long: false, tx: 0, ty: 0,
                baseW: 0, baseH: 0, natW: 0, natH: 0, drag: null, moved: 0, movedAtEnd: 0 };
  const lbzImg = $("lightbox-img");
  let lbCloseTimer = 0;   // 单击关闭延迟（用于区分双击）

  function lbzActive() {
    return !!lbzImg && !lbzImg.classList.contains("hidden")
      && !$("lightbox").classList.contains("hidden");
  }
  function lbzSyncBase() {
    if (!lbzImg) return;
    lbz.natW = lbzImg.naturalWidth || 0;
    lbz.natH = lbzImg.naturalHeight || 0;
    lbz.baseW = lbzImg.clientWidth || 0;
    lbz.baseH = lbzImg.clientHeight || 0;
    // fit = "适应窗口"对应的原图像素比；小图（原图比窗口小）就是 1
    lbz.fit = lbz.natW && lbz.baseW ? Math.min(1, lbz.baseW / lbz.natW) : 1;
    lbz.zoomMax = lbz.long ? 1 : Math.max(LBZ_MAX_ABS, LBZ_MAX_FIT * lbz.fit);
  }
  // 长图的 fit：舞台宽度（扣掉左右留白）能放下多宽，最多到原图像素
  function lbzLongFit() {
    const st = $("lb-stage");
    const w = Math.max(120, (st ? st.clientWidth : window.innerWidth) - 24);
    return lbz.natW ? Math.min(1, w / lbz.natW) : 1;
  }
  // 长图不走 transform：直接把宽度写成"原图像素 × s"，剩下的交给浏览器原生滚动
  function lbzLongApply() {
    if (!lbzImg || !lbz.long) return;
    const st = $("lb-stage");
    const keep = st && st.scrollHeight > st.clientHeight
      ? st.scrollTop / (st.scrollHeight - st.clientHeight) : 0;
    lbzImg.style.width = Math.max(1, Math.round(lbz.natW * lbz.s)) + "px";
    lbzImg.style.maxWidth = "none";
    if (st) {
      const max = st.scrollHeight - st.clientHeight;
      st.scrollTop = Math.max(0, Math.round(keep * max));
    }
  }
  function lbzZoomed() {
    return !lbz.long && lbz.s > (lbz.fit || 1) * 1.005;
  }
  function lbzClamp() {
    // 放大后允许拖动；图片比视口小的轴也允许在视口内挪动（否则以光标为中心缩放会被强行拉回正中）。
    // 任何轴上都不允许把图片拖出视口。
    if (lbz.long || lbz.s <= (lbz.fit || 1) * 1.005) { lbz.tx = 0; lbz.ty = 0; return; }
    const t = lbz.fit ? lbz.s / lbz.fit : lbz.s;   // 实际 transform 倍率
    const mx = Math.abs(lbz.baseW * t - window.innerWidth) / 2;
    const my = Math.abs(lbz.baseH * t - window.innerHeight) / 2;
    lbz.tx = Math.min(mx, Math.max(-mx, lbz.tx));
    lbz.ty = Math.min(my, Math.max(-my, lbz.ty));
  }
  function lbzPaint(anim) {
    if (!lbzImg) return;
    if (lbz.long) {
      lbzImg.classList.remove("lb-anim", "zoomed", "dragging");
      lbzImg.style.transform = "";
    } else {
      const t = lbz.fit ? lbz.s / lbz.fit : lbz.s;
      lbzImg.classList.toggle("lb-anim", !!anim);
      lbzImg.style.transform = "translate3d(" + lbz.tx.toFixed(2) + "px," + lbz.ty.toFixed(2)
        + "px,0) scale(" + t.toFixed(4) + ")";
      lbzImg.classList.toggle("zoomed", lbzZoomed());
    }
    const out = $("lb-zoom-out"), inn = $("lb-zoom-in"), lab = $("lb-zoom-reset");
    if (out) out.disabled = lbz.s <= (lbz.fit || 1) + 0.0001;
    if (inn) inn.disabled = lbz.s >= (lbz.zoomMax || 1) - 0.0001;
    if (lab) lab.textContent = Math.round(lbz.s * 100) + "%";
  }
  function lbzHint() {
    const h = $("lb-hint");
    if (!h) return;
    h.textContent = lbz.long
      ? "长图 " + lbz.natW + "×" + lbz.natH + " · 滚轮上下滚动 · Esc 关闭"
      : "滚轮缩放 · 拖动平移 · 双击 1:1";
  }
  function lbzReset(anim) {
    lbz.s = lbz.fit || 1; lbz.tx = 0; lbz.ty = 0;
    if (lbz.long) {
      lbzLongApply();
      const st = $("lb-stage");
      if (st) st.scrollTop = 0;
    }
    lbzPaint(anim);
  }
  function lbzZoomTo(s1, cx, cy, anim) {
    const lo = lbz.fit || 1, hi = lbz.zoomMax || 1;
    s1 = Math.min(hi, Math.max(lo, s1));
    const s0 = lbz.s;
    if (Math.abs(s1 - s0) < 0.0005) return;
    if (lbz.long) { lbz.s = s1; lbzLongApply(); lbzPaint(anim); return; }
    // transform-origin 是图片中心（= 视口中心）：让光标下的内容点缩放后仍在光标下
    const t0 = lbz.fit ? s0 / lbz.fit : s0;
    const t1 = lbz.fit ? s1 / lbz.fit : s1;
    const dx = cx - window.innerWidth / 2;
    const dy = cy - window.innerHeight / 2;
    const ix = (dx - lbz.tx) / t0;
    const iy = (dy - lbz.ty) / t0;
    lbz.s = s1;
    lbz.tx = dx - ix * t1;
    lbz.ty = dy - iy * t1;
    lbzClamp();
    lbzPaint(anim);
  }
  // 图片加载完成后定模式：长图 → 适应宽度 + 原生滚动；普通图 → transform 缩放
  function lbzSetup() {
    if (!lbzImg) return;
    const lb = $("lightbox"), st = $("lb-stage");
    lb.classList.remove("lb-long");
    lbzImg.style.width = ""; lbzImg.style.maxWidth = ""; lbzImg.style.transform = "";
    lbz.natW = lbzImg.naturalWidth || 0;
    lbz.natH = lbzImg.naturalHeight || 0;
    lbz.long = !!lbz.natW && (lbz.natH / lbz.natW) >= LB_LONG_RATIO
      && lbz.natH > window.innerHeight * 1.1;
    if (lbz.long) {
      lb.classList.add("lb-long");
      lbz.fit = lbzLongFit();
      lbz.zoomMax = 1;              // 长图最多到原图像素（再放也没有更多细节）
      lbz.s = lbz.fit; lbz.tx = 0; lbz.ty = 0;
      lbzLongApply();
      if (st) st.scrollTop = 0;
      lbzPaint(false);
    } else {
      lbzSyncBase();
      lbzReset(false);
    }
    lbzHint();
    lbzShow(true);
  }
  function lbzToggle100() {
    if (!lbzActive()) return;
    // 长图：在"适应宽度"和 100% 原图之间切
    if (lbz.long) {
      lbzZoomTo(lbz.s > lbz.fit + 0.0001 ? lbz.fit : 1,
        window.innerWidth / 2, window.innerHeight / 2, true);
      return;
    }
    if (lbz.s > lbz.fit * 1.005) { lbzReset(true); return; }
    // 已经贴在原图像素上（小图）时给 2 倍，保持"点一下就看细节"的手感
    const target = lbz.fit >= 0.99 ? Math.min(lbz.zoomMax, 2) : 1;
    lbzZoomTo(target, window.innerWidth / 2, window.innerHeight / 2, true);
  }
  function lbzShow(on) {
    const z = $("lb-zoom"), h = $("lb-hint");
    if (z) z.classList.toggle("hidden", !on || lbz.long);   // 长图靠原生滚动，不需要缩放工具条
    if (h) h.classList.toggle("hidden", !on);
    if (lbzImg && !on) {
      lbzImg.classList.remove("zoomed", "dragging");
      lbzImg.style.transform = "";
    }
  }

  $("lightbox").addEventListener("wheel", (e) => {
    if (!lbzActive() || lbz.long) return;   // 长图：滚轮就是滚动
    e.preventDefault();
    const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    lbzZoomTo(lbz.s * Math.exp(-dy * 0.0015), e.clientX, e.clientY, false);
  }, { passive: false });
  $("lb-zoom-in").addEventListener("click", (e) => {
    e.stopPropagation();
    if (lbzActive()) lbzZoomTo(lbz.s * 1.5, window.innerWidth / 2, window.innerHeight / 2, true);
  });
  $("lb-zoom-out").addEventListener("click", (e) => {
    e.stopPropagation();
    if (lbzActive()) lbzZoomTo(lbz.s / 1.5, window.innerWidth / 2, window.innerHeight / 2, true);
  });
  $("lb-zoom-reset").addEventListener("click", (e) => { e.stopPropagation(); lbzToggle100(); });
  window.addEventListener("resize", () => {
    if (!lbzActive()) return;
    if (lbz.long) {
      const wasFit = Math.abs(lbz.s - lbz.fit) < 0.0015;   // 原本就是"适应宽度"→ 跟着窗口重算
      lbz.fit = lbzLongFit();
      lbz.s = wasFit ? lbz.fit : Math.min(lbz.zoomMax, Math.max(lbz.fit, lbz.s));
      lbzLongApply(); lbzPaint(false); lbzHint();
      return;
    }
    lbzSyncBase(); lbzClamp(); lbzPaint(false);
  });

  if (lbzImg) {
    lbzImg.addEventListener("pointerdown", (e) => {
      lbz.movedAtEnd = 0;
      if (e.button !== 0 || !lbzActive() || !lbzZoomed()) return;   // 长图/未放大：不接管拖动
      lbz.drag = { id: e.pointerId, x: e.clientX, y: e.clientY, tx: lbz.tx, ty: lbz.ty };
      lbz.moved = 0;
      try { lbzImg.setPointerCapture(e.pointerId); } catch (err) {}
      lbzImg.classList.add("dragging");
      lbzImg.classList.remove("lb-anim");
      e.preventDefault();
    });
    lbzImg.addEventListener("pointermove", (e) => {
      const d = lbz.drag;
      if (!d || e.pointerId !== d.id) return;
      const dx = e.clientX - d.x, dy = e.clientY - d.y;
      lbz.moved = Math.max(lbz.moved, Math.abs(dx) + Math.abs(dy));
      lbz.tx = d.tx + dx;
      lbz.ty = d.ty + dy;
      lbzClamp();
      lbzPaint(false);
    });
    const lbzEndDrag = (e) => {
      const d = lbz.drag;
      if (!d || (e && e.pointerId !== d.id)) return;
      lbz.drag = null;
      lbz.movedAtEnd = lbz.moved;
      lbzImg.classList.remove("dragging");
    };
    lbzImg.addEventListener("pointerup", lbzEndDrag);
    lbzImg.addEventListener("pointercancel", lbzEndDrag);
    lbzImg.addEventListener("dblclick", (e) => {
      if (!lbzActive()) return;
      e.preventDefault();
      clearTimeout(lbCloseTimer);   // 双击＝缩放，取消"单击关闭"
      if (lbz.long) { lbzToggle100(); return; }
      if (lbz.s > lbz.fit * 1.005) { lbzReset(true); return; }
      const target = lbz.fit >= 0.99 ? 2 : 1;   // 小图放大 2 倍，普通大图给 1:1
      lbzZoomTo(target, e.clientX, e.clientY, true);
    });
  }

  function closeLightbox() {
    lbToken++;
    clearTimeout(lbCloseTimer);
    if (lbCtl) { try { lbCtl.abort(); } catch (e) {} lbCtl = null; }
    $("lightbox").classList.add("hidden");
    lbz.long = false;
    $("lightbox").classList.remove("lb-long");
    lbzImg.style.width = ""; lbzImg.style.maxWidth = "";
    lbzReset(false);
    lbzShow(false);
    // 不清 <img src>、不 revokeObjectURL：同一张图再点开直接命中 LB_BLOBS（回收交给 LRU）
    $("lightbox-progress").classList.add("hidden");
    lbVideoStop();
    lbObjURL = "";
    lbGal.items = []; lbGal.idx = -1;
    scheduleSticky(30);   // 关闭灯箱后恢复列表悬浮头像
  }
  $("lightbox").addEventListener("click", (e) => {
    if (e.target.closest && e.target.closest("#lb-zoom")) return;   // 缩放工具条不触发关闭
    if (e.target.id === "lightbox" || e.target.id === "lb-stage") { closeLightbox(); return; }
    if (e.target.id === "lightbox-img") {
      if (lbz.long) return;                                         // 长图：读长图时点图不关（Esc/✕/背景关）
      if (lbz.movedAtEnd > 6) { lbz.movedAtEnd = 0; return; }       // 拖动结束的 click，不当作关闭
      if (lbzZoomed()) return;                                      // 放大状态点图不关闭
      // 单图不放大时点击关闭；延迟 230ms 以区分双击（双击＝放大，不关闭）
      clearTimeout(lbCloseTimer);
      lbCloseTimer = setTimeout(closeLightbox, 230);
    }
  });
  $("lightbox-close").addEventListener("click", closeLightbox);
  $("lb-prev").addEventListener("click", () => lbNav(-1));
  $("lb-next").addEventListener("click", () => lbNav(1));
  $("lb-jump").addEventListener("click", lbJumpToMsg);

  // ── 启动 ───────────────────────────────────────────────
  // 表情映射本地兜底：后端临时不可用/响应慢时也能立刻出图标（下一次拉取后自动更新）
  function emojiSeedFromLS() {
    try {
      const ls = JSON.parse(localStorage.getItem("wcd.emoji") || "null");
      if (Array.isArray(ls)) ls.forEach((x) => { if (x && x.p && x.u) S.emoji[x.p] = x.u; });
    } catch (e) {}
  }

  // 表情映射晚于首屏渲染到达（boot 3.5s 竞速超时/后端慢）：回填已渲染 DOM
  function refreshEmojiDom() {
    if (!listEl.children.length) return;
    // ① 表态 chips：按 mid 重新取表态数据、重新套映射
    listEl.querySelectorAll(".msg[data-mid] .m-atts").forEach((d) => {
      const mid = String((d.closest(".msg") || {}).dataset ? d.closest(".msg").dataset.mid : "");
      const m = (S.items || []).find((x) => String(x.mid) === mid);
      const atts = S.attOv.get(mid) || (m && m.attitudes) || [];
      if (atts.length) d.innerHTML = atts.slice(0, 12).map(attChipHtml).join("");
    });
    // ② 正文里残留的 [短语] / :code 文本 → 表情图（仅处理含可映射 token 的文本节点）
    const hasTok = (v) => {
      const ms = v.match(/\[[^\[\]\n]{1,24}\]/g);
      if (ms && ms.some((x) => S.emoji[x])) return true;
      const cm = v.match(/:([a-zA-Z_][a-zA-Z0-9_]{0,24})(?![a-zA-Z0-9_])/);
      return !!(cm && S.emoji["[" + cm[1] + "]"]);
    };
    const walker = document.createTreeWalker(listEl, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => (hasTok(n.nodeValue || "") ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT),
    });
    const nodes = [];
    let nd;
    while ((nd = walker.nextNode())) nodes.push(nd);
    nodes.forEach((t) => {
      const p = t.parentElement;
      if (!p || !p.closest || !p.closest(".m-text, .ra-text, .ra-own")) return;
      if (p.closest("a, .mention")) return;
      const html = richText(t.nodeValue || "");
      if (html === esc(t.nodeValue || "")) return;
      const span = document.createElement("span");
      span.innerHTML = html;
      t.replaceWith(...span.childNodes);
    });
  }

  async function loadEmotions() {
    try {
      const d = await api("/api/emotions");
      const items = d.items || [];
      if (!items.length) return;
      items.forEach((x) => { S.emoji[x.p] = x.u; });
      try { localStorage.setItem("wcd.emoji", JSON.stringify(items)); } catch (e) {}
      refreshEmojiDom();
    } catch (e) {}
  }

  // ── 工具栏自适应折叠 ────────────────────────────────────
  // 15 个按钮在窄窗口放不下：按可用宽度从末尾往前收进「更多」菜单；
  // 另有手动收起/展开按钮，收起后只留一个 » ，状态记忆在 localStorage。
  const TOOLS_LS = "wcd.toolscollapsed";
  let toolsCollapsed = false;
  try { toolsCollapsed = localStorage.getItem(TOOLS_LS) === "1"; } catch (e) {}

  function toolBtns() {
    return Array.from(document.querySelectorAll(".chat-actions .tool-btn:not(.tools-ctrl)"));
  }

  function closeToolsMenu() {
    const m = $("tools-menu");
    if (m) m.hidden = true;
    const b = $("btn-tools-more");
    if (b) { b.setAttribute("aria-expanded", "false"); b.classList.remove("active"); }
  }

  // 菜单项按当前被隐藏的按钮动态生成；点击转发到原按钮，active 状态实时读取
  function renderToolsMenu() {
    const menu = $("tools-menu");
    const more = $("btn-tools-more");
    if (!menu || !more) return;
    const hiddenBtns = toolBtns().filter((b) => b.hidden);
    menu.innerHTML = "";
    if (!hiddenBtns.length) { menu.hidden = true; return; }
    hiddenBtns.forEach((src) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "tool-btn" + (src.classList.contains("active") ? " active" : "");
      btn.title = src.title || "";
      btn.innerHTML = src.innerHTML;
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        if (src.tagName === "LABEL") {
          const inp = src.querySelector("input");
          if (inp) { try { inp.showPicker ? inp.showPicker() : inp.click(); } catch (e) { inp.click(); } }
        } else {
          src.click();
        }
        closeToolsMenu();
      });
      menu.appendChild(btn);
    });
  }

  // 面板用 fixed 定位，跟随「更多」按钮的位置（header 外，不会被工具栏裁切）
  function positionToolsMenu() {
    const m = $("tools-menu");
    const more = $("btn-tools-more");
    if (!m || !more || m.hidden) return;
    const r = more.getBoundingClientRect();
    m.style.top = Math.round(r.bottom + 10) + "px";
    m.style.right = Math.round(window.innerWidth - r.right) + "px";
  }

  function layoutTools() {
    const bar = document.querySelector(".chat-actions");
    const more = $("btn-tools-more");
    const coll = $("btn-tools-collapse");
    if (!bar || !more || !coll) return;
    const btns = toolBtns();
    const GAP = 6;

    // 先全部显示，否则 offsetWidth 为 0，测不出真实宽度
    btns.forEach((b) => { b.hidden = false; });
    coll.hidden = false;
    more.hidden = false;

    if (toolsCollapsed) {
      btns.forEach((b) => { b.hidden = true; });
      more.hidden = true;
      coll.classList.add("collapsed");
      coll.title = "展开工具栏";
      coll.setAttribute("aria-expanded", "false");
      closeToolsMenu();
      return;
    }

    coll.classList.remove("collapsed");
    coll.title = "收起工具栏";
    coll.setAttribute("aria-expanded", "true");

    // justify-content:flex-end 让溢出发生在左侧，scrollWidth 量不到——
    // 改为按元素实测宽度累加（含 gap），与容器可用宽度比较。
    const widthOf = (els) =>
      els.reduce((s, e) => s + e.offsetWidth, 0) + Math.max(0, els.length - 1) * GAP;
    const avail = bar.clientWidth + 1;   // 1px 容差吸收亚像素误差

    // 情况 A：全部按钮 + 收起按钮即可放下，不需要「更多」
    if (widthOf([...btns, coll]) <= avail) {
      more.hidden = true;
      const menu = $("tools-menu");
      if (menu) menu.innerHTML = "";
      closeToolsMenu();
      return;
    }

    // 情况 B：需要「更多」占位，从末尾往前收，直到放得下
    let vis = btns.slice();
    let guard = 0;
    while (vis.length && widthOf([...vis, more, coll]) > avail && guard++ < 80) {
      vis[vis.length - 1].hidden = true;
      vis = vis.slice(0, -1);
    }
    more.hidden = false;
    renderToolsMenu();
    positionToolsMenu();
  }

  function bindTools() {
    const more = $("btn-tools-more");
    const coll = $("btn-tools-collapse");
    if (!more || !coll) return;
    more.addEventListener("click", (e) => {
      e.stopPropagation();
      const m = $("tools-menu");
      const willOpen = m.hidden;
      if (willOpen) {
        renderToolsMenu();
        m.hidden = false;
        more.classList.add("active");
        positionToolsMenu();
      } else {
        m.hidden = true;
        more.classList.remove("active");
      }
      more.setAttribute("aria-expanded", willOpen ? "true" : "false");
    });
    coll.addEventListener("click", (e) => {
      e.stopPropagation();
      toolsCollapsed = !toolsCollapsed;
      try { localStorage.setItem(TOOLS_LS, toolsCollapsed ? "1" : "0"); } catch (err) {}
      layoutTools();
    });
    document.addEventListener("click", (e) => {
      if (!e.target.closest("#tools-menu") && !e.target.closest("#btn-tools-more")) closeToolsMenu();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") closeToolsMenu();
    });
    if (window.ResizeObserver) {
      const ro = new ResizeObserver(() => {
        if (ro._raf) cancelAnimationFrame(ro._raf);
        ro._raf = requestAnimationFrame(layoutTools);
      });
      const bar = document.querySelector(".chat-actions");
      if (bar) ro.observe(bar);
    }
    window.addEventListener("resize", layoutTools);
    layoutTools();
  }

  // ── 发送消息（对齐网页版聊天）────────────────────────────
  // 网页版的行为照搬：Enter 发送 / Ctrl+Enter 换行；表情是 [短语] 文本；
  // 图片 25MB、文件 100MB、视频 100MB / 5 分钟；发完立刻上屏。
  // 本工具的差异只有两处：合并视图要先选发到哪个群；上下文视图里也能发。
  const CP = {
    enabled: false,
    gid: 0,                 // 合并视图下的目标群（localStorage 记忆）
    busy: false,            // 正在发送文字
    pumping: false,         // 上传队列正在跑
    queue: [],              // [{file, kind}]
  };
  try { CP.gid = Number(localStorage.getItem("wcd.sendgid") || 0) || 0; } catch (e) {}

  function cpTargetGid() {
    if (S.merge) {
      const ids = S.mergeGids.map(Number);
      const saved = Number(CP.gid);
      return ids.includes(saved) ? saved : (ids[0] || 0);
    }
    return Number(S.current) || 0;
  }
  function cpSetTarget(value) {
    const gid = Number(value) || 0;
    // 合并视图里换发送目标 = 用户的新操作：此前入队的附件完成时不应再抢导航
    // （自动贴底/返回实时）。job.gid 仍在入队时固化，换目标只影响之后的批次。
    if (gid !== (Number(CP.gid) || 0)) readGen++;
    CP.gid = gid;
    try { localStorage.setItem("wcd.sendgid", String(CP.gid)); } catch (e) {}
    refreshComposer();
  }
  function cpVisible() {
    const box = $("composer");
    return !!(box && !box.classList.contains("hidden"));
  }
  function cpKindOf(file) {
    const name = String((file && file.name) || "").toLowerCase();
    const type = String((file && file.type) || "");
    if (/\.(mp4|m4v|mov)$/.test(name) || type.startsWith("video/")) return "video";
    if (/\.(jpe?g|png|gif|bmp|tiff?|heic|heif|webp)$/.test(name) || type.startsWith("image/")) return "image";
    return "file";
  }
  function cpKindName(kind) {
    return { image: "图片", file: "文件", video: "视频" }[kind] || "文件";
  }
  function cpSetStatus(msg, cls) {
    const el2 = $("cp-status");
    if (!el2) return;
    el2.textContent = msg || "";
    el2.className = cls || "";
  }
  function cpSyncSendBtn() {
    const btn = $("cp-send"), ta = $("cp-text");
    if (btn && ta) btn.disabled = CP.busy || !ta.value.trim();
  }
  function cpResize() {
    const ta = $("cp-text"), box = $("composer"), main = $("main");
    if (!ta || !box) return;
    const cs = getComputedStyle(ta);
    // scrollHeight 含 padding 但不含 border；box-sizing:border-box 下 height 含 border。
    // 少算这 2px 会让内容区永远矮 2px（差值吃掉底部 padding，看着放得下却出滚动条）。
    const border = (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.borderBottomWidth) || 0);
    const max = parseFloat(cs.maxHeight) || 168;
    ta.style.height = "auto";
    const full = (ta.scrollHeight || 38) + border;
    ta.style.height = Math.min(full, max) + "px";
    if (main && cpVisible()) {
      main.style.setProperty("--cp-h", Math.round(box.getBoundingClientRect().height) + "px");
    }
  }
  function cpFillTargets(sel) {
    const sig = S.mergeGids.join(",");
    if (sel.dataset.sig === sig && sel.options.length) {
      sel.value = String(cpTargetGid());
      return;
    }
    sel.innerHTML = S.mergeGids.map((gid) => {
      const g = groupById(gid);
      return `<option value="${esc(gid)}">${esc(g ? g.name : String(gid))}</option>`;
    }).join("");
    sel.dataset.sig = sig;
    sel.value = String(cpTargetGid());
  }
  function refreshComposer() {
    const box = $("composer");
    if (!box) return;
    const info = S.send || {};
    const target = cpTargetGid();
    const on = !!(info.enabled && target && S.groups.length);
    box.classList.toggle("hidden", !on);
    const main = $("main");
    if (main) main.classList.toggle("has-composer", on);
    if (!on) { cpCloseEmoji(); return; }
    const wrap = $("cp-target-wrap"), sel = $("cp-target");
    const useSel = !!S.merge;             // 合并视图（含合并上下文）要显式选目标群
    if (wrap) wrap.hidden = !useSel;
    if (useSel && sel) cpFillTargets(sel);
    const g = groupById(target);
    const ta = $("cp-text");
    if (ta) ta.placeholder = `发消息到「${g ? g.name : "本群"}」…（Enter 发送）`;
    const hint = $("cp-hint");
    if (hint) hint.textContent = "Enter 发送 · Ctrl+Enter 换行 · 可粘贴或拖入图片/文件";
    cpResize();
    cpSyncSendBtn();
  }

  // ── 发送的视图快照 ─────────────────────────────────────
  // 发送/上传都是异步的：发起时把「视图代次 + 布局身份」固定下来，完成后只有视图
  // 仍是发起时那一个，才允许自动贴底/从上下文返回实时。切群、搜索、跳转都会
  // viewGen++，迟到的结果就只能落数据（并进对应群缓存），不能动当前阅读视图。
  function cpViewSnap(gid) {
    return {
      gen: viewGen,
      read: readGen,          // 同一视图里的主动阅读导航（就地跳转/换目标）也要作废自动贴底
      mode: S.mode,
      merge: !!S.merge,
      current: Number(S.current) || 0,
      gids: (S.mergeGids || []).map(Number).join(","),
      gid: Number(gid) || 0,
    };
  }
  function cpViewSame(snap) {
    if (!snap) return false;
    return snap.gen === viewGen
      && snap.read === readGen
      && snap.mode === S.mode
      && snap.merge === !!S.merge
      && snap.current === (Number(S.current) || 0)
      && snap.gids === (S.mergeGids || []).map(Number).join(",");
  }
  // 发送结果不在当前视图：并入对应群缓存（与 handleEvent 的「非当前群」分支同一口径），
  // 切回去消息就在；按 mid 去重，实时通道再推同一条也不会重复上屏。
  function cpCacheAdd(items, gid) {
    const push = (cache) => {
      if (!cache || !cache.mids || !Array.isArray(cache.items)) return;
      const fresh = (items || []).filter((m) => m && m.mid != null && !cache.mids.has(String(m.mid)));
      if (!fresh.length) return;
      fresh.forEach((m) => cache.mids.add(String(m.mid)));
      cache.items.push(...fresh);
      cache.pending = (cache.pending || 0) + fresh.length;
    };
    push(S.groupCache[Number(gid)]);
    if (S.merge && (S.mergeGids || []).some((x) => Number(x) === Number(gid))) {
      push(S.groupCache.merge);
    }
  }

  // 发完的消息立刻上屏（实时通道也会推同一条，靠 S.mids 去重）。
  // snap/allowStick：只有仍是发起时的视图（且用户没在写新草稿）才自动贴底；
  // 视图变了就只并缓存，不能让迟到的发送结果把当前阅读位置拽走。
  function cpReceive(items, gid, snap, allowStick) {
    const fresh = (items || []).filter((m) => m && m.mid && !S.mids.has(String(m.mid)));
    if (!fresh.length) return;
    const g = groupById(gid);
    if (g) { g.preview = previewText(fresh[fresh.length - 1]); g.last_ts = fresh[fresh.length - 1].ts; }
    const inView = S.merge ? S.mergeGids.includes(Number(gid)) : (Number(gid) === Number(S.current));
    if (inView && S.mode === "live" && !S.loading) {
      fresh.forEach((m) => S.mids.add(String(m.mid)));
      S.items.push(...fresh);
      const stick = allowStick !== false && cpViewSame(snap);
      appendLive(fresh, stick);
      if (stick) { scrollToBottom(false); scheduleMarkRead(); }
    } else {
      cpCacheAdd(fresh, gid);
    }
    renderGroups();
  }

  // 上下文视图里发完消息：回到最新（网页版发完也是滚到底）。
  // 但只在视图没变时执行：期间切群/搜索/跳转后，旧请求完成不能把视图拉回发送群。
  function cpReturnLive(gid, snap) {
    if (S.mode !== "context") return;
    if (snap && !cpViewSame(snap)) return;
    if (S.merge) selectMerge({ reason: "send", force: true });
    else selectGroup(Number(gid) || Number(S.current), { reason: "send", force: true });
  }

  async function cpSendText() {
    const ta = $("cp-text");
    if (!ta) return;
    const raw = ta.value;                 // 发出去的那一版草稿（用于判断期间有没有写新内容）
    const text = raw.trim();
    if (!text || CP.busy) return;
    const gid = cpTargetGid();
    if (!gid) return;
    const snap = cpViewSnap(gid);         // 发起时的视图：迟到的结果只能落回这里
    cpCloseEmoji();
    CP.busy = true; cpSyncSendBtn();
    cpSetStatus("发送中…", "busy");
    try {
      const d = await api("/api/send", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ gid, text }),
      });
      if (d && d.ok === false) throw new Error(d.error || "发送失败");
      // 等待期间用户可能已经在写下一句：只清「发出去的那一版」草稿。
      // 旧实现无条件 ta.value=""，会把等待期间输入的新草稿一起清掉。
      const sameDraft = ta.value === raw;
      if (sameDraft) ta.value = "";
      cpResize(); cpSyncSendBtn();
      const archivePending = !!d.archive_pending;
      cpSetStatus(archivePending ? "已发送（本地归档待补）" : "已发送",
                  archivePending ? "busy" : "ok");
      if (archivePending) {
        toast("消息已发出，但本地归档暂时失败，稍后同步会自动补齐；请勿重复发送", 8000);
      }
      if (d.item) cpReceive([d.item], gid, snap, sameDraft);
      if (sameDraft) cpReturnLive(gid, snap);   // 内部再校验视图没变
      setTimeout(() => { if (!CP.busy && !CP.pumping) cpSetStatus(""); }, 2600);
    } catch (e) {
      if (e.code === "send_unconfirmed") {
        // 上游可能已经收下了：不清草稿、不自动重发，先让用户去群里核对。
        cpSetStatus("发送结果待核对", "err");
        toast(e.message || "发送结果未确认，请到群里核对后再决定是否重发", 9000);
      } else {
        cpSetStatus(e.message || "发送失败", "err");
        toast("发送失败：" + (e.message || "未知错误"), 6000);
      }
    } finally {
      CP.busy = false; cpSyncSendBtn();
    }
  }

  function cpUploadOne(job) {
    return new Promise((resolve, reject) => {
      const f = job.file;
      const gid = Number(job.gid) || 0;      // 目标群在入队时已固化（见 cpQueueFiles）
      if (!gid) { reject(new Error("没有可发送的目标群")); return; }
      const url = `/api/send/upload?gid=${gid}&name=${encodeURIComponent(f.name || "file")}` +
                  `&kind=${encodeURIComponent(job.kind || "auto")}`;
      const xhr = new XMLHttpRequest();
      xhr.open("POST", url);
      xhr.upload.onprogress = (ev) => {
        if (!ev.lengthComputable) return;
        const pct = Math.round((ev.loaded / ev.total) * 100);
        cpSetStatus(`${cpKindName(job.kind)} ${f.name} · 上传 ${pct}%`, "busy");
      };
      xhr.upload.onload = () => cpSetStatus(`${cpKindName(job.kind)} ${f.name} · 发送中…`, "busy");
      xhr.onload = () => {
        let d = {};
        try { d = JSON.parse(xhr.responseText || "{}"); } catch (e) {}
        if (xhr.status >= 200 && xhr.status < 300 && d.ok) {
          const pending = !!d.archive_pending;
          cpSetStatus(`已发送${cpKindName(job.kind)}：${d.name || f.name}` +
                      (pending ? "（本地归档待补）" : ""), pending ? "busy" : "ok");
          if (pending) {
            toast(`${f.name} 已发出，但本地归档暂时失败，稍后同步会自动补齐；请勿重复发送`, 8000);
          }
          if (d.item) cpReceive([d.item], gid, job.view);
          resolve(d);
        } else {
          reject(new Error(d.error || `上传失败（HTTP ${xhr.status}）`));
        }
      };
      xhr.onerror = () => reject(new Error("网络错误，上传失败"));
      xhr.ontimeout = () => reject(new Error("上传超时"));
      xhr.send(f);
    });
  }

  async function cpPump() {
    if (CP.pumping) return;
    CP.pumping = true;
    let lastJob = null, ok = 0;
    try {
      while (CP.queue.length) {
        const job = CP.queue.shift();
        // 逐项发送只用 job.gid（入队时固化）。队列是异步逐条跑的，发送过程中
        // 切群/切合并目标只影响之后的批次，不能让已在排队的附件改发到别的群。
        if (!job || !job.gid) continue;
        try {
          await cpUploadOne(job);
          ok++;
          lastJob = job;
        } catch (e) {
          cpSetStatus(e.message || "发送失败", "err");
          toast("发送失败：" + (e.message || "未知错误"), 6000);
        }
      }
    } finally {
      CP.pumping = false;
    }
    // 队列跑完是否「返回实时」也按该批次发起时的视图判断：用户已经切到别的群/别的
    // 上下文时，后台上传完成不能把他拉回来（原来只认当前的 S.mode 就会拽走）。
    if (ok && lastJob && cpViewSame(lastJob.view)) cpReturnLive(lastJob.gid, lastJob.view);
    setTimeout(() => { if (!CP.busy && !CP.pumping) cpSetStatus(""); }, 4000);
  }

  function cpQueueFiles(files, kindHint) {
    const list = Array.from(files || []);
    if (!list.length) return;
    // 入队即固化目标群：队列是后台逐条异步发送的，发送过程中切群/切合并目标
    // 只影响之后的批次；如果每次取队列项都重新 cpTargetGid()，同一批附件会漂到
    // 不同群（实测 A.txt→111、切群后 B.txt→222）。没有有效目标就不入队。
    const gid = cpTargetGid();
    if (!gid) { toast("没有可发送的目标群，附件未发送"); return; }
    const view = cpViewSnap(gid);      // 这一批的发起视图：完成时据此判断能不能返回实时
    const info = S.send || {};
    const jobs = [];
    for (const f of list) {
      const kind = kindHint || cpKindOf(f);
      const lim = kind === "image" ? (info.max_image || 25 * 1048576)
        : kind === "video" ? (info.max_video || 100 * 1048576)
        : (info.max_file || 100 * 1048576);
      if (f.size > lim) {
        toast(`${f.name} 超过 ${Math.round(lim / 1048576)}MB 限制，已跳过`, 5200);
        continue;
      }
      if (!f.size) { toast(`${f.name} 是空文件，已跳过`); continue; }
      jobs.push({ file: f, kind, gid, view });
    }
    if (!jobs.length) return;
    CP.queue.push(...jobs);
    cpSetStatus(`排队 ${CP.queue.length} 个…`, "busy");
    cpPump();
  }

  // 表情：与网页版相同，插入 [短语]（发送时就是普通文字）
  function cpBuildEmoji() {
    const p = $("cp-emoji-panel");
    if (!p) return false;
    if (p.dataset.built === "1") return true;
    const keys = Object.keys(S.emoji || {});
    if (!keys.length) return false;
    p.innerHTML = keys.map((ph) => {
      const u = "/api/proxy?u=" + encodeURIComponent(S.emoji[ph]);
      return `<button type="button" class="cp-face" data-ph="${esc(ph)}" title="${esc(ph)}">` +
             `<img src="${esc(u)}" alt="${esc(ph)}" loading="lazy"></button>`;
    }).join("");
    p.dataset.built = "1";
    return true;
  }
  function cpCloseEmoji() {
    const p = $("cp-emoji-panel"), b = $("cp-emoji");
    if (p) p.classList.add("hidden");
    if (b) { b.classList.remove("active"); b.setAttribute("aria-expanded", "false"); }
  }
  function cpToggleEmoji() {
    const p = $("cp-emoji-panel"), b = $("cp-emoji");
    if (!p || !b) return;
    if (!p.classList.contains("hidden")) { cpCloseEmoji(); return; }
    if (!cpBuildEmoji()) {
      toast("表情还在加载，请稍后再试");
      loadEmotions().then(() => { if (cpBuildEmoji()) cpToggleEmoji(); }).catch(() => {});
      return;
    }
    p.classList.remove("hidden");
    b.classList.add("active");
    b.setAttribute("aria-expanded", "true");
  }
  function cpInsert(text) {
    const ta = $("cp-text");
    if (!ta) return;
    const s = ta.selectionStart == null ? ta.value.length : ta.selectionStart;
    const e = ta.selectionEnd == null ? s : ta.selectionEnd;
    ta.value = ta.value.slice(0, s) + text + ta.value.slice(e);
    const pos = s + text.length;
    ta.selectionStart = ta.selectionEnd = pos;
    ta.focus();
    cpResize(); cpSyncSendBtn();
  }

  function bindComposer() {
    const box = $("composer");
    if (!box) return;           // 旧版 index.html + 新版 app.js：绑定全部跳过，别炸初始化
    const ta = $("cp-text"), send = $("cp-send");

    send.addEventListener("click", cpSendText);
    ta.addEventListener("input", () => { cpResize(); cpSyncSendBtn(); });
    ta.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      if (e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;   // Ctrl/Shift+Enter 换行
      if (e.isComposing || e.keyCode === 229) return;                 // 输入法候选框
      e.preventDefault();
      cpSendText();
    });
    ta.addEventListener("paste", (e) => {
      const items = Array.from((e.clipboardData && e.clipboardData.items) || []);
      const files = items.filter((it) => it.kind === "file" && /^image\//.test(it.type))
        .map((it) => it.getAsFile()).filter(Boolean);
      if (!files.length) return;
      e.preventDefault();
      cpQueueFiles(files, "image");
    });

    $("cp-emoji").addEventListener("click", (e) => { e.stopPropagation(); cpToggleEmoji(); });
    $("cp-image").addEventListener("click", () => $("cp-image-input").click());
    $("cp-file").addEventListener("click", () => $("cp-file-input").click());
    $("cp-image-input").addEventListener("change", (e) => {
      cpQueueFiles(e.target.files, "image");
      e.target.value = "";
    });
    $("cp-file-input").addEventListener("change", (e) => {
      cpQueueFiles(e.target.files, "");      // 按扩展名判图片/视频/文件
      e.target.value = "";
    });

    const sel = $("cp-target");
    if (sel) sel.addEventListener("change", () => cpSetTarget(sel.value));

    const panel = $("cp-emoji-panel");
    if (panel) panel.addEventListener("click", (e) => {
      const b = e.target.closest(".cp-face");
      if (b && b.dataset.ph) cpInsert(b.dataset.ph);
    });
    document.addEventListener("mousedown", (e) => {
      if (!cpVisible()) return;
      const p = $("cp-emoji-panel");
      if (!p || p.classList.contains("hidden")) return;
      if (p.contains(e.target) || (e.target.closest && e.target.closest("#cp-emoji"))) return;
      cpCloseEmoji();
    });
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape") cpCloseEmoji();
    });

    // 拖文件进窗口 = 发送（拖拽期间只高亮，不拦截输入框自身的拖放）
    const main = $("main");
    let dragDepth = 0;
    main.addEventListener("dragenter", (e) => {
      if (!cpVisible() || !e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes("Files")) return;
      e.preventDefault(); dragDepth++; main.classList.add("cp-drag");
    });
    main.addEventListener("dragover", (e) => {
      if (!cpVisible() || !main.classList.contains("cp-drag")) return;
      e.preventDefault();
    });
    main.addEventListener("dragleave", () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (!dragDepth) main.classList.remove("cp-drag");
    });
    main.addEventListener("drop", (e) => {
      const on = main.classList.contains("cp-drag");
      dragDepth = 0; main.classList.remove("cp-drag");
      if (!on || !cpVisible()) return;
      e.preventDefault();
      const files = Array.from((e.dataTransfer && e.dataTransfer.files) || []);
      if (files.length) cpQueueFiles(files, "");    // 图片/视频/文件按扩展名分流
    });

    try {
      const ro = new ResizeObserver(() => cpResize());
      ro.observe(box);
    } catch (e) {}
    cpResize();
  }

  // ── 消息分享：勾选消息 → 生成一张图片 ───────────────────────────
  // 纯前端实现、无第三方库：图片/头像/表情都走 /api/proxy（同源）→ 转 data URL
  // → 拼一张独立 DOM 卡片 → 序列化成 SVG <foreignObject> → canvas → PNG。
  // 卡片自带一份 CSS（SHARE_CSS）并随卡片一起序列化，保证「量高度」和「光栅化」
  // 用的是同一套样式（页面上另有一份全局样式，SVG 里没有，必须自带）。
  const SC_W = 720;
  const SHARE = { on: false, sel: new Map(), anchor: null, busy: false, blob: null, fname: "", url: "" };
  const SC_DATA = new Map();      // url -> Promise<dataURL>（同一次生成内复用）

  const SHARE_CSS = `
.sc{width:720px;padding:26px 28px 18px;background:#fff;box-sizing:border-box;font-family:var(--font);color:var(--text)}
.sc *{box-sizing:border-box}
.sc-head{padding-bottom:13px;border-bottom:1px solid #ecedf1}
.sc-title{font-size:19px;font-weight:700;color:#14181d;line-height:1.42}
.sc-sub{margin-top:3px;font-size:12px;color:#8b929c}
/* 卡片用的是真正的 #msg-list：去掉限宽/左右内边距，并铺上聊天区底色——
   白色气泡靠这层灰底才看得出来（列表里它来自 #main 的 --bg） */
#msg-list.sc-list{max-width:none;margin:2px 0 0;padding:10px 6px 12px;position:relative;
  background:var(--bg);border-radius:10px}
.sc-foot{display:flex;justify-content:space-between;margin-top:16px;padding-top:11px;border-top:1px solid #ecedf1;font-size:11px;color:#b3b9c2}
/* 静态态：只在悬停/交互时才出现的东西，图片里要么常显、要么去掉 */
.sc-list .m-time{visibility:visible}
.sc-list .msg:hover{background:transparent}
.sc-list .msg,.sc-list .m-name,.sc-list .m-avatar,.sc-list .m-text .mention{cursor:default}
.sc-list .m-name:hover{text-decoration:none}
.sc-list .msg.target{background:transparent;animation:none}
/* 打码头像：数字灰圆点 */
.sc-avmask{background:#c3c9d1;color:#fff;display:flex;align-items:center;justify-content:center;font-size:15px;font-weight:700}
`;

  // 同源图片 → data URL（跨域/404 时抛错，由调用方降级）
  function scDataUrl(src) {
    if (!src) return Promise.reject(new Error("empty"));
    if (/^data:/i.test(src)) return Promise.resolve(src);
    if (SC_DATA.has(src)) return SC_DATA.get(src);
    const ac = typeof AbortController === "function" ? new AbortController() : null;
    const timer = ac ? setTimeout(() => ac.abort(), 12000) : 0;
    const p = fetch(src, { credentials: "same-origin", signal: ac ? ac.signal : undefined })
      .then((r) => { if (!r.ok) throw new Error("HTTP " + r.status); return r.blob(); })
      .then((b) => new Promise((res, rej) => {
        const fr = new FileReader();
        fr.onload = () => res(String(fr.result));
        fr.onerror = () => rej(new Error("read fail"));
        fr.readAsDataURL(b);
      }))
      .finally(() => { if (timer) clearTimeout(timer); });
    SC_DATA.set(src, p);
    p.catch(() => SC_DATA.delete(src));
    return p;
  }

  // ── 挑选模式 ───────────────────────────────────────────────
  function shareSelectableNodes() {
    return Array.from(listEl.querySelectorAll(".msg, .msg-system"))
      .filter((n) => n.dataset && n.dataset.mid);
  }
  function shareItemOf(mid) {
    return S.items.find((m) => String(m.mid) === String(mid)) || null;
  }
  function updateShareBar() {
    const n = SHARE.sel.size;
    $("sb-count").textContent = n ? `已选 ${n} 条` : "点消息勾选（Shift 连选）";
    $("sb-go").disabled = !n || SHARE.busy;
    $("sb-go").textContent = SHARE.busy ? "正在生成…" : "生成图片";
    $("sb-clear").disabled = !n;
    $("sb-all").disabled = !shareSelectableNodes().length;
  }
  function enterSharePick() {
    if (SHARE.on) { exitSharePick(); return; }        // 再点一次 = 退出
    if (!$("share-modal").classList.contains("hidden")) return;
    if (!S.current && !S.merge) { toast("先打开一个群聊"); return; }
    if (!shareSelectableNodes().length) { toast("当前视图没有可分享的消息"); return; }
    SHARE.on = true;
    SHARE.sel.clear();
    SHARE.anchor = null;
    document.body.classList.add("pick-mode");
    $("share-bar").classList.remove("hidden");
    $("btn-share").classList.add("active");
    try { $("share-mask").checked = localStorage.getItem("wcd.sharem") === "1"; } catch (e) {}
    updateShareBar();
  }
  function exitSharePick() {
    if (!SHARE.on) return;
    SHARE.on = false;
    SHARE.sel.clear();
    SHARE.anchor = null;
    document.body.classList.remove("pick-mode");
    const bar = $("share-bar");
    if (bar) bar.classList.add("hidden");
    $("btn-share").classList.remove("active");
    listEl.querySelectorAll(".picked").forEach((n) => n.classList.remove("picked"));
  }
  function pickOne(mid) {
    const item = shareItemOf(mid);
    const node = listEl.querySelector(`[data-mid="${CSS.escape(String(mid))}"]`);
    if (!item || !node) return false;
    SHARE.sel.set(String(mid), item);
    node.classList.add("picked");
    return true;
  }
  function unpickOne(mid) {
    const node = listEl.querySelector(`[data-mid="${CSS.escape(String(mid))}"]`);
    SHARE.sel.delete(String(mid));
    if (node) node.classList.remove("picked");
  }
  function togglePickNode(node, range) {
    const mid = String(node.dataset.mid || "");
    if (!mid || !shareItemOf(mid)) { toast("这条消息不在当前视图里"); return; }
    if (range && SHARE.anchor && SHARE.anchor !== mid) {
      const nodes = shareSelectableNodes();
      const a = nodes.findIndex((n) => String(n.dataset.mid) === SHARE.anchor);
      const b = nodes.indexOf(node);
      if (a >= 0 && b >= 0) {
        const want = !SHARE.sel.has(mid);            // 以点中的这条为准：它没选 → 整段选中
        const lo = Math.min(a, b), hi = Math.max(a, b);
        for (let i = lo; i <= hi; i++) {
          const id = String(nodes[i].dataset.mid || "");
          if (!id) continue;
          if (want) pickOne(id); else unpickOne(id);
        }
        SHARE.anchor = mid;
        updateShareBar();
        return;
      }
    }
    if (SHARE.sel.has(mid)) unpickOne(mid); else pickOne(mid);
    SHARE.anchor = mid;
    updateShareBar();
  }
  function pickVisible() {
    const box = sc.getBoundingClientRect();
    shareSelectableNodes().forEach((n) => {
      const r = n.getBoundingClientRect();
      if (r.bottom > box.top + 2 && r.top < box.bottom - 2) {
        const id = String(n.dataset.mid || "");
        if (id) pickOne(id);
      }
    });
    updateShareBar();
  }

  // ── 卡片构建（复用消息列表的渲染逻辑） ─────────────────────────
  // 做法：平行造一张「只装着选中消息」的列表 —— 同一个 #msg-list 样式作用域、
  // 直接调 renderMsg / runEl / daySepEl，然后把这棵树序列化进 SVG 出图。
  // 这样气泡、引用、图片宫格、文件卡、群主样式都由 style.css 决定：
  // 以后界面改样式，卡片自动跟上，不用再手抄一份 CSS。
  let SC_PAGE_CSS = null;
  let SC_STATIC = false;        // 渲染卡片期间关掉链接预览 / 视频探测这类异步增强

  // 打码序号：按首次出现顺序 1、2、3…
  // key 一律用 sender_id（拿不到才退回名字），这样「头像数字 / 昵称 / 正文里的 @昵称」
  // 说的是同一个人时拿到同一个号。
  function scMaskForKey(key, ctx) {
    if (!ctx.names.has(key)) ctx.names.set(key, ctx.names.size + 1);
    return ctx.names.get(key);
  }
  function scKeyOf(m) {
    return String(m.sender_id || String(m.sender_name || "").trim() || "?");
  }
  function scMaskIdx(m, ctx) { return scMaskForKey(scKeyOf(m), ctx); }

  // 页面样式表：先拉一次缓存起来（SVG 里没有页面 CSS，必须整份内联进卡片）
  function scPageCss() {
    if (!SC_PAGE_CSS) {
      SC_PAGE_CSS = fetch("/assets/style.css", { credentials: "same-origin" })
        .then((r) => (r.ok ? r.text() : ""))
        .catch(() => "");
    }
    return SC_PAGE_CSS;
  }
  function scStyleTag(text) {
    const st = document.createElement("style");
    st.textContent = text || "";
    return st;
  }

  // 列表里「只在悬停/交互时才出现」的东西：改成图片里该有的样子
  function scStaticTweaks(body) {
    body.querySelectorAll(".m-ptime, .q-jump, .recall-btn, .m-atts").forEach((n) => n.remove());
    body.querySelectorAll(".day-sep > span").forEach((sp) => {
      sp.textContent = String(sp.textContent || "").replace(/^(今天|昨天) · /, "");
    });
  }
  // 时间：统一显示在名字后面（列表里那是 hover 才出现的），按设置决定是否到秒
  function scStaticTimes(body, ptime) {
    body.querySelectorAll(".msg, .msg-system").forEach((node) => {
      const ts = Number(node.dataset.ts || 0);
      if (!ts) return;
      const t = node.querySelector(".m-time");
      if (t) {
        t.textContent = ptime ? fmtTimeSec(ts) : fmtTime(ts);
        t.style.visibility = "visible";
      }
    });
  }

  // ── 打码：在真实渲染出来的节点上改名字 ──
  function scMaskNameNode(node, m, ctx) {
    const label = "群友" + scMaskIdx(m, ctx);
    node.querySelectorAll(".m-name").forEach((n) => {
      n.textContent = label;
      n.style.color = "#4b5563";
    });
    // 正文/引用里的 @昵称
    node.querySelectorAll(".mention").forEach((n) => {
      const raw = String(n.textContent || "").replace(/^@/, "").trim();
      if (raw) n.textContent = "@" + ctx.mention(raw);
    });
    // 引用块的作者
    node.querySelectorAll(".q-author").forEach((n) => {
      const raw = String(n.textContent || "").replace(/[：:]\s*$/, "").trim();
      if (raw) n.textContent = ctx.mention(raw) + "：";
    });
  }
  // 系统/撤回/红包这类纯文本行：把已知人名整体换成群友N（长名字优先）
  function scMaskLooseText(root, ctx, extra) {
    const names = new Set([...(ctx.nameMap ? ctx.nameMap.keys() : []), ...(extra || [])]);
    // 别截断：成员表最多几百个名字，一次 indexOf 过滤的量级可以忽略；
    // 之前 slice(0,300) 会把短名字（4 字的）挤出去，导致「花小生鱼 撤回了一条消息」漏打码
    const list = [...names].filter((n) => n && n.length >= 2).sort((a, b) => b.length - a.length);
    if (!list.length) return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
    const texts = [];
    while (walker.nextNode()) texts.push(walker.currentNode);
    texts.forEach((tn) => {
      let v = tn.nodeValue;
      let hit = false;
      list.forEach((n) => { if (v.indexOf(n) >= 0) { v = v.split(n).join(ctx.mention(n)); hit = true; } });
      if (hit) tn.nodeValue = v;
    });
  }
  function scMaskAvatars(body, byMid, ctx) {
    body.querySelectorAll(".msg-run").forEach((run) => {
      const first = run.querySelector(".msg");
      const av = run.querySelector(".run-av .m-avatar");
      if (!first || !av) return;
      const m = byMid.get(String(first.dataset.mid));
      const label = m ? String(scMaskIdx(m, ctx)) : "?";
      const d = el("div", "m-avatar sc-avmask", esc(label));
      av.replaceWith(d);
    });
    // 双栏用的重组头像：卡片是单栏，直接去掉
    body.querySelectorAll(".msg .m-avatar").forEach((av) => av.remove());
  }

  async function buildShareCard(items, mask) {
    // 兜底排序：界面上 shareGenerate() 已经排过，调试钩子/其它调用可能没排
    items = items.slice().sort((a, b) => ((a.ts || 0) - (b.ts || 0))
      || (String(a.mid) < String(b.mid) ? -1 : 1));
    const ctx = {
      mask: !!mask,
      names: new Map(),
      nameMap: null,
      // 打码时把任意昵称换成「群友N」；解析不到的也给个号（宁可号码不完美，也不露真名）
      mention(name) {
        const raw = String(name || "").trim();
        if (!mask) return raw;
        const sid = ctx.nameMap ? ctx.nameMap.get(raw) : null;
        const n = sid != null ? scMaskForKey(String(sid), ctx) : scMaskForKey("mention:" + raw, ctx);
        return "群友" + n;
      },
    };

    if (mask) {
      const map = new Map();
      const add = (n, id) => {
        const nm = String(n || "").trim();
        if (!nm || id == null || String(id) === "0") return;
        if (!map.has(nm)) map.set(nm, String(id));
      };
      (S.items || []).forEach((m) => add(m.sender_name, m.sender_id));
      const gids = Array.from(new Set(items.map((m) => String(m.gid))));
      await Promise.all(gids.map(async (g) => {
        try {
          const d = await api(`/api/members?gid=${encodeURIComponent(g)}`);
          (d.items || []).forEach((u) => add(u.sender_name, u.sender_id));
        } catch (e) { /* 成员表拿不到就不解析，退回按名字分配号码 */ }
      }));
      ctx.nameMap = map;
      // 先按出场顺序给「真人消息」的发言人编号：卡片里从群友1 开始连续，
      // 之后正文里 @ 到的人再往后接（解析不到就按名字单独占号）
      items.forEach((m) => {
        const k = String(m.kind || "normal");
        if (k === "system" || k === "recall" || k === "redpacket") return;
        if (!m.sender_id) return;
        scMaskForKey(scKeyOf(m), ctx);
      });
    }

    const pageCss = await scPageCss();
    const card = el("div", "sc");
    // 主题变量：直接取 style.css 里默认（浅色）的 :root 块，写进卡片内联样式，
    // 这样 SVG 里（:root 变成 <svg>）变量照样能解析
    const rootBlock = /:root\s*\{([\s\S]*?)\}/.exec(pageCss || "");
    if (rootBlock) card.style.cssText = rootBlock[1].replace(/\s+/g, " ").trim();
    card.appendChild(scStyleTag(pageCss));      // 真·列表样式
    card.appendChild(scStyleTag(SHARE_CSS));    // 卡片外壳 + 静态覆盖

    const head = el("div", "sc-head");
    const multiGid = new Set(items.map((m) => String(m.gid))).size > 1;
    const gname = (gid) => {
      const g = (S.groups || []).find((x) => String(x.gid) === String(gid));
      return (g && (g.name || g.title)) || "";
    };
    head.appendChild(el("div", "sc-title", esc(multiGid ? "微博群聊" : (gname(items[0].gid) || "群聊"))));
    const dayTxt = (ts) => { const d = new Date(ts); return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`; };
    const t0 = items[0].ts, t1 = items[items.length - 1].ts;
    const range = (dayKey(t0) === dayKey(t1))
      ? `${dayTxt(t0)} ${fmtTime(t0)} – ${fmtTime(t1)}`
      : `${dayTxt(t0)} ${fmtTime(t0)} – ${dayTxt(t1)} ${fmtTime(t1)}`;
    head.appendChild(el("div", "sc-sub", esc(`${range} · 共 ${items.length} 条`)));
    card.appendChild(head);

    // 平行列表：同一个 id + 同样的 show-* class，样式完全走 style.css
    const body = el("div", "sc-list");
    body.id = "msg-list";
    if (S.bubble !== false) body.classList.add("show-bubble");

    const byMid = new Map(items.map((m) => [String(m.mid), m]));
    SC_STATIC = true;
    try {
      let prevDay = null, curRun = null, lastReal = null, sysSince = false;
      const multiDay = new Set(items.map((m) => dayKey(m.ts))).size > 1;
      items.forEach((m) => {
        const k = dayKey(m.ts);
        if (multiDay && k !== prevDay) body.appendChild(daySepEl(m.ts));
        prevDay = k;
        if (isSysKind(m)) {
          body.appendChild(renderMsg(m, true, false));
          curRun = null; sysSince = true;
          return;
        }
        const first = !lastReal || !sameGroup(lastReal, m);
        if (first) { curRun = runEl(m); body.appendChild(curRun); }
        else if (sysSince || !curRun) { curRun = runEl(m, true); body.appendChild(curRun); }
        curRun.appendChild(renderMsg(m, first, false));
        lastReal = m; sysSince = false;
      });
    } finally {
      SC_STATIC = false;
    }

    scStaticTweaks(body);
    scStaticTimes(body, !!S.ptime);
    if (mask) {
      scMaskAvatars(body, byMid, ctx);
      body.querySelectorAll(".msg").forEach((node) => {
        const m = byMid.get(String(node.dataset.mid));
        if (m) scMaskNameNode(node, m, ctx);
      });
      body.querySelectorAll(".msg-system .sys-inner").forEach((node) => {
        scMaskLooseText(node, ctx, items.map((m) => m.sender_name));
      });
    }
    card.appendChild(body);

    const foot = el("div", "sc-foot");
    foot.appendChild(el("span", null, esc("微博群聊 · " + dayTxt(Date.now()) + " " + fmtTime(Date.now()))));
    foot.appendChild(el("span", null, esc(items.length + " 条消息")));
    card.appendChild(foot);
    return card;
  }

  // 所有 <img> 内联成 data URL：SVG 里没有 base URL，任何相对路径都会加载失败
  async function inlineShareImgs(card) {
    const imgs = Array.from(card.querySelectorAll("img"));
    await Promise.all(imgs.map(async (im) => {
      im.removeAttribute("loading");
      im.removeAttribute("srcset");
      const src = im.getAttribute("src") || "";
      if (!src) { im.remove(); return; }
      try {
        im.setAttribute("src", await scDataUrl(src));
        // 代理偶尔会回一段解不出来的字节：头像降级成首字母圆点，别留个空白圆
        if (im.classList.contains("sc-av")) await im.decode();
      } catch (e) {
        if (im.classList.contains("sc-av")) {          // 头像挂了 → 首字母圆点
          const d = el("div", "sc-av sc-av-init", esc(im.dataset.fb || "群"));
          if (im.dataset.fbc) d.style.background = im.dataset.fbc;
          im.replaceWith(d);
        } else {
          im.remove();
        }
      }
    }));
  }

  async function renderShareImage(items, mask) {
    const card = await buildShareCard(items, mask);
    let host = document.getElementById("sc-host");
    if (!host) {
      host = el("div", null);
      host.id = "sc-host";
      document.body.appendChild(host);
    }
    host.appendChild(card);
    try {
      await inlineShareImgs(card);
      // 等图片解码：加 8s 上限，任何一张图挂住都不能把出图卡死
      await Promise.race([
        Promise.all(Array.from(card.querySelectorAll("img"))
          .map((im) => (im.decode ? im.decode().catch(() => {}) : Promise.resolve()))),
        new Promise((r) => setTimeout(r, 8000)),
      ]);
      try { await document.fonts.ready; } catch (e) {}

      const W = SC_W;
      const H = Math.ceil(card.getBoundingClientRect().height);
      if (!H || H < 60) throw new Error("卡片高度异常");
      const scale = H <= 6000 ? 2 : (H <= 12000 ? 1.5 : 1);
      if (H * scale > 32700) throw new Error("选中的消息太多，长图超过浏览器上限，请分批分享");

      card.setAttribute("xmlns", "http://www.w3.org/1999/xhtml");
      const xhtml = new XMLSerializer().serializeToString(card);
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`
        + `<foreignObject x="0" y="0" width="${W}" height="${H}">${xhtml}</foreignObject></svg>`;
      // 必须用 data: URL —— 实测这个 Edge 版本里 blob: URL 的 SVG 一律被当跨域，
      // drawImage 后 canvas 被污染、toBlob 直接抛 SecurityError（probe_taint.py 有对照）。
      const svgUrl = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
      const im = new Image();
      im.src = svgUrl;
      await im.decode();
      const cv = document.createElement("canvas");
      cv.width = Math.round(W * scale);
      cv.height = Math.round(H * scale);
      const g = cv.getContext("2d");
      g.fillStyle = "#ffffff";
      g.fillRect(0, 0, cv.width, cv.height);
      g.setTransform(scale, 0, 0, scale, 0, 0);
      g.drawImage(im, 0, 0, W, H);
      const blob = await new Promise((res, rej) => cv.toBlob((b) => (b ? res(b) : rej(new Error("canvas 导出失败"))), "image/png"));
      return { blob, w: cv.width, h: cv.height };
    } finally {
      card.remove();
      if (host && !host.childNodes.length) host.remove();
    }
  }

  // ── 预览 / 下载 / 复制 ─────────────────────────────────────
  function shareFname() {
    const d = new Date();
    const p = (n) => (n < 10 ? "0" + n : "" + n);
    return `微博聊天_${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}.png`;
  }
  function openShareModal(res, items) {
    if (SHARE.url) URL.revokeObjectURL(SHARE.url);
    SHARE.blob = res.blob;
    SHARE.fname = shareFname();
    SHARE.url = URL.createObjectURL(res.blob);
    const im = $("shm-img");
    im.src = SHARE.url;
    $("shm-title").textContent = `分享图片 · ${items.length} 条消息`;
    $("shm-info").textContent = `${res.w} × ${res.h} px · ${Math.max(1, Math.round(res.blob.size / 1024))} KB`;
    $("share-modal").classList.remove("hidden");
    $("shm-img").scrollIntoView({ block: "start" });
    $("share-modal").querySelector(".shm-stage").scrollTop = 0;
  }
  function closeShareModal() {
    $("share-modal").classList.add("hidden");
  }
  function shareDownload() {
    if (!SHARE.blob) return;
    const u = URL.createObjectURL(SHARE.blob);
    const a = document.createElement("a");
    a.href = u;
    a.download = SHARE.fname;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(u), 6000);
    toast("已保存：" + SHARE.fname);
  }
  async function shareCopy() {
    if (!SHARE.blob) return;
    try {
      if (!navigator.clipboard || !window.ClipboardItem) throw new Error("no clipboard");
      await navigator.clipboard.write([new ClipboardItem({ "image/png": SHARE.blob })]);
      toast("已复制，可直接粘贴到聊天窗口");
    } catch (e) {
      toast("复制失败：请在图片上右键「复制图片」", 4200);
    }
  }
  async function shareGenerate() {
    if (SHARE.busy) return;
    const items = Array.from(SHARE.sel.values())
      .sort((a, b) => (a.ts - b.ts) || (String(a.mid) < String(b.mid) ? -1 : 1));
    if (!items.length) { toast("先勾选要分享的消息"); return; }
    SHARE.busy = true;
    updateShareBar();
    try {
      const res = await renderShareImage(items, $("share-mask").checked);
      openShareModal(res, items);
    } catch (e) {
      console.error("[share]", e);
      toast("生成失败：" + (e && e.message ? e.message : e), 4600);
    } finally {
      SHARE.busy = false;
      updateShareBar();
    }
  }

  function bindShare() {
    const btn = $("btn-share");
    if (btn) btn.addEventListener("click", enterSharePick);
    const bar = $("share-bar");
    if (!bar) return;
    $("sb-all").addEventListener("click", pickVisible);
    $("sb-clear").addEventListener("click", () => {
      SHARE.sel.clear();
      listEl.querySelectorAll(".picked").forEach((n) => n.classList.remove("picked"));
      SHARE.anchor = null;
      updateShareBar();
    });
    $("sb-go").addEventListener("click", shareGenerate);
    $("sb-exit").addEventListener("click", () => exitSharePick());
    $("share-mask").addEventListener("change", (e) => {
      try { localStorage.setItem("wcd.sharem", e.target.checked ? "1" : "0"); } catch (err) {}
    });
    $("shm-close").addEventListener("click", closeShareModal);
    $("shm-back").addEventListener("click", closeShareModal);
    $("shm-dl").addEventListener("click", shareDownload);
    $("shm-copy").addEventListener("click", shareCopy);
    $("share-modal").addEventListener("click", (e) => {
      if (e.target === $("share-modal")) closeShareModal();   // 点遮罩关闭
    });

    // 挑选模式下，点消息只做勾选：捕获阶段截断，图片/链接/视频的点击一律不触发
    listEl.addEventListener("click", (e) => {
      if (!SHARE.on) return;
      const node = e.target.closest && e.target.closest(".msg, .msg-system");
      if (!node || !listEl.contains(node)) return;
      e.preventDefault();
      e.stopPropagation();
      togglePickNode(node, e.shiftKey);
    }, true);

    document.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      if (!$("share-modal").classList.contains("hidden")) {
        closeShareModal();
        e.stopPropagation();
        return;
      }
      if (SHARE.on) {
        exitSharePick();
        e.stopPropagation();
      }
    }, true);
  }

  // 调试钩子（沿用 __wcd 惯例）：直接渲染给定消息数组，方便验各种消息形态
  window.__wcd = window.__wcd || {};
  window.__wcd.share = {
    state: () => SHARE,
    card: (items, mask) => buildShareCard(items, mask),
    render: (items, mask) => renderShareImage(items, mask),
  };

  bindShare();

  bindComposer();

  async function boot() {
    applyTheme(S.theme);
    refreshNotifyBtn();
    refreshCompactBtn();
    refreshFollowBtn();
    refreshNoticeBtn();
    refreshPtimeBtn();
    refreshBubbleBtn();
    refreshAttitudeBtn();
    refreshNameColorBtn();
    applySidebar();
    bindTools();
    emojiSeedFromLS();                    // 先用本地缓存的映射兜底（秒出图标）
    await Promise.race([loadEmotions(), new Promise((r) => setTimeout(r, 3500))]);
    let boot;
    try { boot = await api("/api/bootstrap"); }
    catch (e) { document.body.innerHTML = '<div class="empty-state">后端未启动或数据库不可用</div>'; return; }
    S.groups = boot.groups || [];
    S.read = boot.read || {};
    S.owners = boot.owners || {};
    S.aiConf = boot.ai || null;
    S.send = boot.send || null;
    S.live = boot.live;
    // 合并视图：按群顺序分配配色（蓝 / 绿 / 紫 / 橙）
    const MG_COLORS = ["#4f8cff", "#2fb37e", "#c17cf2", "#e8a33d"];
    S.mergeGids = S.groups.map((g) => Number(g.gid));
    S.mergeGids.forEach((g, i) => { S.mgc[String(g)] = MG_COLORS[i % MG_COLORS.length]; });
    renderGroups(); setLive(S.live);
    refreshComposer();
    connectWS();
    // 空闲时预热画像列表：悬浮头像要立刻出卡片，不能让第一次 hover 去等接口往返
    const idlePf = window.requestIdleCallback || ((fn) => setTimeout(fn, 1200));
    idlePf(() => { loadProfiles().catch(() => {}); });
    const saved = localStorage.getItem("wcd.gid");
    if (saved === "merge" && S.mergeGids.length >= 2) {
      selectMerge({ reason: "boot" });
    } else {
      const g = S.groups.find((x) => String(x.gid) === saved) || S.groups[0];
      if (g) selectGroup(g.gid);
      else {
        listEl.innerHTML = '<div class="empty-state empty-guide">'
          + '<b>还没有配置要展示的群</b>'
          + '<div class="empty-guide-steps">'
          + '1. 双击项目里的 setup.bat（Windows）或 setup.command（macOS），粘贴自己的微博 Cookie，并勾选至少一个已加入的群<br>'
          + '2. 停止原服务，双击 start.bat（Windows）或 start.command（macOS）重新启动，再刷新页面<br>'
          + '3. 只想先看看界面：双击 demo.bat（Windows）或 demo.command（macOS），查看示例数据，无需账号'
          + '</div>'
          + '<div class="empty-guide-tip">也可以手动把群号填进 config.json 的 watched_gids，然后停止原服务，重新运行 start.bat（Windows）或 start.command（macOS）。</div>'
          + '</div>';
      }
    }
    // 第一次打开：说明「新消息不自动滚动」这个不常见的默认设置，
    // 否则新用户会以为实时消息没到（右下角胶囊才是入口）。
    try {
      if (S.groups.length && !localStorage.getItem("wcd.seen")) {
        localStorage.setItem("wcd.seen", "1");
        setTimeout(() => toast("小提示：新消息不会自动滚动，右下角会出现「N 条新消息」，点它即可查看；右上角工具栏可调整显示方式。", 9000), 1500);
      }
    } catch (e) { /* 隐私模式下 localStorage 可能不可用 */ }
  }

  boot();
})();
