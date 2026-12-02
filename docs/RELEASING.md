# 发布与分享包维护说明

本仓库的历史提交包含早期开发记录；**不要把旧历史直接公开**。公开时请在一个
独立的本地目录创建全新快照（不含旧历史），不要把这里的历史推送出去。

`scripts/make_release.py` 只从**已提交的 Git 树**打包，不读取工作区未跟踪文件、
不读取 `config.json`，也不回落外部爬虫源码。ZIP 根目录为 `WeiboChatDesk/`，
并写入 `RELEASE.txt` 记录所基于的 commit。

Windows 使用下文的 `.bat` 和 `.venv\Scripts\python.exe`；macOS 使用同名
`.command` 和 `.venv/bin/python`，Python 脚本路径使用 `/` 分隔。
macOS 打包命令为 `.venv/bin/python scripts/make_release.py`，也支持 `--ref`。
两端发布包都应包含三个 `.command` 文件与 `scripts/launch_macos.sh`，ZIP 中这些文件
必须保留可执行权限，`.command` / `.sh` 使用 LF 行尾，`.bat` 仍使用 CRLF。

## 维护者操作步骤

1. 确认工作区干净（`git status`），本地 `config.json`、`data/`、`profiles/`、
   `.snapshots/` 等都不应出现在待提交列表里。
2. 公开前自检（均为只读命令，不联网）。下面两条命令**只列出文件名，不打印文件
   内容**，避免把真实凭证打到屏幕上或日志里；需要核对内容时自行打开对应文件：

   ```bat
   git ls-files | findstr /I /R "\.db$ \.sqlite \.env$ \.pem$ \.key$ \.har$ config.json"
   findstr /S /I /M /C:"SUB=" /C:"Bearer " backend\*.py frontend\*.js tests\*.py tests\*.js docs\*.md
   ```

   再人工搜索本机绝对路径（如用户 home 目录）与真实昵称/群名，逐条确认：示例值必须
   明显虚构；真实路径/凭证必须删掉。
3. 跑相关测试：

   ```bat
   .venv\Scripts\python.exe -m unittest tests.test_onboarding tests.test_recall tests.test_send tests.test_demo_isolation
   node tests\frontend_scope.test.js
   node tests\live_photo.browser.test.js
   node tests\merge_layout.browser.test.js
   ```

   浏览器测试会依次尝试 `CHROME_BIN`、Playwright 浏览器目录（`LOCALAPPDATA` 下）、
   常见 Chrome/Edge 安装位置和 `PATH`；找不到会给出明确提示。
4. 提交安全的源码树（**不要提交 `dist/`**）。
5. 打包：

   ```bat
   .venv\Scripts\python.exe scripts\make_release.py
   :: 或指定已审核的提交
   .venv\Scripts\python.exe scripts\make_release.py --ref <commit-or-tag>
   ```

6. 抽查 ZIP 列表（确认没有 `data/`、`config.json`、数据库、凭证文件），
   解压到干净目录后至少验证：
   - `demo.bat` 能启动并显示示例数据；
   - `setup.bat` 的向导在取消时不会留下 `config.json`；
   - `start.bat` 会先做配置自检；
   - `python -m unittest tests.test_onboarding` 可通过（无真实 Cookie）。

   macOS 还需在干净目录双击 `demo.command`、`setup.command`、`start.command`
   验证对应流程，并检查带空格的路径、取消配置、`Ctrl+C` 停止服务和退出码。
   自动回归可运行 `.venv/bin/python -m unittest tests.test_macos_launchers tests.test_release`。

## 公开快照

在本仓库之外新建空目录，只复制发布包里的内容（或从本 ZIP 解压），初始化新的
Git 仓库后再发布。这样旧提交（含开发期样例）不会被带出去，也无需改写本仓库历史。
