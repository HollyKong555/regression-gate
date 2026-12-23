# 回归闸门

把“修过的 Bug”变成每次代码更新时的检查项：改代码前先看会不会把旧问题带回来。

## 安装

DeepSeek Harness 的插件包（bundle）。在 profile 中安装本目录即可：

```sh
dsh plugin --profile desktop add <本目录绝对路径>
```

安装后 Harness 会把 `dsh-plugin-regression-gate` 加入该 profile 的 `dsh.profile.bundles`，并在插件页显示为「回归闸门」。如果之前已经装过旧版本，替换本目录文件后重启一次 DeepSeek Harness 即可；如果对话里还看不到工具，重启 Harness 后新开一个对话。

要求 Harness 版本 `0.3.0-rc.3`（见 `package.json` 的 `peerDependencies`）。

## 它做什么

插件向 Agent 注册一个模型工具 `regression_gate`。Agent 在提交、合并、发版前调用它：

1. 读取仓库里的缺陷档案（默认 `.regression-gate/bugs.json`；仓库里还没有档案文件时，自动改用插件内置的最新成果缺陷库——走查问题库 WG-001 ~ WG-012 + 演示示例，共 20 条，详见「内置缺陷库与 init」）。每条档案记录一个历史 Bug：
   - 涉及哪些文件（`glob`，可细化到函数 `func`）；
   - `forbid` 规则：当初出问题的写法，**禁止再次出现在新增代码里**；
   - `keep` 规则：当初修复时加上的关键代码，**不得被删掉**；
   - 原症状、修复方式、复核建议，供人工判断。
2. 拿到本次变更的 `git diff`（或你直接贴的 unified diff 文本）。
3. 逐条比对，输出闸门初判（四类）：
   - **拦截（blocked）**：命中高危规则，必须逐项处理；
   - **需复核（review）**：没命中规则，但改动落在之前出过 Bug 的文件 / 函数里（或被 Java 影响链触达），需人工确认；
   - **可以放行（cleared）**：没有命中或触及任何已登记缺陷，但新增了缺陷 / 功能更新——自动把缺陷整理到缺陷库；
   - **可以放行（cleared）**：没有命中或触及任何已登记缺陷，无需更新缺陷库。
4. 给出一份可贴进评审的 Markdown 报告：命中位置（文件、行号、代码行）、未受影响的档案、缺陷库自动维护结果、未登记的变更文件。

### 判断规则与缺陷库自动维护

| 初判 | 触发条件 | 读法 | 缺陷库 |
|---|---|---|---|
| **已拦截 `blocked`** | 命中高危守卫规则（`forbid` 出现在新增行，或 `keep` 修复代码被删且未补回） | 必须逐项处理：判定为回归先修复再提交；确认误报的在评审记录说明理由后由人放行 | 不写入 |
| **需复核 `review`** | 没命中规则，但改动落在已登记缺陷（或功能更新记录）的文件 / 函数范围；或 Java 影响链触达了缺陷函数（`impactRaised`） | 人工按每条的复核建议确认后再放行 | 不写入 |
| **可以放行（已自动更新）`cleared`** | 没有命中或触及任何已登记缺陷，且从 diff 提取到新增的功能更新 | 无需人工确认，直接放行；自动维护结果附在 `maint` 与报告中 | **自动整理写入** |
| **可以放行（无需更新）`cleared`** | 没有命中或触及任何已登记缺陷，也没有可写入的功能更新（仅改文档 / 测试 / 格式，或同一份 diff 已整理过） | 直接放行 | 无需更新 |

「自动整理写入」的具体行为：

- 从 diff 提取代码文件改动（跳过文档、测试、构建目录；支持 js/ts/vue/java/kt/py/go/rs/cs/sql/html/css/xml 等），按功能模块（目录名或去掉后缀的类名/文件名）分组，生成摘要：涉及文件数、`+/-` 行数、改动函数、关键新增/删除行；
- 按功能模块在缺陷库里新增或更新 **功能更新记录**（`kind: "update"`，编号 `UPD-001` 起，无守卫规则），记录 `glob`（本次涉及的文件，最多 12 个；更新时最多 20 个）、更新时间、更新人员（`updatedBy`，缺省时尝试从 diff 的 `From/Author` 行提取，否则记「未填写」）、产品版本（`version`，默认「未标注」）、更新摘要 `updateSummary`、最近变更指纹 `lastHash` 与最近 8 条 `history`；
- 写回缺陷档案 `.regression-gate/bugs.json`（先写同目录临时文件再原子替换）；新增记录同时作为「未受影响」并入本次结果，其覆盖文件从「未登记的变更文件」里移除；
- 后续改动涉及这些文件时会进入「需复核」，提醒人工确认是否影响该功能；
- 同一份 diff 重复检测不会重复新增（按 `lastHash` 去重，结果为「可以放行：无需更新缺陷库」）；缺陷档案自身被改写产生的 git diff 会被自动忽略，不计入待检测代码；
- 传入 `maintain: false` 可关闭自动维护（只检测不写档案，结果里 `maint.skipped = true`）；`updatedBy` / `version` 可显式指定更新人员与产品版本。

### 内置缺陷库与 init（开箱即用）

插件内置了回归阀门最新成果缺陷库（`lib/presets.js`，与网页版默认缺陷库、`examples/bugs.walkthrough.json` 保持同步），装好就能用，不必先手工建档案：

| preset | 内容 | 条数 / 规则 |
|---|---|---|
| `default` | 默认内置缺陷库 = 走查问题库 + 演示示例（对应网页版默认的 20 条） | 20 条 / 44 条规则 |
| `walkthrough` | 走查问题库：从 135 条系统走查问题归纳的 12 类复发模式（WG-001 ~ WG-012） | 12 条 / 32 条规则 |
| `demo` | 演示示例（优惠券门槛、软删列表、超卖库存、登录失败计数等） | 8 条 / 12 条规则 |

行为规则：

- **自动回退**：`check` / `list` 没有传 `preset`、也没传 `registry`，且工作区缺 `.regression-gate/bugs.json` 时，自动使用内置 `default` 缺陷库检测（结果里 `registry.source = "preset"`、`registry.preset = "default"`，报告头部会注明；不会创建档案文件，也不做自动维护）；
- **显式选库**：`preset: "walkthrough"` / `"demo"` / `"default"` 直接用内置库检测，优先级高于 `registry`；传了 `registry` 指定路径但文件不存在时仍然报错，不会被内置库兜底；
- **落盘成档案**：`action: "init"` 把内置库写入 `.regression-gate/bugs.json`（预热 `preset` 默认 `default` 20 条；`preset: "walkthrough"` 写入 12 条走查问题库；`registry` 可改路径）。文件已存在时默认报错不覆盖，传 `force: true` 才覆盖；写入后可 `git add` 提交，之后 `check` 就走档案文件并支持自动维护；
- **自动维护边界**：使用内置库（`preset` 或自动回退）时没有可写回的档案文件，本次跳过自动维护（`maint.skipped = true`、`maint.skippedReason = "builtin"`）；要自动整理新增功能更新，请先 `init` 生成档案；
- **示例补丁**：`examples/walkthrough.patch` 配合 `walkthrough`（或 `default`）内置库一次命中全部 12 类模式（12 条高危），可用来验证插件/规则是否正常。

```js
regression_gate({ action: "init" })                          // 写入默认内置缺陷库（20 条）到 .regression-gate/bugs.json
regression_gate({ action: "init", preset: "walkthrough" })   // 只写入走查问题库（12 条）
regression_gate({ preset: "walkthrough", diff: "..." })      // 不落盘，直接用内置走查库检测
regression_gate({ action: "list", preset: "demo" })          // 查看内置演示库（并返回 presets 列表）
```

### 影响面分析（Java，默认开启）

check 时还会顺带做一层**调用链影响面分析**（思路参考开源项目 JCCI）：把改动行定位到 Java 方法，沿调用关系向上找调用方，直到 Controller 上的 API 接口。返回与报告里会多出：

- **改动定位**：改动落在哪些方法上（`Class.method`、文件、行号）；
- **受影响 API**：建议回归的接口范围，以及每个接口从改动点到接口的完整传播链（`A.x → B.y → CController.z → POST /api/...`）；
- **间接触达的缺陷条目**：改动没落在缺陷函数上，但缺陷函数处在影响链里时，该条目从「未受影响」提升为「待复核」（`impactRaised`），并附链路与相关接口；
- 字段/实体类级别的改动会扩散到该类自身方法与引用该类的代码；支持同类调用、`变量.方法()`（按字段/参数/局部变量类型）、`类名.静态方法()`、继承、接口实现（`@Override` / `implements`）。

只解析 `.java` 文件（跳过 `src/test`、`test` 与构建目录）。非 Java 仓库会自动跳过并在报告里注明「影响面：未分析」；不想扫描源码可传 `impact: false`。它是静态文本分析，不是完整类型推导：反射、动态代理、MQ、AOP、XML 配置的调用链识别不到。

## 怎么用

在对话里直接说就行，例如：

- “提交前帮我跑一下回归闸门”
- “检查一下当前改动会不会让之前修好的优惠券门槛校验失效”
- “先看看我改的这几个文件有没有碰到历史 Bug”

也可以明确指定范围：

- 对比工作区未提交改动（默认）：`regression_gate()` → `git diff HEAD`
- 对比分支：`regression_gate({ base: "origin/main", head: "HEAD" })` → `git diff origin/main...HEAD`
- 直接贴 diff：`regression_gate({ diff: "..." })`
- 关闭影响面扫描（只看规则比对）：`regression_gate({ impact: false })`
- 关闭缺陷库自动维护（只看结果、不写档案）：`regression_gate({ maintain: false })`
- 指定更新人员 / 产品版本：`regression_gate({ updatedBy: "张三", version: "v3.2.1" })`
- 把内置缺陷库写成可维护的档案：`regression_gate({ action: "init" })`（默认 20 条；`preset: "walkthrough"` 只写 12 条走查问题库；已存在需覆盖时传 `force: true`）
- 用内置缺陷库直接检测（不写文件）：`regression_gate({ preset: "walkthrough" })` / `regression_gate({ preset: "default" })`
- 列出档案：`regression_gate({ action: "list" })`（同时返回可用的 `presets` 列表）
- 校验档案并做规则体检：`regression_gate({ action: "validate" })`（只读扫描仓库，检查每条 keep 规则是否还能在当前代码里找到；找不到或 glob 没匹配到文件会提示可能已失效）

## 缺陷档案格式

默认路径为仓库根目录的 `.regression-gate/bugs.json`，顶层是数组（也接受 `{ "bugs": [...] }`）：

```json
[
  {
    "id": "BUG-1042",
    "title": "优惠券门槛未校验",
    "glob": "src/coupon/**",
    "func": "applyCoupon",
    "sev": "high",
    "date": "2026-11-03",
    "symptom": "订单金额低于券门槛仍能抵扣，造成资损。",
    "fix": "在 applyCoupon 中先校验门槛，不满足直接抛 COUPON_THRESHOLD。",
    "test": "用 100 元门槛券下 80 元订单，应返回 COUPON_THRESHOLD。",
    "rules": [
      { "type": "forbid", "re": false, "p": "const discount = coupon.amount;" },
      { "type": "keep", "re": false, "p": "if (order.amount < coupon.threshold) throw new BizError('COUPON_THRESHOLD')" }
    ]
  }
]
```

字段说明：

| 字段                         | 必填 | 含义                                                              |
| -------------------------- | -- | --------------------------------------------------------------- |
| `id`                       | 是  | 缺陷编号，唯一（自动维护的功能更新记录为 `UPD-001` 起）                                 |
| `title`                    | 是  | 一句话描述                                                           |
| `rules`                    | 是  | 至少一条守卫规则；`kind: "update"` 的功能更新记录可为空数组                                    |
| `glob`                     | 否  | 适用范围，逗号或空格分隔多个模式；支持 `*`、`**`、`?`；留空表示所有文件                       |
| `func`                     | 否  | 函数 / 类名。命中规则时无需看它；未命中规则时用它判断改动是否落在该函数（hunk header 含该名，或改动行里出现定义：JS/TS、Python/Ruby、Kotlin/Swift、Rust、Go、Java/Dart/C#/C++、Objective-C 的常见写法；只有调用不算）；影响面分析里支持 `方法名` 或 `Class.方法名`（可逗号分隔），用来判断影响链是否触达该缺陷 |
| `sev`                      | 否  | `high` / `mid` / `low`，默认 `mid`，只影响排序与展示                        |
| `symptom` / `fix` / `test` | 否  | 原症状、修复方式、复核建议；`test` 会显示在风险卡与报告里                                |
| `kind`                     | 否  | `defect`（默认，历史缺陷档案）或 `update`（缺陷库自动维护生成的功能更新记录，无守卫规则）           |
| `featureKey` / `lastHash` / `updateSummary` / `history` | 否 | 功能更新记录自动维护用：功能模块键、最近一次 diff 指纹（重复检测去重）、更新摘要、最近 8 条更新历史 |
| `version` / `updatedBy` / `updatedAt` | 否 | 缺陷库自动维护写入的更新信息：产品版本、更新人员、更新时间                         |
| `rules[].type`             | 是  | `forbid`（禁用写法）或 `keep`（必须保留的修复代码）                               |
| `rules[].p`                | 是  | 匹配文本片段；`re: true` 时为正则（不区分大小写）                                  |
| `rules[].re`               | 否  | 是否按正则解释，默认 `false`                                              |

规则语义（与网页版「回归闸门」完全一致）：

- `forbid` 只检查**新增行**。删除行里出现禁用写法不算风险。
- `keep` 检查**删除行**：修复代码被删且同文件新增行里没有补回（视为搬移/重排）→ 高危；整个文件被删也按高危处理。
- 没有命中规则，但变更落在该缺陷的 `glob`（及 `func`）范围内 → 待复核。
- 规则命中位置上方的 `glob` 不匹配 → 该档案完全不受影响（safe）。
- 功能更新记录（`kind: "update"`，`func` 留空）：后续改动落在其 `glob` 内且不是当初生成它的同一份 diff → 待复核，提醒人工确认是否影响该功能；规则体检跳过它（无 keep 规则可查）。

### 自带示例档案

插件已内置走查问题库（12 条 / 32 条规则）与演示示例（8 条）为预设缺陷库（`lib/presets.js`），可直接 `init` 落盘或 `preset` 调用；`examples/` 下是同样的示例文件（可复制为仓库的 `.regression-gate/bugs.json`，也可导入网页版）：

| 文件 | 内容 |
|---|---|
| `examples/bugs.example.json` | 2 条虚构示例（优惠券门槛、软删订单），用于了解字段与规则语义 |
| `examples/bugs.walkthrough.json` | 从 135 条走查问题（路线保障系统、资产系统等 3 个系统）归纳出的 12 类复发模式：WG-001 列表缺状态/软删过滤、WG-002 时间筛选缺校验、WG-003 前后端字段契约不一致、WG-004 权限/登录态控制缺失、WG-005 展示样式与适配、WG-006 必填校验不一致、WG-007 提交报错/错误处理不当、WG-008 状态映射与统计口径、WG-009 页面缓存/筛选残留、WG-010 Mock/假数据残留、WG-011 功能未实现占位、WG-012 数据库字段约束收紧 |
| `examples/walkthrough.patch` | 配套示例 diff（Java Mapper/Controller + Vue + JS + SQL），一次命中 WG-001 ~ WG-012 全部 12 类模式，可用于验证档案与演示报告 |

`bugs.walkthrough.json` 的 `glob` / `func` 按 Spring Boot + Vue 常见结构拟定为通用模板（`func` 留空表示 glob 内任意改动都会进入「待复核」）；接入具体仓库后请按实际路径与类名/方法名校准，再跑一次 `validate` 体检 `keep` 规则。

## 和网页版的关系

网页版（`regression-gate/index.html`）适合手动粘贴 diff、逐项点“确认无影响 / 判定为回归”做人工放行；插件版把同一个引擎交给 Agent，在对话里自动跑检查并输出报告。两边的缺陷档案格式相同，网页版「导出备份」得到的 JSON 可以直接保存为 `.regression-gate/bugs.json`；插件内置的默认缺陷库（走查 12 条 + 演示 8 条，共 20 条）与网页版默认内置库一致，`examples/walkthrough.patch` 也与网页版「走查示例变更」对应。

## 边界

- 纯静态规则比对：**不执行代码**，给的是线索不是“功能一定坏了”。
- 正则/片段靠人写对，所以保留了文件与函数级别的“待复核”兜底。
- 影响面分析（Java）是轻量语法解析 + 调用图传播的启发式结果：不是 AST 级精确解析，接收者类型解析不到的调用（外部库、链式调用中间结果等）不连边；受影响 API 清单供划定回归范围参考，仍需人确认。
- 缺陷库自动维护只会在「可以放行」时写入 `.regression-gate/bugs.json`（可用 `maintain: false` 关闭）；自动生成的功能更新记录不含守卫规则，摘要来自 diff 文本启发式提取，需要时请人工补充或校准 `glob`。
- 内置缺陷库（走查问题库 WG-001 ~ WG-012）的 `glob` 按 Spring Boot + Vue 常见结构拟定，接入具体仓库后请按实际目录与类名/方法名校准，再用 `validate` 体检 keep 规则；内置库是静态数据，不会自动适配你的仓库结构。
- 结论需人工确认；不替代单元测试、类型检查与代码评审。
