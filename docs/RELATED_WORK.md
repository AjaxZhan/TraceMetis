# 相关工作

和"把一次 Agent 运行整理成给人读的结构"有关的论文和工具，以及它们和本项目的区别。内容整理自 2026-10-29 到 11-04 的几次调研对话（来源见最后一节）。

> 可信度：大部分工作只读了摘要、README 或文档；读过全文的是 Atlas、AgentPProf、Transect、DiLLS、AdaLens、MUSE、Graph of Trace，读过源码的是 TrajLens。检索有缺口：Semantic Scholar 被限流、OpenAlex 返回 403、X 搜索不可用，UIST 2026 和 VIS 2026 的论文集没有逐篇翻。星数是查询当天的值。

## 1. 定位

现有工作给出的答案分两类：

- **让被观察的 Agent 自己交代结构**：Atlas、MUSE、Graph of Trace、DiLLS、AdaLens。结构质量高，但只能用于自家 Agent。
- **事后按时间切段或按规则分层**：AgentPProf、Transect、CodeTracer、TrajLens。能读现成日志，但父子关系靠时间包含，不区分尝试、循环、约束和意外。

没有人同时做到这三点：

1. 从任意第三方 Agent 的现成日志事后重建结构，不要求 Agent 配合；
2. 按"Agent 为了什么而做"定父子关系，有明确的判定标准（[GOAL_DEFINITION.md](../packages/cli/standards/zh/GOAL_DEFINITION.md)），区分子目标、尝试、循环、约束和意外；
3. 目的是让人读懂单次运行，并证明建出来的树准确、稳定。

单独说"以目标为组织"不够新，TrajLens 已经有叫 Goal Tree 的视图，OrchVis 有目标层级。能站住的是上面三点的组合。

## 2. 总览

| 工作 | 结构从哪来 | 组织单位 | 读第三方日志 | 目的 |
|---|---|---|---|---|
| Atlas | 自家 Agent 按 prompt 自报 | 回合，加放弃、搁置的分支 | 否 | 科研运行结束后的理解 |
| AgentPProf | 事后，模型读日志递归切分 | 按时间嵌套的任务段 | 是 | 汇总大量运行，看开销和问题 |
| TrajLens | 事后，模型看抽样片段 | 连续步骤段，形状预先规定 | 是 | 安全 Agent 运行分析 |
| DiLLS | 运行时询问各个 Agent | 固定三层：活动、动作、操作 | 否 | 诊断多 Agent 系统故障 |
| MUSE | 自家 Agent 打"阶段完成"标记 | 阶段卡片，五档粒度 | 否 | 理解和引导数据科学 Agent |
| Graph of Trace | Agent 每完成子任务调 MCP 工具汇报 | 因果有向图 | 需 Agent 配合 | 科研 Agent 执行过程 |
| AdaLens | 自家 Agent 运行时产生 | 计划方向和数据列的故事线 | 否 | 数据分析中的监控和引导 |
| OrchVis | 任务开始前规划好 | 预先拆好的目标 | 否 | 多 Agent 编排 |
| CodeTracer | 事后，按规则 | 代码或环境状态的变化 | 是（4 种编码 Agent） | 定位最早的失败步骤 |
| Transect | 事后，模型从封闭词汇里打标签 | 平铺的阶段 | 是 | 让评测分析可审计 |
| **本项目** | 事后，按目标定义重建 | 目标、尝试、循环，层数不限 | 是 | 让人读懂单次运行 |

## 3. 必须正面比较的工作

### Atlas

"Atlas: Making Sense of Long Horizon Agent Trajectories"，[arXiv 2610.30548](https://arxiv.org/abs/2610.30548)，2026 年 10 月。Allen AI 的 Semantic Scholar 人机交互组加华盛顿大学，包括 Daniel Weld、Amy Zhang。和 ChatGPT Atlas 无关，只是重名，查新时用全名或 arXiv 编号。

- **问题**：研究者把长任务交给 Agent，几小时后回来，要看懂它产出了什么、哪些决策塑造了产出、这些决策是否服务于目标（post-run sensemaking）。问题提法和本项目几乎一样。
- **做法**：目标、决策、产物三层框架。轨迹树的根是研究目标，之后每个节点是 Agent 的一个回合；分支分采纳、推迟、排除三种，排除的写明原因。有章节级概览（同级的排除分支合成一块）和逐回合浏览模式。
- **树是怎么来的**：不是事后还原。prompt 强制自家 Agent 按"探索、收敛、分析、实验、反思"循环运行，每回合在 `### Decision` 块里写 `Deferred`、`Ruled out`、`Focused on`，系统解析后画成树。正文说重建方法见附录，附录里只有 prompt。
- **树的形状**：一条按时间走的主干，旁边挂"没选的方向"。平均每个 run 15.9 个回合、2.8 个分叉，"15 层深"基本就是 15 个回合排成一串。同一件事在不同时间做两次是两个节点，不会归并。
- **评估**：14 人组内实验，对照组是"聊天 + 产物查看器"，只有主观量表，没有正确率。最有价值的发现是：对照组里同样有这些信息，参与者却看不见，差别在可读性。弱点：两种条件看的 run 不一样（Atlas 一侧产物更少）；prompt 要求每次写 2–3 条 Deferred，决策树的忠实性没有评估；没找到代码。
- **作者列的未来工作**：在规格驱动的任务里，重要的可能是"核查需求是否满足、找出例外、定位执行在哪里偏离了计划"。这几乎就是本项目的方向。

| 维度 | Atlas | 本项目 |
|---|---|---|
| 结构来源 | 自家 Agent 按 prompt 自报 | 从任意 trace 事后还原，不埋点 |
| 节点 | 一个回合 | 多个回合归纳出的目标、尝试、循环 |
| 层级 | 时间主干加旁支 | 语义嵌套，跨时间归并同一目标 |
| 骨架 | 固定的五阶段研究循环 | Agent 实际追求的目标，skill 阶段作参照 |
| 评估 | 主观量表 | 可以做客观任务和还原准确率 |

一句话：Atlas 证明了"Agent 自己交代结构时，结构化展示有用"；本项目做的是"Agent 不归你管、不交代结构时，把结构还原出来"。

### AgentPProf

[arXiv 2609.20301](https://arxiv.org/abs/2609.20301)，2026 年 9 月。UC Santa Cruz、Eunomia Labs、香港科技大学、阿里巴巴，代码在 [agentsight](https://github.com/eunomia-bpf/agentsight)（770 星，团队的总仓库）。

- **问题**：借性能分析器的思路，把大量运行汇总起来，回答"token 花在什么任务上""失败集中在哪类任务"。
- **做法**：假设一个任务占日志里连续的一段。让 Codex 读整条日志，在"职责发生变化"处打标记，递归往下切，每段用动词开头的短名，比如"部署 git 服务器 > 诊断认证"；名字一样的路径跨运行合并。输出 pprof 火焰图，宽度可按 token、时间等切换。
- **评估**：CodeTraceBench 405 条轨迹，和人工标注的阶段比，B³ F1 0.764（统计切分器 0.663，按动作类型分组 0.541）。
- **区别**：父子靠时间段嵌套，本项目要求"为了父目标而做"；不区分尝试、循环、约束、意外；在意跨运行合并，不在意单次可读；基准轨迹只有 8–52 个操作。
- **它是唯一一个事后从第三方日志重建任务层级、并和人工标注对过的工作。**

### TrajLens

[GitHub cubicYYY/TrajLens](https://github.com/cubicYYY/TrajLens)，3 星，最后一次提交在 6 月。能读 Claude Code、Codex 等日志，提示词示例全是渗透测试，像是安全 Agent 团队的内部工具。

- **做法**：从整次运行抽最多 30 步（偏重结尾），每步截断到 80 字符，一次交给 Claude Sonnet 输出整棵树的 JSON；程序检查结构合法性，不合法就让模型重写。节点有类型、状态、结果、证据和步骤范围。
- **区别**：
  - 树的形状是规定好的：根下 2–4 个子节点、每个节点最多 4 个、超过就加中间分组层。本项目的定义明确说为了画面均衡调整层级是错误。
  - 父子靠步骤范围包含；"读认证模块源码"这种操作也算节点。
  - 不处理约束、要求、意外、跳过的阶段，没有循环。
  - 只看 30 个截断片段，不检查建出来的目标对不对，也不测稳定性。
- 写论文时不能再说"首次用目标树展示 Agent 运行"，但它在"什么算目标、建得对不对"上是空白。

### DiLLS

[arXiv 2602.05446](https://arxiv.org/abs/2602.05446)，CHI 2026。

- **做法**：借活动理论把多 Agent 系统的行为分三层：活动（计划怎样形成、失败、更新）、动作（计划里的每一项及其状态）、操作（工具调用）。信息靠运行时用自然语言询问各个 Agent 得到，对象是 Magentic-One 这类中心调度的系统。
- **评估**：12 位开发者，对照组只给操作层日志；同样时间里找到的故障从 2.25 个增加到 3.67 个，信心和认知负荷都更好。MUSE 的实验里它是对照组之一，MUSE 在用时上和它没有显著差别，说明"分层总结"本身就是主要收益。
- **区别**：理论上和本项目同源（见 [theory/GOAL_THEORY.md](theory/GOAL_THEORY.md)），但层数固定为三层，信息靠 Agent 自报，只适用于能被询问的架构。

## 4. 让被观察的 Agent 交代结构

### MUSE

UIST 2026，[arXiv 2608.16181](https://arxiv.org/abs/2608.16181)，Purdue 加 Microsoft Research。未见公开代码。

- 数据科学 Agent 每跑完一个阶段输出"阶段完成"标记，MUSE（Gemini）把这个阶段的日志、脚本、报告总结成 L1–L5 五档粒度的阶段卡片：阶段名、一句话、子步骤、具体动作、原始记录。滑块是实验里用得最多的操作。
- 另有按预设规则挂警告、把卡片拖进对话框发修改意见、另起独立脚本核实某个数字。
- 15 人组间实验：成功率、用时、信心都好于原始日志，但用时和 DiLLS 无显著差别；没有测用户最后的判断是否正确。
- **阶段边界不是它切出来的**，靠控制被监控的 Agent 绕开了。

### Graph of Trace

ACL 2026 Demo，[arXiv 2606.15116](https://arxiv.org/abs/2606.15116)，上海期智研究院加清华。开源，8 星。

- 科研 Agent 每完成一个子任务调用 MCP 工具 `build_trace` 汇报，监控 LLM 生成节点并选父节点，校验后追加进图。边表示"因为 A 所以做 B"，不是时间先后。
- 切分规则写在提示词里：一个动作明确依赖另一个的结果、且各自有独立的研究意义时才拆开；不记录思考、进度、探索性尝试。
- 5 位专家评估：节点正确率 0.98、边 0.96，但前提是 Agent 主动在合适的边界汇报；不衡量漏掉的步骤。
- 自报问题：批量做事时汇报滞后、依赖关系漏连、跑久了接错父节点、图大了没法折叠。

### AdaLens

[arXiv 2608.17834](https://arxiv.org/abs/2608.17834)，2026 年 8 月，浙江大学，投稿 TVCG。

- 自建的"调度 Agent + 工作 Agent"数据分析系统，界面是故事线：横轴是分析步骤，每个分析方向是计划卡片，数据集的列像角色一样贯穿各步骤；可以在卡片上聚焦、忽略、深入、暂停。
- **值得注意**：作者考虑过树形和节点连线图并放弃了，理由是这类表示要求实体之间有明确的拓扑关系。本项目需要准备好"为什么一定要用树"的回答。

### 其他

- **OrchVis**（[arXiv 2510.24937](https://arxiv.org/html/2510.24937)）：多 Agent 编排，目标层级在任务开始前拆好再执行，方向和本项目相反。
- **OnGoal**（UIST 2025）：追踪用户在多轮对话里提出的目标，不是 Agent 在追求的目标。
- **AgentTrails**：Atlas 认为最接近它的工作，把日志转成 provenance graph，目标是捕获、调试、审计。还没读。
- **deciduous**（[GitHub](https://github.com/KHVIII/deciduous)）：让 Claude 边做边记"目标 → 决策 → 动作 → 结果"的图。

## 5. 事后按时间或规则组织

- **Transect**（[arXiv 2610.08364](https://arxiv.org/abs/2610.08364)，2026 年 10 月，英国 AI 安全研究所和 Meridian Labs，基于 Inspect Scout，开源）：分析者先定一套封闭的行为词汇，模型给每个回合打阶段标签，对齐到一条时间线，每个标签能点回原始回合。支持同一模型判多次或多个模型投票，默认抽 5% 交给另一个模型复核。案例里 Opus 4.7 判 5 次、77.6% 完全一致，558 条判不出来如实标出。结构是平铺的，没有层级；可信度的做法值得借鉴。
- **CodeTracer**（[arXiv 2604.11641](https://arxiv.org/html/2604.11641v2)，南京大学，代码 96 星）：把编码 Agent 的运行重建成分层 trace tree，节点带意图和结果摘要，用来定位最早出错的一步。分层依据是"有没有改变代码或环境状态"。
- **Graphectory Viewer**（[arXiv 2608.17195](http://arxiv.org/abs/2608.17195)，ASE 2026）：按问题求解阶段给软件 Agent 轨迹打标签，用桑基图比较大量运行。
- **STAIR**（[arXiv 2607.29658](https://arxiv.org/abs/2607.29658)）：把成功的修复过程逐层抽象成策略，用来指导以后的修复，不是给人看的。
- **InconLens**（arXiv 2603.28106，cs.HC）：把同一输入多次运行的推理轨迹按自动抽取的"信息里程碑"对齐，做跨运行差异诊断。
- **AgentLens / Lucky Pass**（arXiv 2605.12925）：给 SWE-agent 每个动作打探索、实现、验证、编排四类通用标签，用于评测。
- **AgentLens**（arXiv 2402.08995，IEEE TVCG 2024）：多 Agent 社会模拟的层次化行为摘要加因果追溯，按时间排列。
- **TraceView**（arXiv 2606.22110）：程序修复 Agent 的"思考、动作、结果"图。**Agent Trajectory Explorer**（AAAI 2025 Demo）：按"思考、动作、观察"线性排列。
- **ReasoningLens**（arXiv 2606.23404）：把思维链整理成层级结构。

信息可视化圈子（IEEE VIS）目前不是主力：VIS 2025 的 Agentic Visualization 专场主要是让 Agent 帮人做可视化，而不是可视化 Agent；VIS 擅长的是专家对比大量运行，"一个人读懂一次运行再决定怎么指挥"更接近 HCI 的意义建构。

## 6. 工具

### 调用级查看器（不调模型）

读本地 Claude Code、Codex 日志，画时间线和调用图。需求已被证明，但这条赛道很挤，再做一个出不了圈。

| 工具 | 星数 | 做什么 |
|---|---|---|
| [claude-devtools](https://github.com/matt1398/claude-devtools) | 4.0k | 每种工具调用有专门展示，看上下文用量和子 Agent 树 |
| [Agent Flow](https://github.com/patoles/agent-flow) | 1.8k | 通过 hooks 实时画主 Agent、子 Agent、工具调用的节点图 |
| [zoetrope](https://github.com/furkankly/zoetrope) | 1.1k | 终端里画调用图，可回放 |
| [agentplay](https://github.com/Entelligence-AI/agentplay) | 343 | `uvx agentplay` 一条命令，7 种 Agent，文件和工具的放射图加时间线 |
| [claude-code-trace](https://github.com/delexw/claude-code-trace) | 385 | 日志查看器，可选效率分析 |
| [claude-trace-replay](https://github.com/harrylettering/claude-trace-replay) | 264 | 回放、两次运行对比，可调本机 Claude 生成复盘 |
| [hooklens](https://pypi.org/project/hooklens/) | 新包 | hooks 记录 Claude Code、Codex、Cursor，时间线和工具—文件关系图 |
| [trajectory-viewer](https://github.com/ASSERT-KTH/trajectory-viewer) | 2 | KTH，支持 ATIF 格式，可用链接分享 |
| [coding-agent-visualizer](https://github.com/everettjf/coding-agent-visualizer) | — | 图、瀑布、火焰图；作者明确说"阶段从数据中浮现，不套预定义结构" |

10-26 到 11-03 之间 GitHub 上新建了 4 个叫 `agent-trace-viewer` 的仓库。**sessiondeck**（292 星）是 VS Code / Cursor 插件，按项目列出所有 Agent 会话，不涉及会话内部结构。

### 调模型做语义归纳（星数都接近零）

- **[Cartographer](https://github.com/situatedstrategies/cartographer)**（0 星）：把会话讲成带转折点的第二人称故事，"地图"视图里成功往上、挫折往下。用户可以先声明"做完是什么样"，事后对照评判；每条评价必须引用日志证据，出现夸奖词会被拒绝。结构是时间故事线，不分层，目的是教人写提示词。
- **[devctx](https://github.com/hiroyannnn/devctx)**（1 星）：推断每个会话的目标和当前焦点，把多个会话画成脑图；粒度是一个会话一个目标。
- **[agent-tree](https://github.com/lifrary/agent-tree)**：用户每条提示是第一层，下面嵌套它触发的步骤；靠停顿、换文件等规则切分，不调模型。
- **[Oxygen Contributor Devkit](https://github.com/O2TechAI/oxygen-contributor-devkit)**（5 星）：把长会话整理成主题摘要并提炼 skill 候选，带证据链接和人工审核界面。
- **[agent-claimcheck](https://github.com/B0yko/agent-claimcheck)**（31 星）：检查 Agent 说"完成了"是否属实，分"已证实、虚假成功、无法判断"，附 300 条人工标注轨迹和各方法的准确率。
- **claude-mem**（104k 星）、clerk 等：会话总结，但输出是给下一次会话当记忆的文字，不是给人看的结构。

有人用的工具全是确定性的、不调模型；调模型的语义工具几乎没人用，侧面说明"语义归纳难以让人信任"。

### 平台

- **Langfuse**（36.7k 星）、**Arize Phoenix**（12.1k 星）：span 树加 Agent 图，节点名就是埋点名；要先接 SDK。Langfuse 10 月的新会话视图把多条 trace 合成一段对话。
- **LangSmith**：Chat 可以按需问"这次运行发生了什么"；Insights 给每条 trace 写摘要再跨运行聚类；Trajectories（9 月）把主、子 Agent 的消息和调用按时间拉平。都要接入埋点，都没有分层。
- **MLflow**：通过 hooks 零改动追踪 Claude Code，记录工具调用、子 Agent、skill 使用、token 和耗时；可作为数据采集层。
- **Claude Code `/recap`**：只生成一行总结。**Winskel**：运行结束后折叠成一行"读 3 次、改 3 次"。
- **Deep Research、Manus、Devin** 等产品的进度栏展示语义步骤，但写死在自家前端里，说明需求真实存在。

### 轨迹交换格式

Harbor 提出的 ATIF（Agent Trajectory Interchange Format）开始被采用：trajectory-viewer 直接支持，[agentpile](https://github.com/yzhao062/agentpile) 把各种公开轨迹数据集统一转成 ATIF。输入支持 ATIF 就能一次兼容很多 Agent 和公开数据集。

## 7. 可以借鉴的

- **准确率基线**：AgentPProf 的 CodeTraceBench 加 B³ F1。
- **可信度做法**：Transect 的封闭词汇、重复判定、抽样复核、判不出来就标出来；Cartographer 的每句话引证据；claimcheck 的标注基准。
- **用户研究**：Atlas 和 DiLLS 的实验设计作模板，但要补上客观任务（例如埋一个已知问题，看用户能否找到），不能只测信心。
- **界面**：MUSE 的分档粒度和"拖卡片进对话框"；Graph of Trace 的"边表示依据，不是时间"。
- **对照实验**：用 TrajLens 跑一遍 G5-C，和参考树对比；或让一个 Agent 按 Atlas 的方式自报决策，和事后还原的结果比较，看自报是否忠实。

## 8. 还没做的

- 精读 AgentPProf 的切分方法和评估设置，这是最可能撞车的地方。
- 精读 OrchVis、AgentTrails 全文。
- 用查新流程针对第 1 节的三点组合系统查一次。
- 统计真实 trace 里同一目标跨时间分散、交错的比例，作为"按回合画的树不够用"的证据。

## 9. 记录来源

- 2026-10-29，Claude Code：第一轮相关工作调研、SOTA 现状分析、MUSE 与 Graph of Trace 精读、Gemini 调研报告核查。原文在 `research-pipeline/outputs/2026-10-29_skill-trace-idea/related-work/`。这一轮的问题是"样本中心、阶段级的工作流可视化"，比现在的目标树方向宽。
- 2026-11-01，Cursor：信息可视化圈子有没有人在做（找到 Atlas、DiLLS、Graphectory 等），以及 Atlas 精读和追问。
- 2026-11-04，Cursor：窗口期还在不在、TrajLens 源码分析、以目标为组织的工作、最近两个月的论文和工具。
