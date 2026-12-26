# Changelog

## v0.38.0 (2026-12-27)

### 变更：许可证由 MIT 改为 MITNC-1.0（MIT + NO CLAUDE）

- 自本版起，本插件的许可证由 MIT 改为 **MITNC-1.0**：对一般使用者条款与 MIT 相同，但**不向 Anthropic, PBC 及其关联方、为其行事的人员、归其所有或控制的爬虫 / 训练管线 / 模型 / 自动化系统**（LICENSE 里的「Excluded Party」）授予任何许可，并明确退出文本与数据挖掘。其余个人与组织照旧享有 MIT 式的宽松权限（使用、修改、分发、商用）。
- 另带一条流转限制：被许可人不得再许可、转让或明知地把它提供给上述被排除方；在公开仓库或网站上托管、发布本插件不算违反。用自己的工具和服务正常使用不受影响。
- 这是源代码可用的自定义许可，不属于 OSI 开源定义。完整条款见 [LICENSE](LICENSE)；`package.json` 的 `license` 字段相应改为 `SEE LICENSE IN LICENSE`。
- v0.37.0 及更早的版本仍按 MIT 发布，不受影响。

### 会话行「…」菜单「记忆参与」改为官方子菜单（四档单选）

- 入口从「克隆宿主菜单项 + 自绘浮层」迁到宿主官方菜单服务 `contextMenus`：`target='session'`、`order=550`（紧跟内置「在应用中打开」500，位于「归档」600 之前），与「在应用中打开」同一套子菜单机制——父行带向右箭头，悬停 / 聚焦 / 点击 / → 展开。
- 子菜单四档单选（当前档打勾）：**功能全开** / **不自动注入** / **不自动整理** / **只用工具**；父行文案带当前模式后缀（如「记忆参与 · 功能全开」）。选择即写库，选当前档为静默 no-op；成功弹 Toast，失败由宿主按 `failureLabel` 提示并回滚乐观更新。
- 宿主路由 `POST /meow-memory/skip-dreams` 新增 `{ sessionId, scope }` 多档原子形态（一次写 inject + dream 两档，响应带写后的完整 scope）；旧 `{ field, value }` / `{ skip }` 形态保持不变。页面刷新而宿主插件未重载时，客户端发现响应无 `scope` 自动退回逐档写入把两档写正。
- 门控状态抽成共享缓存（`client-memory-scope.ts`）：官方子菜单与旧版浮层读同一份；启动全量对账 + 共享轮询增量照旧。菜单每次打开 / 状态变化 / 语言切换都原地重解析（不关菜单、不闪）。
- 旧版宿主（没有 `contextMenus` 服务）保留原 DOM 注入 + 两开关浮层作降级；服务晚到的冷启动竞态走有界重试，服务一到就切换为官方子菜单——同一时刻只走一条，菜单里不会出现两个「记忆参与」。
- 新增测试 `tests/client-participation-menu.mjs`（36 项）；`parseScopePatch` 单测入 `test.mjs`；README 与设计说明 / 常见问题 / troubleshooting 同步。

### 新增：设置页可关掉会话列表里常驻的月牙图标，只留「整理中」（#153）

- 「喵记忆 → 空闲整理（dream）」里新增开关「会话列表显示月牙图标」（`dream.showIcons`，默认开）。开着时行为不变：已整理（淡黄月牙）/ 整理中（呼吸灯月牙）/ 已跳过（灰月牙斜杠）三种都显示。关掉后隐藏「已整理」和「已跳过」，只在整理进行时显示呼吸灯月牙——那块位置平时空着。
- 只影响显示：自动整理、跳过状态、注入 / 检索 / 反思全部照常，不动任何记忆数据；`dream.enabled` 和会话菜单里的「不自动整理」语义不变。
- 保存即生效，不需要重载或重启：开关随 `/meow-memory/dreamed-sessions` 快照一起下发（图标本来就靠这个响应才有，值和数据同一次到达，关着的用户启动时不会先闪一下月牙再消失），设置页保存成功后图标管理器重拉一次快照。别的已打开窗口不会立即跟上，在窗口重新可见时自动对账一次。
- 与 issue 里提的方案的两处出入：报告人希望连「整理中」也能一起隐藏，这里保留——它是进行中的实时状态而不是常驻标记，被当成未读 / 定时任务标记的主要是常驻的「已整理」月牙；报告人提的会话行菜单快捷入口没做，入口只放在设置页。
- 接口：`GET /meow-memory/dreamed-sessions` 响应多一个 `showIcons` 字段（只增不改）。
- 测试：`tests/client-dream-icon.mjs` +23（纯函数 + DOM 桩下的管理器端到端：开关 → 画不画、保存后重拉、窗口重新可见重拉、并发与卸载收尾）、`tests/settings-page.mjs` +20（字段三语渲染 + 勾选 → 保存 → 通知 → 重拉整条链）、`test.mjs` +10、`tests/config-volatile.mjs` +2；README（三语）与配置参考（中英）同步。

### 修复：dream 扫描不再把已删除的工作区重新建出来（#160）

- 问题：工作区目录从磁盘删掉后，它在 `window-index.json` 里的映射还在，dream 定时扫描（默认每 15 分钟）就把这个目录重新创建出来，里面只多一个空的 `memory.db`（报告人两轮共 7 个工作区被建回）。
- 根因：扫描对索引里的每个工作区直接开库，而 `MemoryDb` 构造器会建目录、建空库——`withTempDb` 的约定本来就是「只在库已存在时调用」，启动时的窗口索引恢复（`loadWindowIndex`）有这道守卫，扫描漏了。检查门落在「排序首个」工作区上，恰好是已删除的那个时，每个 tick 都建一次，还会把它登记成「本机创建」的可信工作区。
- 修法：扫描与检查门都只为库已存在的工作区开库。库不存在 = 那里没有任何窗口记录，跳过不丢东西。

### 修复：反思 / dream 运行期间发的消息，其后的回复不再被藏进折叠栏（#152）

- 问题：上一轮刚结束、后台在跑「记忆反思」时直接发下一条任务，宿主会把消息拼进同一轮；AI 干完活的正式回复和底部操作行整段被折进「记忆反思」栏，页面上看起来像干完活没反馈（报告人 7 天命中 3 次，最长一封 2871 字），这一轮在右侧 turn 导航条上也被隐藏。
- 根因：折叠范围是「从反思 prompt 一直收到轮尾」，只跳过用户消息本身，其后回答用户的回复照收；用户消息前紧随的命中注入也被卷进反思组。
- 修法：折叠只收到本轮第一个用户消息之前。混入用户消息的轮不归 memory——操作行保持可见、导航条留刻度；命中注入仍走自己的注入横条。dream 轮同理：插话之后的后续组 prompt 不再被卷进同一根横条，按普通上下文行显示。
- 顺带：现行宿主上 assistant 节点的 kind 是 `assistant-step`，折叠状态判定只认 `assistant`，横条永远进不了「进行中 / 已中断」——两种都认。

### 修复：工作区「…」菜单的「信任记忆库」入口在冷启动后可能一直不出现（#156）

- 问题：0.37.0 上工作区行「…」菜单里只有官方四项，看不到「信任此工作区的记忆库」/「记忆库已信任 ✓」，重启 DSH 仍复现。
- 根因：不是 inject 声明的问题（宿主 `ctx.get` 读可选服务不需要声明）。官方菜单服务 `contextMenus` 由一个还要等 `slots` / `locale` / `shortcuts` 就绪的插件提供，冷启动时常比本插件晚；入口只在启动时取一次服务，取不到就整个页面生命周期都不注册。`workspaces` 服务同样在启动时被固化成「还没到」。
- 修法：与「记忆参与」菜单同一套做法——拿不到服务先不注册，有界轮询（1 秒 × 30 次），服务一到就补上；轮询到期（真·旧宿主）打一条 warn 后放弃，不再完全静默。工作区路径优先用菜单 target 自带的 `path`（DSH 0.3.0-rc.4 起），旧宿主在菜单每次打开时现查 `workspaces` 快照。

### 修复：从某一轮点「分支」，新会话不再把母会话已完成的反思 / dream 当成待发送任务再跑一遍（#154）

- 问题：一轮对话触发了自动反思（或模型在轮内调了 `memory_dream`），等它在母会话里完整跑完后，回到**触发整理的那一轮**点「分支」，新会话的输入区一直挂着一条「待发送」的 `[meow-memory-reflect]`。新会话的上下文里没有那次整理轮，下一次发消息时它就把这条当新任务再跑一遍——白烧一次模型调用。
- 根因：整理任务是在 `agent/turn-stopping` 里排进 `next-turn` 的，入队事件落在这一轮的 `turn/end` **之前**；分支恰好切在 `turn/end`。宿主复制到切点为止的事件，收件箱按事件重放，于是「入队」被带了过去、「出队」和整个整理轮没有。跟反思跑没跑完、什么时候点分支都无关，只要从那一轮分支就会中。
- 修法：分支会话一就绪（宿主的 `agent/created`，此时宿主还没放行队列里的任何输入），就把「由继承来的事件插入、此刻仍待发送」的记忆任务从收件箱移除。入队路径一行不动，所以去重、插话、委托还原这些现有行为都不受影响。只动本插件的任务消息（反思 / dream 标记），用户自己排队的话、快照 / 通知类注入、别的插件的消息都不碰。
- 判定「继承来的」不靠内容，靠插入这条消息的事件序号是否在继承前缀里（宿主自己区分「复制来的输入」也是这条线）。分支会话自己建立之后排的任务一律保留——用过的分支重新打开，它自己排队、还没跑的整理照常进行。顺带的效果：修复之前建出来、挂着残留任务的老分支，重新打开时也会被清掉。`subagent_fork` 建的子代理会话走同一条规则（子代理本就不参与记忆任务）。

### 兼容性

- 不改库结构、不改门控语义（三档字段与 payload 不变）；写档 `skip_write` 仍不在界面露出。
- 旧版宿主界面与行为不变（DOM 注入 + 浮层）。
- #160 / #152 / #156 三处修复不改库结构与配置；#152 之后，混入用户消息的反思 / dream 轮在 turn 导航条上会保留刻度（原先被隐藏）。
- #154 不改库结构与配置；用到的宿主接口（`agent/created`、`inbox.remove`、继承前缀长度、同步读事件）在 0.1.5 起的各版本上都有，新宿主多用的异步读接口 `readEvents` 是 0.2.3 才加的——按能力逐个探测，缺哪一环就保持原状。监听器内部出错只打一条 warn，绝不影响宿主创建会话。
- #153 不改库结构；新增配置项 `dream.showIcons`（默认 `true`，已有配置不用动），`/meow-memory/dreamed-sessions` 响应只增一个字段。走的是图标管理器已有的路由，不依赖宿主的设置服务，各版本宿主上行为一致。
- 许可证变更是法律条款层面的变化，不影响安装与运行；升级本版即表示接受 MITNC-1.0，不能接受的请留在 v0.37.0。

## v0.37.0 (2026-12-20)

### 新增：外部记忆库的信任入口迁到工作区行「…」菜单（#64）

- 此前的恢复入口是斜杠命令 `/meow-trust`——它常驻在输入框的 `/` 菜单里，绝大多数用户一辈子用不到一次。现在迁到左侧工作区行的「…」菜单（那里全是工作区级动作，语义最贴），斜杠命令整个下线，不留冗余。
- 菜单项按当前状态现查：未信任 →「信任此工作区的记忆库」，点击即写注册表并弹提示；已信任 →「记忆库已信任 ✓」（不可点）；信任门未启用或拿不到工作区路径 → 不出现。信任仍是活检查：点完下一轮即恢复注入 / 检索 / 整理，无需重启。
- 菜单走宿主官方菜单服务：旧版宿主没有这个服务时静默不注册，插件其余功能照常。
- 随入口迁移同步：`memory_*` 工具被信任门拦下时的拒绝文案、`/dream` 命令与 `memory_dream` 工具的提示、首轮外部记忆库说明（三语）、README 与文档，一律改为指向菜单入口。

### 修复：流式输出时折叠视图不再强制布局、不再整流扫描（#144 后一半）

- 问题（报告人 trace）：流式输出时折叠视图的 `apply()` 一处就占了 Bottom-up 的 77.8%——`Recalculate style` 与 `Layout` 都挂在它开头那次 `scrollHeight` 读上，另有 8.6% 花在 `querySelectorAll` 整流扫描。
- 根因是两条触发路径都在空转：① **渲染路径**——dock 的 `useLayoutEffect` 没有依赖数组，流式期间每个 delta 都在 React 提交阶段同步跑一次 `apply()`，这时宿主刚改完 DOM，开头一读 `scrollHeight` 就把整个会话的样式与布局就地强制算一遍；② **observer 路径**——80ms 防抖对任何 DOM 变动都全量重放，普通行的文本变动、新挂的普通行都算。
- 修法（#109 滚动兜底的两次 `scrollHeight` 读原样不动，滚动行为不变）：渲染路径先比对折叠相关状态（折叠组 / 注入 / turn / 展开集合 / 整理打点），与上次应用一致就不重放；observer 路径先做相关性判断，只有可能让折叠过期的 DOM 变动才重放——折叠组 / 注入 / 整理打点的行被重建、横条还没落地的轮次挂了行、会话流容器或 turn 导航框被重建、插件自己插的横条被整段重建带走。判定过程出错一律按「相关」处理（宁多重放，不会漏）。
- 行为差异：有展开的卡片时不做省略（卡片是原始行的克隆，要跟着行内容走）；只改 DOM、不改状态的变动若恰好与一次渲染同时发生，现在由 80ms 防抖路径处理，而不是同步处理。
- 回归测试 14 项；多视图、虚拟滚动、dream 分段、两代导航框等既有用例全部照常通过。

### 兼容性

- 不改库结构、不改检索排序、不改注入内容；已有配置不受影响。
- `/meow-trust` 命令不再存在，改用工作区行「…」菜单；本机正常使用的库本来就会自动信任，不受信任门影响。

## v0.36.0 (2026-12-20)

### 修复：五个现场报告 + 一处 0.3.0 宿主适配

- **快照正文引用标记，不再把普通主轮误判成反思轮（#146）**：五处宿主侧判定此前都是 `includes(标记)` 全文匹配——记忆库里只要有一条正文提到 `[meow-memory-reflect]`，被注入后整轮都算反思轮：自动反思被跳过、主轮按记忆任务轮处理（吃整理轮的步数上限）、`memory_*` 工具写编辑史时出处记错。现在统一成一个判定：**不是用户亲手发的 + 不是快照/通知形态 + 标记出现在开头**才算整理任务消息；真正的反思/梦境指令恒以标记开头，不受影响。
- **auto-review 审查器超窗时 dream 首次命中即止损（#148）**：长会话上宿主的自动审查会在**执行前**拒绝所有工具（审查器自己先 `CONTEXT_WINDOW_EXCEEDED`），此前 dream 轮把步数上限（30+6）烧完还会推进下一组（报告人实测 99 次调用零执行、空转约 10 分钟）。现在整理轮里第一次出现这类拒绝就封存租约、还原主模型、中止本轮，不推进下一组（`dream-debug.log` 有 `host-reject` 行）。普通轮和用户已接手的轮不受影响；审查器的其它失败（可能是瞬态）不止损。
- **自动反思等子代理结束再做（#145）**：`subagent` / `subagent_fork` 工具立即返回、主轮先结束，此前只要达标就马上排反思轮——和还在后台工作的子代理交错，而且只看到半截任务（报告人 5 天 17 次自动反思有 10 次如此）。现在主轮结束时子代理树还有没结算的成员就先不排，记一笔欠账；之后任一主轮结束时树已空，立即补做（不用重新凑满 `reflectTurns`）。欠账最多拖 30 分钟，仍忙则照付；补做轮里 AI 已主动用过 `memory_*` 工具则视作已还。读不到 `subagents` 服务的旧宿主走旧逻辑。
- **`reflectTurns` 上限 50 → 500（#149）**：现场开发环境一个任务动辄上百次工具调用，上限卡得太死；只放宽可配范围，默认值 7 不变。
- **会话列表图标不再陪聊天区重排（#144，前一半）**：dream 图标的 observer 盯着整个页面，流式输出时聊天区每次 DOM 变动都触发「全量扫会话行 + 逐行翻 React fiber」（报告人 trace：占流式段 renderer CPU 22%）。现在只响应会话列表子树内的变动。折叠视图那半（`scrollHeight` 强制布局）没动，等新 trace 再定。
- **0.3.0 宿主：隐藏导航条 memory 轮刻度不再静默失效**：rc.4 的 turn 导航框不再带插件用来定位的内联变量，反思/梦境轮的刻度会重新露出来；刻度还改成了虚拟列表，照旧办法藏父节点会把整条导航藏掉。按 rc.4 装机包的真实结构补了新路径（给刻度按钮自身 `visibility:hidden`，不动布局），旧宿主路径原样保留。

### 兼容性

- 不改库结构、不改检索排序、不改注入内容；`reflectTurns` 只是上限放开，已有配置不受影响。
- 子代理会话照旧不注入、不反思、不梦境（本次只改主会话反思的时机，反思次数只会持平或变少）。

## v0.35.0 (2026-12-13)

### 新增：`refuted_by` 反向指针——让「被否决」和「只是没人用」在检索层可区分（#140 报告人建议）

- 问题（#140）：`archived` = 失效，但一条被新结论推翻的旧条目归档后，在检索层和"从来没被质疑、只是没人再用的旧条目"长得一模一样——只能靠时间戳猜谁对，而时间不等于对。
- 做法：新列 `refuted_by TEXT`（这条被**哪条**推翻/取代，存完整 id、多条逗号分隔；`null` = 从未被明确否决）。
  - `memory_remember(replaces)` 归档旧条目时**自动**写旧条目的 `refuted_by = 新条目 id`（AI 零额外动作）；已经归档的条目不覆盖已有指针，只补记。
  - `memory_update` 新增可选参数 `refuted_by`：事后才发现旧条目要不得时，指向取代它的那条（短 id 须唯一命中；找不到/歧义/指向自己都报错不猜；空串 = 清空、解除否决）。
  - 读路径：`memory_read` 返回并渲染「已被取代：<id>」；`memory_search` 在 `status:'all'` 的历史视图里标注「（已被 <id> 取代）」。
- 老库迁移：纯新增列、无回填（NULL 本身就是「从未被否决」这个语义），`ALTER` 原子，无需事务。
- 不改排序、不改注入：只解决"历史里看得出因果"，谁排前面仍按 v0.34.0 的口径。

## v0.34.0 (2026-12-13)

### 两个时间戳分开：`updated_at`=最后更新时间，`last_verified_at`=上次确认（#140 后续，用户拍板）

- 问题：`updated_at` 一直混着两个语义——内容被改写，以及 dream 收尾「封存」整窗条目（v0.7.0 把 `dream_at` 并进 `updated_at` 之后）。于是**内容一字没改的错条目，只要它所属窗口又被整理一次，`updated_at` 就往前跳**；而排序、展示、衰减都读这个值，等于整理在替旧条目"刷新"。
- 决策（用户拍板）：加一列，语义是「在这个时间戳，它被认为是对的」= 复查认可时间；`updated_at` 回归「最后更新」，**任何时候用 memory 工具改过内容才前进**（只改关键词、重要度、归属等检索辅助属性不算）。
- 落地：
  - 新列 `last_verified_at`（老库自动迁移，见下）。新建条目为 NULL（从没复查过）。
  - **老库迁移安全**（用户特别要求"千万别把人家本来的库弄坏"）：补列 + 回填写在**同一个写事务**里（`BEGIN IMMEDIATE` 先拿写锁、锁内复查列是否存在），要么整段成功要么整段回滚，不会留下"列有了、数据没回填"的半截库；多实例同时打开老库时，`ADD COLUMN` 撞上对方的 `duplicate column name` 一律视为成功，绝不因补列竞争把开库搞崩；回填只 `SET last_verified_at = updated_at WHERE last_verified_at IS NULL`——不覆盖任何已有值、不碰其它任何列；提交前自检回填结果必须是整型，否则整体回滚并报错（宁可这次开库失败，也不写坏值）。回填口径：旧 `updated_at` 的语义正是"内容改写∪整理封存取较新"，回填后展示与 rules 复查过滤都不跳变。
  - `db.update()` 只有正文/标题/目标句/状态变了才推进 `updated_at`；关键词、重要度、归属、子类、corrected、编辑史一律不动时间戳。（状态算内容：归档/完结改变的是这条记忆的有效性，「已完成」列表也按它排序。）
  - dream **正常跑完（done）**才写「上次确认」：给本轮实际复查过的条目（= 轮次计划里已经发出去的轮次清单）写 `last_verified_at = T`，不再碰 `updated_at`；计划缺失（升级瞬间在途/meta 丢失）回退旧口径「本窗口建立的条目」。用户中止、失败封存、中断自愈都不算复查完成，**不盖章**（宁可下次重新复查，也不声称"检查过、还是对的"）。
  - 整理提示词（三语）改写：每条记忆行末显示「最后更新 / 上次确认」，并讲清「判新旧看最后更新；上次确认只说明复查过，不代表内容变过」。
  - `system-guide` 只留一句「只有内容被改写，`updated_at` 时间戳才会更新」——旧版那句"整理复查确认过但内容没改不算更新"啰嗦且容易让人以为还有别的判定，删掉。
  - `dream.rulesReviewDays` 判据继续用 `updated_at`（内容时间），注释与设置提示写明**刻意不用** `last_verified_at`——整理自己每轮都在刷它，拿它当判据等于防线失效。
  - 检索衰减的年龄口径改成**两段加权**：内容年龄占 75%、使用年龄占 25%（`ACCESS_WEIGHT=0.25`）。原来只按「最后使用时间」算——被搜到一次年龄归零、权重回满 1.0，于是「被反复挖出来的错误记忆」能长期压住「写得更新但没人搜的正确教训」（#140 报告人实证的自我强化循环）。现在命中仍加分，但最多抬 25%：90 天前的内容即使刚被用过，权重也只有 0.3625（原来 1.0）。`last_verified_at` 仍不参与排序/衰减（整理会大面积刷它）；从未被用过时使用年龄回退内容年龄，新条目不吃亏。
  - 冲突处理不再"替 AI 按时间选新"（#140 报告人第 6 点）：dream/reflect 提示词、system-guide、`memory_search` 的冲突提示统一改成——先判断哪条已过时，判断不了就把两条都留着、在总结里点名问用户；时间戳只作参考。
- 未做（#140 其余提议）：`refutes` 反向指针、效力维度（拍板/推导/观察）——仍在讨论。

## v0.33.8 (2026-12-13)

### 提示词：importance 收紧——3 及以上是稀有档，虚标的降回 2（#140 复盘）

- 起因：#140 报告人观察到「错误记忆靠被搜到赢下排序」，但我们核对代码发现他举的对子两条都是 `importance: 3`——按现行规则 importance≥3 **不参与时间衰减**，`last_accessed_at` 刷得再勤也不改变排序。真正的根因是 **AI 把 3 标滥了**（一条普通结论标 3 就永久霸榜，且不吃衰减）。
- 结论（用户拍板）：**importance≥3 免衰减保留**——真重要的就不该衰减；要治的是乱标，不是继续改排序。
- 改动（三语）：importance 准则重写为「默认 1 或 2；3 及以上是稀有档」，3/4 只留给「极其极其重要：安全、隐私、财产损失、非常严重的问题/红线」，并写明「≥3 不参与时间衰减，标高了等于永久霸榜」；`memory_remember` / `memory_update` 的参数说明、必填报错文案同步。
- 反思轮新增第 6 问、梦境原子轮第 7 条、话题轮/项目总结轮同步收紧：**检查 importance，发现不致命却被标成 3 或更高的，改回 2**（存量虚标由 AI 在反思/整理时自己降档）。
- 待定（下一轮讨论）：#140 提议的 `refutes` 反向指针、效力维度（拍板/推导/观察）。他提的 `last_verified_at`（新鲜度 = max(updated, min(accessed, verified))）在 0.34.0 只采纳了「列」与「复查认可」语义，**没采纳那个公式**（把"被读到"当"被确认"、且整理会大面积刷新它，会让整套条目一起变新）。

## v0.33.7 (2026-12-12)

### 修复：dream 租约泄漏——建消息抛异常后整窗卡在「已有 dream 任务在进行中」（#135）

- 根因（报告人源码定位，核实属实）：`startWindowDream` 里 `claimDream` 之后 `buildDreamMessage` 裸调用，抛错时 `releaseDream` 不执行，租约留在库里 → 此后该窗口所有 `/dream` 都被拒，重启也不解（租约在 DB 里，不在内存）。
- 触发源是脏时间戳：`updated_at` 为文本（如 `'2026-11-13 14:31:55'`）时 `new Date(x).toISOString()` 抛 `RangeError: Invalid time value`。文本来源之一是旧库 `dream_at` 合并——SQLite 类型序 TEXT > INTEGER，`MAX()` 遇文本会把文本原样写回 `updated_at`。
- 修法三层：① `MemoryDb.upgrade()` 打开库时把文本时间戳按 UTC 规范化成毫秒（`windows.last_event_time/last_dream_time` 同办，解析不了的置 NULL），历史脏数据一次性治好；② `formatTime` 只认 number，非法值显示占位符「—」，不再抛；③ `startWindowDream` / `advanceDream` 里 claim/推进之后的每一步（快照写入、建消息、投递）都兜进 try/catch，异常一律释放租约并记 `dream-debug.log`，下个周期干净重来。
- 回归测试 7 例：文本时间戳规范化、脏值下建消息不抛、起 dream 与 abort 后租约正常释放。

### 修复：npm 包缺 docs/ 与 CHANGELOG，三份 README 共 36 处相对链接 404（#137）

- npm 包只带 `files` 白名单命中项（外加 npm 自动包含的 package.json / README* / LICENSE / 入口），0.33.6 前 docs/ 与 CHANGELOG.md 都没进包——README 里「全部配置项」「工具参数」「版本兼容范围」等链接点进去全 404，且无任何提示。
- 采纳报告人方案 B：`files` 补 `docs/**`、`CHANGELOG.md`、`src/i18n/README.md`、`src/prompts/README.md`，链接不用改（仓库与包内路径一致）。包体积 +约 194KB（未压缩），tarball 559KB。
- 新增 `tests/readme-links.mjs` 锁死两条不变量：README 相对链接目标①仓库里真实存在、②确实在 `npm pack` 产物清单里（判据取真实产物，不手写白名单猜 npm 规则）；已并入 `npm test`。

### 修复：整理轮步数上限误熔断真用户插话后的任务（#138）

- 现象：整理/反思轮跑到一半用户插话接着干活，那批工具步仍被算进「整理轮预算」——第 31 步被塞「立即收尾」、第 37 步直接 `throw` 熔断，用户的活被掐断。
- 修法（采纳报告人方案）：新增 `turnRealUser` 标记，`source.kind === 'user'` 的消息到达即解除本轮插件轮身份、清步数与熔断闩、`capActive` 追加该标记判定；同轮后续组推进的 marker 不再把用户轮拉回插件轮。marker/打点不刷新活跃度的既有语义不变。`turn/start` 重置该标记。
- 回归测试 5 例：插话后 40 步不熔断、不注入收尾提醒、租约不被误清、同轮后续 marker 不夺回轮归属。

### 修复：单个工具名撞车不再让整插件 plugin.failed（#141）

- 现象：宿主全局工具层同名即抛（`tool "memory_search" is already registered …`），一个 `register` 抛错就中断整段 apply → `plugin.failed` → 注入/检索/反思/dream 全停摆。报告人环境里 0.33.6 与该组新装插件共存时稳定复现。
- 修法：工具注册逐个兜住——撞名的那个工具放弃并记清名字（`warn` + 汇总 `error`），其余工具与全部记忆功能照常上线。按「各扫门前雪」原则不为对方插件改名或做跨插件适配；撞名（含本插件被 profile 装了两份）由用户在插件列表里自行解决，但插件不再自伤。
- 回归测试 3 例：撞名时 apply 不抛、其余工具照常注册、日志点名撞的是哪个工具。

### 修复：历史工作区的 memory.db 常驻句柄，Windows 上项目文件夹删不掉/挪不动（#139）

- 现象（报告人在 17 个工作区的 dsh web 上实测）：主进程长期持有每个历史工作区的 `<ws>/.dsh-meow/memory.db` 句柄直到退出，资源管理器删/改名/移动一律提示「文件夹正在被另一个程序使用」。
- 根因：`dbCache` 只开不关、`closeAllDbs()` 只在插件 dispose 调；而三条高频路径都会给每个历史工作区开库——① 启动窗口索引扫描（每个 workspace `listWindows()`）；② GUI 每 60 秒轮询 `/meow-memory/dreamed-sessions` 与 `/meow-memory/skip-dreams` 全量快照；③ dream 自动扫描（默认每 15 分钟遍历 windowIndex 全部窗口）。
- 修法三层：① 上述三条「扫一遍历史工作区」的读路径改用 `withTempDb`（开 → 用 → 关，不进缓存）；② GUI 快照按工作区缓存 60 秒（未命中才开库，读完即关），任何一次状态广播都会失效对应工作区快照——SSE 仍即时，缓存只影响兜底对账的最坏延迟且不会把旧状态盖回客户端；③ 新增空闲库回收：10 分钟没被碰过且**无活跃 dream 租约**的缓存库自动关闭（5 分钟一轮，定时器整体 try/catch + unref，dispose 清理）。
- 行为边界：真正在用的工作区库照常常驻（热路径不退化）；正在 dream 的工作区永不被回收（心跳/推进需要活连接）；TTL 后的库再被访问时按需重开（状态在文件里，不丢数据）。
- 回归测试 11 例：空闲回收与句柄释放（文件可改名）、活跃租约保护、快照 60 秒缓存与广播失效、dream 扫描与启动索引扫描都不留常驻句柄。

### 新增：`memory_remember` 的 `replaces`——写入时顺手作废被取代的旧条目（#140）

- 先澄清一个误会（也是报告人的措辞）：`archived` 本身就是失效语义，而且读层三处都只取 `active`——首轮画像/每消息命中（`inject.ts`）、`memory_search` 默认（`listSearchable` = active，+ todo 的 stale）、dream 清单（#134）；归档只翻状态、内容不删，`memory_update({status:'active'})` 一条命令就能恢复，不需要写 SQL。
- 真正的缺口在**写入侧**：纠正旧结论时没有任何动作替 AI 归档旧条（相似度 <0.8 走新增，旧条目原样 active；≥0.8 才就地合并改正文），全靠 AI 自己记得再调一次 `memory_update`——忘了就变成「库里一条错一条对，都还在用」。
- 修法（opt-in，不传则行为逐字节不变）：`memory_remember` 新增 `replaces`（旧条目 id 数组或逗号串，命名取大白话「取代了哪几条」而不是 issue 里的 supersedes）。写入成功后这些条目置 `archived` 并追加 editHistory（审计口径与 `memory_update` 一致）；回执回传 `archived`（实际归档的 id）与 `replacesMissing`（找不到 / 短 id 命中多条的 id，**不猜**、原样交回让模型用完整 id 重试）；指向本条自身的 id 忽略。不传 `replaces` 也完全可以：写完用 `memory_update` 归档旧条，prompt 就是这么教的（参数只是省一步的捷径）。
- 文档同步：`docs/工具参考.md`、`docs/tool-reference.md` 补参数与返回字段，顺带修正「`keywords` 必填」的过期描述（#124/#130 后它早已可选、缺失自动提取）；三语 `prompts/*/tools.md` 新增 3 个键（check-lang 全绿）。
- 回归测试 8 例：旧条归档/新条不受影响/退出可检索集合/回执渲染/不传时向后兼容/找不到的 id 不猜。
- 报告人第 3 点（“1~2 位数字关键词被 `sanitizeKeywords` 静默丢弃”）**与 0.33.6 源码不符**：本仓库没有 `sanitizeKeywords`/`BARE_NUM_RE`，写入不做数字关键词净化；1–2 位纯数字只在**每消息命中链路**的准入过滤里被丢掉（#122，读侧），检索与回显均不受影响。已在 issue 回复中说明，不改码。

### 修复：混合标识符关键词（型号7 / X7）永远命中不了（#140 第 3 点，实测确认）

- 报告人说「1~2 位数字关键词被 `sanitizeKeywords` 丢弃」——本仓库没有该函数，写入不做净化（已在 issue 回复澄清）。但顺着他的场景实测发现**真实缺口**：`tokenize('型号7')` = `['型号','7']`，命中链路把「7」当纯数字滤掉、只剩「型号」一个 2 字词，单关键词单 token 过不了「≥2 个关键词命中 / 任一命中 token ≥3 字符」的门槛 → `型号7`、`X7`、`A7` 这类最自然的标识符写法**永远命中不了**。
- 修法：命中链路增加「标识符整词命中」强信号——关键词含 ASCII 字母或数字（长度 ≥2、非 1~2 位纯数字）且整词出现在用户消息里、命中处左右都不是字母数字 → 放行。纯数字「7」仍拦（会匹配一切）；纯中文关键词仍不走子串匹配（#126 的结论保持，「测试」不会被「压力测试」蹭到）。
- 回归测试 5 例：型号7 命中 / 7 仍拦 / X7 命中 / X70 不蹭 X7 / 纯中文不被子串蹭。

### 提示词：把「归档」教明白——写替代条目时顺手归档旧条 + archived 可查可恢复（#140 第 1/2 点）

- 反思轮（`reflect.md` 三语）：【一】新增第 4 问（用户口述原句）「你用 memory_remember 新建的记忆，是否可以替代某条旧记忆？如果是，请使用 replaces 参数」；【二】新增第 5 问（本轮新建/更新的记忆是否让某条旧记忆不再成立 → 归档旧条，宁可多搜一次）。
- 系统手册（`system-guide.md` 三语）：`memory_remember` 说明补同一句教法（替代旧记忆就用 replaces，工具顺手归档；不传就自己 `memory_update` 归档）；`memory_search` 说明补「已归档默认搜不到，翻历史/恢复传 status:'all'」；status 准则把 archived 从「删除」改成「失效：不参与注入与检索、内容保留、可查可恢复」。
- 工具文案（`tools.md` 三语）：`memory_update.description` 与 `memory_search.param.status` 同步正确语义（原文案把 archived 说成「删除」，是「以为归档就没救了」的根源）。
- 回归：`check-lang` 三语键集/占位符全绿。

## v0.33.6 (2026-12-05)

### 新增：压缩后重注入开关（#127）

- 设置页新增「压缩后重新注入记忆」（`reinject`，默认开，**热生效**——加进 LIVE_CONFIG_KEYS，改动即时生效无需重启）：关闭后 `compaction/end` 不再武装重注入。面向第三方高频压缩插件用户（#127 实测 31 刀省 7 万 token、重注入倒贴 24.8 万，净亏 17.7 万）：压缩插件若已保留重要信息、压缩后上下文本身仍有信息量，重注入即纯开销，设置页关掉即可；官方压缩（盲压，可能压掉记忆块）用户保持默认开。
- 门控只作用于 `compaction/end` 的 markReinjectPending；上方 `compaction/summary|start` 分支的 releaseSeen（检索再命中机制，本身不注 token）不受此开关影响。
- 三语设置项 hint 均写明代价：关闭后官方大压缩把已注入记忆块压掉的场景也不再补。配置参考（zh/en）同步；回归测试 1 例（关=不武装，默认开=武装由既有用例覆盖）。

## v0.33.5 (2026-12-05)

### 修复：dream 清单不筛 status，归档/完结条目每轮全文重读（#134，#127 后半同源）

- `collectDreamRounds` 两处 `db.list()` 加 `{ status: 'active' }`——归档（archived）/完结（stale）条目是已作废/已完结的死条目，prompt 无「复活归档」流程（归档只在产生新条目时产生），每轮全文重读只烧 dream 输入 token（报告实测长期库一轮 79.7 万字 ≈ 55 万 token，其中 36.8 万字是死条目，且归档越多读得越重）。清单范围（本窗口建立 ∪ seen ∪ written）与 rulesReviewDays 过滤不变。
- 轮次稳定性不受影响：正常路径轮次计划在 dream start 时快照（#69），前序轮归档不会让轮数中途变化；快照缺失的降级重算路径下，前序轮刚归档的条目不再出现在后续清单——死条目本就无需复查。

### 修复：设置页「换用模型的思考档位」徽标恒「已覆盖」、「恢复默认」无反应（#132）

- 根因（报告人源码定位）：delegate.model/effort 出厂默认是 `""`，宿主 resolveConfig 归一化把空串读成 undefined，与默认值字面比较恒不等 → 徽标恒「已覆盖」；「恢复默认」写回 `""` 又被归一化吃掉，死循环。
- 修法：resolved 视图缺字段 = 未设置 = 出厂默认，raw 缺席时按出厂默认参与比较——比报告建议的「undefined 与空串等同」更一般，宿主快照缺任何字段都不再误判覆盖。功能本身（#98 effort 三态）不受影响。

### 修复：工具文案与 schema 矛盾，引导模型写出非法 keywords（#130，压低 #131 形态发生率）

- keywords 移出三语 tools.md / system-guide.md 的「必填」清单（与 #124 后的 schema 对齐：required 只有 content/project/importance），删除逗号串示范，明确「提供时必须是 JSON 数组，绝不要写成逗号串或裸列表」——裸列表死在宿主 JSON.parse 层，任何 schema 都拦不住，文案不能再教模型往沟里写。schema 的 anyOf 宽容保留（逗号串合法形态不判死，normalizeKeywords 照常归一）。
- #131 本体（一条坏参数 → 同批合法调用连坐不执行 → 整轮 MALFORMED_RESPONSE）在宿主 agent-loop 批解析层，非本仓库能修，已转宿主渠道口径回复。

### 修复：README「当前版本」行写死过期版本号（#129）

- 三语 README 版本行改为「版本与 dsh 兼容范围见 CHANGELOG.md」，不再写死版本号——写死即过时，发版无需再同步 README。

### 测试与工具

- smoke.mjs「无旧分隔符」断言对齐现设计：#115（0.33.0）起注入块尾部带 inject.end 硬边界是有意回归（防记忆块与用户需求连读），只禁真正的旧病灶「本轮用户prompt：」尾巴。
- 新增回归测试：dream 清单筛 active（#134 ×2）、设置页徽标比较（#132 ×4）。

## v0.33.4 (2026-11-29)

### 修复：命中注入准入门槛按「关键词个数」计（#126，与报告人往返敲定）

- **规则 D**：有关键词的条目，准入改为 **`≥2 个不同关键词命中` 或 `任一命中 token ≥3 字符`**——0.33.2 的「≥2 token」在中文 bigram 下等价于「撞上 1 个三字词」（看起来→看起+起来）；完整命中不再单独构成放行通道（报告人确认其建议 1 的 `fullKwHit>=1` 是洞 2 的复刻；df/idf 四档阈值全零和，词形判据此路不通）。无关键词旧条目保持 #122 原 token 门槛不动。
- **「任一」而非「唯一」**：标识符锚（3081/dsh/LoRA）无论命中几个 token 都放行——「唯一」口径会误杀 `暂停重启DSH` ×「重启dsh」这类混合命中（报告人真机 3 轮实证）。
- **`hitStopwords` 按词配置**：配置「看起来」内部自动展开成 看起+起来——此前用户必须按 bigram 配置才能拦中，按词写一条都拦不到。
- **写入侧 df 提醒**（报告人加送）：`memory_remember` 回执在关键词库内占比 ≥3%（活跃条目 ≥50）时附「过于通用，建议改用更具体的词」——过滤式之后仍留下的无关注入全是「≥2 关键词各蹭一点」的长短语关键词，读侧拦不住，从源头掐。fail-open。
- 报告人 66 轮人工判读数据（26/16/24）下的预期：过滤式下无关 24→22、有用不减；「判后门」（最终 pick 不达标返回空）能砍无关至 11 但 18/66 轮空注入——产品取舍，暂不做，留观。
- 已知残留（有意保留）：关键词按 bigram 部分命中仍可能被子串蹭到（关键词「测试」×query「压力测试」）——边界判定在无分词的中文里不可靠，本轮不引入。

## v0.33.3 (2026-11-24)

### 修复：memory_remember/update 的 keywords 参数导致整轮 MALFORMED_RESPONSE（#124）

- **schema 对齐实现**：keywords 类型放宽为 `anyOf [array, string]`（remember/update 两处）——`normalizeKeywords` 自 #24 起就支持逗号串/JSON 文本归一，schema 却只允许数组（实现宽容、schema 严格），参数在宿主解析阶段就被判死。deepseek-v4.1-flash 实测 9 次调用 0 次写出合法数组；逗号串形态由此从「宿主判死」变为可入库。
- **「不传则自动提取」成真**：keywords 移出 required；缺失时 execute 调 `extractKeywords(content)` 自动 bigram 提取（此前 tools.md 描述与实现不符——实现是抛错必填）。「传了但归一为空」保留 issue #24 的 keywordsEmpty 报错引导。
- **字面示例**：三语言 param 描述补 `["登录", "鉴权"]` / `"登录, 鉴权"` 字面形态（弱模型对字面 JSON 敏感）。
- 边界说明：裸逗号列表（非法 JSON，5/9 失败形态）死在宿主 JSON.parse 层，schema 修不到——本放宽对它是间接引导（string 合法 → 模型更可能写出带引号的合法形态）；宿主侧逐 call 宽松修复见 #124 建议 4（非本仓库范围）。

## v0.33.2 (2026-11-21)

### 修复：全新工作区首条消息误报「外部记忆库」并跳过首轮注入（#121）

- 信任门在库未建、信任未注册前先判「未信任」→ 插入误报提示并跳过首轮注入，14ms 后懒建库才写 `created-empty` 信任——顺序错位。修法（报告人建议）：信任门前先判 `<ws>/.dsh-meow` **目录是否存在**——不存在 = 无任何可预置内容，直接放行（后续 getDb 懒建库即自动信任）；只判 memory.db 不够，「只预置 PROJECT.md、无库」的恶意目录仍触发信任门（#64 意图保持）。每个全新工作区少一次误报 + 首轮注入不再被跳过。

### 修复：每消息命中注入准入门槛（#122）

- **命中链路专用过滤**（检索 memory_search/find_similar 语义一字不动）：两侧（query/记忆匹配面）过滤 **1-2 位纯数字**（参数/数量词；≥3 位是端口/版本/型号等标识符，保留）与 **内置中文功能词表**（对称 EN_STOPWORDS 的最小保守集：自己/什么/不是/还是…）。#103 的单字符过滤对中文 bigram 恒真，此次补齐中文侧。
- **准入门槛（宁缺毋滥）**：候选需 **≥2 个不同 token 交集**；唯一 token 命中须是「强信号」——记忆关键词的完整词项（如「旋转」）或 token 本身 ≥3 字符（标识符）。跨词假 bigram（格子本身×棋子本体→「子本」）与功能词/数字单命中全部拦下。允许 0 命中（本轮无相关记忆就不注入）。
- **覆盖率分母**改 `overlap / min(len, qLen)`——关键词写得详细的记忆不再被系统性惩罚（#122 建议四）。
- **新增配置 `hitStopwords`**（string[]，默认 []）：领域流程词（「拍板」「测试」这类高频无检索意义的词）经 cordis.patch.yml 配置扩展；设置页列表编辑器待后续版本。仅作用于命中注入链路。
- #122 报告人的三个最小复现全部转绿；报告人实例「自己/3/2」「12/10/15」碎片命中全部拦下。

### 修复：memory_remember/update 回执 id 完整化 + 读路径歧义守卫（#123）

- **回执不再截断**：`memory_remember`/`memory_update` 回执、update 歧义报错候选列表、find_similar 渲染全部改为**完整 36 位 id**——不变量收敛为「给模型看的 id 永远是完整 id」（search/注入快照/命中链本就如此），8 位截断（173 组碰撞 / 17.3% 条目读错且不报错的根因）由此消灭。update 卡片标题属 UI 展示，改为 12 位。
- **读路径歧义守卫**：`memory_read` 短 id 命中多条时**不再静默取首条**（本次最危险的一点：fact 排在 lesson 前，实测读错且不报错）——不猜内容，只回全部候选的完整 id，模型改用完整 id 重读（不必再跑 search）。`memory_find_similar` 同守卫（歧义报错列候选完整 id）。单命中/完整 id 路径原样返回。
- 回报人的「死结」（守卫要求完整 id 但没人给完整 id）随之解除：remember/update 回执即给完整 id，歧义报错列表即含全部候选完整 id。

### 修复：dream/reflect 整理轮步数硬上限（#120）

- **步数闸门**：整理指令轮（dream/reflect）每步请求前计数，单组 **30 步**超限先 request-scoped 注入「立即收尾」提醒（不落会话日志、不计数失败），给合规模型优雅收尾的台阶；再超 **6 步宽限**仍持续调用工具 → 拒绝执行该步（pre-step 抛错 = turn error 收尾），并在插件侧计入封存预算（handleMemoryTurnFailure，3 次止损封存）。宿主 agent-loop 无步数上限、心跳盲续租 6h 的缺口由此在插件侧封死——#120 形态的最坏损失收敛为 36 步/组。
- **组边界重置**：marker 指令消息落盘时步数预算清零——每组 30 步独立预算，合法大组不误伤（模型收到提醒即收尾，dream 照常推进下一组；被截断的条目留给下次 dream）。
- **普通轮零影响**：计数只挂插件轮判定（isPluginTurn）；用户消息里引用 marker 文本不触发（source.kind='user' 排除）；子代理与 aborted 信号不计数。
- **熔断闩**：硬熔断后本组内后续 pre-step 持续拒绝（防宿主不因抛错收轮时预算重启）；计数/闩随 turn-start、marker 落盘、插件 dispose 重置。
- 未处理（影响面已收敛）：心跳盲续租 6h（#120 建议三）与 recover 不 cancel turn（建议四）暂留——步数闸门落地后，挂死场景（无调用即无费用）与旧 turn 残留被闸门兜住，后续版本再收。

## v0.33.1 (2026-11-18)

### 修复：宿主会话事件流兼容 + 失败响一次（#117）

- 0.2.x 宿主移除了 `session.events` getter；访问链硬化为 `snapshotEvents() → ownEvents() → events`（每步 try/catch，rc.3 拍板 API 优先，turn 计数跨 fork/恢复更准）。
- #117 实测教训：静默失效只有查库才能发现——事件流不可读时每进程一次性 `console.warn` + 工作区 `.dsh-meow/edit-diag.log` 落一行 probe（agent/headerId/cwd/三访问器类型探针），宿主漂移从此可从日志直接定位。

### 修复：dream 长会话委托 413 的止损与还原（#118）

- 识别扩展：context-window 类失败新增 egress fuse 形态（`egress_window_fuse` / "body ITSELF exceeds" / "outbound body measures"，billion-context ACP 实测），与 litellm 的 `CONTEXT_WINDOW_EXCEEDED` 统一归为**持续性环境失败**。
- 语义修正（推翻 #110 的「释放不计数」）：持续性环境失败计入封存预算（3 次止损封存）——#118 实测「释放不计数」= 每个 sweep 无限重试 + 会话卡死在 delegate 模型上；TRANSPORT/网络类维持「释放不计数」（真瞬态）。
- 还原主模型：此类失败立即把会话从 delegate 路由 select 回主模型（新增 `restoreMainModelFor`，经 dream.ts 的 `getLiveAgent` 查 live agent）——不还原则后续普通轮全部 413（「会话原地卡死」根因）。

### 修复：插件禁用→启用后工具重复注册（#116 Bug1）

- 工具/路由/命令注销挂 `ctx.effect`（fiber dispose 必然解卷，super-injector 热重载契约）——`ctx.on('dispose')` 在 rc.3 plugin_manager 的 disable→enable 路径上不保证触发，实测禁用后工具残留注册、再启用撞 "already registered" 整插件 failed。`ctx.on('dispose')` 保留双保险（注销幂等）。
- Bug2（memory_remember 报 TDZ）判定为 Bug1 半死状态的连锁（新旧作用域混杂），无独立复现路径，随 Bug1 修复请报告方复测。
- 附：FAQ 补源码安装两坑（无 git 走 zip、DSH 内置 Node 不在 PATH 时手动 build）。

## v0.33.0 (2026-11-16)

### 新增：隐私倾向 privacy.enabled（大肥鱼三条建议 ①）

- 设置页新增「隐私」分组（默认关）：开启后 `memory_remember` / `memory_update` 的工具描述追加红线句（content/keywords/goal 不得包含密钥、Token、密码等敏感信息**原文**；涉及时省略该部分、其余照常记录），文案外置三语言包（tools.md `privacy.line`）。
- prompt 级约束而非写入闸门：模型可能不听、认不出的凭据形态照样漏——设置页 hint 明示这一取舍；想主动记 key 的用户保持默认关闭即可。`keyedValue` 缺键回退空串（实例 prompts 覆盖层可能是老版本），绝不因文案缺失炸掉工具注册。

### 新增：首轮画像条数上限 profileMax（大肥鱼三条建议 ②）

- 首轮快照是唯一无上限注入路径（soul/user 全量直出，反馈方实测 user 层 56 条 1.45 万字）：新增 `profileMax`（默认 0=全量，现状不变）。开启后 soul+user 合并一个池，按 importance 降序 → 同重要性按 updated_at 新→旧截 top N；rules 区不受影响（保持「全局 + importance≥2」双门槛）。
- 被截条目不记 injected（保持"未见过"，memory_search 显式传 level 仍可检索）；首轮与压缩重注入共用 buildInjectionBody，自动同策略。设置页「注入」分组加字段，i18n ×3、配置文档 ×2 同步。

### 新增：editHistory_infoFrom 编辑史/出处审计列（大肥鱼三条建议 ③）

- 七层表各加一列 TEXT：每次落库写入（remember 新建/合并、update 字段/归档/完结）追加一条事件，分号分隔。格式 `场景-动作-会话短id-turn(n)`（随手记，出处=该轮）或 `场景-动作-会话短id-turnRange(a,b)`（反思/整理轮，素材=a..b-1 轮，b=处理轮本身，含头不含尾；a=上次同类标记所在轮+1，无标记=1）。场景 jot/reflect/dream 由当前轮内的插件标记消息判定；动作 remember/update/archive/stale 直接映射两个写工具的结果。
- 每个事件自带会话短 id（跨会话编辑同一条记忆不指错日志）；cap 10 保出生事件；拿不到坐标（无会话/事件流不可读）不追加、绝不影响写入；老数据 null，`upgrade()` 自动补列（老库补列 / 全新库建表自带 / 备份恢复后重开，三路径实测）。memory_read 返回该字段并在 render 展示；项目全景「库内结构」尾注附格式说明（供模型翻库时解读）。
- 只做审计展示，不参与任何运行时判定；`source_session` 现语义不动（dream 圈范围、重注入、命中排除仍依赖它）。

### 修复：宿主会话事件流兼容（桌面版 rc.2 实测教训）

- 桌面版宿主的 agent.session 暴露 `ownEvents()` 方法而非 `events` 数组：editHistory 首版直连 `.events` 拿到空，两次不同轮次的写入都记成 turn(1)。补 `sessionEventsOf` 同款兼容读取（ownEvents() 优先、events 回落）；事件流不可读时不追加事件（宁可没数据不可错数），写入不受影响。

## v0.31.1 (2026-10-22)

### 修复：0.2.x 上旧格式轮次的折叠/注入横条全缺（#53/#58/#72）

- 根因（隔离实例活体取证 + 源码定位）：dsh 0.2.x 的 chat-visibility 把「无工具变更的普通 context」排除出可见 order（`locations.getTurn` 同源重建、同样缺失）——0.1.x 时代写入的 meow 注入/反思 prompt（纯文本 context）整类从折叠/注入计算中消失。0.2.x 宿主新写的轮次是 turn-trigger 形态，#47 的兼容已覆盖、不受影响。
- 修复：折叠/注入计算改走「order + 未进 order 节点（按 anchorSeq/seq 稳定排序）」的键序；`getTurn` 键集失配时回退键序扫描（0.1.x 行为不变）；`FoldGroup`/`InjectionGroup` 带上 turn 供 DOM 回退落点；横条落点回退链 = 锚点自身行 → 组内首个有 DOM 的行 → 该 turn 第一行；注入回退行（用户消息/turn 行）**绝不隐藏**——修正 #72 描述与实现的矛盾处（其原实现会把用户消息整行藏掉）。
- 验证：隔离实例（dsh 0.2.1-rc.2 web + 真实会话副本）端到端实测——修复前 0 锚点，修复后同一会话 22 条反思横条 + 22 条注入横条，落点在 turn 首行上方、用户消息不被隐藏；新格式会话（turn-trigger）不回归。控制变量排除宿主/插件构建差异，判定「症状与会话日志格式相关，与报告人环境无关」。

### 修复：检索 / 项目视图 / 命中注入三处口径（#68 #61 #67）

- `memory_search` 的 `status: "all"` 名副其实：archived 也可见（此前 listSearchable 在 db 层只出 active+todo-stale，"all=不过滤"名不符实）。
- `memory_project` 项目视图改按名单语义匹配：`project` 写多项目名（`dsh,femo`）的条目在任一名单项目的视图都可见（此前 SQL 精确等值两边都漏）；全局/未标记仍不进具体项目视图。
- 关键词命中注入先排除已注入、再按 `hitTopK` 截断：top-K 被旧命中占满时本轮补位下一名，不再颗粒无收。

### 修复：写路径短 id 歧义拒绝（#62）

- `memory_update` 传 8 位短 id 命中多条时（同毫秒 id 同前缀），报错并列出候选，不再 findById 取首条静默改错条目（旧路径拿首条全 id 去 update，恰好绕过 db.update 的 LIKE 歧义守卫）。只读工具（memory_read / memory_find_similar）维持首条语义不变。

### 修复：会话 id 含 Windows 非法文件名字符（#56）

- sessions/*.json 文件名对会话 id 做百分号编码（`lark-link:dm:…:0` 的冒号等）：确定性编码、跨重启同 id 同文件、安全字符原样（既有会话文件不失效），读写不再 ENOENT。

### 修复：memory_home 切换跨重启持久（#70）

- 切换成功时在稳定位置 `$DSH_HOME/storages/meow-memory-home.json` 落指针，启动时读回（显式 `homeDir` 配置与 `MEOW_MEMORY_HOME` env 仍优先）。指针缺失/损坏/目标已删一律静默回平台默认，绝不影响启动。

### 修复：dream 定时器不再拖住宿主进程（#60）

- dream 心跳（setInterval）与后台调度自调度链（setTimeout）补 unref：桌面端 graceful teardown 不再因插件定时器失败。

### 修复：热重载 i18n 重复注册黄字（#54 附带）

- cordis 热重载起新模块实例后重放注册，「already registered」按幂等成功处理，不再每轮刷 4 条告警；「被别的包占用」仍照常告警。

### 加固：#59 冷启动恢复的返回形状守卫

- `sessionController.resolveAgent` 返回不认识的形状时：记一次日志、本周期跳过、下个 sweep 重试——不再落进 unusable-agent 分支被永久跳过（误标会把窗口的 auto-dream 静默禁用到进程重启且现场无从排查）。控制器路径补 `via sessionController` 日志，现场确认恢复路径用（#49/#48 验证看这条）。顺带：`resolveAgent` 返回 null 不再 TypeError。

### 安全：webServer 直注册路由接入鉴权闸（#57）

- `/meow-memory/dreamed-sessions`、`/dream-events`、`/skip-dreams` 三条路由此前经 `webServer.register` 裸注册、不经过 dsh-client-connection 的鉴权层——跨站可读会话元数据、可写参与门控（同机接了栅栏的插件为 401/403，本插件 200）。
- 现在与官方 /api 同闸：dsh ≥0.1.5 走 `connection.requestRejection`；≤0.1.2 逐语义复刻旧版 Host fence（loopback/trustedHosts/sec-fetch-site/Origin 同源）；connection 服务整个缺失时保守 503（鉴权不可用宁可不可用）。实现与 dsh-meow-smooth 的 auth-gate 同源（其真机验证过的版本）。

### 修复：dream 轮次计划漂移（#69）

- `group_idx` 是纯位置下标，而 advance 每轮重算 `collectDreamRounds()`——整理中新建记忆会改变 rounds 长度/顺序，索引漂移 = 重复 topic、跳过 atomic，且日志看起来正常（groups 数对得上）。
- 现在 start 时把轮次计划快照进 `dream_meta`（`dreamplan:<sid>`），advance 按快照推进：每条目标条目恰好被访问一次；整理中新建的记忆留给下一次 dream。快照随 finish/release 清理；升级瞬间旧 dream 在途 / meta 丢失时回退重算（行为同旧版）。

### 新增：memory_search 可解释检索（#51）

- 新增 `explain` 参数（默认关）：开=true 时每条命中附带分项得分 `explain`——bm25 关键词原始分、importance、recencyWeight（艾宾浩斯权重，importance≥3 或分数贴近榜首时恒 1）、status（状态过滤是检索前二值过滤，不进打分，在此补齐）。只加字段不改排序，平时返回不变胖。

### 文档

- troubleshooting / 常见问题补 `@deepseek-ai/schemastery` peer 依赖说明（#59 跟进）与目录切换持久化说明；memory_home 工具描述（三语）补持久化语义。

### 测试

- host 539→579（#68 / #67 / #62 / #56 / #61 / #70 / 形状守卫 / #57 鉴权闸 12 条 / #69 计划快照 / #51 explain 各一批）；client-i18n 66→69（热重载幂等）。顺带修掉测试里 DSH_HOME 还原未守卫 undefined 的暗坑（undefined 被存成字符串 "undefined"，此前无人读所以无感，#70 指针把它放大成了 CWD 下的杂散目录）。全量 exit=0。

## v0.31.0 (2026-10-07)

### 新增：窗口级「记忆参与」门控（#38）+ 工作区停用名单（#28）

- 会话"…"菜单新增**记忆参与**面板（点击菜单项弹出，菜单长度不变）：两个开关，状态列直陈「打开/关闭」——
  - **自动注入**（首轮快照、每轮关键词命中、压缩后重注入）：关闭后窗口不被共享记忆影响；
  - **自动整理**（反思、梦境）：关闭后不自动整理（手动 /dream 不受限，手动=明确意愿）。
- 两开关的 4 种组合全部命名、菜单项恒带状态后缀：**功能全开 / 不自动注入 / 不自动整理 / 只用工具**（不再出现「自定义」）。记忆工具默认开着不关——想限制 AI 调用口头告知即可。
- 行图标一条规则：**划线月 ⟺ 该窗口关了自动整理**，其余一律正常月亮（已整理=淡黄月、进行中=呼吸灯不变）。
- 工作区停用名单 `disabledWorkspaces`（设置页可配，路径归一精确匹配，即改即生效）：命中工作区读/整理/写全拒（含手动 /dream），一次性任务的工作区不再污染记忆库。

### 新增：记忆库防误删兜底（#37 增量）

- **首建提示**：工作区记忆库刚创建（仍为空）时，随首轮注入一条独立通知——库位置、误删不 recover、.gitignore 建议、memory_home 迁出与 backup 兜底指引（每会话至多一次，三语）。
- **可选自动备份**：`backup.enabled`（默认关，改动需重载）——每次 dream 收尾把 memory.db 以 `VACUUM INTO` 快照轮转到 memory.db.bak（一致性备份，mtime 判增量幂等，WAL 感知，失败静默不碍主流程）。

### 测试

- host 500→520（门控三档与工具门、工作区匹配、备份全链路）；client-dream-skip 重写 25→31（状态命名/标签/面板注入）；client-i18n 61→67（part.* 三语键位）。全量 exit=0。

## v0.30.0 (2026-10-07)

### 修复：设置页配置不生效（#26）——热字段即改即生效，无需重启

- 两层根因（报告人 @7Crimson7 实机定位）：① 250ms 有界等待在重 profile 上必输（settings 命名空间实测晚 5.5s 就绪），`settingsGet` 恒 undefined，`resolved` 全按出厂默认跑满进程生命周期；② `resolved` 在 apply 期一次定型，onChange 只热切 homeDir，`meta.volatile` 在 cordis 中无实现（死标记），「重载后生效」对绝大多数字段不成立。
- **活配置**：`resolved` 热字段（hitTopK/titleMax/reflect/reflectTurns/autoMigrate/promptLang + dream 全系 7 键）getter 化，背后接按引用相等做变更检测的缓存读取器（0.1.3+ 提交前返回同一 frozen 对象，引用没变即未变；0.1.7 describe 壳引用恒新，250ms 节流兜底）——不重排 40+ 消费点，现有 `resolved.X` 读取自动变活。
- **scheduleDream 自调度**：setInterval → 自调度 setTimeout（cfg 双模式：对象兼容旧调用 / getter 活读）——checkMinutes 变活值；enabled=false 的 tick 在任何 DB 操作（含 60s 检查门 SQLite 往返）前短路；启停转换打日志（去「静默跳过 vs 没跑」观测盲点）。
- **rulesReviewDays 双模式**（数字兼容 / getter 活读），dreamTool/dreamCommandDefinition 每次触发现读。
- **promptLang 热刷新**：onChange / 0.1.7 write 壳重调 setPromptLang（运行时 T() 文案热切；工具描述与手册段为注册期文案，保持启动语言）。
- 注册期字段保持冻结（projectDir/homeDir/enabled/delegate.modelSpec，与报告人同口径：热改需 dispose+重入）；竞速输掉升级为 warn 日志，热字段会在命名空间就绪后自动纠正。

### 修复：dream 自动轮静默失败丢记忆（#36）

- 根因（宿主逐版本实证 0.1.5-rc.1 起一致，与版本无关）：`agents.resume()` 不传 agentOptions 时宿主按 `{}` 处理——复活 agent 无 provider/model，人设 `{{model}}` 严格插值抛错 + `prepareRequest` 空 route 二次抛，重启后非 live 窗口的自动 dream **必然**产生凭空失败轮。
- **resume 组装路由**：优先恢复会话日志最近一次 `request/header` 的原路由（多帧 zstd 逐帧解压复用 migrate-v0 解压器；同模型才命中 prompt cache 前缀），回退 `agentDefaultModel.currentSelection()`（与宿主新建会话同源），均无才裸 resume。
- **失败即时处理**：`session/event` 的 turn/end error（实证宿主 turn-stopping 只在 step 成功后发射，首个 step 前的失败对它是死代码）→ 有租约则失败计数 +1 后释放重试；「裸轮」error（全程零 user/message，任务被 claim 后未及落盘就崩溃的形状）+ 活跃租约同样处理。
- **零进展不盖章**：group_idx=0 的中断补收尾改为记数释放（下个 sweep 自动重试，dedup 合并兜底幂等）；连续 3 次才封存止损（warn 留痕，不再无声）。计数落 dream_meta，T 变化重计，finishDream 清零。
- 广播修正：失败释放 ≠ 整理完成——去月亮（active）而非 dreamed。

### 修复：冷启动设置页 UI 卡英文（#32，#33 同症状）

- 回退路径区分两种「没服务」：ctx.get 存在但 locale 服务未注册（纯时序）→ 有界轮询重入 installI18n（幂等，1s × 30 封顶自清，不挂 dispose），就绪即注册 + notify（DOM 重放层随动，文案无需重启即纠正）；ctx 连 get 都没有（老宿主/受限动态包）→ 永久回退不重试（v0.28.0「locale 不进 inject」红线保留）。

### 修复：0.1.7+ 装配每轮抛误导性 error（#34）

- `installSettingsSectionCompat` 在 register 缺席时不再 throw（throw 落在 inject 回调里、外层 catch 接不住）：0.1.7+ 形态（原型带 describe）静默跳过注册（设置页由 schema describe 自动表单接管，值读写走 v0.29.0 兼容腿）；其余未知宿主 warn 留痕。纯降级改动，0.1.2–0.1.6 行为不变。#35（0.2.0-rc.2 冷启动不弹窗）疑似同根，升级后待复测。

### 加固：update 短 id 前缀歧义拒绝（#23 复盘顺带）

- 短 id（模型截断输出）的前缀匹配保留，但 update 前先解析：唯一命中升级为全 id 精确更新；多行命中拒绝并 warn（不再静默改掉一批无关注记）；零命中与旧行为一致返回 false。全 id 路径逐字节不变。

### 其他

- pt-br 语言包补齐 `memory_home` 缺失键位（#39，感谢 @coutogilson）。

### 测试

- host 467→500（#36 失败处理与计数 13 项、活配置/tick 15 项、短 id 歧义 5 项）；client-i18n 61→67（locale 晚到重试 6 项）。全量 500+11+67+66+24+25 绿。

## v0.29.0 (2026-09-25)

### 新增：全局数据目录可配置（homeDir）——三预设 + 自动迁移 + 热切换

- 设置页新增「目录与迁移」分组：**全局数据目录**支持三个预设（`default`=平台用户主目录 `~/.dsh-meow`、`dsh-storage`=`<DSH_HOME>/storages/meow-memory`、`plugin-root`=插件根 `storage/`）与自定义绝对路径，预设旁显示服务端解析的实际落点；radio 下方为逐项目的**记忆目录**（projectDir）与**自动迁移旧库**开关。设置页布局同步调整：总开关置顶，目录三件垫底。
- **迁移语义（安全红线）**：目标与当前相同则不动；目标非空视为已迁移，直接启用绝不覆盖；目标为空先试同盘 `rename`（瞬移），跨盘/占用降级递归复制——**旧目录任何情况下都不自动删除**，搬完落 `home-dir.json` 标记。
- **热切换**：保存后后台异步搬移、搬完即切（模块级状态口，全部消费点动态化），dsh 不重启、插件不重载、在跑会话无感知。
- 全局日志清扫同步落地：白名单四日志超 48h 删除、`perf.log` 超 5MB 轮转保一代。

### 新增：`memory_home` AI 工具——说一句话即可查看/切换目录

- 主模型工具（无参=查询当前目录与三个预设的实际位置；`target`=预设标记或绝对路径→解析+迁移+热切换），结果以人话回报（含「旧目录保留可手动删」「多实例请同步修改」提醒）。非法 `target`（空/相对路径/盘根/主目录本身）会被识别并拒绝，不会误切到回落默认。零代码零重启，完全绕开设置写入链。

### 修复：dsh 0.1.7 设置写入与显示（值冻结 / 拒写 / radio 不跟手）

- **准入**：Config 全字段带 `meta.volatile` shim 进入 0.1.7 设置命名空间（宿主解析走插件自带 schemastery，值保持裸形状，消费端零改动；0.1.6 无感）。
- **拒写**：bundle 自带 insert 行不再携带 config 初值（0.1.7 写盘前要求「全量合并 ≡ 写入值」，insert 初值会导致永久 `settings/rejected`）；0.1.6 装载依赖的 insert 行保留。
- **值冻结**：0.1.7 的 `write` 只落盘不重载条目，`describe.value` 停在启动值（官方命名空间靠 volatile 活引用现读现解所以无感，本插件 shim 后值为裸快照）。宿主侧 `describe`/`write` 原型壳：meow 行 value 现场重算（base⊕user）+ base 注入 `homeDirPresets`；write 成功后补跑 homeDir 热切换（0.1.7 无 scope.watch 的等价通知）。radio 只认已保存镜像值、输入类控件保存后保留草稿——两边都不再闪回。
- 客户端 `remote.settings` 进 inject 清单（写入失败探针直调宿主拿拒因，rejectGuard 复合键要求）。

### 改进：dream 菜单行对齐官方样式

- 「记忆整理」行补中文主名 + `dream` 别名 span（样式抄官方行），月亮图标与短描述不变。

### 测试

- host 461→467（home-dir 18 项、0.1.7 原型壳 6 项）；`tests/settings-page.mjs` 55→66（homeDir 控件、双版本挂载补强）；新增 `tests/config-volatile.mjs`（准入 shim + 裸值契约）。全量 467+11+61+66+24+25 绿。

## v0.28.2 (2026-09-23)

### 修复：dsh 0.1.7 的 v4 会话不再接受通用 source kind `plugin`（新会话整轮失败）

- **问题**：session format v4 要求每条消息声明自己的生产者 kind，退役的通用 kind `plugin` 在写入侧（JSONL 落盘用的 `encodeCurrentEvent`）与读取侧（行准入）都被拒绝，报 `format v4 message requires a producer-owned source kind`。本插件的快照（snapshot）/ 通知（notice）/ 反思轮 / dream 轮消息此前都用 `{ kind: 'plugin', plugin: 'meow-memory' }`，于是在 0.1.7 上**新会话一注入就整轮失败**（界面表现为「本轮运行失败」）。停用整个插件可以规避，但记忆功能随之全部失效。
- **为什么扫日志查不出来**：被拒的行在 encode 阶段就抛错，**根本写不进会话日志**——「扫当前 v4 日志、0 处失败」这种验收方式对本题无效（本地曾据此误判为已恢复）。
- **修法**：改用 DSH 约定的第三方形态 `plugin:meow-memory`（= 官方 v3→v4 迁移器对历史会话的改写结果：`producerKind()` 对非官方插件产出 `plugin:<包名>` 并丢弃 `plugin` 字段），并在 `dsh-llm` 的 `MessageSourceMap` 上做声明合并登记自己的 kind（与 `time-context` / `agent-instructions` 等官方生产者同款）。
- **识别端同步**：客户端折叠、delegate 打点、host 端反思计数与 `wasDreamTurn` 统一改用 `isMeowSource` 判定，**同时接受当前形态与退役形态**——退役形态用于尚未迁移的历史日志；而迁移后的历史会话本身就是当前形态，原判定 `kind === 'plugin' && plugin === 'meow-memory'` 在迁移丢弃 `plugin` 字段后必然失配，本次一并修好。
- **测试**：5 处产物形态断言随实现更新；`tests/client-fold.mjs` 新增「两种形态同判、别的插件与无关 kind 不误判」用例。

### 恢复：设置页「喵记忆」在 0.1.7 重新可见（configForms 腿，双版本兼容）

- **背景**：0.1.7 移除了客户端 `settingsScope` 服务（旧设置页的读写通道），v0.27.1 的守卫因此在 0.1.7 上直接跳过注册——设置页消失，改配置只能手编 settings.yaml。**挂页的路本身没被堵死**：0.1.7 的 `settings.section` slot 原样健在（官方「通用」「账号」「Agent 预设」页同款注册形状），被删的只是读写服务。
- **修法**：挂载改双版本两条腿——0.1.6 走 `settingsScope.bind({namespace})`（原链路一字不动）；0.1.7 走设置域基础服务 `configForms.get(entryId)`，其共享表单的 `getSnapshot/subscribe/set/unset` 与组件消费的 scope 形状同构（status/value/base/user/writable/mode、单层键、被拒写入静默 recover），**组件本体零改动**。Host 侧 `describe()` 自动把所有带 schema 的活跃插件列为命名空间（`ns`=entry id），本插件 Config 照常声明，数据源两版同源。
- **时序**：`configForms` 不进 inject 清单（0.1.6 没有该服务，写进清单会整插件 pending），客户端组合顺序也不保证提供方先起——短轮询（400ms，约 30s 上限）等它就绪再挂页；等不到只留一行日志，不影响插件其余功能。
- **注意**：共享表单由 configForms 提供方持有并随其卸载，插件侧不 dispose（dispose 后 forms 表仍缓存该实例，热重载会拿到死表单）。
- **测试**：`tests/settings-page.mjs` 新增第 4 节「双版本挂载」——0.1.6 软取腿、0.1.7 表单当 scope、双缺安全降级（轮询自行放弃）、configForms 迟到轮询等到即挂页、dispose 清理，42→55 项。

## v0.28.1 (2026-09-23)

### 修复：已删除的工作区目录不再被启动流程复活（#27）

- **问题**：apply 恢复窗口索引时会把 `window-index.json` 里记录的**每一个**工作区交给 `getDb()` 打开，`MemoryDb` 构造函数的 `mkdirSync(recursive)` 连带把用户已删除的工作区根目录补建回来，并生成一份全新空 `memory.db`。`loadWindowIndex` 缺 `existsSync` 守卫——同项目 `collectDreamStates` / skip-dreams 路由两处都有同款守卫，属漏判。
- **修法**：`loadWindowIndex` 对每个 workspace 加双守卫（工作区目录存在 + 库文件存在）才打开库；`window-index.json` 里的 sid→workspace 映射恢复不受影响，只是不再为已消失的工作区新建任何东西。另将 `loadWindowIndex` 导出并参数化 `indexFile`（供测试）。
- **测试**：新增 3 条断言（存活工作区恢复不受影响 / 已删除目录不复活 / 存活目录不误删）。

### 诊断：启动日志输出配置解析路径（issue #26 取证）

- 新增一行启动日志 `config resolved (sourceReady=…, enabled=…, dream.enabled=…, promptLang=…, projectDir=…)`：用于定位「设置页配置不生效」类报告——`sourceReady=false` 即 settings 服务晚于有界等待（250ms）就绪的冷启动竞态（大 profile 上插件树加载慢时可能出现）。已在 issue #26 请报告人提供该行与确切 DSH 版本，根因确认后再定修复策略（盲改等待上限属症状补丁）。


## v0.28.0 (2026-09-23)

### 内置巴西葡语 prompt 语言包（src/prompts/pt-br/）

- **新增 `src/prompts/pt-br/`**：9 个槽位（system-guide / reflect / dream-header / dream-atomic / dream-topic / dream-project-summary / welcome-guide / labels / tools）的巴西葡语翻译，`promptLang: 'pt-br'` 直接可用。贡献者母语为巴西葡语（不代签欧洲葡语，所以目录名用 `pt-br` 而非 `pt`）。
- **`npm run check-lang -- pt-br` 绿**：与 `zh` 真源的键集（labels 47 键 / tools 43 键）、占位符集合、槽位清单逐项对齐；`project.global` 取 `global`（与 en 包一致——代码按该值匹配"全局适用"）。
- **文档**：`src/prompts/README.md` 的目录结构补上 `en/` 与 `pt-br/`，并写明 `promptLang` **逐字匹配目录名**（`pt` 不会解析成 `pt-br`），名字不存在时静默落回 `zh` 包——这正是本地实例包踩过的坑。`README.md` / `README.en.md` / `README.pt-br.md` 的 `promptLang` 段同步补上 `pt-br` 与逐字匹配说明。

### 界面文案层：UI/UX 跟随 DSH 语言设置（zh / en / pt-br）

- **问题**：界面文案（折叠横条、打点气泡、会话菜单项、设置页全部字段）硬编码中文，非中文用户看到的是中英混杂的界面——`promptLang` 只管模型文案，管不到 UI。
- **分层**：界面文案与模型文案分家。新增 `src/i18n/`（UI 层，跟随 DSH 语言设置）与既有 `src/prompts/<lang>/`（模型层，跟随 `promptLang`）互不影响：界面可以跟随外壳切成英文/葡语，注入给模型的 prompt 仍按 `promptLang` 走。
- **跟随 DSH**：`installI18n(ctx)` 经 `ctx.get('locale')` 探测 DSH 0.1.5+ 的 locale 服务（**不写进 `inject`**——写进去会让插件在无 locale 的老宿主/受限动态包上整体挂起），注册 `addLanguage({ id: 'pt-br', label: 'Português (Brasil)', fallback: 'en' })` 与三语字典；查表走服务自己的 fallback 链（pt-br 缺键自动落 en，绝不出现空串）。设置页标签按官方契约在语言切换时重新注册；纯 DOM 节点（横条/气泡/菜单项）经 `registerUiReplayer` 重放注册表刷新；设置页经 `onUiLocaleChange` 重渲染。
- **降级**：无 locale 服务（老宿主 / 动态包）→ `navigator.languages` 判定 + 内置静态查表（zh → en），最终落 `zh`——浏览器为中文的中文用户界面不变，浏览器要英文的用户现在拿到英文（这正是本次改动的目的）。语言/字典注册任何一步失败只告警，UI 退化不改插件行为。
- **新增语言**：加一个字典文件 + `SUPPORTED_UI_LOCALES` 一行即可（`Record<UiKey, string>` 类型与测试卡住缺键/多余键），不改 UI 代码。文档见 `src/i18n/README.md`。
- 文案键集 `zh` 侧逐字保留外置前的中文，中文用户视角是纯重构。
- **设置页提示 ≠ 模型语言包**（review 修正）：`promptLang` 只选 `src/prompts/` 的模型文案包（当前内置 `zh` / `en`），界面语言由 DSH 的语言设置决定。提示里不再宣称内置 `pt-br` 语言包（`pt-br` 只是 UI 语言 id），并明说界面语言与它无关——避免用户照提示设 `promptLang: pt-br` 后静默落回中文包。测试补了对应回归断言。
- **与 issue #20 合并**：dream 运行中横条的「插话会拼进本轮」提示（上游 0405e1a）在 i18n 层里落成新键 `fold.hint.running`（zh/en/pt-br 三语），逻辑与文案分离。

### 文档

- 新增 **`README.pt-br.md`**（葡萄牙语巴西版 README，与中文版逐节对应），三个 README 顶部语言切换表互相打通；`README.md` / `README.en.md` 补「界面语言」一节。
- `src/i18n/README.md`：UI 文案层的架构、跟随 DSH locale 的接线、降级路径，以及「加一门语言 = 一个字典文件 + `SUPPORTED_UI_LOCALES` 一行」的贡献指南。

### 测试

- 新增 `tests/client-i18n.mjs`（61 项：三语键集/占位符一致、静态查表、语言订阅、DSH 服务接线含 fallback 链与幂等/降级、各模块三语输出、重放注册表）与 `tests/settings-page.mjs`（42 项：标签随语言重注册、页面渲染文案、峰时解析错误文案本地化）；`client-fold` / `client-dream-skip` / `client-delegate-notice` 补 en / pt-br 断言，issue #20 的提示断言保留并补齐三语。
## v0.27.1 (2026-09-23)

### dsh 0.1.7 兼容：settingsScope 客户端服务已删，移出强制 inject（三处）

- **问题**：0.1.7 删除了客户端 `settingsScope` 服务，本插件客户端模块的 inject 清单带着它 → 整个插件 pending（"waiting for service: settingsScope"），折叠/图标/委托气泡全部不上场。
- **修法**：settingsScope 移出强制 inject 数组；设置页挂载改 `ctx.get('settingsScope')` 软取并加缺省守卫（0.1.7 上设置页不注册，其余功能不受影响）。注意 cordis 对未声明服务的属性访问会抛 rejectGuard，可选链防不住，必须 ctx.get。0.1.6 上服务仍在，行为不变。

### 新增：0.1.7 指令菜单 dream 行换官方脸

- 0.1.7 指令菜单里官方指令都是「图标 + 中文名 + 右对齐一句话描述」，dream 作为宿主目录行只有名字加长描述，无图标。新增 `client-menu-dream.ts`：客户端 DOM 装饰给 dream 行补 FA 空心月牙（样式类抄官方图标行）并把描述换成一句话；只锚定 0.1.7 菜单的 DOM 结构特征（`[data-trigger-menu]` + `dsh-slash-option-command-` 行 id），0.1.6 菜单天然不命中、服务端 description 原样保留。

### 修复：`<style>` 标签自报家门

- 0.1.6 加载器会认领无主 `<style>` 并在其他插件热替换时连坐删除，本插件的样式标签补 `data-plugin="meow-memory"` 自报家门。


## v0.27.0 (2026-09-20)

### 参数通道兜底：keywords 字符串形态不再误判「必填」（#24）

- **问题**：走 XML 参数通道的宿主会把 schema 声明为 `array` 的 `keywords` 送成字符串（`'["代码审计","静态扫描"]'`），旧实现只认 `Array.isArray` → 一律抛「keywords 参数必填」。该类宿主上 `memory_remember` 完全不可用（报告者 50 余次调用只成功 1 次，只能绕过插件直接写 sqlite），且报错把人误导成"压根没传参"。
- **修法**：新增参数归一——`normalizeKeywords`（数组 / JSON 数组文本 / 「a, b」分隔文本 / 数组内嵌 JSON 文本 → `string[]`）、`coerceNumber`、`coerceBoolean`，应用到 `memory_remember`（keywords/importance/corrected）、`memory_update`（keywords/importance）、`memory_search` 与 `memory_find_similar`（k/days/content_max）。报错拆成「压根没传」与「传了但解析不出（附上收到值的形态）」。

### 反思同一 turn 内不再重复排队（#19）

- **问题**：v0.26.0 把反思改走 `followup` 独立成轮后，它排进 next-turn、不在本 turn 的事件流里，而 `turn-stopping` 在一次收尾窗口内会触发多次 → `scanTurn().sawReflect` 恒为 false → 每次都再排一条，排 N 条被后面 N 个 turn 依次消费（真机实测同一反思连发 4 次，每次都要模型回一句「无需记忆」）。
- **修法**：按宿主事件载荷自带的 `turn`（`agent/turn-stopping: { agent, turn, signal }`）做 per-session per-turn 判重：同一 turn 只排一条；换 turn 键值不同自动放行（**不是永久闩**）；`sawReflect` 命中即清账；载荷无 `turn` 的宿主退回旧行为。

### 设置 user 层恒不生效（#21）

- **问题**：`ctx.inject(deps, cb)` 的回调**永远不会同步执行**——它等价于 `ctx.plugin({ inject, apply })`，插件体跑在异步启动的子 fiber 里（依赖是否已就绪都一样）。而 `applyInner` 在注册的下一行就做配置快照 → `settingsGet` 恒为 `undefined`，`settings.yaml` / 设置页的 user 层（不止 `dream.*`，是**所有**字段）从来没进过 resolve；`onChange` 又只打日志，所以连"重启后生效"也不成立——设置页对「影响行为」的字段等于纯展示。
- **修法**：注册 settings 后等「设置源就绪」再 resolve——`setSource` 回填 getter 时唤醒一个就绪 Promise，resolve 前 `await Promise.race([就绪, 250ms 上限])`，且只在 `ctx.inject` 已受理时才等（服务缺失/注册失败的老宿主最多等满上限就继续走 patch 层，不会挂起）。真机上回调一个微任务内就跑完，无实际延迟。
- **注意**：user 层以前是"死配置"，升级后**此前写下却未生效的 user 层配置会一次性生效**（例如 `dream.enabled: false` 会真的关掉 dream）。建议升级前先核对一遍 `settings.yaml` 的 `meow-memory` 段。

### 英文报错文案乱码修复

- `src/prompts/en/labels.md` 里 9 处破折号被 GBK 误转烘进文件（`鈥?`），**≤ v0.26.0 的发布包都带着**，英文用户看到的报错是 `content is required 鈥?add ...`；已换回 `—` 并补回缺失的空格。

### 其他

- **全局口径统一**：`project` 为 `null` / 空串 / 「全局」/ `global` 一律算「全局适用」——修掉「按文档写『全局』的准则反而永不注入」（首轮 rules 注入与关键词命中链路都改用它）。判定锚定显式字面值，不绑当前语言包的缺省写法。
- **项目改名 `femwa` → `femo`**：`migrate` 的项目匹配词仍认 `femwa` / `femGen` 老写法，输出统一为 `femo`。
- 仓库内新增 `verify-client.mjs`（开发用：校验 `lib/client.js` 只有一处 `ModuleLoader.load`、能正常 materialize、重复执行仍被 duplicate 检测拦下）。

### 测试

- 主套件 **423**（新增 #24 的 8 条、#19 的 3 条、#21 的 3 条回归断言，均验证过**在修复前会失败**：#24 旧代码直接抛 issue 原文那句错、#19 旧代码同 turn 排了 3 条、#21 旧代码 user 层 `enabled: false` 被无视照常注册 7 个工具）。`test.mjs` 新增 `makeSettingsCtx`，补齐「异步 inject + settings」的真形状（旧 mock 没有 inject/settings，异常被 try/catch 吞掉，这正是 #21 长期没被测到的原因）。

## v0.26.0 (2026-09-10)

### 反思/梦境任务独立成轮（dsh 0.1.5 工作汇报被折叠的根治）

- **问题**：dsh 0.1.5 的 turn-process 折叠以「turn 最终答案」为界。反思/梦境任务经 `agent.steer` 注入时落 inbox "next-step"——agent-loop 的 turn 循环只在 nextStep 为空时收尾，任务变成正常轮的延续 step，AI 真正的工作汇报被降级成中间步骤折叠进过程视图，memory 的行也被宿主过程视图收编、折叠横条无从挂载。
- **修法**：新增 `sendMemoryTurn`——反思任务与 dream 第 0 组改走 `agent.followup`（inbox "next-turn"）：turn 正常收尾（AI 汇报 = 本 turn 最终答案，保持展开），memory 以全新 turn 落盘。**dream 多组不分轮**（用户拍板）：第 1 组起仍走 `steer` 连在 dream 自己的 turn 里，一个 dream 任务一个 turn 一根横条。
- **双版本兼容**：`followup` 0.1.2 起即存在（agent.d.ts 三方法同款），能力探测分流，缺失时回退 `steer`——旧宿主行为逐字节不变（共享轮 + 旧折叠形状）。

### 折叠横条在 dsh 0.1.5 复活（composer.dock props 契约跟随）

- **根因**：0.1.5 的 `conversation.composer.dock` 条目 props 从 `{ session: ConversationSnapshot }`（含 `.chat`）改为 hooks 式 `{ useChat, useProjection, t }`（与第一方 StatsPills 同款）。dock 读不到 `.chat` → 四套横条（反思/梦境/注入折叠/委托气泡）在 0.1.5 全部静默失效。
- **修法**：`MemoryFoldDock` 能力探测取快照——有 `useChat` 走 hook 响应式读取，否则回退 `props.session`（旧宿主路径不变）。
- **同轮同任务合并**：dream 多组连在一个 turn 后，同 turn 同 variant 的多个 prompt 只出一根横条（锚在首个 prompt、计数跨组累计、独立轮含自己的 turn-tail footer）；旧会话共享轮形状的折叠规则原样保留（正常轮操作行绝不误折）。

### 0.1.5 右侧 turn 导航条不再为 memory 轮加刻度

- 反思/梦境独立成轮后会在 0.1.5 右侧导航条各加一道刻度。新增客户端隐藏：导航框按唯一内联变量 `--turn-rail-inset` 定位（语义命名非哈希类名），刻度按钮 aria-label 内插的 turn 号（数字不随语言变）比对 `memoryTurnNumbers(snapshot)` 命中即隐藏；挂在布局效果与 80ms 自愈 observer 上，React 重建刻度后自动补隐。旧宿主无导航条，纯 no-op。

### 会话列表契约修复：`sessionPersistence.list()` 双形状兼容

- dsh 0.1.3+ 把 `list()` 返回从扁平 `SessionHeader[]` 改为 `SessionPersistenceSnapshot[]`（id/cwd 包进 `header`），插件按扁平结构直读 → 右侧月牙图标全空、skip-dreams 兜底解析 404。新增 `headerOf` 形状探测统一取值，两版各取各的字段；测试假数据补双形状，旧契约不再被测试固化。

### 稳定性：SQLite 写锁与热路径兜底

- `busy_timeout = 5000`（node:sqlite 默认 0ms 直接抛 "database is locked"，多实例共享库场景必踩）；pre-step / turn-stopping 包装 fail-open：宿主 step 自身错误原样上抛，仅插件注入/检索失败时放行原始消息。dream 租约新增轮内心跳（60s touch，收尾/释放自愈停表，6h 封顶），单组 >30min 不再被判死收尾吞掉剩余轮。
- systemPrompt 注册接住 disposer + 20×1s 就绪重试（与 commands/webServer 同模式，热重载不再同名冲突）。
- 检查门工作区按字典序取首个（多实例 insertion 序不同导致门失效）；`--dsw-text-secondary`（两版宿主均不存在）换 `--dsw-alias-label-secondary`；`ensureCss` 内容一致即复用（流式期间 ~12 次/秒的重建消除）；`titleMax` 按设置页承诺落地为导引项目名截断；命中日志改记 `textLen` 不再落用户正文明文；删除语法坏损的 `Delete_client-dream-skip.ts`（该文件自 v0.19.0 起让 tsc 跳过程序级语义检查，掩盖约 30 个存量类型错误）。

### 测试

- 主套件 405 + client-fold 24 + delegate-notice 22，全部通过（新增：list 双形状、touchDreamLease、followup/steer 投递契约、同轮合并、memoryTurnNumbers）；`npm test` 前置构建（新克隆直接可测）。

## v0.25.1 (2026-09-10)

### 兼容性修复：settings 注册双版本分流（0.1.2 及以下旧版 / 0.1.3+ 新版）

- **问题**：v0.25.0 的设置区注册硬调 `settings.installSection`（dsh-settings 0.1.5 起的方法）。但 dsh 0.1.2 及以下的旧宿主把注册入口做成自由函数 `installSettingsSection`，`SettingsProvider` 上并没有 `installSection` 方法——旧宿主上调用即 TypeError，设置区静默失效（`ctx.inject` 回调内的异常调用点的 try/catch 不一定兜得住）。
- **修法**：新增 `installSettingsSectionCompat`，按「settings 服务是否暴露 `installSection` 方法」分流（它正好是两版的能力分界）：0.1.3+ 走 `settings.installSection(owner, ns, schema, entry, hooks)`；0.1.2 及以下回退 `settings.register(ns, schema, { base, validate })`，复刻旧自由函数的 register + effect + watch 行为（含 cordis fiber 收尾态 DISPOSED/UNLOADING 时跳过回填）。
- **关键约束**：不能静态 `import { installSettingsSection }`——0.1.5 起该导出已移除，ESM 缺导出会在模块加载期直接报错，比原问题更糟。故旧分支复用两版都有的底层 `register`。

### 测试

- 主套件 397 passed / 0 failed；client-fold、client-delegate-notice 全通过；构建产物确认含两条分支。
- 真机：旧宿主（dsh 0.1.1-rc.2，端口 3080）与新宿主（dsh 0.1.5-rc.1，端口 3081）设置页均可见 meow-memory 配置区，旧宿主注册不再抛错。

## v0.25.0 (2026-09-10)

### 兼容 dsh 0.1.5：历史会话迁移器内置（Closes #13）

- **历史会话打不开的根因与修复**：dsh 0.1.3-alpha.2 起的 v0→v1 会话格式迁移器对插件 source 做白名单校验（仅 kind/plugin/form/sections/summary），本插件 ≤0.24.x 写入的 `source.memory` 顶层元数据不在名单内——凡含首轮注入/关键词命中/重注入快照的历史会话在 0.1.3+ 上打开即被整体拒收（issue #13）。本版把元数据改写入 `sections` 保留节 `__meta__`（首个 section，与白名单完全合规），信息零丢失；welcome 类一次性通知的元数据本无消费者，直接移除（PR #14，作者 cuddly-guacamole）。
- **一次性迁移内置**：插件启动时检测标记文件 `.dsh-meow/migrate-v0-state.json`（默认缺失=未迁移）：未迁移则全量扫描 `DSH_HOME/sessions`（含 archived-sessions）逐会话迁移，全部成功才置位 `migrated: true`，此后启动直接跳过；有单文件失败则不置位，下次启动自动重试。迁移全程：逐行手术式改写（不整行重序列化）、字节值与解析结构 canonical 相等才动手、每行改后 re-parse 断言无残留、原文件先镜像到 `DSH_HOME/pre-migrate-backup/`（幂等不覆盖）、tmp+rename 原子替换、零删除 API。fire-and-forget 不阻塞启动。
- **zstd 物理层同构**（喵猫实测踩坑后重写）：dsh 会话档案是多帧 zstd 容器（帧1=header 行、帧2+=事件批次；首帧明文必须恰一行——`assertZstdHeaderFrame`）。迁移器按帧扫描边界逐帧解压、按 dsh `encodeMaterialization` 同构重编码（header 独立成帧 + checksum），通过 841 文件物理体检与官方 v0→v1→v2 语义链抽样验证。注意：`node:zlib` 的 `zstdDecompressSync` 对多帧容器只解第一帧，勿用其做整容器解压。

### 兼容 dsh 0.1.5：设置页 API 跟随上游（PR #16，作者 ICE-CBing）

- dsh-settings 0.1.5 移除了 `installSettingsSection` 自由函数，改用 settings 服务方法 `installSection(owner, ns, schema, entry, hooks)`（参数序与 hooks 契约不变）。设置区注册改为官方注入姿势，服务未装配时降级 patch 层配置不挡插件本体。

### 稳定性：dream 定时器不再可能带崩 dsh 进程

- `scheduleDream` 的 setInterval 回调整体 try/catch（真机实证：dsh 0.1.5 下投影窗批量唤醒使 SQLite 短暂锁死，`claimCheckGate` 同步抛 "database is locked"，未捕获异常直接终止整个 dsh 进程——插件绝不能杀宿主）。单次检查失败只记日志，下个周期自然重试。
- steer 兜底（`safeSteer`）：0.1.5 起 agent inbox 改为 session projection，投影未激活时 `agent.steer` 抛错；dream 调用点吞掉并返回 false（该组未送达降级），旧行为逐字节不变。

### 修复：prompt 文件 markdown 转义泄漏

- prompt 槽位文件（如 `dream-project-summary.md`）按 md 惯例写的 `memory\_project` 会原样进入模型消息（模型看到带反斜杠的工具名）。`readSlotFile` 读取时统一反转义 `\_` → `_`。同步修复了 v0.24.2 起存量的 dream 第三轮文案断言红灯（397 项主套件全绿）。

### 测试

- 主套件 397 + client-fold 24 + delegate-notice 22，全部通过；语言包 en 与 zh 键集对齐校验通过。

## v0.24.2 (2026-09-10)

### 设置页「恢复默认」= 回到插件出厂默认（不再是 patch 装配基线）

- **猫猫实证踩到的坑**：3080 设置页「反思/梦境换模型」点「恢复默认」后填进去的是 `zai-coding-cn/glm-5.3-flash`——那是 `cordis.patch.yml` 里手编的装配基线值。旧实现只做"删掉 user 层字段、显示回落 base"，而 base = 出厂默认 + patch 基线，于是 patch 值被当成"默认"还给用户。猫猫原话：「设置页有恢复默认这个按钮，它的默认就不是空……我希望它默认空」。
- **修复**：出厂默认值抽到 `src/defaults.ts`（`CONFIG_DEFAULTS` + `factoryDefaultOf`，host 与 client 共用同一份数据，避免两处默认值漂移）；「恢复默认」直接写入出厂默认值（深拷贝，数组字段安全），出厂默认缺席的字段（`promptLang`，语义=未设置）才沿用删键回落。「已覆盖」徽章同步改成"当前生效值 ≠ 出厂默认"——patch 基线的非默认值同样显示为已覆盖，与按钮语义对齐。`DEFAULT_RULES_REVIEW_DAYS` 一并迁进 defaults.ts（dream.ts re-export 保持原导入路径）。
- **顺带修复崩溃**：`mergeConfigLayer` 漏判 `user === null`——settings.yaml 写成空段（`meow-memory:` 后无内容）会解析成 `null`，`typeof null === 'object'` 漏过类型判断后 `Object.entries(null)` 抛 TypeError，直接崩掉 applyInner（插件整块不启动）。加 `user === null` 直通 patch 层 + 回归用例。
- 测试：主套件 393 项通过（新增 6 项出厂默认断言）；另有 1 项既存红灯（dream 第三轮 prompt 文案断言 vs 工作区里 in-flight 的 `dream-project-summary.md` 改动）非本次引入。

### 兼容性：实测 dsh 0.1.5-rc.1，向下兼容不变

- 在独立实例（dsh `0.1.5-rc.1`，独立 home + 3082 端口）实测：首轮长期记忆快照注入、`memory_remember`/`memory_project` 等工具注册与真实调用、client 模块下发全部正常，**本版无需为 0.1.5 改动任何代码**。
- 旧版（`0.1.1-rc.2`，3080/3081 现网）行为未变。README 增补「兼容性」章节。

## v0.24.1 (2026-09-06)

### 会话列表 dream 图标改追加式：修复侧边栏「工作区」以下整块空白

- **真机 bug**：AI 回答结束（会话列表整体重渲染：running→done、按更新时间重排）后侧边栏「工作区」以下全部空白，Console 报 `NotFoundError: Failed to execute 'removeChild' on 'Node': The node to be removed is not a child of this node.`，刷新页面才恢复。根因：`applyDreamIcons` 曾用 `slot.replaceChildren()` 把月亮图标放进会话行状态槽位——slot 是 React（SessionNodeItem）渲染并持有子节点引用的元素，dsh 状态点被拔掉后 React 虚拟 DOM 仍持其引用，下一个触及该槽的 commit（running→done 移除状态点、subagent 状态增减、pending interaction 出现等）在 removeChild 时抛 NotFoundError，React 把错误边界内的树整体卸载。
- **修复**：只追加/只移除自有节点——图标 `insertBefore` 到状态点左侧（`margin-right: 4px` 保持间距），dsh 状态点原样保留；移除路径只删 `data-meow-*` 自有图标。README 中英同步改写（顺带修正该段残留的 v0.23.0 前 SSE 长连接描述→共享 60s 轮询 diff）。测试同步：fake slot 不再实现 replaceChildren（回归成整槽改写会直接抛错），7 处断言补「React 状态点存活」校验。

## v0.24.0 (2026-09-06)

### 移除独立执行，反思/梦境永远在主窗口执行

- **`delegate.reflect` / `delegate.dream` 设置项整个移除**（猫猫拍板）：不再允许用户选择"独立执行"，反思轮与梦境轮永远 steer 进主窗口执行；fork 子代理执行链路（`startDelegateSubagent` / dream 组链 / 打点追加 / 子会话归档）从代码中整体拆除。历史 settings.yaml user 层残留的这两个键宽容忽略（不报错、不消费）。
- **换模型功能保留并改走官方扩展点**：`delegate.model`（键名不变，已保存配置继续有效）配置后，反思/梦境轮的 LLM 请求经 dsh `agent/request` waterfall 覆盖 provider/model，轮次结束自动换回主模型——正常对话/工具轮零影响。判定无状态：按当前 turn 是否携带 [meow-memory-reflect]/[meow-memory-dream] 指令标记逐请求实时判定（steer 指令消息在请求前已落 log），用户中止/崩溃/热重载都不留脏覆盖；用户亲手消息引用标记文本不误伤（source.kind='user' 不判 marker）；子代理请求不覆盖。
- 设置页「喵记忆」标签页：「独立执行（fork 子代理）」组替换为「整理任务模型」组，仅保留模型一项；README 中英同步改写。

### 气泡卡 dream 三态判定（v0.23.1 后增量的补记）

- 气泡 dream 三态判定（client-delegate-notice.ts）：dreaming（活跃租约）→「进行中」、dreamed→「已完成」、状态未知按打点年龄兜底——<30min（租约硬上限）显示进行中，≥30min 显示「梦境记忆整理已中断，稍后自动重试」。根因：429 期间 dream 每周期 error 释放重试（语义正确）但 error 不发 dreamed → dreamed-sessions 永无该窗口 → 气泡对账永远对不上、刷新也无用（猫猫实证）。附 setDreamStatesForTest 测试钩子 + client 测试 +6 项。

## v0.23.1 (2026-09-05)

### dream 防重复烧钱加固

- **windowNeedsDream 6h 冷却期**：dream 收尾后即使 last_event_time 被意外事件刷新（打点/压缩重注入/未知 bug），6h 内绝不重复自动 dream——"标记失败→重复 dream"类风险的最后防线。手动触发（/dream、memory_dream）不经此判定；error 重试不受影响（releaseDream 不写 last_dream_time）。代价：用户真实活动后的自动 dream 最多推迟到收尾+6h（保守取舍）。
- **插件自身消息不再刷新窗口活跃度**：dream/reflect 打点（【记忆整理标记】等）与 steer 指令消息（含 [meow-memory-dream]）的 user 帧不再 touchWindow——实证打点会把 last_event_time 顶成 dream 时刻：掩盖真实活跃度，且让子代理窗口被 dream 一次就"永远年轻"不过 24h。用户亲手发的消息（source.kind='user'）绝不判 marker，防引用标记文本误伤。
- **memory_dream 工具入口子代理守卫**：delegate fork 的子代理模型误调 memory_dream 时拒绝执行（与 /dream 命令守卫同语义），不进 windows 表不留痕迹；主窗口正常路径不受影响。底层 startWindowDream 的手动豁免保留。

### dream 失败语义：error 释放租约重试，不再永久吞 dream

- done 回调三分：completed→advanceDream 推进；error→`db.releaseDream` 只清租约、不动 last_dream_time→下一检查周期自动重试（日志 `dream failed ... lease released, retry next check`）；aborted/interrupted→照旧 finalizeDream 封存。steer 路径 endReason='error' 同样 releaseDream。旧版非 completed 一律按 aborted 封存 = LLM 瞬态故障（open.bigmodel.cn 连接抖动 / 429）永久吞 dream——2026-09-04 整夜全灭事故根因。09-05 晚智谱 429 1113「余额不足或无可用资源包」事故中 11 连败全部正确重试、余额恢复后自动续上清积压，实战验证通过。
- resume not-found 6h 进程级退避：双实例共享 windows 表互试对方会话恒 `'session not found'`，按周期重试纯属浪费+日志刷屏；失败后 6h 内静默跳过本实例 resume（进程重启清零，每窗口每 6h 只多试一次）。

### dream 递归修复：子代理会话不是 dream 目标

- **真机实证的 bug**：delegate fork 出的 dream/反思子代理会话（origin='subagent'）也产生事件 → 进 windows 表/windowIndex → 被 dream 扫描器当作待整理窗口 → dream 时再 fork 孙子代理 → 再进表 → 再被 dream……depth 无限套娃（真机链 8fbc5d59(depth=1)→2f47c15b(depth=2)→63dad87b(depth=3)）。09-05 晚智谱 429 期间 11 次自动 dream 全部打在这些子代理窗口上。
- **修复两层**（猫猫拍板：主窗口主 session 负责 dream，dream 执行从主窗口 fork 子代理）：
  - **治本（index.ts）**：`session/event` 里子代理会话（`session.header.origin==='subagent'`，与注入链同口径）不 touchWindow、不进 windowIndex——从源头不进 dream 清单；压缩信号处理不受影响。
  - **防御（dream.ts）**：`dreamSweepOnce`（live agent）与 `resumeAndDream`（恢复链）跳过 `origin==='subagent'` / `delegationDepth>0`；命中记进程级缓存 `autoDreamSkipWindows`，后续周期连 agent 都不取。另实测发现 resume 子代理会话 resolve 但返回**无可用 header 的句柄**（主会话恒返回完整 agent）——该分支同样标缓存跳过，不再每周期空 resume。
- **手动 /dream 与 memory_dream 不受影响**（手动=明确意愿）。已进 windows 表的子代理窗口行留存无害（24h 自然沉降 + index.ts 治本后不再新增）。
- scheduleDream 循环体提取为 `dreamSweepOnce`（导出供测试；峰时抑制与全局检查门仍在定时器壳里，每轮仍最多 start 一个窗口）。
- 新增测试 12 项：判定口径 5（origin / depth / 主会话 / GUI fork / 缺 header）+ sweep 子代理跳过 / 缓存命中 / resume 链跳过 / 不可恢复句柄跳过+缓存 / 主窗口不受影响 / 手动路径豁免。主套件 399 全绿。

## v0.23.0 (2026-08-30)

### 反思/梦境独立执行：fork 子代理委托（delegate.reflect / delegate.dream，默认关闭）

- **设置页「喵记忆」标签页**：DSH 设置页新增与「通用」「模型」平级的顶级分区（settings.section 契约，cachebilling 同款双半身）——全部 config 项图形化可改（基础/注入命中/反思/独立执行/dream/语言六组），字段级保存（settings.yaml user 层）+单项恢复默认+「默认/已覆盖」徽章；dream 峰时窗口用 "HH:MM-HH:MM" 逗号分隔文本编辑（解析校验红框提示）。层级语义：patch config=装配基线，设置页 user 层字段级覆盖（apply 时合并，dream/delegate 子对象浅合并防丢键）。保存后热重载/重启插件生效（config 在 apply 时解析，页面顶栏明示）。RPC 写入走 validateConfigUserLayer 字段级类型校验（编不过拒写）。
- **`delegate.reflect: true`**：反思轮不再拼接进主会话（steer 的 prompt/回应/工具调用全落主 log，折叠 UI 只是视觉隐藏）——改为起一个 **fork 子代理**（dsh `subagent_fork` 同源机制）：子代理播种主会话全部已完成 turn 的 log（user 消息、assistant 回应、工具调用与结果都在），在自己独立的 session 里执行记忆整理，**主会话 log 零写入**。子代理 `origin='subagent'`，本插件注入/反思/dream 链路对它天然跳过不自循环；同会话防重入（上一轮反思未结束不重复触发）；subagents 服务不可用自动回退 steer（功能降级而非消失）。反思触发条件、反思 prompt、记忆落库路径全部不变。
- **`delegate.dream: true`**：dream 各组同理换 fork 子代理执行——每组一个子代理（label `meow-memory dream N/M`），组完成的 done 回调链式推进下一组；DB 租约状态机（原子抢占/CAS 推进/过期补收尾）、峰时抑制、skip 豁免、手动 /dream 与 memory_dream 语义全部不变，只换执行体与驱动源（turn-stopping steer → done 回调）。某组失败（stopReason≠completed）立即按 aborted 收尾封存已写条目，不再推进。
- **`delegate.model`**：子代理模型路由。留空=跟随主会话（请求前缀与主会话请求同源，provider prompt cache 可命中）；`'provider/model'`（dsh route 格式）指定 provider+model，`'model'` 只换 model（provider 继承父）。主会话一个 session 一个 route，拼接方案下无法单轮换模型——fork 子代理是换模型的唯一路径（issue #7 的机制解）。**换模型强制 delegate**：model 一填 reflect/dream 自动强制开启——换模型的请求是独立流命不中主模型缓存链，占主会话上下文纯亏（猫猫拍板）。
- **主会话打点**（猫猫拍板）：delegate 模式下整理过程不进主 log，主模型对「整理发生过」无感——起子代理成功后向主会话 log append 一条极短插件标记消息（【记忆反思标记】/【记忆整理标记】，`session.append('user/message')` 纯 log 写入**不触发 LLM turn**；kind='plugin'+form='notice' → GUI 一行折叠通知、标题提取跳过）——主模型元认知知道此处整理过，后续整理以标记为界取增量。
- **子会话收尾**：子代理会话 `origin='subagent'`，GUI 会话列表天然过滤不显示（dsh-client-ui-workspace 列表谓词实证）；settle 后再写 `workspace.archiveSession(childId)` 持久化归档集合双保险（host 无删除 API，成果在 memory.db，log 文件留存无害）。某组失败（stopReason≠completed）立即按 aborted 收尾封存已写条目，不再推进。
- 实现形态：`src/delegate.ts` 封装 `startDelegateSubagent`（fire-and-forget、inFlight 防重入、done 回调在清账后触发防链式自挡）；dream.ts 以 `DreamLaunchFn` 抽象执行体（steer=默认，delegate 经 `setDreamDelegateEnv` 注入）；插件经 `ctx.get('subagents')` 防御式解析 host registry（spawn/fork 后端在 host composition 装配）；插件 fiber dispose 时 abort in-flight 子代理并清 delegate 环境。
- 测试：主套件 372 全绿（新增 parseModelSpec 3 项 + 设置页数据层 7 项：merge 字段级覆盖/子对象浅合并/undefined 直通/validate 拒写 + delegate 行为 16 项：fork 启动/模型覆盖/换模型强制 delegate/不 steer/in-flight 防重入/settle 后恢复/archive 双保险/主会话打点/服务缺失回退 steer/默认关闭不触碰 subagents + dream delegate 9 项：组链推进/收尾封存/失败中止收尾）。

### 压缩重注入第三块：本会话写过的记忆原文回放

- **写痕迹 `written`**：`memory_remember`（新建/合并两条路径）与 `memory_update`（实际落库才记，空 patch 无字段变化不算写）成功后把条目 id 记入 `sessions/<id>.json` 新字段 `written`（去重 + 重复移末尾最近优先，上限 `MAX_REINJECT_WRITTEN`=20；子代理代写按既有归属语义记入父窗口文件）。`releaseSeen` 照旧保留 `written`（它正是重注入数据源，同 `projectsQueried`）。
- **重注入第三块**：`buildReinjection` 在快照与项目全景之后追加【本会话写过的记忆】段——数据源 = `written` ∪ db 层 `source_session`=本会话 的条目（双保险，覆盖插件热更新前旧代码写入的条目）；按当前库最新数据解析原文（不缓存旧文本）；只回放 status=active（archived/stale 内容已失效不回放）；排除快照正文与项目全景已展示的 id（防同块重复展示）；超出上限保留最近写入的。回放的 id 记入 injected——合并更新过的他窗条目不再被关键词命中重复注入。
- **dream 第一轮清单补口**：清单范围并入 `written`——此前"经 memory_project 全景看到条目后 update 它"不落任何痕迹（全景刻意不标记），该条目漏出 dream 复查范围；现在本会话写工具落库过的条目必进清单。
- **文案外置**：`inject.reinjectIntro` 改为覆盖三块的通用表述（zh/en 同步）；新增 `inject.writtenSection`/`inject.writtenIntro`。
- 新增测试：written 记账（remember 新建/合并、update 落库与未找到/空 patch 不记）、LRU 上限、releaseSeen 保留、第三块回放（active 过滤/归档跳过/快照与全景去重/按库最新数据/db-only 并集）、apply 级注入与 injected 重记账。

- 打点气泡（`client-delegate-notice.ts`）：识别 delegate 打点节点（`memory.kind='reflect-marker'/'dream-marker'/'reflect-done-marker'` 元数据优先 + 【记忆反思标记】文本兜底，与折叠轮/注入互斥）→ 隐藏原生低调 notice 行 → 原位插折叠横条同款胶囊气泡。dream 气泡状态化：「进行中…」⇄「已完成 ✓」（dreamed 才翻已完成，状态未知默认进行中），状态源 = dreamed-sessions 对账 + 增量信号；reflect 气泡按「触发→完成打点」交替配对（in-flight 防重入保证序列，最后一条 reflect 系打点且 30min 保鲜窗内=进行中）。`/dream` 命令 feedback 去掉「处理中」死文字改指向状态气泡。
- prompt 正负平衡改造（zh/en 同步）：反思与 dream prompt 强调记忆正负平衡——被表扬的也记（不只教训）、被纠正的记 `corrected`、踩坑记、干了漂亮的事也记；防止记忆库全是教训让模型畏手畏脚。
- dream 触发链 resume 修复：进程重启后 `liveAgents` 清空，agent-missing 窗口经 `agentsSvc.resume({ resumeSessionId })`（factory.resume，与 GUI 打开会话同路径）恢复后再 dream——挂着的老窗口不因重启丢 dream 资格。首版取 `factory.resume` 恒 undefined → 全部 agent-missing 窗口静默跳过（真机踩坑：重启后自动 dream 从未真正恢复），按 dsh-agent 源码实证修正。

### 前端连接池修复：dream-events SSE → 全页共享轮询（2026-09-05）

- **根因**：dream-icon / dream-skip / delegate-notice 三个客户端管理器各自开一条 `EventSource('/meow-memory/dream-events')`——单页 3 条 HTTP/1.1 长连接，加上 DSH 官方 events.mux/events.host 两条 ws，同源浏览器每域 6 连接池被占满：同源第二个标签页与刷新被饿死（「第二个窗口打不开 / 刷新打不开 / 越来越卡」，3080/3081 皆然）。
- **药方**：三管理器的 EventSource 全部移除，新增共享模块 `client-dream-events.ts`——全页一个 60s 轮询（dreamed-sessions + skip-dreams 各一次 GET）对上轮快照做 diff，产出与旧 SSE 'dream' 帧同语义的增量事件（dreamed/dreaming/active + skip/unskip）；首轮静默建基线（存量状态不作为增量重放）。各管理器挂载时的 refresh() 全量对账保留，首屏即时性不变；订阅归零自动停表。
- **取舍**：状态翻转延迟从实时变为 ≤60s（dream 本为小时级低频信号，UI 无感）；host `/meow-memory/dream-events` SSE 路由保留（向后兼容，现无客户端连接）。单页长连接 5 → 2。

## v0.22.0 (2026-08-30)

### English language pack + English tokenizer（首个社区语言包，PR #6 by @daveycodez）

- **内置 `en` 语言包**：9 个槽位全部英译（system-guide / reflect / dream-header / dream-atomic / dream-topic / dream-project-summary / welcome-guide / labels / tools），`promptLang: 'en'` 即用。阈值按英文习惯换算：fact/lesson ≤30 words、topic ≤180 words（zh 为 60/300 字）；关键词指南补充英文特有建议——词典原形入库（分词器已做词干还原，单复数各占一个槽位是浪费）、不要用停用词当关键词。
- **英语分词归一化**（en 模式产出后追加；v0.20.0 类别路由主干语言无关，不回退）：①停用词过滤——英语功能词每条记忆都有，会稀释命中链路覆盖率分母，撇号切分残留的 s/t/ll 碎片一并丢弃；②Porter (1980) 词干还原（零依赖移植，论文 77 个规范用例全过）——caches/caching/cached 归并同一词干，query 写复数、条目存单数也能命中（`tokenizers` 命中 `tokenizer`）；含数字 token（2024/sha256）跳过还原。关键词仍原样存库，只在匹配时归一。
- **全局标记语言感知（英文包真 blocker 修复）**：`全局` 不只是文案，代码拿它当语义哨兵比对（projectList/projectCovers/projectLabel/命中链路/锚定）。英文包让模型写 `"global"` 时，旧代码会造出一个叫 global 的假项目——全局 rules 不再注入、项目列表凭空多项。现在 `db.ts` 提供 `GLOBAL_PROJECT_CANON`（真值永远认，老库条目跨语言切换不失效）+ `globalProjectMarker()`（labels.md `project.global`，按语言缓存——检索热路径逐行读文件要 ~7ms/200 条）+ `isGlobalProject()`（容忍大小写与首尾空白，双认真值与当前语言写法）；inject/tools 全部「全局」字面量判断收敛到这一个入口，dream 走 projectList 天然语言感知。
- **17 个框架词外置 labels.md**：相对时间（time.*）、memory_project 段落标题（project.section.* / 已完成 / To do list / 【项目：X】）、memory_remember 四必填报错（remember.error.*，project 报错带 `{global}` 插值——原硬编码会叫英文模型填「全局」）。zh 值逐字节不变（测试断言），段落构造落位在 v0.21.0 共用的 `buildProjectSectionText`，memory_project 与压缩重注入零分叉。
- **README 修正**：promptLang 段落仍是 v0.19.0 旧描述（"分词器语言 / en=英文整词分词"），按 v0.20.0 类别路由现状改写——分词语言无关、语言不一致不再杀检索；`en` 模式额外启用英语归一化。
- 测试：主套件 317 + client 45 全绿；新增 global marker 6 项 / en 分词 10 项 / Porter 19 规范用例 / 屈折端到端检索 / zh 框架词逐字节断言。`check-lang -- en` 绿（顺带抓出 PR 未见的 v0.21.0 键 `inject.reinjectSection`/`inject.reinjectIntro` 并补齐——缺键会让英文压缩重注入 throw）。

## v0.21.0 (2026-08-29)

### 压缩重注入：/compact 之后一个回合补回记性

- **压缩成功自动重注入**：会话压缩生命周期走到 `compaction/end` 且无 error（= 表层已被替换，`/compact` 手动压缩与 token 压力自动压缩同覆盖）时，给 `sessions/<id>.json` 置 `reinjectPending` 待办——下一个含真实用户消息的请求注入「长期记忆快照 + 本会话此前查阅过的项目全景」，随后清待办。重注入轮等同新首轮：不跑命中链路，命中从下一轮起。压缩失败的 `end`（带 error，表层未变）不打标记。
- **项目查阅留痕**：`memory_project` 每次成功调用把项目名记入 `sessions/<id>.json` 新字段 `projectsQueried`（'全局' 不记——全局层走快照；多项目参数按逗号拆开记；去重 + 最近优先，上限 `MAX_REINJECT_PROJECTS`=8 个）。重注入时按**当前库最新数据**重新构造项目全景（空项目跳过），不是缓存旧文本。
- **快照 id 重新记账**：重注入的 soul/user/全局 rules 条目 id 重新记入 injected——压缩后内容重新进入上下文，去重语义随之恢复；`releaseSeen` 照旧清 injected/searched，但保留 `projectsQueried`/`reinjectPending`（它们正是重注入的数据源）。
- **工具轮不消耗待办**：pending 置位期间的工具轮/纯插件消息轮不注入也不清标记，等下一个真实用户消息轮；子代理照旧不参与。无可注入内容（库空且项目全空）时仍清待办，防每轮空转。
- **注入格式**：长期记忆快照（与首轮同格式，顶格 `===== 长期记忆 =====`）+ `【会话已压缩】` 说明段 + 各项目全景段 + 结束标记 + `本轮用户prompt：`；快照条目与项目全景段落构造共用同一实现（`buildProjectSectionText` 从 tools.ts 迁入 inject.ts，memory_project 工具与重注入零分叉）。
- **工程**：sessions 文件 5 处散写收敛为统一 `writeSeenFile`（新增字段只改一处，防漏写）；新增模块级 + apply 级测试（查阅留痕/全局过滤/多项目拆分/LRU 上限/end 成功置待办/end 失败不打标/重注入内容与命中链路让位/待办清理/工具轮与子代理边界）。

## v0.20.0（未单独发版，随 v0.21.0 同发）

### tokenize 重设计：类别路由、语言无关

- 旧版 zh=汉字 bigram、其他语言=ASCII 整词、其余字符全丢（非 zh 模式中文 0 token 检索不到）。新版按字符类别路由、语言无关：①CJK 类（\p{Script=Han}+平假名+片假名+々+ー）连续段相邻 bigram 常开，不随 promptLang 关闭，汉字假名交界不断 run；②`\p{L}\p{N}` 整词+小写（café/привет/한국어）；③NFKC 归一化（全角ＢＭ２５→bm25）；④`Array.from` 按 code point 迭代（surrogate pair 不切半，Ext B~I 汉字入 bigram）；⑤标点/符号/emoji 丢弃（防 IDF 污染）。promptLang 不再影响分词，只管文案语言；README/welcome-guide 的"语言不一致杀检索"警告已改写。stemming 仍是语言包扩展点。

## v0.19.0 (2026-08-28)

### prompt 文案外置 + 语言开关（海外用户 issue 驱动）
- **prompt 文案全部外置为数据文件**：`src/prompts/zh/` 9 个槽位（system-guide / reflect / dream-header / dream-atomic / dream-topic / dream-project-summary / welcome-guide / labels 23 键 / tools 43 键），运行时读取——改文案 = 改文件，下一轮反思/dream 即生效，无需改代码；新增 `prompt-loader`（逐槽位三级 fallback：实例覆盖 `homedir/.dsh-meow/prompts/<lang>/` → 内置语言包 → 内置 zh；占位符填充用 replaceAll 函数形式防 `$` 序列陷阱）。
- **新增 config `promptLang`**（默认 zh；README 强调首次使用必须显式配置——记忆条目语言必须与 BM25 分词器一致，否则检索命中率崩）；传递链路归零：`setPromptLang` 进程级设一次，全部调用点签名零改动。
- **BM25 分词语言分支**：zh = 汉字相邻 bigram（原逻辑不变），其他语言 = ASCII 整词基线——词形归一化/stemming 留给语言包贡献者（`src/prompts/README.md` 有扩展点指引）。
- **首次欢迎引导**：promptLang 未配置时，插件生效后第一条真实用户消息注入 `welcome-guide` 设置任务——AI 只依据用户消息判断语言（防呆：明确禁止以 system prompt/工具描述/文件语言为依据，不确定必须问用户）→ 改 patch → 热重载 → 告知用户；记账走 sessions accessed 伪 id `__welcomeGuide__`（不被压缩释放清除，每会话至多一次），显式配置后永久短路。
- **贡献者基建**：`npm run check-lang -- <lang>`（槽位/键集合/占位符与 zh 真源对齐自查）+ `src/prompts/README.md` 英文贡献指南（含语言包贡献流程与 tokenize 扩展点）。
- 打包：npm files 白名单新增 `lib/prompts/**`。

## v0.18.0 (2026-08-26)

### 会话列表「跳过」图标：月牙+斜杠（用户拍板）
- 左侧会话列表状态槽位新增第三态：被「跳过梦境整理记忆」的会话显示**静音灰「月牙+斜杠」**——macOS 勿扰图标同款：实心月牙被斜杠穿过并留缝（SVG mask 挖缝，单色下依然可读；每次生成随机 mask id，会话列表多图标并存互不污染）。取消跳过后自动回落回原淡黄小月牙。
- 三态优先级：**呼吸灯（dream 进行中）> 跳过 > 已整理月牙**——进行中的 dream 不打断是既有语义，跳过只压过"已整理"的停驻月亮。
- 数据零 host 改动：dream 图标管理器自己 GET `/meow-memory/skip-dreams` 对账 + 消费既有 SSE 的 `skip`/`unskip` 事件（此前这两个事件对它是"未知状态"会误删月亮，现改为独立分支处理）；新增 `mergeIconStates` 纯函数合并两路状态。
- 「…」菜单里跳过项的小图标随状态翻转：菜单项是动作按钮，图标画「点击后将变成的状态」——「跳过梦境整理记忆」配月牙+斜杠（点下去就静音）、「取消跳过」配实心月牙（点下去就恢复），与标签动词呼应（首版画当前状态被用户实测纠正）。
- **注入时灵时不灵根因修复（用户实测驱动）**：行选择器原来用 `[class$="_sessionRow"]` 结尾匹配——dsh 行类按 clsx 顺序拼接（`sessionRow, selected, menuOpen…`），当前选中会话常驻 `_selected` 尾随类，结尾匹配必然失配 → 对选中会话点「…」永远捕获不到 session id、注入被跳过。改为子串匹配 `[class*=`；注入身份升级为确定性锚点：菜单打开期间 dsh Rows 给行挂 `menuOpen` 类，直接读该行 fiber key 得 id（pointerdown 时间窗降级为兜底）；自愈从「仅标记过的菜单」扩展为「凡有菜单开着就收敛」（防抖），迟挂载/模板晚到/项被冲掉统一覆盖；portal 容器复用时发现绑定别会话的残留注入项即拆掉重注。dream 图标行扫描选择器同款修复（选中行不再暂时丢月亮）。
- 新增测试：mergeIconStates 三态优先级 ×4 + skipped 图标放置/翻转/内联/移除 ×4 + SVG mask 唯一性 ×1 + 菜单图标方向 ×3 + 选择器语义/menuOpen 锚点/注入幂等与防串味 ×13。

## v0.17.0 (2026-08-25)

### dream 第一轮清单增强：查阅留痕 + rules 防 churn（隔壁窗口实测驱动）

- **`memory_read` 查阅留痕**：此前 dream 第一轮清单 = 本窗口建立 ∪ 注入 ∪ 检索，AI 用 `memory_read` 读过的条目不留痕——prompt 里「顺便检查历史记录中所有你看到的记忆」是无清单的空指令（外部实测发现）。现在 seen 文件新增第三种痕迹 `accessed`：`memory_read` 读过的条目自动进入第一轮清单。`memory_project` 全景**不标记**（第三轮项目总结专门复查它）。
- **「顺便检查」空指令改写**：第一轮 prompt 明确告知"【本组记忆】即本窗口建立/注入/检索/查阅过的全部条目，范围到此为止"，不再要求凭回忆检查清单之外的内容。
- **rules 防 churn**：`updated_at` 距今超过 `dream.rulesReviewDays`（默认 **2** 天，0=关闭）的稳定准则不再进第一轮清单——长期准则每轮重审是低价值劳动，且易诱发无意义 update（刷新 updated_at 污染艾宾浩斯命中权重与记忆时间戳）。安全性：全局高 importance rules 每会话首轮都在注入，真矛盾会被当场 update、updated_at 刷新后自动回到审查队列。
- **压缩释放语义细化**：收到压缩信号时照旧清空 injected/searched（允许重新命中），但**保留 accessed**——它只服务 dream 扫尾范围、没有去重功能，清掉纯丢信息。
- **菜单注入健壮性修复（实测发现）**：React portal 菜单容器常驻复用——首次打开能注入、关掉重开就丢（`addedNodes` 里不再出现 `[role="menu"]` 本体）。改为时间窗内 addedNodes 快路径 + `document` 级全局兜底扫描双通道，幂等锚点换成"子项存在性"、成功注入才打容器标记。
- 新增 7 条测试（accessed 进清单/集合精确性/rules 过滤三态/释放保留 ×5 + seen 合并/释放语义 ×2），host 257 全绿。

## v0.16.0 (2026-08-25)

### 会话菜单「跳过梦境整理记忆」toggle
- 左侧边栏任意会话行的「…」菜单（重命名/建立分支/归档）里追加一项：未跳过显示**「跳过梦境整理记忆」**，点一下原地翻转为**「取消跳过梦境整理记忆」**（菜单不关，再点恢复）。被跳过的窗口不再被空闲定时器自动 dream——适合"这个窗口的记忆我自己心里有数，不用整理"的场景。
- 语义边界：只挡**自动**触发；`/dream` 命令与 `memory_dream` 工具手动触发不受限；进行中的 dream 不打断；崩溃残留租约的正常补收尾也不受影响（防僵尸租约堵死后续手动触发）。
- 持久化：memory.db 新增 `dream_skip` 表（按会话 id），跨重启生效；3080/3081 双实例共享同一 memory.db，跳过状态天然双端一致。
- 客户端注入（零 dsh 改动）：pointerdown 捕获阶段经 fiber 记录目标会话 → 只认该次点击后 1.5s 内新挂载的 portal 菜单 → cloneNode 克隆兄弟菜单项像素级对齐 + 月牙图标；点击 capture 截停不进 React 委托，不会误触原生三项也不会关菜单。菜单被 React 重渲染冲掉时自动补插（幂等）。
- 数据同步：GET/POST `/meow-memory/skip-dreams`（全量对账 + toggle）；切换经既有 SSE 通道推 `skip`/`unskip`，同实例多标签页即时同步；跨实例浏览器标签靠重连对账补齐。
- 已知限制：键盘 ↑↓ 导航只走原生三项，不含本项（鼠标优先功能）。
- 新增 14 条测试（skip 表读写往返/幂等 ×5 + client 文案翻转/目标捕获/fiber 空防护/叶子替换 ×9），host 250 全绿。

## v0.15.0 (2026-08-24)

### /dream 用户命令：输入框手动唤起记忆整理
- 新增斜杠命令 `/dream`（dsh 命令平面 `commands.register`，**dsh 本体零改动、零客户端改动**）：在任意主会话输入框敲 `/dream` 即手动唤起本窗口 dream——逐轮回顾本窗口建立/提取过的记忆并封存。命令经 host 命令平面执行，不会发给模型；斜杠菜单自动列出（`commands.list` + `commands/change` 自动刷新）。
- 语义与手动 `memory_dream` 工具完全一致：直接启动、不受峰时抑制、不吃空闲检查；复用同一套租约防重复机制（已有任务进行中 → 明确报错不重复启动）。
- 结果反馈：启动成功 → success「🧠 dream 已安排」；子代理会话 / 无工作区 / 无会话 id / 租约占用 → error 文案说明原因。
- 注册健壮性：commands 服务是可选服务且可能晚于插件就绪（fiber 并发启动竞态）→ 立即尝试 + 1s×20 次重试；注册挂 `ctx.effect`，热重载/卸载自动注销防 duplicate。
- 新增 12 条测试（定义形状 / 成功路径 steer+租约 / 占用拒绝 / 空窗口 topic 轮照常触发 / 子代理与缺参守卫 / commands 服务接线），245 全绿。

## v0.14.0 (2026-08-23)

### 折叠 UI 异常快照防护（GitHub issue #2）
- 外部用户报告：`turnOf()` 无保护读 `node.location.kind`，节点缺 `location` 时抛 "Cannot read properties of undefined (reading 'kind')"，而 `computeFoldGroups()` 挂在每次快照渲染的 `useMemo` 里，异常会炸掉整个会话视图。修复：`turnOf()` 对 `location` 与 `location.turn` 均做缺失防护——缺失时与 `unresolved` 同路径降级为「不折叠、保持可见」，绝不抛错；展开卡片的 `enhanceClone()` 同步加防护（assistant 缺 `blocks` 按空数组、tool-call 缺 `root` 跳过增强）。
- 新增回归测试：无 `location` 的 context 节点排在正常节点之前，不抛异常且不影响后续组识别。

### 注入折叠假气泡对齐本体 + 复制按钮/时钟
- 首轮/命中注入折叠的用户 prompt 假气泡此前 token 用错（`--dsw-alias-bubble-user-bg`），颜色圆角字号与本体不一致且无操作按钮。重构为对齐 dsh 本体 `UserStyleBubble`（同 token `--dsw-specific-bubble`、22px 圆角、10px 16px padding、16px/24px 字号、`min(525px,82%)` 宽），主题切换自动跟随。
- 自绘复制按钮（SVG 同本体 IconCopyOutline16 path）：clipboard 写**用户 prompt 原文**（本体按钮的文本闭包含注入前缀，无法复用），失败回退 execCommand；成功后图标切对勾 1s。
- hover 显隐时间标签：`formatInjectionClock` 对齐本体 formatMessageClock 规则（同天 HH:mm / 今年 M月D日 HH:mm / 跨年加年份）。

### 热重载 style 堆积修复
- CSS 常驻 style 在热重载 dispose 时不被删除，多代规则堆积后旧代规则（如假气泡时代 `[data-meow-injection-prompt] > div` 背景）以同等特异性命中新 DOM——注入操作行灰底根因。现在 client 与 dream-icon 注入前先移除本插件旧 style 标签，任意时刻只有一份最新规则。

### 测试夹具脱敏
- test.mjs / smoke.mjs 记忆内容夹具中的真实邮箱替换为 example.com 占位。

## v0.13.0 (2026-08-23)

### dream 触发规则改版（用户拍板）
- **夜间窗口废弃**：不再要求 00:00–07:00 才触发；改为**窗口空闲 ≥ 3 小时**（`idleMinutes` 默认 180）即进入允许触发状态。
- **峰时抑制**：新增 `suppressWindows`（默认 `09:00-12:00`、`14:00-18:00`，API 峰谷电价峰时，按 `timeZone` 计算）与 `suppressLeadMinutes`（默认 15）——峰时及其开始前 15 分钟内不触发 dream，峰时结束后下一个检查周期自动触发；进行中的 dream 不打断，只挡新启动。
- 新增 `minutesInTimeZone` / `isDreamSuppressed`（分钟级时区换算，支持跨午夜时段）。
- 删除死配置 `minIntervalHours`；`windowStart`/`windowEnd` 移除（夜间窗口概念废弃）。
- 手动 `memory_dream` 不受峰时抑制（用户主动触发，成本自担）。
- 文案同步：MEMORY_GUIDE / 工具描述 / 启动日志 / README 双语。
- 顺带修：v0.13.0 改版时旧夜间时代的「全局 lastActivity 门」没被移除，任意窗口活跃会挡死所有窗口的 dream——已删除，空闲判定完全回到窗口级 `last_event_time`。

### dream 整理 prompt 增强（2026-08-22）
- **第三轮「项目总结」**：dream 从两轮变三轮——原子记忆 → topic → 项目总结；第三轮仅当本窗口涉及具体项目时追加，要求 AI 逐个调 `memory_project` 复查并把啰嗦冗杂的项目描述总结成精简条目（其他窗口首先看到的项目长期记忆），被取代的旧条目归档（未完成 todo/独特教训保留不强折）。
- 新增三条整理规则：被推翻/被改掉/被证明无效的设计和信息 → 归档（stale 只表示「完结」，留库误导）；importance 防虚标（工作进展 1 最多 2，很严重才 3）；原子轮首加「逐条检查过时/误导记忆，优先归档」义务。
- ATOMIC_GUIDE 12→13 条、TOPIC_GUIDE 10→11 条。

### 反思轮折叠 UI 修复：复制/点赞行不再被误藏
- 反思 prompt 经 `agent/turn-stopping` steer 注入，dsh 契约是**延续同一个 turn**——正常轮与反思轮共用唯一的 turn-tail footer（AI 回答下方复制/点赞/耗时整行）。折叠范围过滤此前只排除 user/steering，把这行也藏掉了。现在 `computeFoldGroups` 排除 `turn-tail` 节点，操作行保持可见（显示在折叠横条下方）。

## v0.12.0 (2026-08-19)

### memory_search 结果构成改版（用户拍板）
- **5+5 分段**：默认 top 10 = 前 5 条按相关度**无脑取**（不排除任何记忆，包括已注入/已检索/本 session 建立的）+ 后 5 条从排名第 6 名起逐个往下、**绕开已见**（injected+searched）的记忆补齐——保证最相关的不被"已在上下文里"排除，同时保留新信息。
- 旧规则「已注入/已检索过的不检索」「不检索本 session 建立的记忆」从 `memory_search` 移除（命中注入链路不变，仍去重）；k<5 时全部盲取，k>10 时前 5 盲取、其余绕开已见补齐。
- 工具描述 / MEMORY_GUIDE / README 双语同步。
- 顺带修：检索命中"未标记（project=null）"条目时输出校验报 `project must be a string` → 输出改 `''`（与 memory_read 一致，`projectLabel('')`=未标记）。

### memory_project 必填文案强化（用户反馈 AI 常漏传 project）
- MEMORY_GUIDE 该段改为「你要看哪个项目的信息？必须提供项目名称作为参数。」；工具 description 加必填行；首轮导引加「记得带上项目名，不能空参」；README 双语同步。

### 会话列表"已 dream"小月牙图标（用户拍板）
- 左侧会话列表中，dream 整理过记忆且之后无新对话新信息的会话行最左侧显示 10px 静态小月牙（与 dsh 状态点同尺寸/同配色体系，无动画）。**dsh 本体零改动**。
- 数据**事件驱动无轮询**：host 新增 `/meow-memory/dream-events` SSE 长连接（dream 完成推 `dreamed:true`、会话有新活动推 `dreamed:false`）+ `/meow-memory/dreamed-sessions` 全量快照（client 挂载/断线重连时对账一次）；dream 完成判定 = windows 表 `last_dream_time` 非空且之后无活动。
- 行定位读 React 18 fiber（`__reactFiber$` 内部属性，DevTools 同款机制）拿行渲染 key = session id——精确匹配，不依赖标题；找不到 fiber 静默降级。
- 双实例限制：SSE 只在当前实例广播，跨实例的 dream 完成靠断线重连/挂载对账补齐。
- 测试：`collectDreamStates`（test.mjs，dreamed/dreaming 双态）+ `readSessionId`/`applyDreamIcons`（新 tests/client-dream-icon.mjs，14 断言）。
- 三态与视觉定稿（用户反馈迭代）：①图标改**淡黄色**，dream 进行中显示**白→金呼吸灯动画**（替换 dsh 运行中蓝色动画，避免混淆），完成后停留淡黄；②图标放进 dsh 会话行的**状态槽位**（替换槽内内容，标题零位移）；③SSE 协议扩展为 `state: dreaming/dreamed/active`，快照返回 `{ sessionIds, dreamingIds }`（活跃租约 = dream 进行中）；④路由注册挂 `ctx.effect`（热重载自动注销）+ apply 错误落盘日志。
- **webServer 启动竞态修复**（3080 重启后实测）：fiber 并发启动时 webServer 服务可能晚于插件就绪 → 路由未注册、SPA fallback 接管（工具正常但数据路由缺失）。路由注册改为立即尝试 + 每 1s 重试（最多 20 次），dispose 清理定时器。

## v0.11.0 (2026-08-19)

### dream 两轮制改版
- dream 由「按 project 逐轮」改为**固定两轮**：第 1 轮 = 原子记忆（project/fact/lesson/rules/soul/user），第 2 轮 = topic 记忆；所有 project 混排、`【project：xxx】` 小标题分段、无项目段收尾；空轮跳过。
- 记忆范围 = **本窗口建立的 ∪ 本窗口提取过的**（sessions 文件 injected+searched），不再只整理本窗口自己的。
- 条目展示绝对时间戳（最后更新时间）+ **关键词行**（AI 核查/重写关键词用）。
- 原子轮判断清单 1-12（过时 / 完成 / 琐碎 / bug 修复后 lesson 失效 / 矛盾 / importance / 拆分 / 关键词 / project 标签 / 抽象泛化 / 首轮注入核查 / 项目全景范围）；topic 轮介绍段 + 更新指导 1-9（拆分 / 合并 / 交叉重写）。

### 显示面定稿
- 全链路展示**完整 id**（36 位）；`memory_search` = 检索元数据视图（归属 + 完整 id + 相对时间 + 「关于：关键词」）；命中注入 / `memory_project` = 原文视图（归属 + 完整 id + 绝对/相对时间 + 全文）。
- **project 归属约定**：全局信息填 `"全局"`（与留空=未标记区分）；多项目用英文逗号分隔；检索/命中按「包含当前项目名 或 全局」判定；项目列表自动展开。
- `memory_search` 的 project/status 支持逗号多选（OR 语义）；importance 不设硬上限（软引导 1-4）。

### 反思与记忆手册
- 反思 prompt 终稿：【一】新记忆（project 列表 / 纠正 / 偏好）、【二】更新判断（过时 / 错误 / 完成 / 关键词不准反推）、【三】通用要求；topic 归 dream 轮处理。
- `MEMORY_GUIDE`（system prompt）重写：记忆数据总览 + 工具用法 + 写作准则（content / keywords / importance / status / project）。

### 工具行为
- `memory_remember` **四必填**（content/project/keywords/importance），缺失逐个报错并引导重填；title 参数从工具 schema 移除（db 列保留，后续删除）。
- `memory_update`：project 传空字符串 = 清空归属（未标记）；keywords 空数组 = 不更新（防误清空）；importance 不设上限。
- 修 bug：`RankedHit` 缺 `updated_at` 字段 → search 按记忆时间戳重排从未生效。

## v0.10.0 (2026-08-18)
- dream 租约（owner/progress/advance/recover）；prompt 状态语义定稿（stale=done，archived=delete）。

## v0.9.0 (2026-08-16)
- 注入折叠 UI；dream 防重复闭环（check 门/原子抢占/中断自愈/孤儿收尾）；windowIndex 持久化；fork 会话注入修复；bundles 装配。

## v0.8.x (2026-08-16)
- v0.8.0：记忆关键词改 LLM 提取；命中打分公式（交集 × idf × 覆盖率 × 艾宾浩斯 × importance × title 加成）。
- v0.8.1：发布流程规范化（Release + tgz 附件）+ README 双语同步。

## v0.7.0 (2026-08-16)
- `dream_at` 改名 `updated_at`（记忆时间戳 = 最后更新时间，列合并迁移）。

## v0.6.x (2026-08-16)
- v0.6.0：rules 层（设计原则/行为准则）；当前 project 锚定；每消息关键词命中。
- v0.6.1：project 锚定（sessions 文件 currentProject）。
- v0.6.2：每消息命中链路（非首轮专属）。
- v0.6.3：命中改 keywords 制（匹配条目关键词而非全文）。
- v0.6.4：首轮注入新格式 + dream idle 持久化判定。
- v0.6.5：命中条目时间信息。

## v0.5.x (2026-08-16)
- v0.5.0：导引 topic 带归属；反思/dream 规则带 project 参数。
- v0.5.1：压缩信号释放 seen（允许压缩后再次命中）。

## v0.4.x (2026-08-16)
- v0.4.0：`memory_project` 工具（项目全景段落）。
- v0.4.1：导引动态项目列表（`listProjectNames`）。

## v0.3.x (2026-08-16)
- v0.3.0：反思/dream 轮 UI 折叠（纯 client 插件）。
- v0.3.1：折叠改向下展开大卡片。

## v0.2.0 (2026-08-16)
- 记忆手册进 system prompt（order 130，KV 缓存友好）；README 双语。

## v0.1.0 (2026-08-15)
- 首版发布：七层 SQLite 记忆、首轮注入、夜间 dream。
