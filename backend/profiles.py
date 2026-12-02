# -*- coding: utf-8 -*-
"""人物档案：读取群成员画像档案（profiles/<uid>.md，由每日画像任务维护）。

档案结构（见 weibo_profiles_apply.py 生成格式）：
    # 姓名（uid=123）
    空行
    > 创建于 2026-10-14 ｜ 最后更新：2026-10-14 ｜ 累计消息：4,605 ｜ 持续更新中
    空行
    **简介**：一句话
    空行
    ## 档案卡
    - key：value
    ## 特征 / 时间线 / 修正记录 / 经典台词
"""
from __future__ import annotations

import re
import time
from pathlib import Path

from . import settings

_CACHE_TTL = 30.0
_cache: dict = {"t": 0.0, "items": None}

_TITLE_RE = re.compile(r"^#\s*(.+?)\s*[（(]\s*uid\s*=\s*(\d+)\s*[)）]", re.M)
_META_RE = re.compile(r"^>\s*(.*)$", re.M)
_CREATED_RE = re.compile(r"创建于\s*([0-9-]+)")
_LASTUP_RE = re.compile(r"最后更新：\s*([0-9-]+)")
_TOTAL_RE = re.compile(r"累计消息：\s*([0-9,]+)")
_INTRO_RE = re.compile(r"\*\*简介\*\*[：:]\s*([^\n]*)")
_SECTION_RE = re.compile(r"^##\s+(.+?)\s*$", re.M)


def profiles_dir() -> Path:
    cfg = settings.get()
    d = str(cfg.get("profiles_dir") or "").strip()
    if not d:
        db = str(cfg.get("db_path") or "").strip()
        if db:
            # 默认放在数据库同级的 profiles/（新用户通常是 data/profiles，
            # 已在 .gitignore 里）。旧布局把 profiles/ 放在数据库上一级，
            # 那里已经存在目录时继续沿用，避免升级后突然“档案全没了”。
            sib = Path(db).resolve().parent / "profiles"
            up = Path(db).resolve().parent.parent / "profiles"
            d = str(up if (up.is_dir() and not sib.is_dir()) else sib)
    return Path(d) if d else Path("__profiles_missing__")


def status() -> dict:
    """档案目录状态：给前端空状态用（目录在哪、是否存在、是否显式配置）。"""
    cfg = settings.get()
    d = profiles_dir()
    return {
        "dir": str(d),
        "exists": d.is_dir(),
        "configured": bool(str(cfg.get("profiles_dir") or "").strip()),
    }


def _bullets(body: str, cap: int) -> list[str]:
    out = []
    for ln in body.splitlines():
        ln = ln.strip()
        if ln.startswith("- "):
            out.append(ln[2:].strip())
        if len(out) >= cap:
            break
    return out


def _parse_file(path: Path) -> dict | None:
    try:
        text = path.read_text(encoding="utf-8")
    except Exception:
        return None
    uid = path.stem
    name = uid
    m = _TITLE_RE.search(text)
    if m:
        name = m.group(1).strip()
        uid = m.group(2)
    meta_line = ""
    m = _META_RE.search(text)
    if m:
        meta_line = m.group(1).strip()
    out = {
        "uid": uid,
        "name": name,
        "created": _CREATED_RE.search(meta_line).group(1) if _CREATED_RE.search(meta_line) else "",
        "last_update": _LASTUP_RE.search(meta_line).group(1) if _LASTUP_RE.search(meta_line) else "",
        "total": 0,
        "intro": "",
        "highlights": [],
        "sections": [],
    }
    mt = _TOTAL_RE.search(meta_line)
    if mt:
        out["total"] = int(mt.group(1).replace(",", ""))
    mi = _INTRO_RE.search(text)
    if mi:
        out["intro"] = mi.group(1).strip()
    # 正文分节：按 ## 标题切块
    marks = list(_SECTION_RE.finditer(text))
    for i, mm in enumerate(marks):
        title = mm.group(1).strip()
        start = mm.end()
        end = marks[i + 1].start() if i + 1 < len(marks) else len(text)
        body = text[start:end].strip()
        if body:
            out["sections"].append({"title": title, "body": body})
    # 悬浮卡摘要：优先档案卡前 3 条，不足时补特征
    for sec in out["sections"]:
        if sec["title"].startswith("档案卡"):
            out["highlights"] = _bullets(sec["body"], 3)
            break
    if not out["highlights"]:
        for sec in out["sections"]:
            if sec["title"].startswith("特征"):
                out["highlights"] = _bullets(sec["body"], 3)
                break
    return out


def list_profiles(force: bool = False) -> list[dict]:
    now = time.time()
    if (not force and _cache["items"] is not None
            and now - _cache["t"] < _CACHE_TTL):
        return _cache["items"]
    d = profiles_dir()
    items: list[dict] = []
    if d.is_dir():
        for p in d.glob("*.md"):
            # 只认 <uid>.md（uid 为 5 位以上纯数字）
            if not (p.stem.isdigit() and len(p.stem) >= 5):
                continue
            info = _parse_file(p)
            if info:
                items.append(info)
    items.sort(key=lambda x: (x.get("last_update") or "", x.get("total") or 0),
               reverse=True)
    _cache.update({"t": now, "items": items})
    return items


def get_profile(uid: str) -> dict | None:
    if not (uid.isdigit() and len(uid) >= 5):
        return None
    p = profiles_dir() / f"{uid}.md"
    if not p.is_file():
        return None
    return _parse_file(p)
