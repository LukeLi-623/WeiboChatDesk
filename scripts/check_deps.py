# -*- coding: utf-8 -*-
"""检查 .venv 里的依赖是否真的装齐（start/setup/demo 的 .bat 与 .command 入口共用）。

比「.deps-ok 标记存在」可靠：标记可能因上次安装中断而残留，或 requirements.txt
后来变过。这里实际 import 一遍，并把 requirements.txt 的哈希写进标记；
依赖齐了就返回 0（bat 不再强制重装），缺依赖返回 1（bat 会安装后重试）。
不会删除或重建任何环境。
"""
from __future__ import annotations

import hashlib
import importlib
import importlib.metadata
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
REQ = ROOT / "requirements.txt"
MARKER = ROOT / ".venv" / ".deps-ok"

# 发行包名 -> import 名（其余用「- 换 _」的默认规则）
IMPORT_NAMES = {
    "pillow": "PIL",
    "pillow-heif": "pillow_heif",
    "imageio-ffmpeg": "imageio_ffmpeg",
    "websocket-client": "websocket",
    "pyyaml": "yaml",
    "beautifulsoup4": "bs4",
    "python-dotenv": "dotenv",
}


def _requirements() -> list[str]:
    try:
        lines = REQ.read_text(encoding="utf-8").splitlines()
    except FileNotFoundError:
        return []
    out = []
    for ln in lines:
        ln = ln.strip()
        if not ln or ln.startswith("#") or ln.startswith("-"):
            continue
        name = re.split(r"[<>=!~ \[;]", ln, maxsplit=1)[0].strip()
        if name:
            out.append(name)
    return out


def _digest() -> str:
    try:
        return hashlib.sha256(REQ.read_bytes()).hexdigest()
    except FileNotFoundError:
        return ""


def main() -> int:
    names = _requirements()
    if not names:
        print("[依赖] 找不到 requirements.txt，无法检查依赖。")
        return 1
    missing = []
    for dist in names:
        mod = IMPORT_NAMES.get(dist.lower(), dist.replace("-", "_"))
        try:
            importlib.import_module(mod)
            if dist.lower() == "cryptography":
                installed = importlib.metadata.version("cryptography")
                if int(installed.split(".", 1)[0]) < 43:
                    missing.append(f"cryptography {installed}（需要 43+）")
        except Exception as e:
            missing.append(f"{dist} ({mod}: {type(e).__name__})")
    if missing:
        print("[依赖] 缺少或不可用：" + "、".join(missing))
        return 1
    digest = _digest()
    try:
        if not MARKER.is_file() or MARKER.read_text(encoding="utf-8").strip() != digest:
            MARKER.parent.mkdir(parents=True, exist_ok=True)
            MARKER.write_text(digest + "\n", encoding="utf-8")
    except Exception:
        pass            # 标记写不了只影响下次是否重查，不影响运行
    print("[依赖] 已装齐（%d 个包）。" % len(names))
    return 0


if __name__ == "__main__":
    sys.exit(main())
