# 理论

两条线：怎样画才好懂（可视化理论），什么算一个目标、目标怎么分层（目标认知理论）。

两份讨论都是和 Cursor 的对话原文，只保留提问和最终回答。文中的文献大多是 Agent 凭记忆给的，作者、年份、期刊较有把握，页码、卷号、DOI 没有逐条核对，正式引用前要查。

## 目标认知理论

- [02_goal_theory.md](02_goal_theory.md)：讨论原文，5 轮。
  1. 不同 Agent 建的树千奇百怪，根本原因是没有定义"什么是目标"；借层次任务分析、活动理论给出初步定义，并指出定义管不了"从哪一层开始画"。
  2. 目标分层有哪些研究：计划与 TOTE、层次任务分析、活动理论、GOMS、抽象层次、行为识别理论，以及最贴近旁观者视角的事件切分研究。
  3. 用理论判断 G5-C 里 C、D、E 该合并还是分开：结构上合并，显示上默认展开。由此得出"结构和显示分开"。
  4. 第一版把它们并排放，不是 skill 写成了同一级，而是把里层 skill 的阶段提到了外层。
  5. 对齐三个问题（以 Agent 实际追求为准、单独成为目标的两条标准、以读者能理解为准），写成 `GOAL_DEFINITION.md`。
- [THEORY_GOAL_HIERARCHY.md](THEORY_GOAL_HIERARCHY.md)：第 2 轮的整理版。六条研究线对照表、事件切分研究、理论能给什么和给不了什么、推荐阅读顺序。
- 最终定义：仓库根目录的 [GOAL_DEFINITION.md](../../GOAL_DEFINITION.md)。

## 可视化理论

- [01_visualization_theory.md](01_visualization_theory.md)：讨论原文，3 轮。
  1. 哪些领域在研究"可视化和人的认知"；外部认知、认知负荷与组块、格式塔的共同区域、前注意加工、Moody 的视觉符号设计原则、先概览后细节、信息觅食；嵌套很多层时怎么画、框里的细节放哪。
  2. 用 G5-C 的真实数据，把 7 条原理画成"反例和正例"对比图，外加一个按原理搭的原型。
  3. 拿这些理论逐条点评 v2 草图：颜色和虚线一种画法多种意思、最醒目的不是最重要的、循环该画走势等。
- [visualization-principles-for-agent-trace.canvas.tsx](visualization-principles-for-agent-trace.canvas.tsx)：第 2 轮的 Canvas，7 条原理的对比图和可点击原型。在 Cursor 里打开即可显示。
- [design_mock_v2_nested.html](design_mock_v2_nested.html)：第 3 轮被点评的 v2 草图。
- [design_mock_v3_theory.html](design_mock_v3_theory.html)：按第 3 轮的意见改出来的 v3。
- [goal-evolution-options.canvas.tsx](goal-evolution-options.canvas.tsx)："目标会变时，目标树怎么画"。比较分段标题栏和按目标版本分泳道，现在页面顶部按目标版本分段的标题栏来自方案一。
- [VIEW_SPEC_BASE_V4.md](VIEW_SPEC_BASE_V4.md)：讨论之后定下的视图规则。每种画法对应数据里的一种关系，只对某类数据成立的画法做成插件。文中提到的 `experiments/` 下的文件没有搬进本仓库；当前的页面实现在 `skills/trace-goal-labeling/view/`。
