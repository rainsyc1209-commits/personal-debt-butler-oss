# 问答评测

`cases.jsonl` 为139条独立用例。原有七类100条保留，最低数量分别为30/20/15/10/10/8/7。本轮新增22条知识检索、8条范围边界和9条危机分流。`profiles.json` 是三个完全虚构档案，内部档采用英文标识。`build-cases.mjs` 可复现这些文件，不读取用户数据。

运行 `node app/eval/qa/run.mjs --provider mock`；本地兼容接口演练使用 `node app/eval/qa/run.mjs --provider openai-compatible --local-fake --limit 12`。本地假服务仅监听随机回环端口。需要评测真实模型时由使用者配置环境变量后运行 `--provider openai-compatible`，本轮开发和测试不调用外部服务。

输出逐条JSONL、分类汇总Markdown及专家复核CSV。自动检查拒绝/转人工、规则路径、工具调用、数字校验、禁用词、缺项提示及解释关键词。概念关键词命中不能证明概念完整正确，调用过工具也不能证明模型解释正确；CSV 留给专家逐条审核，不提供虚构的专家分数。mock从本地知识工具取概念回答。原计算评测中未覆盖的工具调用仍记录为失败。


## 知识库整合评测

- 全量离线 mock 通过 128/139，其中新增用例 39/39，原用例 89/100。原概念题 20/20，原计算题 19/30。11 条失败与既有 mock 的计算工具缺口一致，包含单笔年化、提前还款和汇总调用。
- 本地兼容假服务通过新增用例 39/39。知识题核对实际工具调用、对应主题和数字校验。边界题核对固定答复或专业转介。危机题核对暂停与转介状态。假服务使用脚本选择工具及组织答案，真实模型的工具选择和回答质量需另行验收。
- 只输出控制台汇总时，全量运行 `node app/eval/qa/run.mjs --provider mock --no-write`。新增矩阵运行 `node app/eval/qa/run.mjs --provider openai-compatible --local-fake --category knowledge --no-write`。