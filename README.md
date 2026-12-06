# Zotero 阅读器与 AI 插件整合包

面向 Windows x64 的 Zotero 阅读环境快照，包含当前阅读器、六个插件、本地 PDF 翻译服务、Antigravity ACP Bridge、每周自动化整理流水线及公式排版修复源码。当前发布版本：2026-12-05。

**新会话接手：** 先读 [AGENTS.md](AGENTS.md)、[项目结构与交接](docs/HANDOFF.md) 和 [运行维护与故障经验](docs/OPERATIONS.md)。实施变更前先核对活动任务与个人数据。

**[下载完整整合包](https://github.com/xiling951/zotero-/releases/latest)**。程序二进制放在 Release，插件与可维护的本机修复代码同时保存在仓库。

本仓库是软件与改进方案的可分享版本，不是个人 Zotero 数据备份。下载后得到全新文献库，需要自行填写 AI 服务地址、模型和 API Key。

**ChatGPT 订阅与 Antigravity ACP Bridge：** AI 侧栏支持 DeepSeek/Qwen API、ChatGPT 官方订阅授权以及本地 Antigravity ACP Bridge（`antigravity_bridge/` + `scripts/Start-AntigravityBridge.ps1` / `Stop-AntigravityBridge.ps1`）。支持 PDF 选段解释、多轮追问、批注工具和受权限约束的笔记写入，见 [ChatGPT 使用说明](docs/CHATGPT-INTEGRATION.md)、[验收记录与适用条件](docs/CHATGPT-ACCEPTANCE.md) 与 [代码图](docs/CHATGPT-CODE-MAP.md)。

**专有名词库与水杉共享：** 新增独立术语插件，支持 AI 提取→预览审核→统一译名、PDF2zh 术语快照、OCR 完成后的提取入口，以及水杉词条导入/导出和本地释义同步。入口为 Zotero **工具 → 专有名词库与水杉共享…**，见 [术语使用说明](docs/TERMINOLOGY.md)。词频和个人输入历史不参与同步。

**多笔记、界面性能优化与快捷造词：** 笔记面板支持新建空白子笔记、下拉切换和明确的 AI 写入目标，保存后再切换或关闭，重启恢复最近选择；见 [多笔记说明](docs/MULTI-NOTE.md) 和 [多笔记验收](docs/MULTI-NOTE-ACCEPTANCE.md)。侧栏与深色模式已完成浅/深色清晰度改版、拖拽缩放性能优化、样式表去重及旧 `startupCache` 自动清理。独立水杉选词助手支持 **Ctrl+I → 核对拼音 → 回车入库**（运行期间占用部分应用的斜体快捷键），见 [安装与使用](docs/SHUI-QUICK-ADD.md)。助手不计入 Zotero 插件数量。

**每周自动化整理流水线（`weekly_automation/`）：** 只读快照读取本地 Zotero 文献库，支持三级分类归档、重复附件移入回收站、多附件拆分为独立条目、附件显示名规范化，以及博客草稿/复习提纲生成。所有 Zotero 写库操作均以待确认提案形式写入 `runtime/weekly-automation/pending-zotero-ops.json`，在 Zotero 侧栏顶部菜单或 **工具 → 每周整理提案…** 弹窗中勾选审核后逐条应用，并支持按批次逆序一键回滚。定时脚本见 `scripts/Run-WeeklyAutomation.ps1` 与 `scripts/Register-WeeklyAutomationTask.ps1`。自定义分类规则请复制 [weekly_automation/taxonomy.json.example](weekly_automation/taxonomy.json.example) 为同目录的 `weekly_automation/taxonomy.json`（已被 `.gitignore` 忽略，若未创建则自动回退读取 `.example` 模板）。

## 当前包含什么

- **Zotero 10.0.10，Windows x64**：Release 内提供干净的程序文件（`Zotero-10.0.10-win-x64-clean.zip`）。
- **Zotero AI Sidebar 0.8.18.14**：集成 ChatGPT 订阅登录、Antigravity ACP Bridge 接入、模型目录自动刷新、多子笔记管理、侧栏全文翻译/原文附件绑定、浅/深色清晰度与拖拽缩放性能优化、内存清理，以及每周整理提案审核弹窗与一键回滚；保留 DeepSeek/Qwen、选段提问及通用网页搜索与网页读取，见 [截图修复记录](docs/CONTEXT-IMAGE-FIX.md)、[联网说明](docs/WEB-SEARCH.md)。
- **Translate for Zotero 2.4.8**：阅读中的文字翻译。
- **Zotero PDF2zh 4.1.8**：连接本地全文翻译服务，含并发上限控制与版面公式保护。
- **AI 侧栏深色模式 1.0.5**：侧栏与模型设置页的主题及布局修复；样式表去重与按需刷新，避免流式回答和拖拽缩放时重复重算，启动时自动清理过期 `startupCache`。
- **扫描 PDF 文字层 1.0.1**：附件右键和工具菜单启动离线 OCR，支持当前页、页范围、整本、取消、续跑与同条目自动导入。
- **专有名词库与水杉共享 1.0.0**：审核后入库、分领域首选译名、侧栏与 PDF2zh 术语接入、水杉词条导出与本地中英释义同步。
- **本地 PDF2zh 服务与公式保护**：位图数学符号预处理、整页对照、公式数量和可检测重叠/越界检查。
- **Antigravity ACP Bridge 与每周自动化整理**：本地 ACP 桥接服务（`antigravity_bridge/`）与只读文献整理/草稿生成流水线（`weekly_automation/`）。

完整版本、插件 ID、来源和 SHA-256 见 [manifest.json](manifest.json)。未修改的上游组件保持原字节，本地维护插件的包与源码对应；解包源码在 [src/plugins](src/plugins)。本地 Python 修复在 [tools](tools) 和 [pdf2zh/server](pdf2zh/server)。

**扫描 PDF 文字层：已接入 Zotero。** 安装仓库当前六个插件后，在文献库右键 PDF 附件 → **OCR：添加可选择文字层…**；也可打开 PDF 后使用工具菜单中的同名入口，新打开的 PDF 还有工具栏 OCR 按钮。

首次准备本地 OCR 环境（无需模型 API Key）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\Setup-OCR.ps1
```

选择当前页、指定 PDF 页范围或整本后开始识别。进度窗口可以取消；关闭窗口不取消任务。再次运行原文件会复用已完成页面，重启 Zotero 后会恢复任务记录并导入已完成结果。OCR 采用本地 CPU，整本扫描教材可能需要较长时间。

验证通过后自动创建标题以“**OCR文字层**”开头的新附件，放在原文献条目下，并关联原附件；不会覆盖原 PDF，也不会自动迁移原附件的批注。独立 PDF 没有父文献条目时，结果保持独立并加入原集合。重复处理相同原件和相同页范围会复用已导入结果，失败或未验证的结果不会自动导入。

打开新附件即可选择、复制和搜索文字，并将选区交给 AI 侧栏。对扫描图片或复杂公式的识别仍需人工核对。已有原生文字层、已有隐藏 OCR 层和空白页自动跳过，局部识别保持原书所有页面。

命令行入口仍保留：

```powershell
.\ocr\runtime\Scripts\python.exe -I .\ocr\text_layer.py "教材.pdf" --pages 16-20
```

## 使用完整 Release 整合包

1. 从 Release 下载 `Zotero-Reader-and-Plugins-2026.12.05.zip` 并解压到可写目录。
2. 已具备 Git、Python 环境不代表已具备翻译依赖；安装 [uv](https://docs.astral.sh/uv/getting-started/installation/)，在解压目录运行：

   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\Setup.ps1
   ```

   该脚本联网准备独立 Python 3.12 环境和锁定的翻译依赖。首次下载可能需要时间；OCR 模型请另运行 `scripts/Setup-OCR.ps1` 安装。

3. 启动独立环境：

   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\Start-Zotero.ps1
   ```

4. 在 Zotero 设置中自行配置 AI Sidebar、翻译服务和 API Key。PDF2zh 选择 `pdf2zh_next`、本机服务地址 `http://127.0.0.1:8890`，并填写自己的翻译服务账号。不同模型服务的联网能力与额度由相应提供方决定。

运行数据放在本项目的 `runtime/`，不会读取旧电脑配置目录或自动导入私人文献。不要把新产生的运行目录提交回 Git。若 8890 已被另一套翻译服务占用，启动脚本会停止并提示；可指定 `-ServerPort`，并在 PDF2zh 设置中同步修改服务地址。

启动脚本的其他选项：

| 选项 | 作用 |
| --- | --- |
| `-ReaderOnly` | 只启动阅读器，不启动翻译服务 |
| `-ServerTimeoutSec 120` | 等待翻译服务就绪的秒数，默认 60；首次导入依赖较慢的电脑可调大 |
| `-StopServerOnExit` | 脚本保持运行，关闭 Zotero 后自动停止它启动的翻译服务 |

翻译服务在后台运行，进程号记录在 `runtime/pdf2zh.pid`；需要时运行 `scripts\Stop-Translation.ps1` 停止（只会结束本项目虚拟环境中的进程）。服务未能就绪时，脚本会结束该进程并显示错误日志末尾；上一次的日志保留为 `runtime/pdf2zh.log.1`。同一配置目录的 Zotero 已打开时，脚本不会重复启动。

浏览器打开 `http://127.0.0.1:8890/` 可查看翻译进度面板：跟随系统深浅色，运行中任务实时计时，服务重启后自动重连。

完整包已带阅读器程序。只克隆源码的用户，可将 Release 的 `Zotero-10.0.10-win-x64-clean.zip` 放在项目根目录，再执行 Setup（脚本会自动读取 `manifest.json` 中的压缩包文件名与 SHA-256）；或通过 `-AppArchive` 指定文件。`-SkipPython` 仅准备独立阅读器与插件，全文翻译服务仍需后续安装依赖。

## 隐私与发布边界

本次发布采用文件白名单重新组装，**没有复制现用的 profile 或 library**。不包含文献 PDF、笔记与批注数据库、聊天、解析缓存、译文、截图、日志、浏览器 Cookie、同步账号或 API Key。

仓库中的配置仅来自经过检查的示例模板。`runtime/`、真实配置文件、虚拟环境、翻译结果和日志均由 `.gitignore` 排除；Git 提交使用仓库专用名称和 GitHub noreply 邮箱，不携带本机 Git 作者邮箱。

发布前会扫描仓库及 Release 压缩包，包括插件内部文件；扫描摘要见 [docs/privacy-report.json](docs/privacy-report.json)。扫描只能降低误传风险，后续贡献仍应遵守 [隐私检查说明](docs/PRIVACY.md)。不要上传自己的配置目录来报告问题。

## 下一步改进方向

已实施：[ChatGPT 订阅接入方案](docs/chatgpt-subscription-integration-plan.zh-CN.md)。核心功能已部署至本机正式 Zotero，历史真实账号、工具、联网、翻译、续期和插件共存检查通过。后续补齐多账号/撤销、OCR 完整选段交互及更多 DPI/长任务边界；截图本地误报已修复，实际图像推理仍需补充验收，再评估 ChatGPT 原生联网和 MCP 本地适配。PDF2zh 订阅接入仍为独立后续项目，证据见 [验收记录](docs/CHATGPT-ACCEPTANCE.md)。当前继续事项以 [项目交接](docs/HANDOFF.md) 为入口。

详细方案：[Zotero 扫描 PDF 文字层与 AI 选段提问实施方案](docs/zotero-pdf-text-layer-implementation-plan.zh-CN.md)。原 DeepTutor 计划作为设计参考保存在 [docs/pdf-text-layer-implementation-plan.zh-CN.md](docs/pdf-text-layer-implementation-plan.zh-CN.md)，本项目的实施主体是 Zotero。

按以下顺序推进：

1. **先固定当前源码基线。** 当前本地 AI Sidebar 为 0.8.18.5，ChatGPT 接入前基线为 0.8.18.1；订阅接入、多笔记模块及可复现入口补丁已保存。旧分卷及联网定制源码留在 `development/legacy-local-patches/` 作为参考；当前通用搜索与网页读取已接入 XPI，其余历史功能仍需逐项确认。先核对实际菜单、选区、联网、笔记和分卷，再合并差异。
2. **验证 OCR 内核。** 独立 RapidOCR CPU 环境，处理中文、英文、长行、旋转页和图注；只增加不可见文字，保持扫描页面外观。先完成样本验收，再处理整本教材。
3. **完善文字层插件任务体验。** 已实现独立插件、文件任务记录、当前页/页范围/整本、进度、取消与断点续跑；下一步补充更大样本验收和任务清理界面。
4. **完善 OCR 副本管理。** 同条目导入、来源关联、结果去重和失败拦截已实现；继续验证同步、群组权限及批注跨附件定位。
5. **接通 AI 选段闭环。** 选区、页码和缓存绑定实际 OCR 附件；选段提问不要求先完成 MinerU 全书解析，也不受其单文件页数限制阻塞。
6. **验证质量和插件共存。** 检查中文选择/复制/搜索、位置、页面渲染、附件去重、中断恢复、深浅色界面和已有翻译保护，再交付真实教材验收报告。

实施方案里出现的样本页和历史检查数据仅是设计依据。真实教材、个人条目编号、资料 ID 和私人路径不随仓库发布；下一轮执行时由用户选择本地文件并重新读取页数和哈希。

## 开发与复现

```text
plugins/                      当前六个插件 XPI
src/plugins/                  XPI 中对应的解包脚本与资源
antigravity_bridge/           本地 Antigravity ACP Bridge 服务端
weekly_automation/            每周文献只读整理、草稿生成与模板 taxonomy.json.example
pdf2zh/server/                本地翻译服务与示例配置
pdf2zh/requirements-managed-lock.txt
pdf2zh/layout-runtime-requirements.txt
ocr/                          本地扫描 PDF 文字层内核与 Zotero 任务桥
ime/                          水杉选词托盘助手
tools/                        公式保护、PDF 分卷内核、XPI 校验与打包
scripts/                      安装、启动、停止、Bridge 及每周定时任务脚本
tests/                        根 Python 单元测试（含 Bridge、术语与每周自动化）
tests/js/                     本地维护插件的 15 组 jsdom 回归测试
development/legacy-local-patches/
docs/                         方案、隐私、交接与运维说明
licenses/                     上游许可证
```

翻译原环境与独立版面内核分别安装，避免把旧 `pdf2zh-next` 的依赖约束直接升级破坏。当前保护适用于已配置的 OpenAI、DeepSeek 或 OpenAICompatible 翻译路径；复杂版式不能保证百分之百还原，重要公式仍需对照原文。

常用检查（CI 在每次推送时于 Windows 上执行同样的步骤，见 [.github/workflows/ci.yml](.github/workflows/ci.yml)）：

```powershell
python tools\plugin_xpi.py check                     # XPI、manifest.json 与 src/plugins 逐字节一致
python tools\privacy_scan.py . --report $env:TEMP\privacy.json
python -m unittest discover -s tests -p "test_*.py" -q
cd pdf2zh\server; python -m pytest tests -q          # 合成 PDF 回归测试
cd tests\js; npm ci; npm test                        # 侧栏与插件共 15 组测试脚本
```

修改 `src/plugins/<id>` 后，先在插件自己的 `manifest.json` 提升版本号，再运行 `python tools\plugin_xpi.py build <id>`：固定时间戳与文件顺序重建 XPI（同一源码总得到同一 SHA-256），并更新根目录 `manifest.json`。只重建确实修改过的插件，上游 XPI 保持原字节。`.gitattributes` 禁止 Git 改写 `src/plugins` 的换行符，否则 Windows 的 `core.autocrlf` 会让源码与 XPI 不一致。

公式预处理先用 PyMuPDF 找出含小位图的页面，只对这些页面运行 pypdf 内容流解析；结果与逐页解析完全相同，300 页合成文档上从约 5.7 秒降到 1.6 秒。

Release 还提供上游源码快照，以便获取原始开发工程。部署包中的解包 JavaScript 与当前插件一一对应；不要将它误称为完整 TypeScript 开发工程。后续改进应在对应上游源码中维护，保留本机修改并重建 XPI。

## 来源与许可

这是整合与本地改进项目，并非 Zotero 官方发行版。上游作者署名、商标与组件许可证保留，见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 和 [licenses](licenses)。各组件分别适用其原许可证，不把整个整合包视为单一自有软件。
