# 运行维护与故障排查

适用于当前 Windows Zotero 整合项目。先读 [项目交接](HANDOFF.md)，版本以根 [manifest.json](../manifest.json) 为准。以下命令从仓库根执行，示例不包含凭据；除明确说明外不需要更改个人配置。

## 1. 先做只读确认

```powershell
Get-Date
Test-Path -LiteralPath '<repo-root>'
Get-Disk | Select-Object Number,FriendlyName,BusType,OperationalStatus,HealthStatus
Get-Process zotero -ErrorAction SilentlyContinue |
  Where-Object { $_.MainWindowHandle -ne 0 } |
  Select-Object Id,Responding,MainWindowTitle
```

需要确认进程归属时，读取 `Win32_Process` 的程序路径与 profile 参数；不要把完整命令行日志公开。虚拟环境的 `python.exe` 常是启动器，其子进程才承担 CPU 工作；启动器 PID 消失不代表服务结束。

PDF2zh：

```powershell
$taskHealth = Invoke-RestMethod 'http://127.0.0.1:8890/health' -TimeoutSec 5
$taskHealth | Select-Object status,version,layoutSafety,reviewedTerminology
$taskReply = Invoke-RestMethod 'http://127.0.0.1:8890/api/tasks' -TimeoutSec 5
$taskReply.tasks | Select-Object taskId,fileName,status,progress,message,startTime,finished
```

这里的任务字段是 `taskId`、`fileName`、`startTime`，不是 snake_case。不要直接输出整个任务对象，其中配置可能含私人路径或服务信息。

日志位于 `runtime/pdf2zh.log`、`runtime/pdf2zh-error.log`，旧一轮可能在 `.1`；子进程 Rich 终端会反复重绘表格，日志末尾可能含 ANSI/回车和截断的 ETA。读取最新有效阶段，不能仅依赖文件 mtime 或一条重复行。必要时隔数秒再取一次进度和进程 CPU 增量。

**判定完成：** `status`/`finished`、输出文件和版面/术语报告共同确认。阶段的 100% 不等于最终成功。CPU 增长只能证明仍在计算，不能保证最终成功。相同文件出现多个任务时先检查任务身份、子进程和输出命名；不自动终止。

MinerU 页数状态来自侧栏解析；本地 OCR 任务在 `runtime/ocr-jobs/`、`runtime/ocr-cache/`，独立检查，不拿 PDF2zh 的健康接口代替。

## 2. 数据备份与完整性

正式库：`runtime/library/`；配置：`runtime/profile/`。数据库、笔记、批注、附件、聊天和 OAuth 凭据分属不同文件，复制一个 sqlite 不等于完整备份。

1. 先确认正式实例身份、没有模型写入或未完成保存；正常关闭 Zotero，等待进程退出。不能强杀“帮它保存”。
2. 在内置盘创建私有、有日期的新目录。保留现存 `zotero.sqlite`、`zotero.sqlite-wal`、`zotero.sqlite-shm` 及原备份文件；同时备份 profile 设置、登录保护文件、六个已安装插件，以及 library 根的聊天/缓存/术语存储。私有备份不可发布。
3. 复制并校验文件哈希；让 SQLite 在另一个检查副本上读取 WAL。不要用 `immutable=1` 检查一个需要 WAL 的活动数据库，否则会漏掉近期事务。
4. 在副本使用 `PRAGMA integrity_check`、`PRAGMA foreign_key_check`；再查附件实际存在、PDF 哈希、笔记 HTML 与归属。通过结构检查仍不能证明所有最后输入都已落盘。
5. 完整备份还须包含 `library/storage/` 原件；历史备份工具可能只记录 PDF 哈希，必须阅读脚本确认覆盖范围。

历史内置盘备份可能位于 `%USERPROFILE%\ZoteroReaderBackups\` 或 `%LOCALAPPDATA%\ZoteroReaderBackups\`。不要假设某个路径可恢复所有内容。工作区 `runtime/*-integration/` 中有部分指向私有备份的控制文件；只本机读取，不复制进交接公开资料。

`tools/backup_multi_note_formal.py`、`verify_multi_note_formal.py` 绑定 10 月历史快照，后者把原笔记不变等作为当时部署条件；用户后来正常编辑会使它失败。不要盲跑后将合理变化当损坏，也不要用旧报告覆盖新的验收结果。

## 3. 安装与部署插件

第一次准备全新环境用 `scripts/Setup.ps1`，日常运行用 `scripts/Start-Zotero.ps1`；它们不是故障后的通用修复按钮。已用正式 profile 不应重新初始化。

```powershell
python tools/plugin_xpi.py check
python tools/plugin_xpi.py build zotero-ai-sidebar@local
```

构建前必须修改对应源码版本。脚本固定 ZIP 时间戳、顺序及压缩设置，更新根版本与哈希，并检查所有包。上游未改动包保留原字节。

部署流程：

1. 备份源码、旧 XPI、根清单和实际 profile 配置。
2. 正常关闭正式 Zotero并完成冷备份。
3. 只替换本次修改的 `runtime/profile/extensions/<id>.xpi`。
4. 需要时进行一次 `extensions.startupScanScopes=1` 与 `-purgecaches` 启动。记录原值和原 `user.js`，不能长期遗留测试开关。
5. 核对实际启用版本、包哈希、界面和数据，再恢复原启动文件及扫描偏好，正常重开。

恢复偏好时不能把整份旧 `prefs.js` 覆盖回来，抹掉用户在期间的新设置；仅恢复本次临时项。不要删登录文件来解决插件缓存问题。

正常启动参数为 `-no-remote -profile <repo>\runtime\profile`。`Start-Zotero.ps1 -ReaderOnly` 仅开阅读器；翻译任务运行中不要顺手执行 Stop/Start。启停脚本会核对自己的环境和端口归属；再次操作前仍应重新检查活动任务。

## 4. 测试和发布

- 侧栏与插件：在 `tests/js/` 运行 `npm test`，缺依赖时先 `npm ci`。
- 根 Python：`python -m unittest discover -s tests -p "test_*.py" -q`。
- 后端：在 `pdf2zh/server/` 运行 `python -m pytest tests -q`。
- OCR：以 OCR 独立环境在 `ocr/` 运行 `python -m pytest tests -q`。
- XPI：`python tools/plugin_xpi.py check`。
- CI 所需依赖和各测试工作目录见 `.github/workflows/ci.yml`；不要在正式翻译 venv 中盲目升级依赖以运行测试。

`tests/zotero-integration/` 和 `tools/prepare_*` 是原生合成试用/迁移/验收工具；有些会复制配置、创建并清理受控条目、消耗模型用量或正常退出 Zotero。先核对当前基线、开关、目标 profile、输出和清理逻辑。合成验收在隔离库执行，不能向正式库注入测试词或覆盖整个库回滚。

正式发布：先按 [PRIVACY.md](PRIVACY.md) 的白名单组装到干净临时目录，再用 `tools/privacy_scan.py` 扫描该目录和压缩包内部。不要扫描整个个人工作区后直接把“零发现”当发布凭证。`.gitignore` 不会保护已跟踪的敏感文件，未跟踪的功能源码也必须进入审查范围。

不发布配置、token/API Key、DPAPI 传输文件、SQLite/WAL、文献、笔记、聊天、词库、缓存、日志、截图、用户路径或邮箱。可公开状态摘要应只写日期、版本、测试范围、通过/未验证；不重写历史报告伪装当前验收。

## 5. 已遇到的故障模式

### 外置盘断连

历史出现 UASPStor 129 重置、disk 153 重试与 51、exfat 延迟写入失败，具体涉及 `zotero.sqlite-wal`；资源管理器也曾同时挂起。先确认盘、线缆、接口、供电/硬盘盒链路，优先备份，不能仅靠插件回退解决。没有确定哪个硬件部件故障，也没有宣称已修好。

不要先运行写入式磁盘修复、删除 WAL 或反复启动 Zotero；先保住文件，再在副本诊断。WER 的 BlueScreen 上报时间可能晚于实际事件，核对转储原日期和系统重启证据。

### 图像与长上下文

0.8.18.5 将真正 `input_image.image_url` 的编码数据从文字计量中分离；图片保持完整，文字/系统说明/工具定义仍有保护。当前本地上限为序列化文字 900,000 字符、图片 32 张且编码地址合计 32 MiB；这不是模型 token 上限。

“上下文：无”不删除本轮截图；“原文”全文与历史选项也不是同一个开关。确实过长时减少历史图片、关闭全文或选段提问；不要只把阈值改得更大。详见 [修复记录](CONTEXT-IMAGE-FIX.md)。

### 公式与笔记

翻译 PDF 的位图公式保护在 `pdf_math_bitmap.py`、`pdf_layout_quality.py`、`pdf_layout_engine.py`；笔记原生公式渲染是另一套机制，不能混在一起修。排版检查只能发现已实现的数量、重叠和越界异常，不保证数学正确性。

用户编辑时不要替换编辑器 DOM。多笔记切换等待原生异步保存，路由/总览切换也要经过保存屏障。旧笔记及批注引用以真实 HTML/href、父条目和原生点击验证，不能用自造属性替代。

### 水杉助手

安装入口 `scripts/Install-ShuiQuickAdd.ps1`，源码 `ime/ShuiQuickAdd.cs` 与 `ime/quick_add.py`。安装前确认本助手不在保存，升级只结束已核对路径的助手。默认逻辑目录 `%LOCALAPPDATA%\ZoteroReaderTools\ShuiQuickAdd\` 可被商店应用重定向；启动快捷方式使用物理解析路径。

`status.json` 的 phase 可能在关闭确认窗后仍显示 confirmation，结合实际窗口句柄判断。UIPI 可阻止给高权限水杉发缓存消息，助手请求官方维护快捷键刷新，不自动提权或重启输入法。词库先备份；主词表与个人操作日志的跨 DB 写入不应承诺断电原子性，依靠持久意图和恢复检查。

### Windows 工具与审批

PInvoke 查找无类名窗口时用 `[NullString]::Value`，不要把 `$null` 当成一定能传 C null。含中文的 PS 脚本保持 Windows PowerShell 5 所需 BOM。Python SQLite 用 `contextlib.closing` 明确关闭。

遇 `blocked by policy`，记录被拒的具体操作和理由；不当作命令执行成功，不通过换 shell、改编码或替代删除 API 绕过。若不能完成验收，文档和最终答复明确留出未验证边界。
