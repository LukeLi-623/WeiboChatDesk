# -*- coding: utf-8 -*-
"""微博「发送」：群聊 / 私信的文字、图片、文件、视频、表情。

协议是 2026-11 用网页版聊天（api.weibo.com/chat）实测抓出来的，细节见
docs/SEND-PROTOCOL.md。要点：

* 文字：`POST /webim/groupchat/send_message.json`（media_type=0）
* 图片：`fileplatform/init.json`（dm_attachment_pic）→ 分片 `uploadx.json` → 发 media_type=1
* 文件：同上，type=dm_attachment_default → media_type=5，content=文件名
* 视频：`/webim/2/multimedia/init.json` → 分片 `up.video.weibocdn.com/2/multimedia/upload.json`
  （`X-Up-Auth` 头 + 每片 `sectioncheck`=该片 md5）→ media_type=10，封面 fid 放 annotations.video_pic_fid
* 表情就是文字：`[流鼻血]` 这样的短语，media_type=0
* 私信：`POST /webim/2/direct_messages/new.json`（uid=对方 uid；发给自己也行）

所有接口 HTTP 200 也可能是错误（`error_code=21301` = cookie 失效），必须看响应体。
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import shutil
import subprocess
import tempfile
import time
from pathlib import Path

import requests

from . import settings

log = logging.getLogger("weibochatdesk.send")

API = "https://api.weibo.com"
SOURCE = "209678993"
VIDEO_UPLOAD_URL = "https://up.video.weibocdn.com/2/multimedia/upload.json"

MEDIA_TEXT, MEDIA_IMAGE, MEDIA_FILE, MEDIA_VIDEO = 0, 1, 5, 10
MEDIA_NAMES = {MEDIA_IMAGE: "图片", MEDIA_FILE: "文件", MEDIA_VIDEO: "视频"}

# 网页版自己的上限：图片 25MB、文件 100MB、视频 100MB / 5 分钟
MAX_IMAGE = 25 * 1024 * 1024
MAX_FILE = 100 * 1024 * 1024
MAX_VIDEO = 100 * 1024 * 1024
MAX_VIDEO_SECS = 300

IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".gif", ".bmp", ".tif", ".tiff", ".heic", ".heif"}
VIDEO_EXTS = {".mp4", ".m4v", ".mov"}
# 网页版图片选择器只认这几种；HEIC/HEIF 先转 JPEG 再按图片发
_WEIBO_IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".gif", ".bmp", ".tif", ".tiff"}

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36")


class SendError(Exception):
    """发送失败（给界面看的消息）。"""
    code = "send_failed"

    def __init__(self, message: str, *, detail: str = ""):
        super().__init__(message)
        self.detail = detail


class CookieExpiredError(SendError):
    code = "cookie_expired"


class UnsupportedFile(SendError):
    code = "unsupported"


class SendUnconfirmed(SendError):
    """上游没有明确拒绝、但也没给消息 ID：结果未知，不能让界面当成功。"""

    code = "send_unconfirmed"


# ── 会话 / 请求 ──────────────────────────────────────────────


def _session(cookie: str | None = None) -> requests.Session:
    if cookie is None:
        cookie, _src = settings.read_cookie()
    if not cookie:
        raise CookieExpiredError("没有可用的微博 cookie：请重新运行 setup.bat（Windows）或 setup.command（macOS）更新 Cookie；"
                                 "如果使用外置 Cookie 文件，检查 config.json 的 cookie_env_path")
    s = requests.Session()
    s.verify = settings.tls_verify()
    s.headers.update({
        "User-Agent": UA,
        "Accept": "application/json, text/plain, */*",
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
        "Origin": API,
        "Referer": "https://api.weibo.com/chat",
        "Cookie": cookie,
    })
    return s


def _json_or_error(resp: requests.Response, what: str) -> dict:
    try:
        data = resp.json()
    except Exception:
        raise SendError(f"{what}失败：微博返回了非 JSON 响应（HTTP {resp.status_code}）",
                        detail=(resp.text or "")[:300])
    if not isinstance(data, dict):
        raise SendError(f"{what}失败：返回格式异常")
    if data.get("error_code") == 21301:
        raise CookieExpiredError("微博 cookie 已过期（error_code=21301）：请重新运行 setup.bat（Windows）或 setup.command（macOS）更新 Cookie；"
                                 "如果使用外置 Cookie 文件，检查 config.json 的 cookie_env_path")
    if resp.status_code >= 400:
        raise SendError(f"{what}失败：HTTP {resp.status_code}",
                        detail=str(data.get("error") or data)[:300])
    if data.get("error") and not data.get("result") and not data.get("id"):
        raise SendError(f"{what}失败：{data.get('error')}",
                        detail=f"error_code={data.get('error_code')}")
    return data


def sent_mid(data: dict) -> str:
    """从发送响应里取有效消息 ID（文档里 id / mid 都出现过）。"""
    if not isinstance(data, dict):
        return ""
    for key in ("id", "mid"):
        raw = data.get(key)
        if raw is None:
            continue
        s = str(raw).strip()
        if s.isdigit() and int(s) > 0:
            return s
    return ""


def _verify_sent(data: dict, what: str = "发送消息") -> dict:
    """最终发送响应验收（文字/附件/视频共用）。

    上传分片/初始化响应不适用：它们本来就不会带消息 ID（见 SEND-PROTOCOL）。
    - HTTP 200 也可能是失败：result=false / 非 0 error_code 都是明确拒绝；
    - 明确成功但没有任何消息 ID：不知道是否真发出去了 → SendUnconfirmed，
      界面要提示核对、不要自动重发，也不能报 ok。
    """
    err_code = data.get("error_code")
    reasons = []
    if err_code not in (None, "", 0, "0"):
        reasons.append(f"error_code={err_code}" + (
            f" {data.get('error')}" if data.get("error") else ""))
    res = data.get("result")
    if (res is False or res == 0
            or (isinstance(res, str) and res.strip().lower() in ("false", "0"))):
        reasons.append("result=false" + (
            f" {data.get('error')}" if data.get("error") else ""))
    if reasons:
        raise SendError(f"{what}失败：{'; '.join(reasons)}", detail=str(data)[:300])
    if not sent_mid(data):
        raise SendUnconfirmed(
            f"{what}结果未确认：微博没有返回消息 ID。请到群里核对是否已发出，"
            "确认没发出再重发（不要连续重试）",
            detail=str(data)[:300])
    return data


def _post(sess: requests.Session, url: str, data: dict, *, what: str,
          timeout: int = 30, params: dict | None = None) -> dict:
    try:
        r = sess.post(url, data=data, params=params, timeout=timeout)
    except requests.Timeout:
        raise SendError(f"{what}超时，请重试")
    except requests.RequestException as e:
        raise SendError(f"{what}失败：{type(e).__name__}", detail=str(e)[:200])
    return _json_or_error(r, what)


# ── 文件处理 ────────────────────────────────────────────────


def _md5_file(path: str) -> str:
    h = hashlib.md5()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _ffmpeg_bin() -> str:
    exe = shutil.which("ffmpeg") or ""
    if exe:
        return exe
    try:
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        return ""


def probe_video(path: str) -> tuple[int, int, float]:
    """(width, height, seconds)。ffprobe 优先，没有就用 ffmpeg -i 的 stderr 解析。"""
    probe = shutil.which("ffprobe")
    if probe:
        try:
            out = subprocess.run(
                [probe, "-v", "error", "-select_streams", "v:0",
                 "-show_entries", "stream=width,height:format=duration",
                 "-of", "json", path],
                capture_output=True, text=True, timeout=25).stdout
            d = json.loads(out or "{}")
            st = (d.get("streams") or [{}])[0]
            dur = float((d.get("format") or {}).get("duration") or 0)
            return int(st.get("width") or 0), int(st.get("height") or 0), dur
        except Exception:
            pass
    ff = _ffmpeg_bin()
    if not ff:
        return 0, 0, 0.0
    try:
        r = subprocess.run([ff, "-hide_banner", "-i", path],
                           capture_output=True, text=True, timeout=25)
        err = r.stderr or ""
        m = re.search(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)", err)
        dur = (int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3))) if m else 0.0
        m2 = re.search(r"Video:.*?(\d{2,5})x(\d{2,5})", err)
        w, h = (int(m2.group(1)), int(m2.group(2))) if m2 else (0, 0)
        return w, h, dur
    except Exception:
        return 0, 0, 0.0


def _extract_frame(path: str, out_jpg: str, at: float = 1.0) -> bool:
    ff = _ffmpeg_bin()
    if not ff:
        return False
    try:
        r = subprocess.run([ff, "-y", "-ss", f"{max(at, 0):.2f}", "-i", path,
                            "-frames:v", "1", "-q:v", "3", out_jpg],
                           capture_output=True, timeout=40)
        return r.returncode == 0 and os.path.isfile(out_jpg) and os.path.getsize(out_jpg) > 0
    except Exception:
        return False


def _to_mp4(path: str, workdir: str) -> str:
    """mov/m4v → mp4（微博只认 mp4）。没有 ffmpeg 就直接报错。"""
    ff = _ffmpeg_bin()
    if not ff:
        raise UnsupportedFile("这个视频格式需要 ffmpeg 转码成 mp4，但本机没有找到 ffmpeg")
    out = os.path.join(workdir, Path(path).stem + ".mp4")
    r = subprocess.run([ff, "-y", "-i", path, "-c:v", "libx264", "-preset", "veryfast",
                        "-crf", "23", "-c:a", "aac", "-movflags", "+faststart", out],
                       capture_output=True, timeout=900)
    if r.returncode != 0 or not os.path.isfile(out):
        raise UnsupportedFile("视频转 mp4 失败")
    return out


def _to_jpeg(path: str, workdir: str) -> str:
    """HEIC/HEIF → JPEG（微博图片上传不认 HEIC）。"""
    out = os.path.join(workdir, Path(path).stem + ".jpg")
    try:
        from .imaging import heic_to_jpeg, is_heif
        if is_heif(path):
            heic_to_jpeg(path, out)
            if os.path.isfile(out):
                return out
    except Exception as e:
        log.warning("heic_to_jpeg: %s", e)
    try:
        from PIL import Image
        im = Image.open(path).convert("RGB")
        im.save(out, "JPEG", quality=92)
        return out
    except Exception as e:
        raise UnsupportedFile(f"这张图片无法转成 JPEG：{e}")


def detect_kind(path: str) -> str:
    ext = Path(path).suffix.lower()
    if ext in VIDEO_EXTS:
        return "video"
    if ext in IMAGE_EXTS:
        return "image"
    return "file"


# ── 上传 ────────────────────────────────────────────────────


def _upload_attachment(sess: requests.Session, rid: int, is_group: bool,
                       path: str, name: str | None = None) -> str:
    """图片/文件：init → 分片 uploadx → fid。"""
    size = os.path.getsize(path)
    md5 = _md5_file(path)
    name = name or os.path.basename(path)
    init = _post(sess, f"{API}/webim/fileplatform/init.json", {
        "extprops": json.dumps({"uploadType": 3 if is_group else 1, "recipientId": rid},
                               separators=(",", ":")),
        "length": str(size),
        "name": name,
        "type": "dm_attachment_pic" if detect_kind(path) == "image" else "dm_attachment_default",
        "md5": md5,
        "check": md5,
        "source": SOURCE,
        "t": str(int(time.time() * 1000)),
    }, what="初始化上传")
    token = str(init.get("fileToken") or "")
    if not token:
        raise SendError("初始化上传失败：没有拿到 fileToken", detail=str(init)[:200])
    chunk = max(64, int(init.get("length") or 1024)) * 1024

    start, fid = 0, ""
    with open(path, "rb") as f:
        while start < size:
            blob = f.read(chunk)
            data = _upload_chunk(sess, token, start, blob, name, rid, size)
            if data.get("fid"):
                fid = str(data["fid"])
            start += len(blob)
    if not fid:
        raise SendError("上传完成但没有拿到 fid")
    return fid


def _upload_chunk(sess: requests.Session, token: str, start: int, blob: bytes,
                  name: str, rid: int, size: int) -> dict:
    try:
        r = sess.post(
            f"{API}/webim/uploadx.json",
            params={"source": SOURCE, "is_chunk": "1"},
            data={"source": SOURCE, "filelength": str(size), "filecheck": "",
                  "filetoken": token, "startloc": str(start),
                  "selectId": str(rid),
                  "percent": str(int(100 * (start + len(blob)) / max(size, 1)))},
            files={"file": (name, blob)},
            timeout=180)
    except requests.RequestException as e:
        raise SendError(f"上传失败：{type(e).__name__}", detail=str(e)[:200])
    return _json_or_error(r, "上传文件")


def _upload_video(sess: requests.Session, gid: int, path: str,
                  workdir: str, name: str | None = None) -> tuple[str, str]:
    """视频：返回 (video_fid, cover_fid)。cover_fid 可能为空。"""
    size = os.path.getsize(path)
    md5 = _md5_file(path)
    w, h, dur = probe_video(path)
    if dur > MAX_VIDEO_SECS + 1:
        raise SendError(f"视频不能超过 5 分钟（这条 {dur/60:.1f} 分钟）")
    props = {
        "raw_md5": md5, "video_type": "dm_video", "screenshot": 0,
        "width": w or 640, "height": h or 360, "duration": int(round(dur)) or 1,
        "dm_video_props": {"togid": gid, "touid": 0, "gid": 0},
    }
    init = _post(sess, f"{API}/webim/2/multimedia/init.json", {
        "extprops": json.dumps({"uploadType": 3, "recipientId": gid}, separators=(",", ":")),
        "length": str(size), "name": name or os.path.basename(path),
        "type": "dm_attachment_video", "md5": md5, "check": md5,
        "mediaprops": json.dumps(props, separators=(",", ":")),
        "source": SOURCE,
    }, what="初始化视频上传")
    auth = str(init.get("auth") or "")
    token = str(init.get("fileToken") or "")
    if not auth or not token:
        raise SendError("初始化视频上传失败", detail=str(init)[:200])
    chunk = max(64, int(init.get("length") or 4096)) * 1024

    start, fid = 0, ""
    with open(path, "rb") as f:
        while start < size:
            blob = f.read(chunk)
            params = {"source": SOURCE, "filelength": str(size), "filecheck": md5,
                      "filetoken": token, "startloc": str(start),
                      "selectId": str(gid),
                      "percent": str(int(100 * (start + len(blob)) / max(size, 1))),
                      "check": md5, "sectioncheck": hashlib.md5(blob).hexdigest()}
            try:
                r = sess.post(VIDEO_UPLOAD_URL, params=params, data=blob,
                              headers={"X-Up-Auth": auth,
                                       "Content-Type": "application/octet-stream"},
                              timeout=300)
            except requests.RequestException as e:
                raise SendError(f"视频分片上传失败：{type(e).__name__}", detail=str(e)[:200])
            data = _json_or_error(r, "视频分片上传")
            if data.get("fid"):
                fid = str(data["fid"])
            start += len(blob)
    if not fid:
        raise SendError("视频上传完成但没有拿到 fid")

    cover = ""
    shot = os.path.join(workdir, "cover.jpg")
    if _extract_frame(path, shot, at=min(1.0, max(dur / 3, 0.1))):
        try:
            cover = _upload_attachment(sess, gid, True, shot)
        except SendError as e:
            log.warning("视频封面跳过：%s", e)
    return fid, cover


# ── 发送 ────────────────────────────────────────────────────


def _send_group(sess: requests.Session, gid: int, payload: dict) -> dict:
    data = dict(payload)
    data.update({"id": str(gid), "source": SOURCE, "t": str(int(time.time() * 1000))})
    resp = _post(sess, f"{API}/webim/groupchat/send_message.json", data,
                 what="发送消息", timeout=25)
    # 文字、图片/文件、视频的最终发送都走这里：必须确认上游真的收下了
    return _verify_sent(resp, "发送消息")


def send_group_text(gid: int, text: str, cookie: str | None = None) -> dict:
    text = (text or "").strip()
    if not text:
        raise SendError("不能发送空消息")
    sess = _session(cookie)
    return _send_group(sess, gid, {
        "content": text, "media_type": str(MEDIA_TEXT), "is_encoded": "0",
        "setTimeout": "50",
    })


def _enrich_resp(resp: dict, *, fid: str = "", media_type: int | None = None,
                 annotations: dict | None = None) -> dict:
    """发送接口的响应常常不带 fids / annotations（网页版是拿本地状态回填的）。

    我们自己知道刚上传的 fid，补进去后才能：① 落库时算出媒体地址；② 视频卡片
    有封面；③ 前端立刻按图片/文件/视频渲染。不覆盖响应里已有的值。
    """
    out = dict(resp or {})
    if fid and not out.get("fids"):
        out["fids"] = [fid]
    if annotations and not out.get("annotations"):
        out["annotations"] = annotations
    if media_type is not None and out.get("media_type") in (None, "", 0):
        out["media_type"] = media_type
    return out


def send_group_media(gid: int, path: str, kind: str = "auto",
                     cookie: str | None = None,
                     name: str | None = None) -> tuple[dict, dict]:
    """发图片/文件/视频。返回 (微博响应, 元信息)。"""
    path = str(path)
    if not os.path.isfile(path):
        raise SendError("文件不存在")
    if kind in ("", "auto"):
        kind = detect_kind(path)
    size = os.path.getsize(path)
    limit = {"image": MAX_IMAGE, "file": MAX_FILE, "video": MAX_VIDEO}.get(kind)
    if limit and size > limit:
        raise UnsupportedFile(
            f"{MEDIA_NAMES.get({'image': MEDIA_IMAGE, 'file': MEDIA_FILE, 'video': MEDIA_VIDEO}[kind], '文件')}"
            f"不能超过 {limit // (1024*1024)}MB（这个 {size/1048576:.1f}MB）")

    display = name or os.path.basename(path)
    sess = _session(cookie)
    meta = {"kind": kind, "name": display, "size": size}
    with tempfile.TemporaryDirectory(prefix="wcd-send-") as wd:
        if kind == "image" and Path(path).suffix.lower() not in _WEIBO_IMAGE_EXTS:
            path = _to_jpeg(path, wd)
            meta["converted"] = True
        elif kind == "video" and Path(path).suffix.lower() not in (".mp4", ".m4v"):
            path = _to_mp4(path, wd)
            meta["converted"] = True

        if kind == "video":
            fid, cover = _upload_video(sess, gid, path, wd, name=display)
            ann = {"webchat": 1}
            if cover:
                ann["video_pic_fid"] = cover
            resp = _send_group(sess, gid, {
                "content": "分享视频", "fids": fid, "return_detail": "1",
                "media_type": str(MEDIA_VIDEO),
                "annotations": json.dumps(ann, separators=(",", ":")),
            })
            meta["video_fid"] = fid
            meta["cover_fid"] = cover
            return _enrich_resp(resp, fid=fid, media_type=MEDIA_VIDEO,
                                annotations=ann), meta

        fid = _upload_attachment(sess, gid, True, path, name=display)
        if kind == "image":
            content, mtype = "分享图片", MEDIA_IMAGE
        else:
            content, mtype = display, MEDIA_FILE
        resp = _send_group(sess, gid, {
            "content": content, "fids": fid, "return_detail": "1",
            "media_type": str(mtype),
        })
        meta["fid"] = fid
        return _enrich_resp(resp, fid=fid, media_type=mtype), meta


def send_dm_text(uid: int, text: str, cookie: str | None = None) -> dict:
    text = (text or "").strip()
    if not text:
        raise SendError("不能发送空消息")
    sess = _session(cookie)
    resp = _post(sess, f"{API}/webim/2/direct_messages/new.json", {
        "text": text, "uid": str(uid), "is_encoded": "0", "decodetime": "1",
        "extensions": json.dumps({}, separators=(",", ":")),
        "source": SOURCE, "t": str(int(time.time() * 1000)),
    }, what="发送私信", timeout=25)
    return _verify_sent(resp, "发送私信")


def send_dm_media(uid: int, path: str, kind: str = "auto",
                  cookie: str | None = None,
                  name: str | None = None) -> tuple[dict, dict]:
    kind = detect_kind(path) if kind in ("", "auto") else kind
    sess = _session(cookie)
    display = name or os.path.basename(path)
    meta = {"kind": kind, "name": display, "size": os.path.getsize(path)}
    size = os.path.getsize(path)
    limit = {"image": MAX_IMAGE, "file": MAX_FILE, "video": MAX_VIDEO}.get(kind)
    if limit and size > limit:
        raise UnsupportedFile(f"文件不能超过 {limit // (1024*1024)}MB")
    with tempfile.TemporaryDirectory(prefix="wcd-send-") as wd:
        if kind == "image" and Path(path).suffix.lower() not in _WEIBO_IMAGE_EXTS:
            path = _to_jpeg(path, wd)
        elif kind == "video" and Path(path).suffix.lower() not in (".mp4", ".m4v"):
            path = _to_mp4(path, wd)
        if kind == "video":
            fid, cover = _upload_video_dm(sess, uid, path, wd)
            ext = {"video_pic_fid": cover} if cover else {}
            resp = _post(sess, f"{API}/webim/2/direct_messages/new.json", {
                "fids": fid, "text": "分享视频", "uid": str(uid),
                "media_type": str(MEDIA_VIDEO),
                "extensions": json.dumps(ext, separators=(",", ":")),
                "source": SOURCE, "t": str(int(time.time() * 1000)),
            }, what="发送私信视频", timeout=25)
            resp = _verify_sent(resp, "发送私信视频")
            return _enrich_resp(resp, fid=fid, media_type=MEDIA_VIDEO), meta
        fid = _upload_attachment(sess, uid, False, path, name=display)
        mtype = MEDIA_IMAGE if kind == "image" else MEDIA_FILE
        text = "分享图片" if kind == "image" else display
        resp = _post(sess, f"{API}/webim/2/direct_messages/new.json", {
            "fids": fid, "text": text, "uid": str(uid),
            "media_type": str(mtype),
            "extensions": json.dumps({}, separators=(",", ":")),
            "source": SOURCE, "t": str(int(time.time() * 1000)),
        }, what="发送私信", timeout=25)
        resp = _verify_sent(resp, "发送私信")
        return _enrich_resp(resp, fid=fid, media_type=mtype), meta


def _upload_video_dm(sess: requests.Session, uid: int, path: str,
                     workdir: str) -> tuple[str, str]:
    """私信视频：与群聊同一套 CDN，只是 extprops 的 recipientId 是 uid。"""
    # 复用群聊实现，但 dm_video_props 要指向 touid
    size = os.path.getsize(path)
    md5 = _md5_file(path)
    w, h, dur = probe_video(path)
    if dur > MAX_VIDEO_SECS + 1:
        raise SendError(f"视频不能超过 5 分钟（这条 {dur/60:.1f} 分钟）")
    props = {
        "raw_md5": md5, "video_type": "dm_video", "screenshot": 0,
        "width": w or 640, "height": h or 360, "duration": int(round(dur)) or 1,
        "dm_video_props": {"togid": 0, "touid": uid, "gid": 0},
    }
    init = _post(sess, f"{API}/webim/2/multimedia/init.json", {
        "extprops": json.dumps({"uploadType": 1, "recipientId": uid}, separators=(",", ":")),
        "length": str(size), "name": os.path.basename(path),
        "type": "dm_attachment_video", "md5": md5, "check": md5,
        "mediaprops": json.dumps(props, separators=(",", ":")),
        "source": SOURCE,
    }, what="初始化视频上传")
    auth, token = str(init.get("auth") or ""), str(init.get("fileToken") or "")
    if not auth or not token:
        raise SendError("初始化视频上传失败", detail=str(init)[:200])
    chunk = max(64, int(init.get("length") or 4096)) * 1024
    start, fid = 0, ""
    with open(path, "rb") as f:
        while start < size:
            blob = f.read(chunk)
            r = sess.post(VIDEO_UPLOAD_URL, params={
                "source": SOURCE, "filelength": str(size), "filecheck": md5,
                "filetoken": token, "startloc": str(start), "selectId": str(uid),
                "percent": str(int(100 * (start + len(blob)) / max(size, 1))),
                "check": md5, "sectioncheck": hashlib.md5(blob).hexdigest(),
            }, data=blob, headers={"X-Up-Auth": auth,
                                   "Content-Type": "application/octet-stream"}, timeout=300)
            data = _json_or_error(r, "视频分片上传")
            if data.get("fid"):
                fid = str(data["fid"])
            start += len(blob)
    if not fid:
        raise SendError("视频上传完成但没有拿到 fid")
    cover = ""
    shot = os.path.join(workdir, "cover.jpg")
    if _extract_frame(path, shot, at=min(1.0, max(dur / 3, 0.1))):
        try:
            cover = _upload_attachment(sess, uid, False, shot)
        except SendError as e:
            log.warning("视频封面跳过：%s", e)
    return fid, cover


def own_identity(cookie: str | None = None, live_status: dict | None = None) -> tuple[int, str]:
    """当前登录账号 (uid, 昵称)。实时连接已拿到就直接用，否则查接口。"""
    st = live_status or {}
    if st.get("own_uid"):
        return int(st["own_uid"]), st.get("own_name") or ""
    sess = _session(cookie)
    try:
        r = sess.get(f"{API}/webim/query_primary_info.json",
                     params={"source": SOURCE, "t": int(time.time() * 1000)}, timeout=15)
        d = _json_or_error(r, "查询登录账号")
        prof = d.get("profile") or {}
        return int(prof.get("id") or 0), str(prof.get("screen_name") or "")
    except SendError:
        raise
    except Exception:
        return 0, ""
