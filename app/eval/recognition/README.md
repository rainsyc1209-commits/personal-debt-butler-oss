# 截图和征信 PDF 识别评测

将已脱敏并获准使用的图片放入 `samples/<id>.png`、`.jpg`、`.jpeg` 或 `.webp`，人工逐字段标注存为 `samples/<id>.expected.json`。expected 采用 PRD 7.1 schema；看不清的字段为 null，不能猜。提供三个虚构 expected 示例，与阶段1两份还款计划和一份征信 mock 一致；没有配套真实图片。

`node app/eval/recognition/run.mjs --provider mock` 可检查样本约定和比较流程；配置完整后使用 `--provider openai-compatible`。本次开发未向外部模型发送请求。

脚本保存逐字段比较及汇总：字段准确率、金额字段错误率、应为 null 字段保留率，以及 expected 为 null 却输出非空的字段。数组多出条目记为编造。schema 外字段由白名单丢弃，其原始输出未保存，无法据此计算模型原始额外字段率。

没有同名图片时报告 `missing_image`。接口成功和合成图片验证仅覆盖识别和比较流程。人工需另核对金额单位、跨页重复账户、模糊字形和误识别原因。

文字版征信 PDF 放在 `samples/<id>.pdf`。人工标注采用相同的 PRD 7.1 schema，另外加上 `"source": "pdf"`（可选 `pages`、`as_of`）。脚本直接使用确定性解析，逐字段比较清洗后的结果。未标注的 PDF 标为 `awaiting_annotation` 并输出白名单解析结果，等待标注后再计入准确率。
