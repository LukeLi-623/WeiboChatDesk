# -*- coding: utf-8 -*-
"""本地已读状态（工具自有，不影响微博账号的已读状态）。"""
from __future__ import annotations

import sqlite3
import time
from pathlib import Path

from . import settings


def _db_path() -> Path:
    """已读状态库路径（演示模式可指向单独的文件，避免污染真实状态）。"""
    p = str(settings.get().get("read_state_db") or "").strip()
    return Path(p) if p else settings.DATA_DIR / "read_state.db"


def _conn() -> sqlite3.Connection:
    c = sqlite3.connect(_db_path(), timeout=30)
    c.row_factory = sqlite3.Row
    return c


def init():
    c = _conn()
    try:
        c.execute("""
            CREATE TABLE IF NOT EXISTS group_state (
                gid          INTEGER PRIMARY KEY,
                last_read_ts INTEGER NOT NULL DEFAULT 0,
                updated_at   INTEGER NOT NULL DEFAULT 0
            )
        """)
        c.commit()
    finally:
        c.close()


def get_all() -> dict[int, int]:
    c = _conn()
    try:
        return {r["gid"]: r["last_read_ts"] for r in c.execute("SELECT gid, last_read_ts FROM group_state")}
    finally:
        c.close()


def mark_read(gid: int, ts: int | None = None) -> int:
    """把某群的已读水位推进到 ts（单调递增）。返回新的水位。"""
    ts = int(ts if ts is not None else time.time() * 1000)
    c = _conn()
    try:
        c.execute("""
            INSERT INTO group_state (gid, last_read_ts, updated_at) VALUES (?, ?, ?)
            ON CONFLICT(gid) DO UPDATE SET
                last_read_ts = MAX(group_state.last_read_ts, excluded.last_read_ts),
                updated_at   = excluded.updated_at
        """, (int(gid), ts, int(time.time() * 1000)))
        c.commit()
        r = c.execute("SELECT last_read_ts FROM group_state WHERE gid=?", (int(gid),)).fetchone()
        return r["last_read_ts"] if r else ts
    finally:
        c.close()
