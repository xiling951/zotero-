# ChatGPT 订阅辅助阅读：本机验收记录

日期：2026-10-22。结论：**核心阅读功能已完成真实账号测试并部署至正式 Zotero，用户已确认能够使用。** 本报告区分实机、自动化和未覆盖场景，不代表全部设备、模型及异常组合的认证。

## 版本与交付物

Windows x64；Zotero **10.0.6**；AI Sidebar **0.8.18.2**。原主题插件 1.0.3、OCR 1.0.0、PDF2zh 4.1.7、Translate for Zotero 2.4.8 保持启用。

当前 AI Sidebar XPI SHA-256：

```text
c7374638b0c780b0bc3a8aab60e334c26a6b4cd7dc9b6c541405368ee2ad9864
```

源码 `src/plugins/zotero-ai-sidebar@local/`，部署包 `plugins/`；五个 XPI 均通过源码、manifest 和哈希一致性检查。脱敏摘要见 [chatgpt-acceptance-report.json](chatgpt-acceptance-report.json)。本次本机部署没有自动更新 GitHub Release，历史下载包仍以历史发布记录为准。

## 真实账号与阅读

- 官方浏览器授权完成，真实模型目录可读取；本次模型为 GPT-6.1-Sol，不硬编码成所有账号的可用名单。
- 用户实际试用截图确认：合成 MOSFET PDF 划选阈值电压段落后，原侧栏显示中文解释和注释建议。2026-10-22 用户再次确认功能已可在 Zotero 使用。
- 独立试用完成连续 **5 轮**真实问答，包括当前条目信息读取、批注读取、选段解释、体效应追问及中文翻译；模型实际调用本地工具并取得结果。
- 正式 profile 迁移授权后推理成功；实际刷新令牌、确认刷新凭据轮换，续期后再次推理成功。
- 正式实例调用原侧栏翻译流程得到中文。实际取消进行中的回答；最终包另验证等待认证/续期时可及时取消。

本机原始证据：试用 profile 的 `chatgpt-acceptance.json`，正式 profile 的 `chatgpt-migration-report.json`、`chatgpt-formal-acceptance.json`、`chatgpt-final-smoke.json`。它们保留在忽略的运行目录，公开摘要不复制账号、文献标识或回复正文。

## 工具、联网和笔记

- 原本地执行器完成真实条目与批注读取，保留参数验证和写入权限。
- 默认权限下写入被拒绝、没有创建笔记；受控测试明确允许写入后实际创建 **1 个子笔记**，重复同一内容只出现一次。没有改变用户日常 YOLO 设置。
- 不可变写入目标、并发/重启去重、写入后崩溃不盲目重放由自动化验证。
- ChatGPT 实际调用 `web_search`、`web_read`，独立 DeepSeek Search/Fetch 返回真实网页内容，回答含来源链接。
- 原 Qwen、DeepSeek 各完成真实模型请求。联网关闭、不交叉发送凭据、搜索取消和安全错误由适配器自动化覆盖。

## 启动与界面

- 独立实例验证主窗口、WebCrypto、回环 HTTP、Gecko 凭据写入/读回/清理、插件服务与合成 PDF。
- 升级前 **2 次**基线和接入候选版本 **10 次**冷启动完成，候选包含 **5 次离线**；最终包随后在正式环境启动、推理与清理通过。
- 十轮覆盖的是当时的接入候选包，不能写成最终哈希包的十轮验收。启动钩子 `readyMs` 接近零，不是完整启动耗时，不能用于宣称性能提升。
- 空白登录窗口修复为注册的 chrome URI，实机控件/标题验证通过，用户确认看到按钮。
- 真实连接窗口深浅色截图复核、已保存模型恢复通过，文字对比度 **21.0:1 / 16.54:1**。使用可换行按钮及内部滚动；没有穷举全部 DPI 和缩放组合。

## 原插件共存

- **OCR**：真实本地识别中英文合成扫描 PDF，插件将新附件导入同一父条目并在 Reader 打开。可提取中英文，页数/尺寸一致，渲染逐像素差异 **0**。这证明样本文字层和导入链路，不把“打开附件”当作完整的 OCR 鼠标选段→GPT 界面验收。
- **PDF2zh**：正在使用的本地服务和既有 Qwen 配置完成 **1 页**合成 MOSFET PDF 的真实中文翻译，结束后后台配置按原字节恢复。公式保护另有后端 **23 项**测试通过；复杂排版仍需核对原文。
- **独立划词翻译**：正式实例调用 Translate for Zotero 原接口，状态成功并得到中文，没有使用订阅替代原配置。
- 原生插件管理器确认最终包的原有 **5 个插件均 active**。

本机证据：`plugin-regression/ocr-and-theme-report.json`、`plugin-regression/pdf-verification.json`、最终主题 `plugin-regression/report.json`、`pdf2zh-smoke/report.json` 和正式 profile 最终冒烟报告。

## 数据保护及清理

- 升级前保存插件、配置和旧聊天快照；SQLite 使用一致性备份，未用试用数据库覆盖正式库。
- 受控验收清理后核对：items **169**、附件记录 **54**、批注 **95**、笔记 **21**，原条目标识保留。这些计数有重叠，不能相加作为文献数。
- 最新补档核对：原 **49 个本地 PDF** 的 SHA-256 全部一致，原 **2 个 API preset** 完整保留，独立划词翻译 **13 个已保存配置项**一致。
- 用户继续使用后聊天文件整体哈希已改变，不能写成“字节未变”。按内容核对，原 **10 个对话、154 条消息**均保留；没有回滚正常使用产生的新聊天。
- OAuth 存入 Gecko 登录管理器；迁移使用当前 Windows 用户 DPAPI 密文和内存管道，没有覆盖正式 `key4.db`。试用本地过期凭据副本已移除，没有远程撤销正式会话；一次性密文已删除。
- 临时诊断/迁移/验收插件卸载；正式环境仅保留五个插件，临时开关清理，正式 `user.js` 恢复日常配置。
- 仅关闭 AI Sidebar 后台自动更新，防止覆盖适配。私有备份和原项目保留；本次没有自动推送 GitHub。

## 自动化与复现

最终检查通过：

- `tests/js` **7 个脚本**：主题、OCR、联网、OAuth、Provider、写入保护、设置界面。OAuth 使用真实生成的签名/JWT 校验，Provider 使用实际打包工厂和原权限执行器。
- `tests/test_privacy_oauth.py` **3 项**：JWT/授权链接、嵌套受保护文件、安全示例；报告不回显秘密。
- `tools/plugin_xpi.py check`：5 个 XPI 与源码、版本、manifest 一致。
- 发布白名单递归隐私扫描：含 XPI 内部与本机敏感值的内存比对，见 [privacy-report.json](privacy-report.json)。不包含私人运行目录，不能据此上传 profile。

```powershell
cd tests/js
npm ci
npm test
cd ../..
python -m unittest discover -s tests -p test_privacy_oauth.py -q
python tools/plugin_xpi.py check
```

原生验收源码在 `tests/zotero-integration/`，准备工具在 `tools/prepare_chatgpt_*.py`；工具仅准备文件，不自动启动。试用需自行授权登录，模型请求使用订阅/API 用量。正式迁移/清理工具供维护者审查后使用，不是日常使用步骤，不能对正在运行的正式 profile 直接重放。

## 未覆盖边界与后续

尚未完整实机覆盖：所有 DPI/缩放/低分辨率组合、回调端口冲突及取消浏览器授权的完整 GUI 矩阵、远程撤销后的重登、真实多账号/工作区切换、OCR 副本鼠标选段至 GPT 的完整交互、长篇侧栏对照翻译额度耗尽恢复。相关认证、取消和失败路径有部分自动化，不能替代这些实机场景。

Hosted MCP、ChatGPT 原生联网、图片/图表输入及 PDF2zh 订阅通道不属于本版已验收功能。额度和模型由官方决定。后续先补齐上述边界、细化单次写入审批和扩大教材/公式样本，再评估图片和 MCP 本地适配；现有核心阅读功能可继续使用。
