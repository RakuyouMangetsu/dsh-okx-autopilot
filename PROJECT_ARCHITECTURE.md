# NekoQuantitativeTrading (`dsh-okx-autopilot`) — 项目架构与设计文档

> **文档状态**：构思定稿（架构与契约设计阶段，暂未落代码）  
> **目标平台**：DeepSeek Harness (DSH / Cordis 插件架构)  
> **交易执行层**：OKX MCP（由 Agent 直接调用）  
> **监控与驱动层**：本插件 Host 引擎（独立 OKX 只读 API Key）+ Client 完整可视化驾驶舱

---

## 1. 项目定位与设计原则

本项目旨在构建一个适用于 **DeepSeek Harness** 的全天候自主金融交易驱动插件，通过「**零 Token 后台事件触发 + 自适应定时心跳 + 精确挂单提示词体系 + 上下文安全压缩协商 + 可视化监控面板**」解决 LLM Agent 在实盘交易中的核心痛点：无法高频盯盘、休眠期间面临插针/异动风险、长周期运行上下文膨胀失忆。

### 核心边界铁律

1. **凭证与调用物理隔离**：
   * **OKX MCP 仅由 Agent 调用**：插件 Host 层永远不主动调用任何 OKX MCP 工具。
   * **插件侧使用独立只读令牌文件**：用户自行编辑本地独立 JSON 文件（默认 `~/.okx-autopilot/okx-readonly.credentials.json`，支持面板自定义路径或 `OKX_AUTOPILOT_CREDENTIALS_FILE` 环境变量覆盖；仓库提供 `okx-readonly.credentials.example.json` 模板且 `.gitignore` 自动忽略真实密钥文件）。插件按需热读取该文件，仅用于建立 Public / Private / Business WebSocket 订阅及断线冷启动只读 REST 对齐，永不经网页传明文密钥、永不发起任何下单/撤单/划转请求。
2. **全局单一主交易 Session + 并行只读子 Agent**：
   * 全局仅绑定一个专属主交易 Session（`masterSessionId`），避免多会话抢单、风控口径分裂与重复唤醒。
   * 主 Agent 可派生子 Agent（Subagents）并行处理行情、技术指标、宏观新闻、情绪与聪明钱情报；插件通过 DSH 作用域机制**物理屏蔽子 Agent 的所有 OKX 写操作与调度修改工具**，确保**实盘下单权唯一收口在主 Agent**。
3. **主 Agent 危险操作纯提示词引导**：
   * 对主 Agent 不施加代码级交易硬拦截，完全通过高信噪比的系统提示词（详见 `MASTER_SESSION_PROMPT.md`）与实时状态快照引导其优先采用精确挂单、交易所端止盈止损与严格仓位核算。
4. **面板纯只读监控 + 调度控制**：
   * 完整可视化面板聚焦于实盘状态透视、事件触发管理、心跳与压缩调度、事件时间线与配置管理；**不提供「紧急一键全平/撤单」按钮**（人工应急交易直接在 OKX Web/App 操作）。

---

## 2. 总体系统架构

```text
┌────────────────────────────────────────────────────────────────────────────┐
│                   OKX 实盘 API (插件独立只读 Key，零交易权限)                 │
│  Public WS (行情/标记价/K线)  │  Private WS (账户/持仓/普通挂单)             │
│  Business WS (条件单/止盈止损/OCO/移动止损)  │  REST (冷启动/断线全量对齐)   │
└────────────────────────────────────┬───────────────────────────────────────┘
                                     │ 实时推流（零 LLM Token 消耗）
┌────────────────────────────────────▼───────────────────────────────────────┐
│                     DSH Host 插件 (dsh-okx-autopilot)                       │
│                                                                            │
│  ┌─────────────────────┐   ┌─────────────────────┐   ┌──────────────────┐  │
│  │ 1. 实时状态镜像层     │   │ 2. 条件事件触发引擎       │   │ 3. 自适应心跳     │  │
│  │  - 账户权益/保证金率  │──▶│  - 价格/涨跌幅/波幅   │   │  - 默认间隔       │  │
│  │  - 实时持仓/强平距离  │   │  - 挂单/算法单状态   │   │  - [min,max]钳制  │  │
│  │  - 挂单与TP/SL覆盖率  │   │  - 持仓盈亏/强平红线  │   │  - Agent自调工具  │  │
│  └──────────┬──────────┘   │  - 账户水位/定时事务  │   └────────┬─────────┘  │
│             │              └──────────┬──────────┘            │            │
│             │                         └───────────┬───────────┘            │
│             │ @Remote / stream                    ▼                        │
│             ▼                         ┌───────────────────────┐            │
│  ┌─────────────────────┐              │ 4. 智能投递总线        │            │
│  │  Client 驾驶舱面板   │              │  - 1.5s 聚合防风暴     │            │
│  │  - 侧边栏独立入口    │              │  - idle/cold → 唤醒    │            │
│  │  - 全屏交易监控台    │              │  - running+紧急→steer │            │
│  │  - 会话内悬浮状态条  │              │  - running+常规→queue │            │
│  └─────────────────────┘              └───────────┬───────────┘            │
│                                                   │                        │
│  ┌─────────────────────┐                          │                        │
│  │ 5. 上下文压缩管理器   │◀── tokenMeter 水位监控 ──┤                        │
│  │  - 阈值协商(立即/延迟)│                          ▼                        │
│  │  - 压缩前TP/SL核查   │    ┌──────────────────────────────────────────┐  │
│  │  - idle后compactNow  │───▶│     全局唯一主交易 Session (Master)        │  │
│  └─────────────────────┘    │  • 提示词：离线防线优先 + 实时状态快照      │  │
│                             │  • 工具：全量 OKX MCP + 插件自调工具        │  │
│                             │  • 子Agent：并行只读研判（物理禁写）        │  │
│                             └──────────────────────────────────────────┘  │
└────────────────────────────────────────────────────────────────────────────┘
```

---

## 3. DeepSeek Harness 原生服务与扩展点映射

本插件严格复用 DSH 现有 Host/Client 契约，不破坏宿主机制：

| 层级 | DSH 原生能力 | 在本插件中的用途 |
| :--- | :--- | :--- |
| **Host 凭证** | 独立只读令牌文件（可选 fallback `ctx.credentials`/env） | 热读取用户自行编辑的 `~/.okx-autopilot/okx-readonly.credentials.json`（含 `apiKey` / `secretKey` / `passphrase`），支持一键生成空白模板与热重载 |
| **Host 持久化** | `ctx.storageDomain` | 持久化主 Session 绑定、心跳配置与当前间隔、事件触发规则、压缩计划、事件时间线 |
| **Host 会话与投递** | `ctx.agents` / `ctx.sessionController` | 监听 `agent/status` 判断 `idle`/`running`；通过 `sessionController.prompt({ mode: 'steer' \| 'queue' })` 唤醒冷/空闲主 Agent 或异步插入消息 |
| **Host 权限隔离** | `agent/created` + `ctx.tools.restrict` | 识别主交易 Session 派生的子 Agent（`session.header.origin === 'subagent'`），屏蔽其全部 OKX 写工具与插件调度写工具 |
| **Host 提示词** | `ctx.systemPrompt.section` / `.context` | 仅向主交易 Session 树注入静态交易宪章，并在每次推理前动态注入极简实时事件触发与账户状态卡 |
| **Host 上下文压缩** | `ctx.tokenMeter` + `ctx.compaction` | 通过 `contextPressure(session)` 监控水位，协商并完成 TP/SL 核查后在 `idle` 态调用 `compactNow()` |
| **Host 生命周期** | `workspace/session-archived` / `session-stop` | 主 Session 归档或停止时自动暂停后台心跳与事件唤醒 |
| **Host 命令** | `ctx.commands.register` | 提供 `/autopilot status\|pause\|resume\|now` 快捷命令 |
| **Client 独立面板** | `sidebar.panellist` + `main` | 在左侧栏注册与 `Plugins`/`Schedules` 同级的全屏交易驾驶舱 |
| **Client 会话伴随** | `conversation.input.dock` + `sidebar.session.row.trailing` | 仅在主交易 Session 展示输入框上方实时状态条，并在会话列表打标 |

---

## 4. 五大核心子系统详解

### 4.1 OKX 只读实时监听层
* **三通道 WebSocket**：
  * **Public WS**：`tickers`、`mark-price`、必要周期 `candle`（支撑价格触发与 N 分钟涨跌幅滑动窗口计算）。
  * **Private WS**：`account`、`positions`、`orders`（毫秒级捕获余额/保证金率变化、持仓变动、强平价变化、普通限价单成交/撤单）。
  * **Business WS**：`orders-algo`、`algo-advance`（毫秒级捕获止盈止损、OCO、计划委托、移动止损的触发、成交与失效）。
* **断线补偿与冷启动对齐**：
  * 插件启动或 WS 重连成功后，自动通过只读 REST 拉取一次最新 `account` / `positions` / `orders-pending` / `orders-algo-pending`，与本地状态镜像做 Diff，补发断线期间遗漏的成交/仓位变动事件。
* **止损覆盖率实时计算**：
  * 本地状态镜像自动将「当前持仓」与「活跃 TP/SL / OCO / 条件平仓算法单」按 `instId` + `posSide` 做关联，实时标记每个持仓的保护状态（**已保护 / 部分保护 / 裸仓无止损**），同步展示在驾驶舱面板、动态上下文块及压缩前核验中。
* **环境开关**：明确支持 `Live (实盘)` 与 `Demo (模拟盘)` 切换，面板顶部强高亮标识当前连接环境。

### 4.2 自适应定时巡检心跳（Adaptive Heartbeat）
* **配置参数**：
  * `defaultIntervalSec`：默认巡检间隔（默认建议 `900s`，即 15 分钟）。
  * `minIntervalSec` / `maxIntervalSec`：Agent 自调硬边界（如 `60s` ~ `14400s`）。
  * `resetTimerOnActiveTurn`：主 Agent 因突发事件或人工交互完成一轮工作后，是否顺延下一轮定时巡检（默认开启）。
* **防堆叠策略**：
  * 定时到期时，若主 Agent 当前为 `running` 或处于压缩执行中，则跳过本次常规巡检，记录 `Skipped` 日志并按当前间隔开启下一轮倒计时。
* **结构化巡检提示词**：
  * 唤醒时携带当前 UTC/UTC+8 时间、距上次巡检耗时、当前心跳配置与自调范围、实时账户与裸仓告警摘要，触发主 Agent 执行标准化巡检 SOP。

### 4.3 事务与条件事件触发 + 智能异步投递
* **支持的 5 类条件规则**：
  1. **行情价格类**：`price_gte`、`price_lte`、`price_breakout_range`、`pct_change_window`（基于 `last` 或 `mark` 价）。
  2. **挂单委托类**：`order_status`（监听指定 `ordId`/`algoId` 或指定 `instId` 任意委托的 `filled` / `partially_filled` / `triggered` / `canceled`）。
  3. **持仓状态类**：`position_upl_threshold`（未实现盈亏 USDT 或 ROE%）、`position_liq_distance`（强平价距标记价百分比低于阈值）、`position_size_change`（仓位变化）。
  4. **账户风控类**：`account_mgn_ratio`（维持保证金率低于阈值）、`account_equity_drawdown`（短时权益回撤）。
  5. **定时事务类**：`scheduled_reminder`（一次性绝对时间唤醒，如宏观数据发布前提醒）。
* **规则公共字段**：
  * `id`、`category`、`priority`（`urgent` | `normal`）、`repeatMode`（`once` | `cooldown` + `cooldownSeconds`）、`expiresAt`、`note`（Agent 写给“未来醒来的自己”的处置预案）、`source`（`agent` | `human`）。
* **状态感知投递总线**：
  * **防风暴聚合**：设置短聚合窗口（默认 `1500ms`），同一窗口内命中的多条规则打包为一条结构化综合事件包。
  * **状态分流**：
    * 主 Agent 为 `idle` / `cold` → 唤醒/恢复主 Session 并启动新 Turn。
    * 主 Agent 为 `running` 且包含至少一条 `urgent` 事件 → 使用 `mode: 'steer'` 异步插入当前进行中的 Turn。
    * 主 Agent 为 `running` 且全部为 `normal` 事件 → 使用 `mode: 'queue'` 异步排入下一轮队列。

### 4.4 上下文水位监控与安全压缩协商状态机
利用 `ctx.tokenMeter.contextPressure(session)` 监控主交易 Session 的 `pressureTokens / contextWindow` 比例，在低于 DSH 自动压缩阈值前（如 `75%`）主动介入：

1. **状态流转**：`normal` → `awaiting_decision` → (`delayed` → `pre_compact_check`) → `pending_idle_compact` → `compacting` → `normal`。
2. **达到协商阈值（默认 `75%`）**：
   * 本轮 Turn 结束后，插件向主 Agent 发送压缩协商消息，附带当前上下文占用率及当前持仓/止盈止损保护摘要，询问主 Agent 选择：
     * **立即准备压缩**：主 Agent 在本 Turn 内先调用 OKX MCP 核对/补齐止盈止损挂单、将核心策略逻辑写入工作区交易日志，随后调用 `autopilot_plan_compaction({ action: 'compact_after_turn', tpSlVerified: true })`。本 Turn 结束进入 `idle` 后，插件立即调用 `ctx.compaction.compactNow()` 完成压缩。
     * **延迟一段时间后压缩**：主 Agent 调用 `autopilot_plan_compaction({ action: 'delay', delaySeconds, reason })`。延迟倒计时结束后，插件不会静默直压，而是先发一次 **「压缩前安全核查唤醒」**，请主 Agent 核查届时的止盈止损挂单委托与交易日志，确认后进入 `compact_after_turn`。
3. **只读核验回显与高危红线**：
   * 主 Agent 提交 `compact_after_turn` 时，插件自动用只读镜像核验是否存在无止损持仓并在工具返回值中明文提醒（软提醒，不硬死锁）。
   * 若连续延迟导致上下文逼近高危红线（如 `88%`），插件提前发出高优先级升级提示，避免触发无保护的上下文截断。
   * 压缩执行期间暂停常规心跳；DSH 保证压缩期间抵达的新紧急告警按 FIFO 排队，压缩完毕后立即投递，不丢消息。

### 4.5 主/子 Agent 协同与子代写工具隔离清单
* 监听 `agent/created`，当新 Agent 的祖先链属于 `masterSessionId` 且为 `origin === 'subagent'` 时：
  * 通过 `ctx.tools.restrict({ deny: [...] })` 屏蔽：
    * OKX MCP 全部写/交易类工具（匹配模式：`spot_place_*`, `spot_amend_*`, `spot_cancel_*`, `spot_batch_*`, `spot_set_*`, `swap_place_*`, `swap_amend_*`, `swap_cancel_*`, `swap_batch_*`, `swap_close_*`, `swap_set_*`, `futures_place_*`, `futures_amend_*`, `futures_cancel_*`, `futures_batch_*`, `futures_close_*`, `futures_set_*`, `option_place_*`, `option_amend_*`, `option_cancel_*`, `option_batch_*`, `account_transfer`, `account_set_*`, `grid_create_*`, `grid_amend_*`, `grid_stop_*`, `grid_close_*`, `dca_create_*`, `dca_add_*`, `dca_reduce_*`, `dca_update_*`, `dca_stop_*`, `earn_*_purchase`, `earn_*_redeem`, `earn_auto_set`, `earn_set_*`, `onchain_earn_purchase`, `onchain_earn_redeem`, `onchain_earn_cancel`, `dcd_subscribe`, `dcd_redeem`, `smart_portfolio_create_*`, `smart_portfolio_edit_*`, `smart_portfolio_add_*`, `smart_portfolio_amend_*`, `smart_portfolio_instant_*`, `smart_portfolio_manual_*`, `smart_portfolio_stop_*`, `event_place_*`, `event_amend_*`, `event_cancel_*`）。
    * 本插件的调度修改类工具（`autopilot_set_interval`、`autopilot_watch_*`、`autopilot_plan_compaction`）。
  * 子 Agent 保留全部只读行情、指标、新闻、情绪、聪明钱、账户只读查询工具，以及普通文件读取工具，专注并行信息处理并向主 Agent 输出结构化研判。

---

## 5. 暴露给主 Agent 的插件工具契约草案

| 工具名 | 用途 | 核心参数 |
| :--- | :--- | :--- |
| `autopilot_set_interval` | 调整定时巡检间隔 | `{ intervalSeconds: number, reason: string }`（Host 强制钳制/校验 `[min, max]`） |
| `autopilot_watch_add` | 新增条件/事务提醒规则 | `{ category, instId?, condition, priority: 'urgent' \| 'normal', repeatMode: 'once' \| 'cooldown', cooldownSeconds?, expiresAt?, note }` |
| `autopilot_watch_update` | 修改已有提醒规则 | `{ watchId, condition?, priority?, expiresAt?, note?, enabled? }` |
| `autopilot_watch_remove` | 删除/取消提醒规则 | `{ watchId, reason? }` |
| `autopilot_watch_list` | 查询所有活跃/最近触发规则 | `{ includeTriggered?: boolean, category? }` |
| `autopilot_plan_compaction` | 响应上下文压缩协商或主动申请压缩 | `{ action: 'compact_after_turn' \| 'delay', delaySeconds?, tpSlVerified?: boolean, allowUnprotected?: boolean, reason?: string }` |

---

## 6. 完整 Client 可视化面板设计

> 原则：**纯只读实盘监控 + 事件触发与调度控制**，不提供手工一键平仓/撤单按钮。

### 6.1 独立全屏交易驾驶舱（`sidebar.panellist` + `main`）
* **顶部全局状态与调度栏**：
  * WS 三通道状态灯（`Public` / `Private` / `Business`）+ 延迟 + `LIVE`/`DEMO` 标签。
  * 主交易 Session 状态胶囊（`Idle` / `Running` + 活跃子 Agent 数量 + 一键跳转对话）。
  * 心跳倒计时条（当前间隔、合法范围、上次调频理由）+ `[立即巡检]` + `[暂停/恢复自动唤醒]`。
  * 上下文水位条（当前 Token 占用率、协商阈值刻度、延迟压缩倒计时标识）。
* **4 个主标签页**：
  1. **实盘监控（只读）**：账户净值/保证金率/总盈亏卡；持仓台账（含强平距离警示条与 **TP/SL 保护覆盖徽章**，裸仓标红提示）；活跃挂单台账（普通限价单 + 止盈止损/OCO/计划委托算法单）。
  2. **事件触发与提醒**：按类别筛选活跃/历史规则，标注 `Agent`/`人工` 来源、`Steer`/`Queue` 级别与策略备注；支持人类手动新增、编辑、启停、删除规则。
  3. **事件与调度时间线**：按时间倒序记录心跳唤醒、条件命中与聚合详情、投递模式（`Wakeup` / `Steer` / `Queue` / `Skipped`）、心跳调频轨迹、上下文压缩协商与执行记录。
  4. **配置与提示词工作台**：OKX 只读 Key 安全配置（`ctx.credentials`）与连通测试；主 Session 绑定/创建/解绑；心跳区间与聚合窗配置；上下文压缩阈值配置；内置提示词只读预览 + 用户自定义策略规则编辑器。

### 6.2 主交易 Session 伴随状态条（`conversation.input.dock`）
仅在主交易 Session 对话页显示于输入框上方：
`🟢 WS正常 | 下次巡检 04:12 (5m) | 持仓 2 (2/2 有止损) | 事件触发 4 | 上下文 48% | [驾驶舱] [立即巡检] [暂停]`

### 6.3 会话列表角标与斜杠命令
* `sidebar.session.row.trailing`：主交易 Session 行末显示专属监控状态图标。
* 斜杠命令：`/autopilot status`、`/autopilot pause`、`/autopilot resume`、`/autopilot now`。

---

## 7. 推荐目录结构

```text
NekoQuantitativeTrading/
├── PROJECT_ARCHITECTURE.md       # 本文档：项目结构与架构设计
├── MASTER_SESSION_PROMPT.md      # 主交易 Session 初始系统提示词
├── package.json                  # DSH 插件清单（声明 host 与 client 入口）
├── tsconfig.json
└── src/
    ├── shared/
    │   ├── types.ts              # 配置、事件触发规则、实盘镜像、事件流、压缩状态模型
    │   └── protocol.ts           # @Remote RPC 与 stream 数据帧契约
    ├── host/
    │   ├── index.ts              # Cordis 插件入口、依赖注入与生命周期管理
    │   ├── store.ts              # ctx.storageDomain 持久化层
    │   ├── okx/
    │   │   ├── auth.ts           # 独立只读 Key 读取(ctx.credentials)与签名
    │   │   ├── ws-client.ts      # Public / Private / Business 三通道 WS 与自动重连
    │   │   ├── rest-sync.ts      # 冷启动/断线重连只读 REST 快照拉取与 Diff
    │   │   └── state-mirror.ts   # 账户/持仓/挂单/算法单内存镜像与 TP/SL 覆盖率计算
    │   ├── engine/
    │   │   ├── heartbeat.ts      # 自适应定时巡检调度器（范围钳制 + 防堆叠）
    │   │   ├── watcher.ts        # 5 类条件事件触发引擎（单次/冷却/过期）
    │   │   ├── dispatcher.ts     # 事件聚合防风暴 + idle唤醒 / running(steer|queue)
    │   │   └── compaction.ts     # tokenMeter 水位监控 + 协商状态机 + 压缩前 TP/SL 核验
    │   ├── agent/
    │   │   ├── session-guard.ts  # 全局单主 Session 绑定 + 子 Agent 写工具物理屏蔽
    │   │   ├── prompts.ts        # 静态提示词加载 + 动态实时事件触发状态块组装
    │   │   ├── tools.ts          # 注册给主 Agent 的心跳/事件触发/压缩工具集
    │   │   └── commands.ts       # /autopilot 斜杠命令
    │   └── remote.ts             # 暴露给 Client 的 @Remote RPC 与实时 stream
    └── client/
        ├── index.ts              # 注册 sidebar.panellist / main / input.dock / 角标
        ├── store.ts              # 前端状态订阅与流式更新
        ├── dock/
        │   └── TradingDockBar.tsx        # 主 Session 输入框伴随状态条
        └── panel/
            ├── AutopilotDashboard.tsx    # 全屏驾驶舱主框架与顶部控制条
            ├── LivePortfolioTab.tsx      # 实盘只读监控（权益/持仓/止损徽章/挂单）
            ├── WatchersTab.tsx           # 事件触发规则列表与人工管理
            ├── TimelineTab.tsx           # 唤醒/Steer/Queue/调频/压缩时间线
            └── SettingsPromptTab.tsx     # 只读 Key/主Session/心跳与压缩/提示词配置
```

---

## 8. 建议实施路线图（供后续编码分阶段推进）

1. **Phase 1 — 骨架与只读实盘镜像**：搭建 DSH 插件工程、接入 `ctx.credentials` 与 `ctx.storageDomain`，打通 OKX 只读 Public/Private/Business WS + REST 冷启动 Diff，验证实时持仓/挂单与 TP/SL 覆盖率镜像。
2. **Phase 2 — 主 Session 调度、事件触发与压缩闭环**：实现全局单主 Session 绑定、子 Agent 写工具屏蔽、自适应心跳、5 类条件事件触发、聚合防风暴投递（`Wakeup`/`Steer`/`Queue`）以及上下文压缩协商与 `compactNow` 状态机。
3. **Phase 3 — 提示词与主 Agent 工具联调**：注入 `MASTER_SESSION_PROMPT.md` 与动态上下文卡，注册主 Agent 专属工具与 `/autopilot` 命令，在 OKX 模拟盘完成端到端全链路演练。
4. **Phase 4 — 完整 Client 驾驶舱与伴随状态条**：实现 `@Remote` 实时流推送、独立全屏驾驶舱 4 大 Tab、`conversation.input.dock` 伴随状态条及会话列表角标。
