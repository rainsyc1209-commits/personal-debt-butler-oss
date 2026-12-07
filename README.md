# 个人债务管家

## 手机完整示例

安装下方依赖后，运行 `node scripts/phone-demo.mjs`，打开
[手机完整示例](http://127.0.0.1:5192/phone)。默认展示债务总览，底部可切换到
「管家」回看对话和资料核对，或在「我的数据」查看征信摘要和模拟上传记录。
总览中的「算一个报价」可用预填的报价复算。示例使用独立内存会话和本地模拟模型。

容器默认启用公网内测模式，可通过 HTTPS 反向代理访问。打开链接即进入产品首页，以空白会话
开始体验。公网内测只允许加载虚构资料，首页「查看完整示例」与体验记录分开。
如需统计使用情况，设置 `PHONE_DEMO_METRICS` 指向现有目录中的 JSONL 文件。统计只写入时间、
操作、HTTP 状态和耗时。重启会结束现有会话，统计文件由运行方保留。

使用 Render 等容器平台可部署到固定 HTTPS 地址。配置 Dockerfile 路径为
`./Dockerfile.demo`，健康检查路径为 `/healthz`。访问平台分配地址的 `/phone`。
如需跨重启保留统计，
挂载持久卷，并把 `PHONE_DEMO_METRICS` 指向该卷内可写文件。

CloudBase 云托管使用 `app/server/container.mjs` 启动时，可将 SQLite 会话镜像到
CloudBase PostgreSQL。先在目标 PG 环境执行 `app/server/sql/debt_sessions.sql`，
再为容器设置 `CLOUDBASE_ENV_ID`（PG 环境 ID）和 `CLOUDBASE_APIKEY`（服务端
API Key）。两个变量都存在时启用镜像。服务启动时回读云端数据，运行时异步同步
会话和删除操作。API Key 只保存在服务端环境变量中。

设置独立的 `ADMIN_TOKEN` 后，本地看板可用 `Authorization: Bearer <ADMIN_TOKEN>`
请求 `GET /api/admin/usage`。响应包含脱敏的调用、上传和流程统计，同一会话使用稳定
散列值关联，时间为北京时间。

移动端 H5、Node.js 服务、Python 解析与测算。应用功能见 [应用说明](app/README.md)。

## 开发与回归

在本机验收产品发布页面时，加载已配置对话与视觉识别服务的环境变量，设置
`APP_PRODUCT_RELEASE=1`，再运行 `node app/server/index.mjs`。
该模式仅监听回环地址，使用真实文件入口及计算引擎。模型配置缺失时会停止启动。

需要 Node.js 24、Python 3.12。以下命令从仓库根目录运行。

```text
python -m pip install -r requirements.txt
node app/server/index.mjs
```

服务地址为 http://localhost:5180。默认可用本地 mock，数据库保存到 `app/data/`。

```text
node --test "app/tests/*.test.mjs"
python -B app/calc/test_adapter.py
python -B app/calc/test_credit_pdf.py
python -B -m unittest discover -s engine/tests
node app/tests/scan-forbidden.mjs
```

共享回归使用虚构测试数据。原本用于本地回归的四份文字征信及其验证脚本保留在原机器，各方共享代码无需这些材料。真实网关验收按本地配置单独运行。

## 参与贡献

欢迎提交 Issue 和 Pull Request。请从 `main` 拉出短期分支，提交前运行上面的回归命令，PR 中写明改动内容和验证结果。GitHub Actions 会在 `main` 和每个 PR 上运行无凭证回归。

## 免责声明

本项目是个人债务梳理与测算工具的开源实现，仅用于学习和研究。它不放贷、不代还款、不代为协商，不提供征信修复，也不构成投资建议、法律意见或信贷承诺。计算结果基于用户输入估算，实际以合同和机构账单为准。部署者需自行负责所在地区的合规要求（个人信息保护、生成式人工智能服务管理等）。

## 许可证

[MIT](LICENSE)
