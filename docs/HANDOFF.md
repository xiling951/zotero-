# Zotero 项目交接

初版整理日期：2026-11-18。最近更新：2026-12-05。本文供新会话接手当前本机工作区，细节约定见 [AGENTS.md](../AGENTS.md)，操作见 [运行维护](OPERATIONS.md)。文档不包含账号、API Key、用户资料名称或私人备份的绝对路径。

## 1. 项目定位与现状

这是 Windows x64 的 Zotero 阅读器、AI 侧栏及插件整合项目，公开仓库为 `https://github.com/xiling951/zotero-`，本机仓库目录记作 `<repo-root>`。若上层目录存在其他独立工程，本项目的实施主体始终是 Zotero。

用户主要需求是：阅读论文与扫描教材、划线解释、专业中文问答、全文翻译、OCR 文字层、多笔记管理、统一术语、水杉输入法共享以及每周文献整理自动化。优先保护正在使用的文献、笔记、批注、聊天和账号配置。

根清单、源码和六个 XPI 已于 2026-12-05 核对一致：

- Zotero：**10.0.10**，程序目录在 `app/Zotero_win-x64/`，干净归档为 `Zotero-10.0.10-win-x64-clean.zip`。
- AI Sidebar：**0.8.18.14**。包含 ChatGPT 订阅、Antigravity ACP Bridge 接入、多笔记、术语与截图上下文修复、侧栏「全文翻译」「原文」的 PDF 附件绑定、右下角模型刷新、浅/深色清晰度与拖拽缩放性能优化、内存清理，以及每周整理提案弹窗审核与一键回滚。
- PDF2zh 插件和本机服务：**4.1.8**（含并发任务上限与位图公式保护）。
- 独立划词翻译 Translate for Zotero：**2.4.8**。
- AI 侧栏深色模式：**1.0.5**（样式表去重、按需刷新及旧 `startupCache` 自动清理）。
- 扫描 PDF 文字层：**1.0.1**。
- 专有名词库与水杉共享：**1.0.0**。
- 水杉选词助手：另一个 Windows 小程序，不计入六个 Zotero 插件；当前快捷键 **Ctrl+I**。

所有插件 ID、版本及 SHA-256 以 [manifest.json](../manifest.json) 为准。

## 2. 目录和执行链

```text
Zotero-next/
  AGENTS.md                    本项目长期工作约定
  manifest.json                插件身份、版本、包哈希、来源
  app/                         本机阅读器程序，私有运行目录，排除 Git
  plugins/                     六个可部署 XPI
  src/plugins/                 与 XPI 对应的解包源码
  antigravity_bridge/          本地 Antigravity ACP Bridge 服务端
  weekly_automation/           每周自动化只读整理流水线与 taxonomy.json.example 模板
  pdf2zh/server/               HTTP 服务、配置、任务、进度及翻译启动
  pdf2zh/layout-runtime/       独立版面内核安装位置，排除 Git
  ocr/                         OCR 内核、独立环境及 Zotero worker
  ime/                         水杉托盘助手和本地 SQLite 词库适配
  scripts/                     Setup、启动、停止、Bridge、OCR/选词助手及每周定时脚本
  tools/                       公式保护、版面检查、术语、分卷、打包和验收准备
  tests/                       根 Python 单元测试（含 Bridge、术语与每周自动化）
  tests/js/                    15 组插件回归脚本
  tests/zotero-integration/    原生 Zotero 合成验收插件源码
  docs/                        使用、方案、验收、隐私与交接
  development/legacy-local-patches/
                               旧分卷/联网定制参考，不代表全部已合入
  runtime/                     正式 profile/library、任务、输出和试用，全部私有
```

AI 阅读链：Zotero Reader/文献条目 → 侧栏上下文与工具会话 → 原 Provider 工厂 → DeepSeek/Qwen API 或 ChatGPT 订阅 Provider → 流式回答、本地工具、选中笔记写入。

侧栏全文翻译链：当前 Zotero Reader 附件 → 匹配的 MinerU 解析缓存（首次无缓存时点击按钮触发解析）→ 侧栏翻译会话与 PDF 原文对照。arXiv LaTeX 源保留独立入口。

PDF2zh 版面翻译链：PDF2zh 插件 → 本机 8890 服务 → 任务/子进程 → `tools/pdf_layout_engine.py` → 独立 BabelDOC + 已配置翻译服务 → 版面/术语校验 → 结果返回并导入。同条目归属由插件桥处理。

OCR 链：附件菜单/阅读工具栏 → OCR 插件 → 无网络端口的文件任务 → `ocr/zotero_worker.py` → `ocr/text_layer.py` → 文字层结果校验 → 原条目下的新附件。

MinerU 是 AI 侧栏的文档解析通道，和本地 OCR、PDF2zh 翻译是三件事。不能用一个通道的进度判断另一个通道成功或失败。

## 3. 功能与关键源码

侧栏插件根：`src/plugins/zotero-ai-sidebar@local/`。它是解包 bundle，不是完整上游 TypeScript 工作区。

- `bootstrap.js`：注册 chrome 资源、构造模块、启动与清理。
- `content/scripts/zotero-ai-sidebar.js`：上游大 bundle；界面、原 Provider、上下文规划、工具会话及本地模块入口。
- `chatgpt-auth.js`：OAuth/PKCE、回调、JWT、串行刷新、撤销与取消。
- `chatgpt-provider.js`：固定模型/推理接口、SSE、工具续传、账号互斥、文字/图像本地保护。
- `chatgpt-runtime.js`：Gecko 登录保护存储、配置、账号/模型和文献权限边界。
- `chatgpt-write-guard.js`：持久去重、目标绑定、崩溃后的不确定写入保护。
- `local-web-search.js`：挂载已配置的 DeepSeek 通用搜索与网页读取。
- `multi-note-manager.js`：原生笔记面板、当前目标、切换前保存与最近选择恢复。
- `antigravity-provider.js`：本地 Antigravity ACP Bridge 接入与流式对话适配。
- `weekly-ops-runtime.js`：每周整理提案队列加载、本地通知端点、审核弹窗、6 类受控写库操作与按批次逆序一键回滚。
- `content/chatgpt-settings.xhtml`、`.js`，`content/preferences.xhtml` 和 `content/sidebar.css`：设置与样式。

上述 `.js` 模块未写目录前缀时，位于侧栏的 `content/scripts/`。更多接线位置见 [ChatGPT 代码图](CHATGPT-CODE-MAP.md)。

### ChatGPT 与联网

订阅接入已经在此工作区实现，历史核心原生验收通过；不是读取桌面端 Cookie 或假装已有 API Key。原 DeepSeek/Qwen 通道仍保留。账号引用在 preset 的 `extras` 中，敏感 token 在当前 profile 的 Gecko 登录管理器。

不能根据本机历史可用性承诺别人的订阅、任意模型或未来服务契约仍可用；接手时获取该账号模型目录。PDF2zh 与独立划词翻译并未自动改成 ChatGPT 订阅计费。当前通用搜索使用另配 DeepSeek 服务和独立用量，ChatGPT 云端 MCP 及原生搜索并未作为已完成能力交付。

### 2026-11-18 修复：侧栏全文翻译、原文与模型菜单

- **0.8.18.6「全文翻译」**：旧逻辑按父条目挑 PDF。此次故障中，库副本显示旧缓存匹配同条目下另一份 10 页附件，截图中正在读的是 26 页 PDF。现在以当前 Reader 附件绑定 MinerU 解析、翻译会话、进度和原文对照。按钮与异步加载结果都校验目标标签及附件，快速切换时不会把上一个结果渲染到当前页。父条目旧缓存只有在文件大小、修改时间匹配且同条目中无歧义时才可复用。当前 PDF 尚无解析缓存时，点击「全文翻译」会先解析该附件。入口为侧栏 bundle 的 `showFullTranslation()` 和 `loadMineruCacheForPdf()`，回归见 [全文翻译测试](../tests/js/full-translation.test.js)。
- **0.8.18.7「原文」**：旧的 API 对话路径按父条目取全文，可能读到同条目下另一份 PDF。现在发送时把当前 Reader 的 `pdfAttachmentID` 和「原文」开关状态写入该轮消息。排队后切换标签也会按这份附件读取，PDF 工具、选区附近的上下文和 Reader 校验使用同一附件。依次使用这份 PDF 对应的 MinerU 缓存、Zotero 文字索引和本机 PDF 文字层提取。没有可读文字时提示解析、OCR 或关闭「原文」后发送。悬停按钮可核对目标文件名。入口为 `sendMessage()`、`resolvePinnedFullText()` 和 `readCurrentPdfText()`，回归见 [输入区上下文测试](../tests/js/composer-context.test.js)。
- **0.8.18.7 右下角模型菜单**：旧菜单只读预设里存过的目录。`renderModelSwitcher()` 现在调用 `chatgpt-runtime.js` 的 `refreshModelCatalog()`，首次显示和打开菜单时用当前授权账号查询 `GET /v1/models`。按服务端顺序显示可列出的模型和名称，推理传 `slug`。当前选择仍可用时保留，刷新失败保留已有目录。2026-11-18 正式账号实际返回并保存了 `gpt-6.2-sol`、`gpt-6.2-astra`、`gpt-6.1-terra`，原选中模型保留。后续账号权限以实时目录为准。回归见 [输入区模型测试](../tests/js/composer-context.test.js)。

### 多笔记

面板可以新建空白子笔记、下拉切换、自动保存、重启恢复最近选择。手动“写入笔记”和工具写入默认使用当前可见笔记，目标名可见；面板关闭或无具体目标时才回退旧“AI 笔记”。“笔记/路线/总览”、公式和批注引用继续保留。

核心经验：`saveSync()` 返回 void 不代表底层 SQLite 写入完成。必须等待原生 `EditorInstance._save` 的异步保存与事务，且跨文献/已删除笔记不能静默回退写入。去重范围包括文献和笔记，允许同一段内容分别写入两份笔记。

### OCR、术语和水杉

OCR 原件不覆盖，处理部分页保留整本页面；有检查点、取消、恢复、同条目导入、来源关联和结果去重。尚不承诺自动迁移原批注、所有公式准确、全部 DPI/群组同步场景。

独立术语插件在 `src/plugins/zotero-terminology@local/`；AI 提取先审核，再保存领域、别名、首选译名。侧栏、OCR 后提取及 PDF2zh 快照已接线。PDF2zh 严格译名检查在 `tools/pdf_reviewed_terms.py`，失败不按成功导入。

水杉共享有两种不同工作流：术语插件的显式导入/导出及释义同步；`ime/` 助手的单语快捷造词。后者不会自动生成双语术语。快捷键 Ctrl+I、核对拼音后入库，重复词保留权重；会占用部分应用的斜体快捷键。缓存刷新是请求，不保证已得到候选刷新确认，也不自动重启输入法。

## 4. 已获得的证据与边界

- 2026-10-22：ChatGPT 核心真实账号与原生工具验收，见 [记录](CHATGPT-ACCEPTANCE.md)。没有覆盖的账户撤销/多账号等边界不要外推。
- 2026-10-25：术语审核、真实提取/翻译、严格首选译名检查及原数据保护，见 [术语验收](TERMINOLOGY-ACCEPTANCE.md)。
- 2026-10-25：实际新建两份笔记、真实 DeepSeek 分别写入、重启后归属/内容、主题/引用/公式保留，见 [多笔记验收](MULTI-NOTE-ACCEPTANCE.md)。
- 2026-10-25：水杉真实选词确认、入库、重复跳过及受控词清理；后续热键 Ctrl+X 再改 Ctrl+I 均做过实际窗口检查。历史机器报告保留首次哈希，不可重写成新热键已测试同一旧文件。
- 2026-10-31：硬盘重连后，在副本检查 SQLite/全文索引，通过；当时 26 份笔记、68 个附件可访问，55 份历史 PDF 哈希一致。这些数量不是今天文献库的应有数量，不要据此删除新增内容。
- 2026-10-31：0.8.18.5 修复把截图 Base64 算作文字上下文的误报；九组 JS 回归及六包一致性通过，26 份当时笔记 HTML 保留。额外原生图像推理验收没有取得结果，后续验证启动被审批拦截。见 [截图修复](CONTEXT-IMAGE-FIX.md)。
- 2026-11-18：上述 0.8.18.6 和 0.8.18.7 已构建和部署。最终十一组 JavaScript 回归、十一项根 Python 单元测试和六包一致性检查通过。正式 profile 核对了 0.8.18.7 的启用状态和包哈希，正常重启后核对了账号目录持久化，并恢复临时启动扫描设置。部署前在内置盘备份，数据库副本通过完整性和外键检查。
- 待验收：0.8.18.6 的隔离原生窗口自动验收受执行环境拦截，截图 PDF 未实际跑翻译。0.8.18.7 已验证真实账号模型目录与本地回归，尚未用新模型发起推理，也未实际向服务发送 PDF 来验证「原文」。后续需要走原生界面时优先使用同条目下的两份合成 PDF，核对翻译预览、模型切换及发送所取的正文。

历史报告中的本机测试不能代替全新电脑安装或最新服务端兼容检查。公开 GitHub Release 尚未随全部本地功能更新。

## 5. 历史运行快照与优先继续项

**2026-11-18 03:29（America/Tijuana），修复前：** 正式 Zotero 窗口有响应；PDF2zh 8890 `/health` 为 ok，版本 4.1.8，版面保护和术语能力开启。`/api/tasks` 返回同一输入文件的两个活动任务，较早任务在公式/样式解析阶段，较新任务在 PDF 读取阶段。没有在本文中保存文件名、任务 ID 或路径。同日部署 0.8.18.7 前复查时没有活动任务。下个会话需重新查询服务状态和任务。

接手优先顺序：

1. **先确认活动任务和外置盘连接。** 若再次发现同一文件有多个活动任务，先核对任务身份和输出归属。历史上观察到重复，尚无并发覆盖的结论。
2. **改进 PDF2zh 真实进度。** 当前可出现 `status=running, progress=100, finished=false`；这不是成功。核查 `utils/execute*.py` 的多阶段/Rich 输出解析，避免把阶段计数当全流程进度。任务成功应以服务最终状态及输出校验为准。
3. **保存完整可分享的软件基线。** 大量当前源码/包还未提交，先白名单与隐私检查，再在用户要求时提交/推送和更新 Release，不要发布 `runtime/`。
4. **扩大 OCR 与图像提问实机样本。** 特别是中文教材、当前 OCR 附件绑定、长任务、公式和多图上下文；0.8.18.5 的本地测试不等于所有视觉模型路径验收。
5. **处理长期存储可靠性。** 评估把程序、profile、活动 SQLite 数据库和缓存迁入内置盘，外置盘作备份；先统计容量和路径依赖，不自动迁移。
6. **继续 UI 与专业术语质量。** 新功能保持窄侧栏、深浅色、明确写入目标；补充术语来源定位、领域冲突、词库版本比较，以及输入法候选刷新可观测性。

## 6. 经验索引

- 外置盘失联时，Zotero、资源管理器和后台 Python 可同时出问题；先对照 UASPStor 129、disk 153/51、exfat 延迟写入及 WAL 路径，不能仅凭“点了公式”判断编辑器 bug。
- Windows Error Reporting 会重复处理旧 BlueScreen 报告；核对原转储日期、系统开机时间及事件 41/6008，不能把本次上报时间当本次蓝屏时间。
- 0%/100%、“未响应”、进程存在都不是足够证据。结合两次进度、CPU 增量、日志阶段和产物校验；不要只看界面。
- XPI 字节更新而缓存版本未更新曾发生；版本号、包哈希、实际启用状态三者都查。一次性扫描和 `-purgecaches` 后恢复原配置。
- 对话图片的 Base64 是传输数据，不应按正文字符数计算；真正图像仍消耗模型上下文，不能简单删掉所有保护。
- Chrome/XHTML 初始 `about:blank` 会卸载，不能当作用户取消；`openDialog()` 返回也不证明按钮渲染成功。
- 正式登录不能用试用的 `key4.db` 覆盖；不要复制/复用可能轮换的 refresh token 去并行测试。
- Windows PInvoke 的字符串 null 要使用 `[NullString]::Value`；PowerShell 中文脚本需要兼容 Windows PS 5 的 UTF-8 BOM。
- Python SQLite 连接上下文不会自动关闭连接；用 `contextlib.closing`，避免 Windows 文件锁造成假故障。
- 商店应用可重定向 LocalAppData；助手启动项必须指向解析后的物理路径，不把带 SID 的路径写入公开资料。
- 精确测试产生的词条/笔记要按身份清理，不用整库回滚抹掉用户新改动。原生验收准备工具并非无副作用的普通单元测试。

## 7. 下个会话的最短接手步骤

1. 读本文件和根 `AGENTS.md`；查看 `git status`、`manifest.json` 与 `python tools/plugin_xpi.py check`。
2. 用 [运行维护](OPERATIONS.md) 的只读命令确认磁盘、正式实例、8890 健康和活动任务，避免依赖旧 PID。
3. 先确定用户本轮目标，再按模块读代码和相应验收文档；不要自动重跑历史迁移、正式验收或安装脚本。
4. 实施前备份，改动后只做必要检查，记录实际证据与未完成边界。

功能入口：[ChatGPT](CHATGPT-INTEGRATION.md)、[OCR](OCR-PLUGIN.md)、[多笔记](MULTI-NOTE.md)、[术语](TERMINOLOGY.md)、[水杉快捷键](SHUI-QUICK-ADD.md)、[联网](WEB-SEARCH.md)。
