@echo off
chcp 65001 >nul
setlocal
set "PYTHONUTF8=1"
cd /d "%~dp0"

REM 不继承父进程的配置路径；演示模式固定读随包 demo-config.json。
set "WEIBOCHATDESK_CONFIG="
set "WEIBOCHATDESK_DEMO="

if not exist ".venv\Scripts\python.exe" (
  where python >nul 2>nul
  if errorlevel 1 goto no_python
  python -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)" >nul 2>nul
  if errorlevel 1 goto old_python
  echo [环境] 第一次运行：正在创建虚拟环境 .venv ...
  python -m venv .venv
  if errorlevel 1 (
    echo [错误] 创建虚拟环境失败。请确认 Python 3.10+ 安装完整，并且目录可写。
    pause
    exit /b 1
  )
)

".venv\Scripts\python.exe" scripts\check_deps.py
if errorlevel 1 (
  echo [环境] 正在安装依赖（第一次约 1-2 分钟）...
  ".venv\Scripts\python.exe" -m pip install --upgrade pip
  ".venv\Scripts\python.exe" -m pip install -r requirements.txt
  if errorlevel 1 (
    echo [错误] 依赖安装失败。检查网络后再次双击 demo.bat 即可重试。
    echo         国内网络可以改用镜像：
    echo         .venv\Scripts\python.exe -m pip install -r requirements.txt -i https://pypi.tuna.tsinghua.edu.cn/simple
    pause
    exit /b 1
  )
  ".venv\Scripts\python.exe" scripts\check_deps.py
  if errorlevel 1 (
    echo [错误] 依赖安装后仍无法导入（可能安装不完整）。检查网络/杀毒软件后再次运行。
    pause
    exit /b 1
  )
)

if not exist "data\demo\demo.db" (
  echo [演示] 正在生成独立的示例数据（不需要账号，也不会碰真实数据）...
  ".venv\Scripts\python.exe" scripts\make_demo_db.py
  if errorlevel 1 (
    echo [错误] 示例数据生成失败。请检查目录写权限后重试。
    pause
    exit /b 1
  )
)

REM 演示模式：固定读 demo-config.json，数据独立在 data\demo\，忽略真实数据路径覆盖。
set WEIBOCHATDESK_DEMO=1
echo.
echo [演示] 已进入演示模式：不登录、不联网、不发送消息，也不读写真实配置/Cookie/聊天库。
echo [演示] 访问地址：http://127.0.0.1:8799/
echo        保持此窗口开着；按 Ctrl+C 停止服务。
echo.
".venv\Scripts\python.exe" -u -m backend.main
set RC=%ERRORLEVEL%
echo.
echo [退出] 服务进程已结束，实际退出码：%RC%。
if not "%RC%"=="0" echo [错误] 启动或运行失败，请结合上方错误信息排查。
pause
exit /b %RC%

:no_python
echo [错误] 没有找到 Python。
echo         请安装 Python 3.10 或更高版本：https://www.python.org/downloads/
echo         安装时务必勾选 "Add python.exe to PATH"。
pause
exit /b 1

:old_python
echo [错误] 当前 Python 版本低于 3.10。
echo         请安装 Python 3.10 或更高版本：https://www.python.org/downloads/
pause
exit /b 1
