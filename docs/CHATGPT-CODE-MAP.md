# ChatGPT 订阅接入代码图

当前交接更新：2026-11-18，AI Sidebar 为 0.8.18.5。下文 0.8.18.2 是订阅接入阶段的历史基线；后续多笔记、术语及截图保护见 [项目交接](HANDOFF.md)、[多笔记](MULTI-NOTE.md)、[截图修复](CONTEXT-IMAGE-FIX.md)，包身份以根 `manifest.json` 为准。

状态：0.8.18.2 已在本机正式环境部署，核心功能验收通过；具体覆盖与未覆盖边界见 [验收记录](CHATGPT-ACCEPTANCE.md)。基线为 `9541204` 及接入前已有的 OCR、联网、主题和翻译修复，没有丢弃工作区原有修改。

## 构建方式

当前仓库提供与 XPI 对应的解包 JavaScript。没有假定它是完整 TypeScript 工程。接入逻辑独立成文件；对上游打包脚本仅使用有匹配次数检查的入口补丁。

`tools/apply_chatgpt_sidebar_patch.py` 应用于接入前的 AI Sidebar 0.8.18.1，可重复运行。重新获取上游源码时，迁移这些入口并保留独立模块，不在新上游版本上盲目执行文本替换。

相关官方接口依据见 [实施方案](chatgpt-subscription-integration-plan.zh-CN.md) 的参考文档。实现前已重新获取注册、模型和预览限制文档，并确认 Responses 的 namespace 工具结构。

## 文件职责

- `src/plugins/zotero-ai-sidebar@local/content/scripts/chatgpt-auth.js`：官方公开客户端 OAuth、PKCE、一次性回调、JWT 签名验证、账号隔离、串行刷新、撤销和取消。
- `content/scripts/chatgpt-provider.js`：固定官方模型/推理接口、订阅专用请求白名单、SSE、完成事件、工具 namespace 与结果续传、错误和账号任务互斥。
- `content/scripts/chatgpt-write-guard.js`：写入前持久记录、目标绑定、重复写入阻止、崩溃后不盲目重放。
- `content/scripts/chatgpt-runtime.js`：Gecko 登录管理器、回调 HttpServer、私有偏好配置、Zotero 目标与权限检查、设置窗口。
- `content/chatgpt-settings.xhtml` 和 `.js`：系统浏览器登录、账号、模型目录、连接测试和侧栏模型选择。窗口地址必须使用已注册的 `chrome://zotero-ai-sidebar/content/chatgpt-settings.xhtml`。
- `bootstrap.js`：加载模块和退出清理；构造模块时不登录、不监听回调端口、不请求模型目录。
- `content/scripts/zotero-ai-sidebar.js`：小范围接线，包含 Provider 工厂、API Key 准入兼容、快速选段问答、设置卡片、连接测试和不可变笔记目标。

上列 `content/` 路径均相对于 `src/plugins/zotero-ai-sidebar@local/`。

## 配置与凭据

沿用 `provider: openai`；新增认证类型存入 `extras.authMode: chatgpt_oauth`，账号引用为 `extras.accountRef`。放入 extras 是为了兼容当前上游 preset 规范化和保存过程，避免新增顶层字段被丢弃。

OAuth token 不写入原 `apiKey`。偏好配置只保存账号引用、客户端注册、主机 ID 和模型元信息；token 由 Gecko 登录管理器保存于当前 profile 的保护存储。正式文献库和试用库相互独立，不能用复制试用 `key4.db` 覆盖正式 profile 的方式迁移账号。

写入记录在当前 profile 下的 `chatgpt-write-ledger.json`，仅记录操作哈希和状态，不保存笔记正文。`pending`/`uncertain` 状态不自动重放；需先核对笔记或批注。

## 已接入入口

- 设置中的“+ ChatGPT 订阅”。
- 原侧栏 Provider 与模型切换。
- 原快速选段解释的模型准入。
- PDF/批注/笔记本地工具。
- 现有 DeepSeek Search/Fetch 的工具挂载。
- 原侧栏翻译经 Provider 工厂调用的路径。

云端 MCP 不发送到订阅通道；界面提示当前不支持。PDF2zh 和独立划词翻译仍使用原服务。

## 验证与试用工具

`tests/js/chatgpt-auth.test.js` 用真实 WebCrypto 签名验证 JWT 和 PKCE，不只是模拟验签通过。

`tests/js/chatgpt-provider.test.js` 检查实际打包 Provider 工厂、选段准入、已有权限执行器、SSE 分块、错误、工具续传与搜索挂载。

`tests/js/chatgpt-tools.test.js` 检查持久去重、并发、重启、目标变化和写入后崩溃。既有主题/OCR/搜索测试继续保留。

`tests/js/chatgpt-settings.test.js` 加载实际 XHTML 和脚本，检查界面初始化、已保存模型恢复、无启动网络请求和模型保存。

`tools/prepare_chatgpt_trial.py` 生成独立配置、合成 PDF 和试用诊断插件，只准备文件，不启动程序、不读取正式文献库。试用报告明确验证按钮是否实际渲染，不能把 `openDialog()` 返回当作界面加载成功。

## 实机修复与维护边界

真实 SSE 曾出现 `response.output_item.done` 携带工具调用、但 `response.completed.response.output` 为空数组的情况。Provider 保留已接收的输出项，防止工具调用丢失和空回复；对应回归已覆盖。

调用者取消时可以结束等待共享刷新，避免一个请求的停止破坏其他调用的令牌续期。已保存模型从本地目录恢复，不在打开设置时自动发网络请求。

`tests/zotero-integration/` 保存合成试用、正式验收、主题/OCR、迁移和最终冒烟的原生测试插件源码，准备工具位于 `tools/prepare_chatgpt_*.py`。运行产物只在忽略的 `runtime/` 中。

`trialAutomation` 等私有开关默认关闭，仅由明确准备的测试环境开启。`finishMaintenance()` 受私有 `maintenanceCleanup` 开关约束，只卸载明确列出的临时插件并清理测试开关；不对模型暴露维护工具。正式部署已完成清理。

Gecko 内嵌存储没有复制试用的 `key4.db`；一次性迁移使用 `tools/chatgpt_credential_transfer.ps1` 的 Windows 当前用户 DPAPI 管道，凭据不写命令参数或明文文件。旧试用副本只本地清除，不撤销正式会话。AI Sidebar 单插件自动更新被关闭，未来先合并本地适配再升级。
