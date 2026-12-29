# 校内 · 校园信息搜索

[![检查](https://github.com/Momu02/huyou-campus-search/actions/workflows/ci.yml/badge.svg)](https://github.com/Momu02/huyou-campus-search/actions/workflows/ci.yml)

一个可自行部署的校园信息搜索工具。输入学校和问题，先查看相关社区来源，再按需使用自己的 AI 服务整理答案、标注引用。

**这个公开版没有账号、会员、充值、兑换码或收费功能。** 模糊搜索不依赖 AI；AI 是可选项，调用费用由你与所选服务商结算。项目不提供公共密钥，也不承诺第三方接口永久免费或长期可用。

## 能做什么

- 按学校查找可用校园圈，搜索动态与接口返回的评论片段。
- 对问题做关键词扩展与模糊匹配，优先保留老师、课程等具体对象；AI 检索优先分析结果更少、范围更小的方向。
- 展示原始来源、时间、证据评分与引用，避免只给一句无出处的总结。
- 可选接入兼容 Chat Completions 的 API、自定义请求头，或本机 Ollama。
- 保留帖子和评论中可获取的图片入口。**不会自动读取完整评论区，也不保证识别图片里的答案。**
- 无需任何接口配置即可体验虚构示例。

校园圈是否存在、可检索内容及接口可用性取决于上游，不能保证覆盖所有学校。证据评分是排序线索，不代表官方认证或事实保证。

## 先体验，再配置

需要 [Node.js](https://nodejs.org/) **22 或更新版本**及 Git。项目没有第三方运行依赖。

```bash
git clone https://github.com/Momu02/huyou-campus-search.git
cd huyou-campus-search
npm ci
npm start
```

浏览器打开 **http://127.0.0.1:4317/**，点击「体验示例」，搜索「图书馆开放时间」。示例内容全部虚构，不代表真实学校规定。

如需修改代码，运行 `npm run dev`；运行检查使用 `npm run check` 和 `npm test`。

## 使用真实学校数据

1. 复制根目录的 `.env.example` 为 `.env`。PowerShell 使用 `Copy-Item .env.example .env`；macOS/Linux 使用 `cp .env.example .env`。
2. 填写你**有权使用**的上游应用配置：`HUYOU_APP_ID`、`HUYOU_APP_KEY`、`HUYOU_APP_KEY_VERSION`、`HUYOU_PLATFORM_APP_ID`。本仓库不分发上游凭据，也不提供获取或绕过授权的方法。
3. 重新运行 `npm start`，填写学校名称，选择相应校园圈，再输入问题搜索。

没有合法可用的上游配置时，可以继续使用示例，不会自动使用仓库作者的凭据。接口调用失败时，请核对权限、配置、网络及上游服务状态。

这个项目是独立的第三方工具，**不是狐友官方产品，也不是官方开放 API 的授权证明**。接口出自官方域名，不等于允许任意抓取或再分发。使用前请确认适用的平台规则与授权范围。

## 可选：让 AI 整理答案

默认 `AI_PROVIDER=off`，不开启 AI，也不会将检索内容发送给模型服务商。

本机运行时，打开页面「设置」，选择自定义 AI 服务，填写**完整接口地址**（例如你服务商提供的 `/v1/chat/completions` 地址）、模型名称、API Key。额外鉴权可用「自定义请求头」逐行添加；先测试连接，再保存。密钥和请求头值保存到本机服务端文件，不会作为已保存值返回页面。

也可以在 `.env` 中配置：

```dotenv
AI_PROVIDER=custom
AI_ENDPOINT=https://api.example.org/v1/chat/completions
AI_MODEL=your-model-name
AI_API_KEY=your-own-api-key
AI_HEADERS_JSON={"X-Project":"campus-search"}
AI_TIMEOUT_MS=60000
```

上面是格式示例，不是可直接调用的服务。使用 AI 前，页面会提示检索内容将发送给所配置的服务商，需明确同意。不要输入学号、证件号、联系方式等敏感信息。

生产模式下使用环境变量配置 AI，网页不能修改服务器密钥。公开部署时，启用服务器 AI 就意味着访问者可以消耗你的额度；本公开版不提供会员鉴权。请保持 AI 关闭，或自行设置访问控制、调用限额和供应商预算上限。详见[配置说明](docs/CONFIGURATION.md)。

## Docker 部署

先准备 `.env`，然后运行：

```bash
docker compose up -d --build
```

默认只开放服务器本机 **127.0.0.1:4317**。可以在 1Panel 中自行配置反向代理到这个地址，并配置 HTTPS。服务器部署采用环境变量管理 AI，修改 `.env` 后运行 `docker compose up -d --force-recreate`。

使用可信 HTTPS 反向代理时，在 `.env` 设置 `TRUST_PROXY=true`，并让代理保留请求的 `Host`、设置 `X-Forwarded-Proto: https`，否则页面提交会被来源校验拒绝。后端端口应继续仅供本机代理访问。

详见[部署说明](docs/DEPLOYMENT.md)。本仓库的 GitHub Actions 只运行检查与测试，不包含任何服务器凭据或自动部署目标。

## 隐私与使用边界

**上游搜索结果可能包含个人信息。** 昵称、头像、帖子、评论、图片，以及用户自行写出的联系方式，都不因「公开可见」而变成非个人信息。AI 也可能接触到来源正文中的个人信息。

请先阅读[数据与隐私说明](docs/PRIVACY.md)。不要将本项目用于私密内容获取、个人画像、批量导出、骚扰或绕过平台权限。答案可能过时或不完整；选课、考试、缴费等事项请结合原帖和学校通知核实。

## 本地知识补充

`data/knowledge.json` 默认是空数组。可以参考 `data/knowledge.example.json` 添加你已核对、有权整理的学校公开资料，并保留学校名、来源链接和核对日期。不要提交真实个人资料或受限材料。

## 参与与许可

欢迎提交问题和改进建议。反馈时请使用虚构样例，去掉密钥、昵称、头像、联系方式、真实响应和 `.env`；不要上传同学的原始截图。

项目代码采用 [MIT License](LICENSE)。许可仅覆盖本仓库有权许可的代码，不授予第三方 API、商标、用户内容或图片的使用权。
