#!/bin/bash
# Shared by the Finder entry points; compatible with macOS Bash 3.2.
set -e
ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd -- "$ROOT"
export PYTHONUTF8=1

finish() {
    rc=$?
    trap - EXIT
    if [ "$rc" -eq 130 ]; then
        echo "[退出] 操作已取消，可再次运行同一个入口重试。"
    elif [ "$rc" -ne 0 ]; then
        echo "[退出] 未完成，退出码：${rc}。请查看上方错误后重试。"
    fi
    if [ -t 0 ] && [ -t 1 ]; then
        read -r -p "按回车关闭此窗口…" unused || true
    fi
    exit "$rc"
}
trap finish EXIT

mode="${1:-}"
case "$mode" in
    setup|start)
        unset WEIBOCHATDESK_DEMO
        export WEIBOCHATDESK_CONFIG="$ROOT/config.json"
        ;;
    demo)
        unset WEIBOCHATDESK_CONFIG
        export WEIBOCHATDESK_DEMO=1
        ;;
    *) echo "用法：$0 {setup|start|demo}"; exit 2 ;;
esac

if [ ! -x "$ROOT/.venv/bin/python" ]; then
    python_bin=""
    # Finder and Terminal may have different PATHs. Skip Apple's Python 3.9.
    for candidate in python3 /opt/homebrew/bin/python3 /usr/local/bin/python3 \
        /Library/Frameworks/Python.framework/Versions/Current/bin/python3; do
        if command -v "$candidate" >/dev/null 2>&1 && \
            "$candidate" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)' >/dev/null 2>&1; then
            python_bin="$candidate"
            break
        fi
    done
    if [ -z "$python_bin" ]; then
        echo "[错误] 未找到 Python 3.10+。请从 https://www.python.org/downloads/macos/ 安装后重试。"
        exit 1
    fi
    echo "[环境] 使用 $python_bin 创建本项目的 .venv …"
    "$python_bin" -m venv "$ROOT/.venv"
fi
PYTHON="$ROOT/.venv/bin/python"
if ! "$PYTHON" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)'; then
    echo "[错误] .venv 中的 Python 不可用或低于 3.10。请将 .venv 移走后重试。"
    exit 1
fi
if ! "$PYTHON" scripts/check_deps.py; then
    echo "[环境] 正在安装依赖；失败后可再次运行同一个入口重试。"
    "$PYTHON" -m pip install --upgrade pip
    "$PYTHON" -m pip install -r requirements.txt
    "$PYTHON" scripts/check_deps.py
fi

case "$mode" in
    setup)
        "$PYTHON" scripts/first_setup.py
        echo "[完成] 接下来双击 start.command 启动服务。"
        ;;
    start)
        if [ ! -f config.json ]; then
            echo "[配置] 首次使用，启动配置向导。输入 q 或 Ctrl+C 可取消。"
            "$PYTHON" scripts/first_setup.py
        fi
        if ! "$PYTHON" scripts/check_ready.py; then
            echo "[错误] 配置不完整，请运行 setup.command；仅预览可运行 demo.command。"
            exit 1
        fi
        echo "[启动] 保持窗口开着；按 Ctrl+C 停止服务。"
        "$PYTHON" -u -m backend.main
        ;;
    demo)
        "$PYTHON" scripts/make_demo_db.py
        echo "[演示] 使用独立示例数据，不连接微博、不读取真实账号。"
        echo "[启动] 保持窗口开着；按 Ctrl+C 停止服务。"
        "$PYTHON" -u -m backend.main
        ;;
esac
