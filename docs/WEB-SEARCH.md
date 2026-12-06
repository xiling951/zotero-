# AI 侧栏通用网页搜索修复

本地兼容版本：AI Sidebar 0.8.18.1。

## 原因

升级后的 0.8.18 只在 OpenAI Responses 路径发送原生 hosted web_search。Chat Completions 路径没有通用网页搜索函数；参考目录内旧的 companion-web-tools.js 也没有加载到当前 XPI。因而“联网”开关处于开启状态，并不代表当前模型能获得可执行的通用搜索工具。

修复使用独立的 local-web-search.js，通过插件启动代码加载，在 OpenAI 和 Anthropic 的 API 入口将 web_search 和 web_read 挂入当轮工具列表。Chat Completions 与 Responses 均可使用，保留已有论文工具、MCP、聊天、OCR 和翻译功能。已有本地搜索工具时不重复发送同名 hosted 工具；没有配置本地搜索账号时保留原生 hosted 搜索路径。

## 使用

1. 在 API 模式中开启输入框下方的 **联网**。
2. 发送新的问题，例如“请联网查找 MIT 关于布里渊区边界与能隙的讲义，给出来源链接”。
3. 需要核对某个网页的细节时，可以明确要求“读取这个网页后再回答”。

目前自动使用已配置的官方 DeepSeek 账号访问其 Search / Fetch API；回答模型可以是其他已配置模型。无需重新填写密钥。网页搜索覆盖官网、课程、文档及学术网站，不限定 arXiv。网页模式 WEB 仍使用相应网页自身的搜索能力。

Search 返回真实结果标题、摘要和链接；Fetch 返回网页正文。PDF 下载链接、登录页及禁止抓取的网站可能不能读取，可以改用对应课程主页或 HTML 文档。401、402、429 等错误会显示明确原因；失败不会用虚构来源代替。

## 隐私与维护

- 搜索凭据只发送到固定的 `https://api.deepseek.com/v1/tools/search` 或 `/fetch`；不会随网页 URL 发送到第三方网站。
- 搜索与读取使用用户问题产生的检索词及指定网页地址，不自动上传 PDF 文件。
- 不记录密钥、请求头或原始上游错误正文。已保留插件升级前的本机副本，私人诊断文件在 Git 排除的 runtime 目录。
- 网络请求支持停止与超时，开关关闭时不挂入通用联网工具。
- 单元测试直接运行当前打包脚本中的 API 适配器，检查工具挂载、原生工具共存、站点过滤、取消、错误脱敏和凭据发送边界；并实测官方搜索及 HTML 读取接口。

官方接口：[Search](https://api-docs.deepseek.com/api/search/)、[Fetch](https://api-docs.deepseek.com/api/fetch/)。
