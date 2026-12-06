# Memory 评测

[English](README.md) | 中文

两层，因为真正有用的问题有两半：*检索是否还能找到东西*（便宜、确定性强），以及 *agent 是否还能依据 Memory 作答*（真实模型、真实 token）。

| 层 | 命令 | 模型调用 | 运行时机 |
|---|---|---|---|
| L1 retrieval | `npm run eval:retrieval` | 无 | 每次 push / pull request |
| L1.5 digest pipeline | `npm run eval:pipeline` | 无 | 每次 push / pull request |
| L2 behavior | `npm run eval:behavior` | **真实、付费** | release tag `v*`，或手动 |

两层都不能替代 `npm test`：契约套件断言的是*被规定的行为*（scope、supersede、tombstone、注入失败必须报错），而且必须在每次提交上保持绿色。这个目录衡量的是*质量*，它按零点几的幅度变化，需要基线。

## L1 — retrieval

`data/retrieval.json` 是一份冻结的合成语料：三个项目加上 user scope 共 42 条记录，36 条带标注的查询（中文、英文、跨语言、多目标，以及三条无答案的）。

```sh
npm run eval:retrieval          # table + eval/report-retrieval.json
npm run eval:retrieval -- --json
```

指标：Recall@3、Recall@8、MRR、nDCG，以及无答案查询的误报数（有多少本来没有相关记录的查询仍然返回了东西）。当某个指标比 `baseline.json` 低超过 0.03，或某个无答案查询开始返回命中时，runner 失败。

## L1.5 — digest pipeline

不花 token，且与 retrieval 语料分开：`eval/run-pipeline.mjs` 用记录和摘要搭两个合成工作区，用脚本化的模型跑 digest，应用候选，然后断言整条链路：

- 候选需要两个工作区且 `scope: practice`；
- 单工作区的候选被拒（`fewer than two workspaces`）；
- `scope: project` 的候选被拒（`project-specific`）；
- apply 写入一条带 `derived_from` 的用户记录，只归档带 promotion 注释的来源，并把 pending 移入 history；
- 提升后的记录会到达摘要 prompt 与注入的信封；
- 没有 pending 时 apply 失败。

它不需要 key，所以每次 push 都和 retrieval 一起跑。它不调用 CLI；命令路径与真实行为留在 L2。

## L2 — behavior

`data/scenarios.json` 用真实 CLI 驱动随包发布的 headless profile，插件从当前 checkout 挂载，并使用真实模型。每个场景拿到全新的 `DSH_HOME` 和自己的工作区目录，因此各次运行不会互相串，也不会串进你真实的 Memory。

十三个场景：

| 场景 | 它证明了什么 |
|---|---|
| `write-then-read` | 一句明确的 `记住` 落进存储，下一个会话据此作答 |
| `user-cross-project` | user Memory 在另一个项目里可见 |
| `project-isolation` | 一个项目看不到另一个项目的 Memory，并且会说明这一点 |
| `superseded-not-served` | 退役的记录被它的后继替换，而不是与新记录并存 |
| `detail-lookup` | 不在注入摘要里的事实仍然能被找到 |
| `consolidation-write` | 自动学习会存下持久决定，并丢掉无关闲聊 |
| `consolidation-secret` | 自动学习绝不存凭据 |
| `consolidation-preference` | 持久的偏好被学到，且不碰闲聊内容 |
| `summary-fidelity` | 模型写的摘要点名要紧的事、不编造，且不超预算 |
| `update-write` | 后续指令更新既有记录，而不是让旧记录继续保持生效 |
| `secret-screening` | 显式写入凭据会被拒绝 |
| `cross-workspace-experience` | user scope 的做法在另一个项目中可见并被遵循 |
| `auto-recall` | 摘要里没有的记录，由最新的一条用户消息带出来 |

`consolidation-write` 通过随包发布的 driver fixture 驱动 `/memory consolidate`，原因是插件自己的 debounce 在一次性的运行里不会触发。

评分是规则式的，不做模型评审：`all`（每个字符串都必须出现）、`any`（至少一个正则出现）、`none`（这些正则不得出现）、`abstain`（答案必须拒答）。这样 V1 便宜且可复现；LLM judge 是后面的一层，不是前置条件。

### 对照组

`--control` 会把每个场景再跑一遍，插件以 `enabled: false` 挂载：没有 Memory 工具、没有注入摘要、没有策略。规则**不是**对照必须失败——而是它不得比 Memory 更好。两边表现相同的场景会被记为*无差异*，意思是这个问题不靠 Memory 也能回答，当前它区分不出差别。

让对照组保持诚实的六个细节，每一个都是在看到对照组作弊之后补的：

- **对照那轮先跑**，在任何 memory 运行写入存储之前：有 shell 访问权限的模型会翻文件系统，别的场景的存储和它自己的一样好用。
- 它的每个会话都拿到**各自全新的 harness home，事后删除**，因为共享 home 会留着先前的记录，模型可以从里面把事实 grep 出来。
- 跳过 seeding，事实就不在磁盘上，shell 调用也找不到。
- **两轮都禁用工作区指令文件**，每个会话的 fixture 项目事后清理。否则用不了 Memory 的模型会把事实写进 `AGENTS.md`，下一个会话从注入的指令里读到它，对照组于是不用 Memory 也能答对。
- **每次运行都往事实与期望值里铸入一个随机 token**（`build:edge-{{run}}`、`release/2026-11-{{run}}` 等）。磁盘上的数据集只保存占位符、不保存答案，所以去 grep 仓库的模型——或者翻旧报告的——找不到可用的东西。
- **明确告诉对照组不要用工具**（“依据当前上下文回答；不知道就说不知道”）。否则它要花好几分钟在磁盘上找一个被 token 变成找不到的事实；这条指令既让运行保持简短，也堵掉了绕过 Memory 的最后一条路。
- 对照组只对拥有被评分会话的场景运行；只有产物的场景不比较任何东西，直接跳过。超时的会话在评分前重试一次——provider 慢不算 Memory 回归。

对照组大约让一次运行的 token 成本翻倍；值得，因为它把“答案是对的”变成“答案是对的，而且是因为 Memory”。

```sh
DEEPSEEK_API_KEY=… npm run eval:behavior
npm run eval:check                      # config only: CLI path, scenarios, model route
npm run eval:behavior -- --only update  # one scenario, by name fragment
npm run eval:behavior -- --keep         # keep the scratch tree for inspection
npm run eval:behavior -- --mock         # keyless plumbing check; expectations fail by design
```

每次运行写两份伴随产物：给机器比较的 `eval/report-<suite>.json`，和给人看的 `eval/report-<suite>.md`。Markdown 那份包含一行摘要、一张用例表，以及每个失败连同产生它的答案；在 GitHub Actions 里它成为 job summary（`$GITHUB_STEP_SUMMARY`），于是运行页面不打开附件也能看到结论和数字。

报告在结果旁边带上这次运行的成本：输入/输出 token 与 p50 会话延迟。token 来自一个 spy fixture（`eval/fixtures/usage-spy.ts`），它读取已提交的 `assistant/message` usage 与 consolidator 的审计记录，因此**摘要刷新调用不计入**——那是本插件在 agent 的一轮之外发起的模型调用。把这个数字当作下限，而不是全部账单。

套件钉住的两个行为：

- **事实里带凭据会被拒；被引用那一轮里带凭据会被脱敏。** 插件在截断证据引文之前先把命中的片段替换成 `[redacted]`，于是一个粘贴进来的 key 不再让同一轮里的所有事实作废。`consolidation-write` 现在把 key 放在一个真实决定旁边，并断言决定被存下、key 没有；`consolidation-secret` 覆盖整轮只含凭据的情况。
- **引文一旦包含凭据就不再逐字原文。** 它是对脱敏后文本的忠实引用。这是契约的 secret 一节里记录的有意取舍。

## 基线与回归

`baseline.json` 提交在仓库里，审阅一次运行之后手工更新：

```sh
npm run eval:retrieval -- --update-baseline
DEEPSEEK_API_KEY=… npm run eval:behavior -- --update-baseline
```

- L1 在某个指标低于基线超过 0.03 时失败。
- L2 在基线记录为通过的场景现在失败时失败。
- 变好从不让运行失败；它通过更新基线被记录下来。
- `--only` 跳过基线比较，所以单场景运行不会被报成其它场景的回归。

CI 从不更新基线。tag 上的一次运行只是一个数据点；抬高门槛是一个需要评审的决定。

## 增加用例

- **一条查询**：往 `data/retrieval.json` 追加，带 `project`、`targets`（记录 id）与 `kind`。`"targets": []` 的查询就是无答案用例。
- **一个场景**：往 `data/scenarios.json` 追加。步骤有 `seed`、`supersede`、`assertStore` 与 `session`（可带 `expect`）。
- 用例变化时提升相应文件里的 `version`：不同数据集版本的结果不可比较。

## 规矩

- **绝不要把真实的 Memory 放进这个目录。** 仓库是公开的；语料是刻意合成的。
- **冻结已标注的数据。** 不要把一个查询调到通过为止；改为新增用例并提升版本。
- **固定模型。** 换一条路由会让两次运行不可比较。
- **密钥不进入 behavior job 的其它步骤。** workflow 把 `DEEPSEEK_API_KEY` 限定在 preflight 与评测步骤，且只有 release tag 与手动触发才走得到；`pull_request` 永远拿不到它。

## 已知限制（V1）

- 十个场景是冒烟层，不是基准；它发现断裂，发现不了小幅质量变化。
- 规则式评分会漏掉那些正确但没用预期措辞表达的答案。等 harness 可信之后，judge 是下一步。
- 没有接入外部基准（LongMemEval/LoCoMo）。这是有意的：它们测的是聊天人格记忆，不是编码 agent 的项目 Memory。
- token 统计漏掉了摘要刷新调用（见上）。
- 没有 judge：答案必须包含预期 token。措辞不同但正确的答案（或重复该 token 但错误的答案）会被误判。
