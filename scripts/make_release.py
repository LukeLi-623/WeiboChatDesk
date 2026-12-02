# -*- coding: utf-8 -*-
"""从**已提交的 Git 树**打包分享包（不读工作区未跟踪文件，也不读本机配置）。

安全约束：
  * 只打包 `git ls-tree` 里明确允许的路径（白名单目录/文件）；
  * 命中数据库/凭证/密钥/抓包等敏感路径或扩展名时直接报错，不静默跳过；
  * 不读取 config.json、data/、profiles/、.snapshots/，也不回落外部爬虫源码；
  * ZIP 根目录固定为 WeiboChatDesk/，并写入 RELEASE.txt 说明所基于的 commit。

运行：
  .venv\\Scripts\\python.exe scripts\\make_release.py            # 默认 HEAD
  .venv\\Scripts\\python.exe scripts\\make_release.py --ref v1.0 # 指定 tag/branch/commit
"""
from __future__ import annotations

import argparse
import re
import subprocess
import sys
import time
import zipfile
from pathlib import Path, PurePosixPath

ROOT = Path(__file__).resolve().parent.parent
OUT_DIR = ROOT / "dist"
ZIP_ROOT = "WeiboChatDesk"

INCLUDE_DIRS = {"backend", "frontend", "weibo_im", "docs", "scripts", "tests"}
INCLUDE_FILES = {
    "start.command", "setup.command", "demo.command",
    "start.bat", "setup.bat", "demo.bat", "demo-config.json",
    "backfill.py", "config.example.json", "requirements.txt",
    "README.md", "LICENSE", ".gitignore", ".gitattributes",
}
REQUIRED = {
    "backend/tlschain.py",
    "start.command", "setup.command", "demo.command", "scripts/launch_macos.sh",
    "start.bat", "setup.bat", "demo.bat", "demo-config.json",
    "backfill.py", "config.example.json", "requirements.txt", "README.md",
    "LICENSE", "backend/main.py", "weibo_im/__init__.py",
    "scripts/first_setup.py", "scripts/check_ready.py", "scripts/check_deps.py",
    "docs/CHANGELOG.md", "tests/test_onboarding.py", "tests/_env.py",
}

DENY_PARTS = {"data", "dist", "profiles", ".venv", ".snapshots", "__pycache__",
              ".git", ".idea", ".vscode", "media"}
DENY_NAMES = {"config.json", "config.local.json", ".env", ".netrc", "cookies.txt",
              "cookie.env", "weibo_im.db"}
DENY_SUFFIXES = (
    ".db", ".db-wal", ".db-shm", ".db-journal", ".sqlite", ".sqlite3",
    ".sqlite-wal", ".sqlite-shm", ".sqlite3-wal", ".sqlite3-shm",
    ".env", ".pem", ".key", ".pfx", ".p12", ".har", ".log", ".pyc", ".pyo",
    ".zip", ".part", ".cookie", ".cookies", ".token",
)
DENY_NAME_PARTS = ("cookie", "secret", "private-key")
# 拼接成两段，避免本脚本自身的源码被内容自检误判为私钥
PRIVATE_KEY_MARKERS = (
    b"BEGIN RSA " + b"PRIVATE KEY",
    b"BEGIN DSA " + b"PRIVATE KEY",
    b"BEGIN EC " + b"PRIVATE KEY",
    b"BEGIN OPENSSH " + b"PRIVATE KEY",
    b"BEGIN PGP " + b"PRIVATE KEY",
    b"BEGIN ENCRYPTED " + b"PRIVATE KEY",
    b"BEGIN PRIVATE " + b"KEY",
)

HELP_TEXT = """WeiboChatDesk · 微博群聊本地工具（分享包）
====================================================

这是什么？
  把你加入的微博群聊消息归档到本机，并用一个网页界面浏览：历史秒开、
  实时接收新消息、搜索、引用跳转、撤回存档等。完全本地运行，数据不上传；
  新装默认关闭真实发送（config.json 里 send_enabled=false）。

使用步骤
  macOS：安装 Python 3.10+，双击 setup.command 配置、start.command 启动；
  无账号预览双击 demo.command。具体权限与终端操作见 README.md。
  以下 .bat 步骤适用于 Windows。
  1. 安装 Python 3.10+（安装时勾选「Add python.exe to PATH」）。
  2. 双击 setup.bat：粘贴你自己的微博 Cookie，并选择想监控的群。
     选 2 个群可解锁「合并时间线」双栏视图。
     Cookie 是你账号的登录凭证：只保存在本机，请勿发给任何人。
  3. 双击 start.bat 启动，浏览器访问窗口里打印的地址
     （默认 http://127.0.0.1:8766/；按 Ctrl+C 停止服务）。

  想先不登录看看界面：双击 demo.bat（独立示例数据，不联网、不读写真实配置）。

说明
  * start/setup/demo 会先检查依赖是否已装齐，已装齐不会重复安装。
  * 配置损坏或未完成时，启动前自检会提示重新运行 setup.bat（Windows）或 setup.command（macOS）。
  * 数据都在本目录 data/ 下；删除该目录即清空（请先确认不再需要）。
  * 详细功能与配置见 README.md 与 docs/。
"""


def _git(*args: str, binary: bool = False):
    cmd = ["git", "-C", str(ROOT), *args]
    try:
        r = subprocess.run(cmd, check=True, stdout=subprocess.PIPE,
                           stderr=subprocess.PIPE)
    except FileNotFoundError:
        raise SystemExit("[错误] 找不到 git，无法从已提交的 Git 树打包。")
    except subprocess.CalledProcessError as e:
        msg = (e.stderr or b"").decode("utf-8", "replace").strip()
        raise SystemExit(f"[错误] git 命令失败：{' '.join(args)}\n{msg}")
    return r.stdout if binary else r.stdout.decode("utf-8", "replace")


def resolve_commit(ref: str) -> tuple[str, int]:
    sha = _git("rev-parse", "--verify", f"{ref}^{{commit}}").strip()
    if not sha:
        raise SystemExit(f"[错误] 无法解析 Git 引用：{ref}")
    ts = int(_git("show", "-s", "--format=%ct", sha).strip())
    return sha, ts


def tree_paths(commit: str) -> list[str]:
    raw = _git("ls-tree", "-r", "-z", "--name-only", commit)
    return [p for p in raw.split("\0") if p]


def _is_config_backup(name: str) -> bool:
    """config.json 的本地备份/临时变体（config.example.json 是模板，必须放行）。"""
    low = (name or "").lower()
    if low == "config.example.json":
        return False
    if low == "config.json":
        return True
    if any(low.startswith("config.json" + sep) for sep in (".", "-", "_", "~")):
        return True
    # config.bak.json / config.backup.old.json / config_local.json ...
    return bool(re.fullmatch(r"config[._\-\s].*\.json", low))


def _is_sensitive(path: str) -> bool:
    """任何路径组件一律按小写比较：Windows/大小写混写的目录同样拦截。"""
    p = PurePosixPath(path)
    parts = [part.lower() for part in p.parts]
    low = p.name.lower()
    if any(part in DENY_PARTS for part in parts):
        return True
    if low in DENY_NAMES or _is_config_backup(low):
        return True
    # .env 及其变体：.env.local / .env.production / cookie.env.bak ...
    if any(part == ".env" or part.startswith(".env.") for part in parts):
        return True
    # 数据库与 SQLite sidecar：*.db-wal / *.db-backup / *.sqlite3-shm / sqlite* 等
    if ".db-" in low or ".db." in low or ".sqlite" in low or low.startswith("sqlite"):
        return True
    if low.endswith(DENY_SUFFIXES):
        return True
    if any(k in low for k in DENY_NAME_PARTS):
        return True
    return False


def _allowed(path: str) -> bool:
    if path in INCLUDE_FILES:
        return True
    parts = PurePosixPath(path).parts
    return bool(parts) and parts[0] in INCLUDE_DIRS


BAT_SUFFIXES = (".bat", ".cmd")
_EOL_RE = re.compile(rb"\r\n|\r|\n")


def _crlf(data: bytes) -> bytes:
    """批处理文件统一成 CRLF 行尾。

    Git blob 是 LF（.gitattributes 的 eol=crlf 只在 checkout 时生效），
    而 cmd.exe 解析 LF 结尾的 .bat 会把命令行截断/吞字符，
    因此打包时对 .bat/.cmd 的原始字节做换行规范化：只动换行，不改编码、不加 BOM。
    """
    return _EOL_RE.sub(b"\r\n", data)


def _needs_crlf(path: str) -> bool:
    return path.lower().endswith(BAT_SUFFIXES)


def _zip_info(arc: str, timestamp: int) -> zipfile.ZipInfo:
    dt = time.gmtime(max(timestamp, 315532800))[:6]      # ZIP 最早 1980-01-01
    zi = zipfile.ZipInfo(arc, date_time=dt)
    zi.compress_type = zipfile.ZIP_DEFLATED
    zi.create_system = 3  # Unix permissions, including double-clickable Mac launchers
    mode = 0o755 if arc.endswith((".command", ".sh")) else 0o644
    zi.external_attr = (0o100000 | mode) << 16
    return zi


def build(ref: str = "HEAD") -> Path:
    commit, commit_ts = resolve_commit(ref)
    short = commit[:7]
    paths = tree_paths(commit)
    # 先对**整棵 Git 树**做敏感检查（不限于白名单），这样即使 config.json / data/
    # 等原本就不会被收录，只要它们被误提交了也会明确报错，而不是静默跳过。
    sensitive = [p for p in paths if _is_sensitive(p)]
    if sensitive:
        raise SystemExit("[错误] 已提交的 Git 树里出现敏感路径/文件类型，拒绝打包：\n  "
                         + "\n  ".join(sensitive))

    chosen = [p for p in paths if _allowed(p)]

    missing = sorted(REQUIRED - set(chosen))
    if missing:
        raise SystemExit("[错误] 发布包缺少必要文件：\n  " + "\n  ".join(missing))

    OUT_DIR.mkdir(exist_ok=True)
    stamp = time.strftime("%Y%m%d-%H%M")
    zip_path = OUT_DIR / f"WeiboChatDesk-share-{stamp}-{short}.zip"
    # 先全部读出并校验，再创建 ZIP：避免中途失败留下半截包
    blobs = []
    for p in chosen:
        data = _git("show", f"{commit}:{p}", binary=True)
        if any(m in data for m in PRIVATE_KEY_MARKERS):
            raise SystemExit(f"[错误] 文件内容疑似包含私钥，拒绝打包：{p}")
        if _needs_crlf(p):
            data = _crlf(data)
        blobs.append((p, data))
    n = 0
    with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        for p, data in blobs:
            z.writestr(_zip_info(f"{ZIP_ROOT}/{p}", commit_ts), data)
            n += 1

        release = (
            f"WeiboChatDesk 分享包\n"
            f"源码提交：{commit}\n"
            f"短提交：{short}\n"
            f"打包时间：{time.strftime('%Y-%m-%d %H:%M:%S')}\n"
            f"内容来源：git ls-tree 白名单（不包含工作区未跟踪文件/本地配置）\n"
            f"文件数：{n}\n"
        )
        z.writestr(_zip_info(f"{ZIP_ROOT}/RELEASE.txt", commit_ts), release.encode("utf-8"))
        z.writestr(_zip_info(f"{ZIP_ROOT}/首次使用说明.txt", commit_ts),
                   HELP_TEXT.encode("utf-8"))
        n += 2

    print(f"[完成] 打包完成：{zip_path}")
    print(f"  基于 commit {commit}")
    print(f"  文件数 {n} | 压缩包 {zip_path.stat().st_size / 1024:.0f} KB")
    print("  校验：解压后可运行 start.bat / demo.bat（Windows）或 start.command / demo.command（macOS）；测试见 README.md。")
    return zip_path


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="从已提交的 Git 树打包分享包")
    ap.add_argument("--ref", default="HEAD", help="要打包的提交/tag/分支（默认 HEAD）")
    args = ap.parse_args(argv)
    build(args.ref)
    return 0


if __name__ == "__main__":
    sys.exit(main())
