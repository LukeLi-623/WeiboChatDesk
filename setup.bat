@echo off
chcp 65001 >nul
setlocal
set "PYTHONUTF8=1"
cd /d "%~dp0"

REM 配置向导固定写本目录 config.json；不继承父进程的演示/自定义配置变量。
set "WEIBOCHATDESK_DEMO="
set "WEIBOCHATDESK_CONFIG=%CD%\config.json"

echo ============================================================
echo   WeiboChatDesk · 首次配置（安装环境 + 粘贴 Cookie + 选群）
echo ============================================================

where python >nul 2>nul
if errorlevel 1 goto no_python
python -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)" >nul 2>nul
if errorlevel 1 goto old_python

if not exist ".venv\Scripts\python.exe" (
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
    echo [错误] 依赖安装失败。检查网络后再次双击 setup.bat 即可重试。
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

echo.
echo [配置] 启动配置向导。输入 q（或按 Ctrl+C）可随时取消；取消不会写入配置。
echo.
".venv\Scripts\python.exe" scripts\first_setup.py
set RC=%ERRORLEVEL%
if not "%RC%"=="0" (
  echo.
  echo [未完成] 配置向导没有完成（退出码 %RC%），config.json 没有被写成“可用”状态。
  echo          直接再次双击 setup.bat 即可重试；也可以先双击 demo.bat 无账号看看界面。
  pause
  exit /b %RC%
)

echo.
echo [完成] 配置已保存。接下来双击 start.bat 启动服务。
pause
exit /b 0

:no_python
echo [错误] 没有找到 Python。
echo         请安装 Python 3.10 或更高版本：https://www.python.org/downloads/
echo         安装时务必勾选 "Add python.exe to PATH"。
echo         注意：Microsoft Store 的 python 快捷方式不可用。
pause
exit /b 1

:old_python
echo [错误] 当前 Python 版本低于 3.10。
echo         请安装 Python 3.10 或更高版本：https://www.python.org/downloads/
pause
exit /b 1
