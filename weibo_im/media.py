"""媒体文件下载 — 从 upload API 下载图片/视频"""
from __future__ import annotations

import os
import time
import json
import hashlib
import logging
import threading
from pathlib import Path
from urllib.parse import urljoin, urlparse

import requests
import urllib3

from .db import (
    bump_media_attempt, update_media_status, update_message_media_local_path,
    get_pending_media,
)

# 带 Cookie 的下载请求必须校验证书（可用 WEIBO_IM_TLS_VERIFY=0 为自签代理兜底）
TLS_VERIFY = os.environ.get("WEIBO_IM_TLS_VERIFY", "1").strip().lower() \
    not in ("0", "false", "no", "off")
# 失败后最多尝试几次（超过才标 failed，避免永久卡住可恢复的下载）
MAX_ATTEMPTS = 3
if not TLS_VERIFY:
    urllib3.disable_warnings()
log = logging.getLogger("weibo_im.media")

# 下载根目录 — 相对于本文件: Weibo-ChatClient/media/
MEDIA_ROOT = Path(__file__).resolve().parent.parent / "media"

# User-Agent 与 API 一致
HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
    ),
    "Accept": "application/json, text/plain, */*",
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    "Origin": "https://web.im.weibo.com",
    "Referer": "https://web.im.weibo.com/",
}


def _file_ext_from_url(url: str, media_type: int) -> tuple[str, str]:
    """根据 media_type 和 URL 确定文件类型和扩展名"""
    VIDEO_TYPES = {10, 13}  # media_type 10/13 是视频，用户要求不保存
    if media_type in VIDEO_TYPES:
        return ("skip", "")
    if media_type == 1:
        return ("image", ".jpg")
    elif media_type == 16:
        return ("redpacket", ".png")
    elif media_type == 5:
        return ("file", ".bin")  # 待响应时根据 Content-Type 修正
    else:
        return ("unknown", ".bin")


def _patch_ext_from_response(local_path: str, content_type: str,
                              content_disposition: str, fid: str = "") -> str:
    """根据响应头修正文件扩展名，优先使用 Content-Disposition 中的原始文件名"""
    import re
    from urllib.parse import unquote, unquote_plus
    save_dir = os.path.dirname(local_path)
    # 1. 从 Content-Disposition 提取原始文件名
    if content_disposition:
        # filename*=UTF-8''... 里的 + 是字面加号；filename=... 是表单式编码，+ 表示空格
        star = re.search(r"filename\*\s*=\s*(?:UTF-8'')?([^;\n]+)", content_disposition, re.I)
        plain = re.search(r'filename\s*=\s*"?([^";\n]+)"?', content_disposition, re.I)
        name = ""
        if star:
            name = unquote(star.group(1).strip().strip('"'))
        elif plain:
            name = unquote_plus(plain.group(1).strip().strip('"'))
        if name:
            # 上游文件名不可信：只取 basename，避免 ../ 把文件写到 media_root 外
            name = os.path.basename(name.replace("\\", "/")).strip(" .")
        if name:
            new_path = os.path.join(save_dir, name)
            if not os.path.isfile(new_path) and os.path.isfile(local_path):
                os.rename(local_path, new_path)
                return new_path
            # 冲突: {文件名}.{fid}.{ext}
            stem, ext = os.path.splitext(name)
            fallback = os.path.join(save_dir, f"{stem}.{fid}{ext}")
            if not os.path.isfile(fallback) and os.path.isfile(local_path):
                os.rename(local_path, fallback)
                return fallback
            # fallback 也冲突？极小概率，放弃改名
            return local_path
    # 2. 降级：从 Content-Type 判断扩展名
    ct_map = {
        "application/pdf": ".pdf",
        "application/zip": ".zip",
        "application/x-rar-compressed": ".rar",
        "application/x-7z-compressed": ".7z",
        "application/msword": ".doc",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
        "application/vnd.ms-excel": ".xls",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
        "application/vnd.android.package-archive": ".apk",
        "image/jpeg": ".jpg",
        "image/png": ".png",
        "image/gif": ".gif",
        "image/webp": ".webp",
        "video/mp4": ".mp4",
    }
    ct = content_type.split(";")[0].strip().lower()
    if ct in ct_map:
        ext = ct_map[ct]
        new_path = os.path.splitext(local_path)[0] + ext
        if not os.path.isfile(new_path) and os.path.isfile(local_path):
            os.rename(local_path, new_path)
        return new_path
    return local_path


_COOKIE: str = ""

# 值得带上 Cookie 的主机（微博接口/聊天媒体本身）；重定向换域后自动摘掉
_CRED_HOSTS = ("api.weibo.com", "upload.api.weibo.com", "weibo.com", "weibo.cn")
_MAX_REDIRECTS = 3


def set_media_root(path) -> None:
    """下载目录跟随 config.json 的 media_root。

    页面只把 media_root 下的文件映射成 /media/<rel>；内置下载器若写到别处
    （旧实现固定在项目根 media/），下载成功的图片在界面上根本显示不出来。
    """
    global MEDIA_ROOT
    if path:
        MEDIA_ROOT = Path(path)


def _host_allows_cookie(host: str) -> bool:
    host = (host or "").lower()
    return any(host == s or host.endswith("." + s) for s in _CRED_HOSTS)


def _open_stream(url: str, headers: dict, timeout: int = 60):
    """打开下载流：手动跟重定向，换域或降级到 http 即摘 Cookie。"""
    cur = url
    for _hop in range(_MAX_REDIRECTS + 1):
        h = dict(headers)
        p = urlparse(cur)
        if p.scheme != "https" or not _host_allows_cookie(p.hostname or ""):
            h.pop("Cookie", None)
        resp = requests.get(cur, headers=h, timeout=timeout,
                            verify=TLS_VERIFY, stream=True, allow_redirects=False)
        loc = resp.headers.get("Location") if resp.status_code in (301, 302, 303, 307, 308) else None
        if not loc:
            return resp
        try:
            resp.close()
        except Exception:
            pass
        cur = urljoin(cur, loc)
    raise IOError("too many redirects")


def get_cookie_or_default() -> str:
    """返回已设置的 cookie，未设置时从 DB 读取"""
    global _COOKIE
    if not _COOKIE:
        from .db import get_cookie
        _COOKIE = get_cookie()
    return _COOKIE


def set_cookie(c: str):
    global _COOKIE
    _COOKIE = c


def download_file(fid: str, url: str, media_type: int,
                  timeout: int = 60) -> dict:
    """下载单个媒体文件，返回 {status, local_path, file_size, md5}"""
    # 确定文件类型和扩展名
    file_type, ext = _file_ext_from_url(url, media_type)

    # 跳过视频（用户要求不保存视频文件）
    if file_type == "skip":
        log.debug("跳过视频下载: fid=%s media_type=%d", fid, media_type)
        return {"status": "done", "local_path": "", "file_size": 0, "md5": ""}

    # 目标路径
    sub = "files" if file_type == "file" else ("videos" if file_type == "video" else "images")
    save_dir = MEDIA_ROOT / sub
    save_dir.mkdir(parents=True, exist_ok=True)
    local_path = str(save_dir / f"{fid}{ext}")

    # 如果已存在则跳过
    if os.path.isfile(local_path) and os.path.getsize(local_path) > 0:
        file_size = os.path.getsize(local_path)
        md5 = _calc_md5(local_path)
        log.debug("已存在: %s (%d bytes)", local_path, file_size)
        return {"status": "done", "local_path": local_path,
                "file_size": file_size, "md5": md5}

    if file_type == "redpacket":
        with open(local_path, "w") as f:
            f.write(f"redpacket fid={fid}")
        return {"status": "done", "local_path": local_path, "file_size": 0, "md5": ""}

    # 下载先写临时文件，完整收完再原子改名到正式路径：
    # 旧实现直接写正式路径，中断后留下非空残缺文件，下次调用会把它当
    # 「已存在」直接标 done（图永远是半截，且再也不会重下）。
    part = save_dir / f"{fid}{ext}.{os.getpid()}.{threading.get_ident()}.part"
    _cleanup_stale_parts(save_dir, fid, ext)
    try:
        log.info("下载: %s", url)
        h = dict(HEADERS)
        ck = get_cookie_or_default()
        if ck:
            h["Cookie"] = ck
        resp = _open_stream(url, h, timeout=timeout)
        if resp.status_code != 200:
            log.warning("下载失败 [HTTP %d]: %s", resp.status_code, url)
            return {"status": "failed", "local_path": "", "file_size": 0, "md5": ""}

        # 写入临时文件
        file_size = 0
        with open(part, "wb") as f:
            for chunk in resp.iter_content(chunk_size=8192):
                if chunk:
                    f.write(chunk)
                    file_size += len(chunk)

        # Content-Length 对不上 = 传输中断（连接被掐时 requests 不一定抛异常）
        expect = str(resp.headers.get("Content-Length") or "").strip()
        if expect.isdigit() and int(expect) != file_size:
            raise IOError(f"incomplete download: {file_size}/{expect} bytes")
        if file_size <= 0:
            raise IOError("empty download")

        # 根据响应头修正扩展名（需要文件已在正式路径上才能改名）
        os.replace(part, local_path)
        ct = resp.headers.get("Content-Type", "")
        cd = resp.headers.get("Content-Disposition", "")
        corrected_path = _patch_ext_from_response(local_path, ct, cd, fid)
        if corrected_path != local_path:
            local_path = corrected_path

        md5 = _calc_md5(local_path)
        log.info("下载完成: %s (%d bytes)", local_path, file_size)
        return {"status": "done", "local_path": local_path,
                "file_size": file_size, "md5": md5}

    except Exception as e:
        log.warning("下载异常: %s — %s", url, e)
        return {"status": "failed", "local_path": "", "file_size": 0, "md5": ""}
    finally:
        # 半成品一律不留在磁盘上（成功时 part 已被 replace 掉）
        try:
            if part.is_file():
                part.unlink()
        except Exception:
            pass


def _cleanup_stale_parts(save_dir: Path, fid: str, ext: str, max_age_s: int = 3600):
    """清掉一小时前留下的 .part（进程崩溃/断电残留），不动其它进程正在写的。"""
    cutoff = time.time() - max_age_s
    try:
        for old in save_dir.glob(f"{fid}{ext}.*.part"):
            try:
                if old.stat().st_mtime < cutoff:
                    old.unlink()
            except OSError:
                pass
    except OSError:
        pass


def download_pending(limit: int = 10, cookie: str = "", max_attempts: int = MAX_ATTEMPTS):
    """下载 pending 状态的媒体文件，返回本轮处理的条数。

    失败的条目保持 pending 并累加 attempts（可重试），累计到 max_attempts 才
    标 failed。旧实现一次失败就永久 failed，「下载中断 → 永远缺这张图」。
    """
    if cookie:
        set_cookie(cookie)
    get_cookie_or_default()  # 确保 cookie 被加载
    files = get_pending_media(limit, max_attempts=max_attempts)
    for f in files:
        attempt = bump_media_attempt(f["fid"])
        result = download_file(f["fid"], f["orig_url"], f["media_type"])
        ok = result["status"] == "done"
        update_media_status(
            f["fid"],
            status="done" if ok else ("failed" if attempt >= max_attempts else "pending"),
            local_path=result["local_path"],
            file_size=result["file_size"],
            md5=result["md5"],
        )
        # 回写 messages 的 media_local_path
        if ok and f["mid"]:
            update_message_media_local_path(f["mid"], result["local_path"])
        elif not ok:
            log.info("媒体下载失败（第 %d/%d 次）: fid=%s", attempt, max_attempts, f["fid"])
    return len(files)


def _calc_md5(path: str) -> str:
    h = hashlib.md5()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()
