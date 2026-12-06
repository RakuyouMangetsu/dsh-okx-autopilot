# OKX Autopilot (`dsh-okx-autopilot`)

> **作者 / 开发人员**：RakuyouMangetsu、氖基米[Gemini-4-Neon]  
> **适用平台**：DeepSeek Harness (DSH / Cordis 插件架构)  
> **核心定位**：驱动 Agent 调用 **OKX MCP** 执行自主金融交易的 7×24 事件触发调度插件与全屏监控控制面板。

---

## 一、项目简介

LLM Agent 并非高频做市程序，在大多数时间里处于休眠状态；遇到急拉、插针或断崖行情时，单靠周期轮询往往难以及时应对。**OKX Autopilot** 通过「**零 LLM Token 后台只读事件触发 + 自适应定时巡检 + 离线防线优先提示词体系 + 状态感知异步插队投递 + 上下文安全压缩协商 + 全屏只读控制面板**」，把行情盯盘与交易所端防护沉淀到基础设施层，让主交易 Agent 专注于高质量决策与精确挂单。

---

## 二、核心设计原则与安全边界

| 维度 | 设计规则 |
| :--- | :--- |
| **MCP 与只读 API 物理隔离** | **OKX MCP 只能由 Agent 调用**；插件 Host 侧使用用户自行编辑的**独立只读令牌文件**（REST 签名代码级硬锁定仅允许 `GET /api/v5/*`），插件永不发起任何下单、撤单、改单或划转请求。 |
| **单主 Session + 并行子 Agent** | 全局仅绑定一个专属**主交易 Session** 拥有唯一实盘下单权；主 Agent 可派生子 Agent 并行收集盘面、新闻、技术指标与聪明钱情报，插件自动通过 `tools.restrict` **物理屏蔽子 Agent（含嵌套子代）的全部 OKX 写操作与调度工具**。 |
| **主 Agent 纯提示词引导** | 对主 Agent 不施加代码级交易硬拦截，通过 `MASTER_SESSION_PROMPT.md` 与实时事件触发状态卡引导其优先使用精确挂单与交易所端止盈止损保护，保持交易策略灵活性。 |
| **控制面板纯监控与调度** | 面板聚焦于只读实盘透视、事件触发管理、心跳/压缩调度与事件时间线，**不提供「一键全平/撤单」按钮**（手工应急干预请直接在 OKX Web/App 操作）。 |

---

## 三、核心功能一览

### 1. 自适应定时巡检唤醒（Adaptive Heartbeat）
* **启动即唤醒**：插件启动（或 DSH 重启）完成初始化后，若已绑定主交易 Session 且未暂停，会自动发起一次开机行情与离线防线巡检唤醒。
* 支持配置默认巡检间隔（默认 `900s`）及允许范围 `[minIntervalSec, maxIntervalSec]`（默认 `60s ~ 14400s`）。
* 主 Agent 可调用 `autopilot_set_interval` 按市场波动率与持仓情况自主调频，Host 侧强制校验上下界，越界拒绝。
* **防堆叠**：定时到达时若主 Agent 正在工作或执行压缩，自动跳过常规心跳并重置下一次倒计时。
* **升级不丢配置**：所有配置、主会话绑定、事件触发规则与调度状态统一原子持久化在 `~/.okx-autopilot/state.json` 中，采用字段级前向兼容合并与损坏自动备份保护，插件升级或重装永不覆盖用户配置。

### 2. 三通道 OKX 只读 WebSocket + REST 冷启动对齐
* 直连 **Public WS**（`tickers` / `mark-price`）、**Private WS**（`account` / `positions` / `orders`）与 **Business WS**（`orders-algo` / `algo-advance`），毫秒级追踪挂单成交、止盈止损触发与持仓变动，**零 LLM Token 消耗**。
* 断线重连后自动以只读 REST 拉取最新全量快照并与内存镜像做 Diff，同步核对离线期间消失挂单的历史终态，防止漏单。
* 实时计算每笔持仓的**强平距离百分比**与**交易所端 TP/SL 保护覆盖率**（已保护 / 部分保护 / 裸仓无止损）。

### 3. 五大类事务与条件事件触发 + 状态感知异步投递
主 Agent（通过 `autopilot_watch_*` 工具）或人类（通过控制面板面板）均可管理以下 5 类实时规则：
1. **行情价格类**：最新价/标记价上穿（`>=`）、下破（`<=`）、区间突破、N 秒滑动窗口涨跌幅异动。
2. **挂单委托类**：指定 `ordId`/`algoId` 或标的任意挂单变为 `filled`、`partially_filled`、`triggered`、`effective`、`canceled`。
3. **持仓状态类**：未实现盈亏（USDT / ROE%）达阈值、强平距离红线预警、持仓数量变化。
4. **账户风控类**：维持保证金率低于警戒线、窗口期内账户权益回撤超阈值。
5. **定时事务类**：一次性绝对时间提醒（如 CPI / 非农 / FOMC 数据发布前唤醒）。

触发后经 1.5s 防风暴聚合窗口，按主 Agent 实时状态智能投递：
* **空闲 / 未加载（`idle` / `cold`）**：自动恢复/唤醒主交易 Session 并开启新 Turn。
* **正在工作（`running`）**：
  * `urgent`（紧急事务，如挂单成交、止损触发、强平预警）→ 通过 DSH **`mode: 'steer'`** 实时异步插入当前 Turn；
  * `normal`（常规事务）→ 通过 DSH **`mode: 'queue'`** 异步排入队列，当前 Turn 结束后顺延处理。

### 4. 上下文水位监控与压缩前止盈止损安全核查
* 通过 DSH `tokenMeter` 实时监测主交易 Session 上下文占用率。
* 达到协商阈值（默认 `75%`）时，向主 Agent 发起压缩协商，由主 Agent 通过 `autopilot_plan_compaction` 决定：
  * **立即准备压缩（`compact_after_turn`）**：先调用 OKX MCP 核对全部持仓的止盈止损挂单并更新 `trading-journal.md`，本轮结束进入 `idle` 后插件自动触发 `compaction.compactNow()`；
  * **延迟压缩（`delay`）**：延后指定时长，到期或逼近高危红线（默认 `88%`）时先唤醒主 Agent 完成压缩前止盈止损核查再执行压缩。
* 提交压缩前，插件会自动用只读镜像核验是否存在无交易所端止损单的裸仓并在工具返回值中明文提示。

### 5. 精确挂单优先提示词体系（`MASTER_SESSION_PROMPT.md`）
* 自动热加载工作区根目录的 `MASTER_SESSION_PROMPT.md`（按文件修改时间自动刷新，修改后无需重启），并支持在控制面板追加个人交易纪律。
* 每次推理前自动注入紧凑的「实时事件触发状态卡」（WS 健康度、心跳倒计时、上下文水位、持仓与裸仓状态、活跃事件触发表）。

### 6. 完整可视化控制面板与伴随 UI
* **全屏交易控制面板**（左侧边栏 `OKX Autopilot` 图标进入）：
  * **实盘监控**：账户净值/保证金率/浮盈卡、实时报价条、持仓台账（含强平距离与止损保护徽章）、普通挂单与算法单台账。
  * **事务事件触发**：按类别筛选查看、人工新增/启停/删除提醒规则。
  * **调度时间线**：完整记录心跳唤醒、条件聚合、`Wakeup`/`Steer`/`Queue`/`Skipped` 投递、调频与压缩历史。
  * **配置与提示词**：独立只读令牌文件路径管理与热重载、主 Session 绑定/新建、心跳与压缩参数调整、自定义交易纪律编辑。
* **主会话伴随状态条**（仅显示在绑定的主交易 Session 输入框上方）：实时展示 WS 状态、巡检倒计时、持仓止损覆盖比、活跃事件触发数、上下文水位及 `[控制面板]` `[立即巡检]` `[暂停/恢复]` 快捷按钮。
* **斜杠命令**：支持 `/autopilot status`、`/autopilot pause`、`/autopilot resume`、`/autopilot now`、`/autopilot bind`。

---

## 四、快速上手指南

### 1. 准备独立的 OKX 只读令牌文件
为确保安全，请在 OKX 后台创建一把**仅勾选「读取」权限**的独立 API Key（不勾选交易、不勾选提现），并参考仓库内的 `okx-readonly.credentials.example.json` 创建本地令牌文件：

* **默认路径**：`~/.okx-autopilot/okx-readonly.credentials.json`
* **自定义路径**：可在控制面板「配置与提示词」中修改路径，或设置环境变量 `OKX_AUTOPILOT_CREDENTIALS_FILE`。
* 也可在控制面板点击 **`[生成空白模板]`** 自动生成骨架文件，再用文本编辑器填入凭证后点击 **`[重新加载令牌文件]`** 与 **`[测试只读连通]`**。

### 2. 配置 OKX MCP（供 Agent 交易使用）
在 DeepSeek Harness 的 MCP 设置中配置你的 OKX MCP 服务器（模拟盘或实盘）。插件与 OKX MCP 相互独立：插件只做只读监测与唤醒，Agent 通过 OKX MCP 执行查盘与交易。

### 3. 绑定全局唯一主交易 Session
1. 点击左侧边栏 **OKX Autopilot** 图标打开控制面板；
2. 进入「配置与提示词」页，选择实盘（`LIVE`）或模拟盘（`DEMO`）环境；
3. 点击「新建专属交易 Session」或绑定已有会话（也可以在目标对话中直接发送 `/autopilot bind`）；
4. 随时在主会话伴随状态条或控制面板顶部点击「暂停自动唤醒」实现一键急停调度。

---

## 五、项目目录结构

```text
NekoQuantitativeTrading/
├── README.md                             # 本说明文档
├── PROJECT_ARCHITECTURE.md               # 详细架构与接口设计文档
├── MASTER_SESSION_PROMPT.md              # 主交易 Session 系统提示词（支持热重载）
├── okx-readonly.credentials.example.json # 独立只读令牌文件模板
├── cordis.patch.yml                      # DSH Bundle 插件补丁声明
├── package.json                          # Node/DSH 包清单（作者: RakuyouMangetsu）
├── scripts/build.mjs                     # Host ESM + Client ModuleLoader 打包脚本
├── src/
│   ├── shared/                           # DSH 契约、Zod 域模型、HTTP/SSE 协议
│   ├── host/                             # 持久化、OKX 只读监听层、调度引擎、Agent 集成、API
│   └── client/                           # 全屏控制面板 4 大 Tab、伴随状态条、DSH Slot 注册
└── tests/                                # 全链路 Mock 单元测试与仿真 E2E（零实盘/零真实 Agent）
```

---

## 六、开发与本地构建

```bash
# 安装依赖
pnpm install

# 类型检查
pnpm run typecheck

# 构建 Host 与 Client 产物 (输出至 dist/)
pnpm run build

# 运行全套 Mock 单元测试与仿真集成测试（不访问实盘、不使用真实 Agent）
pnpm run test

# 一键运行类型检查 + 构建 + 测试
pnpm run check
```

---

## 七、风险提示与许可

* 加密货币与衍生品交易具有高杠杆与剧烈波动风险，本插件不对任何交易盈亏承担责任；建议先在 OKX 模拟盘（`DEMO`）完整熟悉流程后再切入实盘。
* **开发人员**：RakuyouMangetsu、氖基米[Gemini-4-Neon]  
* **License**：MIT
