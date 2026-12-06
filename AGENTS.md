# Zotero 阅读器项目：接手约定

适用范围：本目录及全部子目录。若上层目录存在其他独立工程（如上层 `../AGENTS.md`），本目录维护的是独立 Zotero 整合项目，不要将侧栏改动误做进其他网页阅读器。

## 开始工作

1. 先读 [项目交接](docs/HANDOFF.md)，涉及部署或故障时读 [运行维护](docs/OPERATIONS.md)。按需再读功能文档，不必全量载入历史方案。
2. 以 `manifest.json`、`src/plugins/`、`plugins/` 和实际安装状态核对版本；历史验收中的版本、日期和数量只代表当时。
3. 此工作区存在大量尚未提交的已实现功能，包括未跟踪文件。先看 `git status`，保留现有改动；不要 `reset --hard`、`clean` 或用旧分支覆盖。
4. Git 在外置 exFAT 盘上可能提示 ownership 不可信；仅对当前命令使用 `git -c safe.directory=<repo-root> ...`，不必改全局配置。
5. 只做文档或只读排查时，不启动验收脚本、不调用模型、不重启应用。实现改动再按影响范围验证。

## 数据与运行边界

- 正式程序：`app/Zotero_win-x64/zotero.exe`；正式配置：`runtime/profile/`；正式文献库：`runtime/library/`。不能把试用库覆盖进正式库。
- `runtime/`、真实配置、登录保护存储、数据库及 WAL/SHM、聊天、OCR 缓存、译文、日志、截图和输入法词库都是私人数据。不得提交、打包发布或打印密钥。
- 编辑插件和配置前做内置盘私有备份；部署前正常关闭 Zotero，允许原生编辑器完成保存，随后备份数据库及现存 WAL/SHM。先在副本上检查，不删除 WAL 来“解锁”。
- F 盘有多次掉线和写入失败历史。盘不可访问时停止依赖它的操作；重连后先备份、校验，再打开。系统报告 Healthy 不证明链路稳定。
- PDF2zh 默认 `http://127.0.0.1:8890`。启停前查询 `/api/tasks`，有活动任务时不能为部署顺手重启。MinerU、OCR、PDF2zh 是不同任务体系。
- 只正常关闭本项目确认过的进程；不用过期 PID，不强杀全部 Zotero/Python，不关闭用户输入法来刷新缓存。
- 用户已授权必要的本机实施与验收，但这不等于可以上传私人资料、推送代码或绕过工具审批。审批拒绝要说明具体操作和原始理由，不能换工具规避。

## 架构和修改入口

- `src/plugins/<id>/` 是与 XPI 对应的解包 JS/XHTML/CSS；并非完整上游 TypeScript 工程。`plugins/` 是部署包。
- 侧栏独立模块处理 ChatGPT、联网、多笔记；`zotero-ai-sidebar.js` 是上游大 bundle，只做有上下文和匹配次数校验的小范围接线。
- `tools/apply_*_hooks.py`、`tools/apply_chatgpt_sidebar_patch.py` 有各自历史基线，不能在未知新版 bundle 上盲目重放。
- `pdf2zh/server/` 管任务与服务；`tools/pdf_layout_engine.py` 装配独立 BabelDOC 内核、公式保护和术语校验。不直接改安装环境内的第三方包。
- `ocr/` 是离线文字层内核和文件任务桥；`ime/` 是水杉选词助手，独立于六个 Zotero 插件。

## 必须保留的行为

- ChatGPT OAuth 凭据留在 Gecko 登录管理器，不混进 `apiKey`；固定允许的接口、账号隔离、取消和权限检查继续生效。模型目录以实际账号为准，不硬编码某个会话中可用的模型。
- AI 写笔记默认指向当前可见面板中的选中笔记，显示目标名；面板未选择具体笔记才回退“AI 笔记”。切换、关闭、新建前等待实际异步保存，不仅调用返回 void 的 `saveSync()`。
- 写入去重绑定文献及笔记身份；工具调用/结果保持配对；不要自动重放 pending/uncertain 写入。
- 术语候选必须审核后入库；保留领域、别名和首选译名约束；严格校验失败不成功导入。
- OCR 创建同条目新附件、保留原 PDF，继续支持取消/续跑/去重；不宣称自动迁移原批注或识别所有公式。
- 图像 Base64 不当正文计数；文字、图片、工具和系统说明的保护分别保留。具体本地上限见 `chatgpt-provider.js`。
- 水杉快捷键当前为 **Ctrl+I**；它会占用某些应用的斜体快捷键。词组确认后才入库，单语候选不自动成为双语术语。
- 主题、笔记/路线/总览、PDF 批注链接、DeepSeek/Qwen 原通道、PDF2zh 版面保护继续正常。

## 构建与验证

```powershell
python tools/plugin_xpi.py check
# 修改插件时：先提升该插件 src/plugins/<id>/manifest.json 的版本
python tools/plugin_xpi.py build <plugin-id>
```

只重建改动的插件，根 `manifest.json` 会记录新版本与 SHA-256；不可只改包、不改源码。保留 `.gitattributes` 的换行约束。

- 侧栏：在 `tests/js/` 运行 `npm test`；缺依赖时先 `npm ci`。目前 15 组脚本，涵盖主题、OCR、联网、ChatGPT、术语、多笔记、全文翻译、输入上下文、内存卫生、Antigravity Bridge、缩放性能与每周整理提案。
- 根 Python：`python -m unittest discover -s tests -p "test_*.py" -q`。
- PDF2zh：在 `pdf2zh/server/` 使用具备测试依赖的解释器运行 `python -m pytest tests -q`。
- OCR：使用 OCR 独立环境在 `ocr/` 运行 `python -m pytest tests -q`。不要升级翻译环境来满足 OCR 依赖。
- 原生 GUI 或模型验收优先使用隔离库及合成材料。准备脚本可能写配置、创建条目或触发用量，阅读后再运行；历史路径和清理条件必须核对。
- 公开前按 `docs/PRIVACY.md` 组装白名单并扫描；不能只扫 Git 已跟踪文件，也不能递归发布工作区。
- 报告清楚区分本次执行、历史通过和未验收。文档修改只需链接、事实、隐私和包一致性核对，不为凑验收重复跑全部模型测试。
