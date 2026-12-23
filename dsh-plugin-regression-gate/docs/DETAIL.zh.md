## 回归闸门

让 Agent 在提交、合并或上线前，对照仓库里的历史 Bug 档案检查这次代码改动：会不会把已经修好的问题又带回来。

### 怎么用

1. 在仓库里维护 `.regression-gate/bugs.json`（每个修过的 Bug 一条记录，写清涉及文件、禁止再出现的写法 `forbid`、修复时加上的关键代码 `keep`）。没建档案也能直接用：插件内置了回归阀门最新成果缺陷库——`default` 为走查问题库 WG-001 ~ WG-012（12 类、32 条规则）加演示示例 8 条，共 20 条；`walkthrough` 为走查问题库 12 条；`demo` 为演示示例 8 条。仓库缺档案文件时 check / list 自动回退到内置 `default`；想落盘成可维护的档案，运行 `regression_gate({ action: "init" })`（或 `preset: "walkthrough"` 只写 12 条走查库），再按仓库实际的目录与类名/方法名校准 `glob` / `func`；配套的 `examples/walkthrough.patch` 可用来验证 12 类规则都会被拦住。
2. 在对话里说：“提交前跑一下回归闸门”或“这次改动会不会影响之前修好的功能？”
3. Agent 调用 `regression_gate` 工具，返回四种初判：
   - **拦截（blocked）**：命中高危规则（`forbid` 新增行命中 / `keep` 修复代码被删），必须逐项处理；
   - **需复核（review）**：没命中规则，但改动落在之前出过 Bug 的文件 / 函数里（或被 Java 影响链触达），需人工确认；
   - **可以放行（cleared）**：没有命中或触及任何已登记缺陷，但新增了缺陷 / 功能更新——自动整理进缺陷库（`maint.changed = true`）；
   - **可以放行（cleared）**：没有命中或触及任何已登记缺陷，也无需更新缺陷库。
4. 同时返回：
   - **逐项风险**：命中的规则、文件、行号、代码行，以及复核建议；
   - **缺陷库自动维护结果** `maint`：新增 / 更新的 `UPD-xxx` 功能更新记录及摘要；
   - **未登记的变更文件**：本次改动里没有被任何缺陷档案覆盖的文件（自动整理写入后，被新记录覆盖的文件会从中移除）；
   - 可直接贴进评审的 **Markdown 报告**（含「缺陷库自动维护」章节）。

### 内置缺陷库（最新成果，开箱即用）

- `lib/presets.js` 随插件打包：`WALKTHROUGH_BUGS`（WG-001 ~ WG-012，12 条 / 32 条规则，来自 135 条系统走查问题归纳）、`DEMO_BUGS`（8 条演示缺陷）与 `DEFAULT_BUGS`（20 条），与网页版默认缺陷库、`examples/bugs.walkthrough.json` 一致。
- 选择方式：`preset: "default" | "walkthrough" | "demo"`（优先级高于 `registry`）；不传时读 `registry`（默认 `.regression-gate/bugs.json`），默认文件不存在则自动回退内置 `default`，并在报告头部与 `registry.preset` 里注明。
- `action: "init"` 把内置库写入 `.regression-gate/bugs.json`（默认 `default` 20 条；`preset: "walkthrough"` 为 12 条走查库；`registry` 可改路径）；文件已存在默认报错不覆盖，`force: true` 才覆盖。写入后即可提交给团队共用，并启用自动维护。
- 使用内置库（preset 或回退）时跳过缺陷库自动维护（`maint.skippedReason = "builtin"`），因为没有可写回的档案文件；`list` 会同时返回可用的 `presets` 列表。

### 缺陷库自动维护（可以放行时）

- **何时写入**：仅当本次判断为「可以放行」（没有 blocked / review 风险项），且从 diff 提取到功能更新时才写入缺陷档案；有风险项时不改动缺陷库。
- **整理内容**：按功能模块分组新增或更新 `kind: "update"` 的「功能更新记录」（`UPD-001` 起，无守卫规则），记录涉及文件（`glob`）、改动函数与新增 / 删除行摘要、更新时间、更新人员、产品版本与最近 8 条历史。
- **写入方式**：先写同目录临时文件再原子替换 `.regression-gate/bugs.json`；缺陷档案自身被改写产生的 git diff 会自动忽略。
- **去重**：同一份 diff 重复检测不会重复新增，判定为「可以放行：无需更新缺陷库」；`maintain: false` 可关闭自动维护，`updatedBy` / `version` 可指定更新人员与版本。
- 后续改动涉及已登记的功能更新文件时会进入「需复核」，提醒人工确认。

### 影响面与回归范围（Java）

check 默认顺带做调用链影响面分析（思路参考 JCCI）：改动行 → 所在 Java 方法 → 沿调用图向上找调用方 → Controller 上的 API 接口。

- 返回 `impact`：改动定位、受影响方法、受影响 API（含每条传播链，如 `PriceUtil.calcDiscount → CouponService.applyCoupon → OrderService.createOrder → OrderController.createOrder → POST /api/order/create`）；
- 缺陷函数处在影响链里但改动没落在它身上时，该条档案从「未受影响」提升为「待复核」（`impactRaised`），并附链路与相关接口；
- 报告新增「影响面与回归范围」章节，可直接当回归测试范围清单；
- 只解析 `.java`（跳过测试目录与构建目录）；非 Java 仓库自动跳过；`impact: false` 可关闭。

### 规则体检

缺陷库要长期维护。`regression_gate({ action: "validate" })` 在校验档案格式之外，还会对照当前仓库代码检查每条 `keep` 规则是否还对得上：

- `keep-missing`：keep 片段在该缺陷 glob 范围内的文件里找不到——修复代码可能被重构改名、功能下线，或 glob 写错；
- `glob-empty`：glob 在当前目录没匹配到任何文件，规则无法核实。

体检只读，自动跳过 `.git`、`node_modules`、构建产物、二进制与锁文件，缺陷档案自身不计入；`forbid` 规则不参与体检（旧写法本来就该消失）。

### 适用场景

- 提交前自查、合并请求评审、发版前检查；
- 重构大文件时确认没有删掉修复代码；
- 新人接手旧模块，快速知道哪些地方“动不得”。

### 注意

- 工具是静态规则比对与调用链启发式分析，不执行代码，结论需人工确认，不替代测试。
- 影响面分析不做完整类型推导：反射、动态代理、MQ、AOP、XML 配置的调用链识别不到，接口清单供参考。
- 判定「可以放行」且 `maintain` 未关闭时，会改写仓库里的缺陷档案 `.regression-gate/bugs.json` 以整理新增功能更新记录；不想写入时可传 `maintain: false`。
- 缺陷档案可以从网页版「回归闸门」的缺陷库导出备份，直接使用；插件内置缺陷库与网页版默认 20 条一致。
- 内置走查问题库的 glob 按 Spring Boot + Vue 通用结构拟定，接入具体仓库后请校准；内置库是静态数据，不会自动适配目录结构。
