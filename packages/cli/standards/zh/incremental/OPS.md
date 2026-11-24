# 用操作改目标树

`run.py --io ops`（默认）用本文件替换 `INCREMENTAL.md` 里同名的两节（“你能看到的材料”“输出”），其余各节照用。

## 你能看到的材料

都在这次对话里，不用去读文件：

- 系统提示里：`INCREMENTAL.md`、`GOAL_DEFINITION.md`、`REQUIREMENTS.md`，和运行时用到的任务说明和流程文档（如有，路径以 `materials/` 开头；太长放不进来时，系统提示开头会写明去哪里查）。
- 用户消息里的 `batch.md`：用户的原话、最新的计划、运行期全局背景卡；当前的目标树（近期活跃的分支完整展开，已静默的子树和已归档的早期根目标折叠为单行摘要）；近期已标动作的归属和理由；当前可见节点间的先后关系；还没定下来的动作；这一批次之前的几个动作和它们的归属；这一批次的新动作。
- 新动作下面的“摘要”与“意图”：“摘要”是该动作读写的文档或代码本身的结构目录；“意图”是从 Agent 在该动作之前的思考里截出的句子，说明它当时打算做什么。意图只是打算，和动作实际做的事不一致时，以实际做的事为准。

更早的动作只能通过目标树里的依据、已标动作的理由和进展了解。

## 输出

你不直接写文件，只写出要做的改动，程序照着改 `labels.json`、`state.json`、`changes.json`，没提到的地方原样保留，不用重写。字段的含义同 `REQUIREMENTS.md` 的输出格式；`state.json` 的进展写在 `progress` 里；`changes.json` 的每一项是一个 `change` 操作；待定写在 `label` 的 `pending` 里。

只输出一个 ```ops 代码块，每行一个 JSON 对象，就是一个操作，不要别的文字。程序按顺序执行。

**动作的归属**

```
{"op": "label", "action": 116, "goal": "g25", "why": "理由"}
{"op": "label", "action": 117, "goal": "g25", "why": "理由", "pending": "在等什么证据"}
{"op": "label", "action": "88-91,96,102", "goal": "g25"}
```

- 这一批的每个动作都要有一条 `label`。改前面动作的归属也用它。
- `action` 可以是一个编号，也可以是 `"88-91,96"` 这样的一串。改前面的动作时可以不写 `why`，原来的理由保留。
- 每条 `label` 都是一次新的判断：不写 `pending` 就是已经定了，原来的待定会去掉。
- `goal` 填 `null` 表示无法判断，此时 `why` 写原因。

**新建目标或约束**

```
{"op": "add", "id": "g28", "parent": "g1", "name": "工作名", "summary": "这一块做成了什么", "progress": "做到哪了", "evidence": [{"action": 124, "quote": "原文片段"}]}
{"op": "add", "id": "c2", "constraint": true, "name": "约束内容", "progress": "做到哪了", "evidence": [{"action": 30, "quote": "原文片段"}]}
```

- 新建的目标和约束都要写 `progress`。其余字段（`requires`、`incidents`、`skipped`、`status`、`side`、`unrealized`）按 `REQUIREMENTS.md` 的格式，需要时一起写上。约束只针对某个根目标时可写 `"parent": "根目标 id"`。
- 主线的根目标由程序在用户发话时建好，平时不要新建 `parent: null` 的主线根目标（主线之外的目标照常写 `"parent": null, "side": true`）。
- 同一个父目标下排在哪里不用管：程序按先后关系、再按开始的先后排。
- id 按用户消息末尾的提示往下编，不要用已有的或删掉过的 id。

**改已有的目标或约束**

```
{"op": "set", "id": "g24", "summary": "到目前为止做成了什么", "progress": "做到哪了"}
{"op": "set", "id": "g7", "parent": "g11"}
{"op": "set", "id": "g8", "status": "failed"}
```

- 可以改 `name`、`summary`、`progress`、`parent`、`status`、`side`、`unrealized`，也可以整个重写一个列表字段。写 `null` 去掉这个字段，比如 `"status": null`；`"parent": null` 表示放到根上。
- 进展没变的目标不用写。

```
{"op": "push", "id": "g3", "requires": {"text": "要求", "evidence": [{"action": 59, "quote": "原文片段"}]}}
{"op": "push", "id": "c1", "incidents": {"text": "一次意外", "action": 122}, "evidence": [{"action": 121, "quote": "原文片段"}]}
```

- `push` 往 `requires`、`incidents`、`skipped`、`evidence` 里加，值是列表时逐项加。

```
{"op": "drop", "id": "g24", "requires": [3, 4]}
{"op": "move", "from": "g24", "to": "g25", "requires": [3, 4], "incidents": [1], "evidence": [5, 6]}
```

- 编号是目标树里显示的编号，都指这一批次开始时的编号，前面的操作不会让它变。
- `move` 把这些条目原样挪到另一个目标或约束上，不用重抄。
- 如果这一批次的新动作重新推进了某个标有 `[已折叠 …]` 的目标、需要下一批次展开查看其内部子目标，可以加一条 `{"op": "reopen", "id": "g11"}`。

**合并、删除**

```
{"op": "merge", "from": "g9", "into": "g8"}
{"op": "delete", "id": "g21"}
```

- `merge` 把 `from` 并进 `into`：`from` 的动作、子目标、要求、意外、依据都归到 `into`，先后关系和拿不准的地方里提到它的改成 `into`，然后删掉 `from`。名字和说明要改的话另写 `set`。
- `delete` 只能删已经没有动作、也没有子目标的目标；还有的，先用 `label`、`set` 挪走，或者用 `merge`。

**先后关系、拿不准的地方**

```
{"op": "order", "before": "g4", "after": "g27", "why": "是哪一种一步接一步"}
{"op": "unorder", "before": "g4", "after": "g27"}
{"op": "uncertain", "about": ["g24", "action 113"], "chosen": "选了哪种", "alternative": "另一种可能", "why": "这样选的理由"}
{"op": "resolve", "uncertain": [3, 7]}
```

- `resolve` 去掉已经有结论的条目，编号是 u 后面的数字。
- `order` 只连接同一个 `parent` 下的两个兄弟目标（后一步用上前一步的结果，或做完/放弃前一步才进入后一步）。若早期兄弟 A 后面已接 B、C，只是刚回头对 A 做了局部小修，新兄弟 D 应连在它实际依赖的兄弟或当前顺序链末端（如 `C → D`），不要连 `A → D` 造成假分叉。

**对前面结果的改动与全局脉络备忘**

```
{"op": "change", "change": "改了什么", "targets": ["g24", "g25"], "trigger": 118, "why": "新来的哪个动作、说明了什么"}
{"op": "brief", "text": "整体阶段与核心定义简记（<=500字，仅在宏观规划或核心定义更新时覆写）"}
```

- `change` 就是 `changes.json` 里的一项。只是给新动作标归属、更新进展，不用写。
- `brief` 用来留存跨批次的高层脉络（如整体阶段划分、核心方案/模块定义、全局约束），平时宏观脉络未变时不要输出。

如果 `batch.md` 写明这是最后一批：运行已经结束，按 `GOAL_DEFINITION.md` 第 6 节给每个目标写结果（`set` 它的 `summary`），去掉所有待定。

程序执行完会检查。结构接不上的问题（漏标、标到不存在的目标、父子成环、没有动作在推进的目标、写错的操作）会发回给你，那时再输出一个 ```ops 代码块，只写补救的操作，已经执行过的不要重复。
