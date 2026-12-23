/**
 * 内置缺陷库（回归阀门成果）：插件开箱即用，不依赖仓库里已有的 .regression-gate/bugs.json。
 *
 * - WALKTHROUGH_BUGS：走查问题库 WG-001 ~ WG-012（12 类复发模式，32 条规则）
 *   来自《路线保障系统-资产系统_测试问题汇总》135 条走查问题的归纳；
 *   与 regression-gate/index.html 内嵌的 WALKTHROUGH_BUGS、examples/bugs.walkthrough.json 保持同步。
 * - DEMO_BUGS：演示示例 8 条（BUG-1042 ~ BUG-1110），配套网页版「载入演示变更」。
 * - DEFAULT_BUGS：默认内置缺陷库 = 走查问题库 + 演示示例（20 条），对应网页版默认缺陷库（20 条）。
 *
 * 纯数据、无依赖。getPresetBugs 返回深拷贝，调用方可以放心修改条目（如自动维护追加 UPD-xxx）。
 */
export const WALKTHROUGH_BUGS = [
  {
    "id": "WG-001",
    "title": "列表查询遗漏状态/软删过滤",
    "category": "查询过滤",
    "glob": "**/*Mapper.xml **/*Mapper.java **/mapper/** **/service/**",
    "func": "",
    "sev": "high",
    "date": "2026-12-19",
    "source": "资产系统 v7.1.0 R18/R43/R83；交警基础设施 R81/R97（另含通用软删过滤）",
    "symptom": "已完结工单仍出现在“我的待办”；首页工单列表不显示“待审核”工单；新建工单在列表查不到；使用年限告警统计有数据但列表为空。",
    "fix": "列表/分页/统计查询统一带状态与软删条件（deleted_at IS NULL / is_deleted = 0），状态取值与前端传参、字典定义对齐；查不到时返回空列表并给空态。",
    "test": "构造已完结、已软删、待审核三类工单：待办列表不出现已完结，首页列表出现待审核，软删记录任何列表都查不到；新建工单保存后立即出现在对应状态列表。",
    "rules": [
      {
        "type": "keep",
        "re": true,
        "p": "deleted_at\\s+is\\s+null|is_deleted\\s*=\\s*0|delete_flag\\s*=\\s*0|\\bdeleted\\s*=\\s*0"
      },
      {
        "type": "forbid",
        "re": true,
        "p": "\\b(?:selectList|selectPage|list|page)\\s*\\(\\s*null\\s*[,)]"
      },
      {
        "type": "forbid",
        "re": true,
        "p": "new\\s+(?:QueryWrapper|LambdaQueryWrapper)\\s*<[^>]+>\\s*\\(\\s*\\)\\s*\\)\\s*;?"
      }
    ]
  },
  {
    "id": "WG-002",
    "title": "时间/筛选条件未生效或缺少先后校验",
    "category": "查询过滤与校验",
    "glob": "**/*.vue **/*.js **/*.ts **/controller/** **/service/**",
    "func": "",
    "sev": "mid",
    "date": "2026-12-19",
    "source": "资产系统 v7.1.0 R21/R50/R54；交警基础设施 R81",
    "symptom": "时间筛选选择后没有触发接口请求；工单管理筛选条件前端传了值但后端没过滤；开始时间晚于结束时间仍可查询；下拉分页一直显示加载中。",
    "fix": "时间/筛选变更后统一触发查询；查询前校验开始时间不晚于结束时间并提示；后端对非空筛选条件拼装 where；分页到末页时结束加载状态。",
    "test": "开始时间晚于结束时间时提示且不发请求；修改任一筛选项列表立即刷新；传 status/日期区间后返回条数与明细均满足条件；翻到最后一页加载提示消失。",
    "rules": [
      {
        "type": "keep",
        "re": true,
        "p": "\\.isAfter\\s*\\(|\\.isBefore\\s*\\(|(?:^|[^A-Za-z])(?:start|begin)\\w*\\s*(?:>|>=)\\s*(?:end|finish)\\w*|(?:end|finish)\\w*\\s*(?:<|<=)\\s*(?:start|begin)\\w*"
      },
      {
        "type": "keep",
        "re": true,
        "p": "finished\\s*=\\s*true|hasMore\\s*=\\s*false|noMore\\s*=\\s*true|loading\\.value\\s*=\\s*false"
      }
    ]
  },
  {
    "id": "WG-003",
    "title": "前后端字段名/码值契约不一致",
    "category": "字段契约",
    "glob": "**/dto/** **/vo/** **/entity/** **/*.vue **/*.js **/*.ts",
    "func": "",
    "sev": "high",
    "date": "2026-12-19",
    "source": "资产系统 v7.1.0 R36/R39/R40/R55/R56/R67；路线保障系统 R31",
    "symptom": "移动端修改维保公司传 maintainId 而 PC 详情按 maintainName 展示导致显示不正确；接口返回 type/organizationCode/useStatus 等码值，前端未翻译直接展示或未适配；roleid 为 null 导致无法判断角色；外部单位入参枚举“综合医院”应为“医疗;综合医院”。",
    "fix": "提交与回显统一同一字段名与含义，外键展示统一转名称；码值统一走字典/枚举翻译；可空标识字段判空并兜底；入参枚举以接口契约为准。",
    "test": "移动端修改维保公司后 PC 详情显示新值；巡检项展示名称而非编码；角色字段为空不报错；“医疗;综合医院”入参能查出单位下拉。",
    "rules": [
      {
        "type": "forbid",
        "re": true,
        "p": "\\b(?:status|type|state|useStatus|roleId|roleid|organizationCode|orgCode|manageOrganization)\\s*(?:===?|!==?|==|!=)\\s*(?:['\\\"]\\d+['\\\"]|\\d+)\\b"
      },
      {
        "type": "keep",
        "re": true,
        "p": "dictType|getDictLabel|selectDictLabel|useDict|DICT_|statusMap|statusTextMap|STATUS_LABEL|STATUS_TEXT|formatStatus|labelOf\\s*\\("
      }
    ]
  },
  {
    "id": "WG-004",
    "title": "权限/角色与登录态控制缺失或与 PC 不一致",
    "category": "权限与登录态",
    "glob": "**/*.vue **/*.js **/*.ts **/store/** **/router/** **/controller/** **/service/**",
    "func": "",
    "sev": "high",
    "date": "2026-12-19",
    "source": "路线保障系统 R38；资产系统 v7.0.0 R11、v7.1.0 R25/R33/R38/R44/R47/R62",
    "symptom": "查看页/用户中心等只读页面编辑按钮仍可点；管理员无签收权限、维保公司角色缺少指派人选项或多出创建工单入口；移动端按钮权限与 PC/文档不一致；退出登录未调 UC 接口、登录失效未跳登录页；token 写死 ops_admin 导致越权。",
    "fix": "权限统一按权限码/角色校验（不写死角色名与 token）；按钮与菜单按权限渲染，后端接口同步鉴权；退出登录与 401 统一清理 token 并跳转登录页。",
    "test": "管理员/维保公司/交警账号分别登录，核对按钮、菜单、可操作数据与 PC 一致；退出后 token 清空并回登录页；未登录访问受保护路由被拦截。",
    "rules": [
      {
        "type": "forbid",
        "re": true,
        "p": "\\btoken\\s*[:=]\\s*['\\\"][A-Za-z0-9_\\-\\.]{6,}['\\\"]|\\bops_admin\\b"
      },
      {
        "type": "forbid",
        "re": true,
        "p": "\\b(?:role|roleId|roleid|userType|userRole)\\s*(?:===?|!==?|==|!=)\\s*['\\\"](?:admin|ops_admin|管理员|维保公司|维修人员)['\\\"]"
      },
      {
        "type": "keep",
        "re": true,
        "p": "@PreAuthorize|hasPermi|checkPermi|hasRole|hasAuthority|permissions?\\s*[:=]|roles\\s*:\\s*\\["
      },
      {
        "type": "keep",
        "re": true,
        "p": "removeToken\\s*\\(|clearToken\\s*\\(|logout[^\\n]{0,60}(?:token|resetState|UC)"
      },
      {
        "type": "keep",
        "re": true,
        "p": "router\\.replace\\s*\\(\\s*['\\\"][^'\\\"]*login|location\\.href\\s*=\\s*['\\\"][^'\\\"]*login|next\\s*\\(\\s*['\\\"]\\/login"
      }
    ]
  },
  {
    "id": "WG-005",
    "title": "展示样式/长文本/小屏适配不足",
    "category": "展示与适配",
    "glob": "**/*.vue **/*.scss **/*.css **/*.less",
    "func": "",
    "sev": "low",
    "date": "2026-12-19",
    "source": "路线保障系统 R12/R39；资产系统 v7.0.0 R5/R6、v7.1.0 R12/R28/R51/R53/R61/R68；长春 R69-R76",
    "symptom": "长内容蓝色条变短/信息显示不完整/出现多余省略点；时间筛选框放不下日期时间；小屏下多出三个点；字号偏小；页面标题与设计不符。",
    "fix": "长文本自适应（不写死宽度、超长换行或省略并带 title）；筛选控件给足宽度；按断点做响应式；字号不小于设计规范；标题按设计统一。",
    "test": "375px 与设计分辨率下检查长内容、时间筛选框、弹窗标题：不截断错位、不溢出、字号符合设计稿。",
    "rules": [
      {
        "type": "forbid",
        "re": true,
        "p": "font-size\\s*:\\s*(?:[0-9]|1[0-1])(?:px|rpx)\\b"
      },
      {
        "type": "forbid",
        "re": true,
        "p": "text-overflow\\s*:\\s*clip"
      }
    ]
  },
  {
    "id": "WG-006",
    "title": "必填校验/标识前后端不一致",
    "category": "表单校验",
    "glob": "**/*.vue **/*.js **/*.ts **/dto/** **/controller/**",
    "func": "",
    "sev": "mid",
    "date": "2026-12-19",
    "source": "资产系统 v7.1.0 R29；交警基础设施 R86/R96",
    "symptom": "移动端必填字段与 PC 不一致且缺校验；电子警察“国际编码不能为空”但页面没有必填标识；设备分组必填但表单未体现。",
    "fix": "表单 rules/required 与接口 @NotBlank/@NotNull 同源对齐；动态显示隐藏字段时同步切换必填标识与校验；保存前统一走校验。",
    "test": "缺失必填字段提交时前端标红且不调接口；绕过前端直接调接口返回参数错误。",
    "rules": [
      {
        "type": "keep",
        "re": true,
        "p": "required\\s*:\\s*true|@NotBlank|@NotNull|@NotEmpty"
      },
      {
        "type": "forbid",
        "re": true,
        "p": "rules\\s*[:=]\\s*\\{\\s*\\}|rules\\s*[:=]\\s*\\[\\s*\\]"
      },
      {
        "type": "forbid",
        "re": true,
        "p": "(?:handleSave|handleSubmit|submitForm|saveForm|onSubmit|add|save|update|create)\\w*\\s*\\([^)]*\\)\\s*\\{[^\\n]{0,120}\\.(?:insert|updateById|save|add)\\s*\\("
      }
    ]
  },
  {
    "id": "WG-007",
    "title": "提交保存报错/错误处理与业务结果不符",
    "category": "提交与异常处理",
    "glob": "**/*.vue **/*.js **/*.ts **/controller/** **/service/**",
    "func": "",
    "sev": "mid",
    "date": "2026-12-19",
    "source": "路线保障系统 R8/R30；资产系统 v7.1.0 R7/R15/R31/R32/R35/R66；交警基础设施 R80/R87/R90/R92/R93",
    "symptom": "编辑保存控制台报错；选择设备位置后报“设施编码生成失败”；审核/新增项目/字典/定时巡检保存失败；上传附件未生效；领用 1 件库存未减却提示“入库成功”。",
    "fix": "接口异常统一捕获并提示可读错误，禁止空 catch 吞异常或异常分支仍提示成功；领用等库存操作按返回值扣减并提示与动作一致的文案；上传后以返回结果刷新回显。",
    "test": "接口 500/断网时页面有明确错误提示且不显示成功；领用 1 件库存减 1 且提示“领用成功”；上传附件后详情可见。",
    "rules": [
      {
        "type": "forbid",
        "re": true,
        "p": "catch\\s*\\([^)]*\\)\\s*\\{\\s*\\}"
      },
      {
        "type": "forbid",
        "re": true,
        "p": "(?:领用|出库)[^\\n]{0,40}['\\\"][^'\\\"]*入库成功[^'\\\"]*['\\\"]"
      },
      {
        "type": "keep",
        "re": true,
        "p": "(?:ElMessage|Message|toast|showToast|message)\\.(?:error|warning)\\s*\\("
      }
    ]
  },
  {
    "id": "WG-008",
    "title": "状态文案映射与统计口径不统一",
    "category": "状态与统计口径",
    "glob": "**/*.js **/*.ts **/service/** **/mapper/** **/*Mapper.xml",
    "func": "",
    "sev": "mid",
    "date": "2026-12-19",
    "source": "资产系统 v7.1.0 R17/R26/R27/R42/R52/R57/R65；交警基础设施 R81/R97",
    "symptom": "同一工单首页与查询页状态文案不一致（应为已完结）；切换维保公司账号签收后状态直接变已完成且无处理进度；首页设施数与考核管理差一个、巡检任务工单数量不对；完好率取值不正确；多发点位应按累计故障数量展示并排序。",
    "fix": "状态码到文案统一收口到字典/枚举，多端多页面共用；统计口径集中到一个查询，明确分类与计数条件，排序字段与展示字段一致。",
    "test": "同一工单在首页/列表/详情文案一致；首页设施数等于考核管理逐项相加；构造历史故障验证累计数与排序；完好率与手工计算一致。",
    "rules": [
      {
        "type": "forbid",
        "re": true,
        "p": "(?:status|state|type|Status)\\s*(?:===?|!==?|==|!=)\\s*['\\\"]?\\d+['\\\"]?\\s*\\?\\s*['\\\"][^'\\\"]+['\\\"]"
      },
      {
        "type": "forbid",
        "re": true,
        "p": "['\\\"](?:已处理|已完成|已完结|待审核|待派单|处理中)['\\\"]"
      },
      {
        "type": "keep",
        "re": true,
        "p": "statusMap|STATUS_MAP|STATUS_LABEL|STATUS_TEXT|StatusEnum|enum\\s+Status|getStatusName|dictType"
      }
    ]
  },
  {
    "id": "WG-009",
    "title": "页面缓存/筛选状态残留与重复请求",
    "category": "缓存与状态残留",
    "glob": "**/*.vue **/*.js **/*.ts **/router/**",
    "func": "",
    "sev": "mid",
    "date": "2026-12-19",
    "source": "资产系统 v7.1.0 R14/R46/R59",
    "symptom": "切回首页后页面没有刷新；筛选项选中状态切换页面后一直保持；请求重复字典接口导致前端框架报错。",
    "fix": "返回页面时在 onActivated/onShow/路由钩子里按需刷新；筛选条件只保留当前页并在离开/重置时清理；字典请求做去重与缓存。",
    "test": "首页→其他页→返回首页数据为最新；离开筛选页再进入选中态重置；控制台无重复字典请求与框架报错。",
    "rules": [
      {
        "type": "keep",
        "re": true,
        "p": "onActivated\\s*\\(|activated\\s*\\(|onShow\\s*\\(|beforeRouteEnter|watch\\s*:\\s*\\{\\s*['\\\"]?\\$route"
      },
      {
        "type": "forbid",
        "re": true,
        "p": "localStorage\\.(?:setItem|getItem)\\s*\\(\\s*['\\\"][^'\\\"]*(?:filter|search|query|condition|param)"
      }
    ]
  },
  {
    "id": "WG-010",
    "title": "Mock/静态假数据与失效菜单残留",
    "category": "Mock与残留",
    "glob": "**/*.vue **/*.js **/*.ts **/*.json **/router/**",
    "func": "",
    "sev": "mid",
    "date": "2026-12-19",
    "source": "资产系统 v7.0.0 R10、v7.1.0 R47/R48/R63；交警基础设施",
    "symptom": "备品配件列表遗留假数据；故障列表切换状态时静态数据未删除；已删除的巡检指标菜单仍可进入并报错；token 写死测试账号。",
    "fix": "上线前清理 mock/静态数据与调试写死值；删除功能同时移除菜单与路由；数据一律来自接口。",
    "test": "全局搜索假数据/mock/写死账号为 0；切换列表状态无旧数据；已删除菜单不可见不可访问。",
    "rules": [
      {
        "type": "forbid",
        "re": true,
        "p": "(?:mockList|staticList|staticData|mockData|假数据|mock数据|测试数据)"
      },
      {
        "type": "forbid",
        "re": true,
        "p": "\\b(?:TODO|FIXME)\\b[^\\n]*(?:删除|去掉|remove|临时|写死)"
      }
    ]
  },
  {
    "id": "WG-011",
    "title": "功能入口与接口能力不匹配/未实现占位",
    "category": "功能未实现",
    "glob": "**/*.vue **/*.js **/*.ts",
    "func": "",
    "sev": "low",
    "date": "2026-12-19",
    "source": "路线保障系统 R2（地图图层）；资产系统 v7.0.0 R2/R9、v7.1.0 R22/R23/R24；交警基础设施 R79/R88/R94/R95",
    "symptom": "页面出现批量导入/导出/水印/多选等入口但后端接口不支持；地图图层/定位未对接；多处 TODO 占位。",
    "fix": "入口与接口能力对齐（不支持则不展示或置灰并说明）；未完成功能不把 TODO 带进发布分支；地图等外部对接要有降级提示。",
    "test": "逐项核对页面入口均有可用接口；点击任意按钮无“未实现”占位与静默失败；地图未加载时有空态提示。",
    "rules": [
      {
        "type": "forbid",
        "re": true,
        "p": "(?:批量|batch)[A-Za-z]*(?:Confirm|Cancel|Delete|Import|Export)\\w*\\s*\\([^)]*\\)\\s*\\{[^\\n]{0,100}(?:TODO|待实现|未实现|暂不支持|mock)"
      },
      {
        "type": "forbid",
        "re": true,
        "p": "(?:待实现|未实现|暂不支持|占位数据|先写死)"
      }
    ]
  },
  {
    "id": "WG-012",
    "title": "数据库字段约束放宽后又收紧/SQL 未发布",
    "category": "发布与Schema",
    "glob": "**/*.sql",
    "func": "",
    "sev": "mid",
    "date": "2026-12-19",
    "source": "路线保障系统 R37（t_security_police_vehicle_resources.duty_name 允许 NULL）",
    "symptom": "警车资源配置保存失败，需发布 SQL 将 duty_name 改为允许 NULL；发版未带 SQL 导致现场功能不可用。",
    "fix": "放宽字段约束的 ALTER 语句随代码一起入库发布；后续变更不得再次收紧为 NOT NULL。",
    "test": "执行发版脚本后保存警车资源成功；duty_name 为空不再报错。",
    "rules": [
      {
        "type": "keep",
        "re": true,
        "p": "alter\\s+table\\s+t_security_police_vehicle_resources\\s+modify\\s+duty_name"
      },
      {
        "type": "forbid",
        "re": true,
        "p": "duty_name\\s+[a-z]+\\(\\d+\\)\\s+not\\s+null"
      },
      {
        "type": "forbid",
        "re": true,
        "p": "alter\\s+table\\s+\\w+\\s+modify\\s+\\w+\\s+[a-z]+\\(\\d+\\)\\s+not\\s+null"
      }
    ]
  }
];

export const DEMO_BUGS = [
  {
    "id": "BUG-1042",
    "title": "优惠券门槛未校验",
    "glob": "src/coupon/**",
    "func": "applyCoupon",
    "sev": "high",
    "date": "2026-11-03",
    "symptom": "订单金额低于券门槛仍能抵扣，造成资损。",
    "fix": "在 applyCoupon 中先校验门槛，不满足直接抛 COUPON_THRESHOLD。",
    "test": "用 100 元门槛券下 80 元订单，应提示不满足门槛，下单接口返回 COUPON_THRESHOLD。",
    "rules": [
      {
        "type": "forbid",
        "re": false,
        "p": "const discount = coupon.amount;"
      },
      {
        "type": "keep",
        "re": false,
        "p": "if (order.amount < coupon.threshold) throw new BizError('COUPON_THRESHOLD')"
      }
    ]
  },
  {
    "id": "BUG-1057",
    "title": "已软删除订单仍出现在列表",
    "glob": "src/order/list*.js",
    "func": "listOrders",
    "sev": "high",
    "date": "2026-11-08",
    "symptom": "客服在订单列表看到已软删除的订单并重复操作。",
    "fix": "订单列表查询统一追加 deleted_at IS NULL 过滤。",
    "test": "把一笔订单 deleted_at 置为当前时间，刷新列表和后台筛选都应查不到它。",
    "rules": [
      {
        "type": "forbid",
        "re": true,
        "p": "FROM\\s+orders\\b(?!.*deleted_at)"
      },
      {
        "type": "keep",
        "re": false,
        "p": "deleted_at IS NULL"
      }
    ]
  },
  {
    "id": "BUG-1061",
    "title": "并发下单超卖库存",
    "glob": "src/inventory/**",
    "func": "deductStock",
    "sev": "high",
    "date": "2026-11-15",
    "symptom": "秒杀时库存被扣成负数，超卖 12 单。",
    "fix": "扣减改为带 qty >= ? 条件的单条 UPDATE，用影响行数判断成败。",
    "test": "库存剩 1 件时并发提交 2 单，应只有 1 单成功、库存为 0。",
    "rules": [
      {
        "type": "forbid",
        "re": true,
        "p": "qty\\s*=\\s*qty\\s*-\\s*\\?(?!.*qty\\s*>=)"
      },
      {
        "type": "keep",
        "re": false,
        "p": "AND qty >= ?"
      }
    ]
  },
  {
    "id": "BUG-1073",
    "title": "登录成功后失败次数未清零",
    "glob": "src/auth/**",
    "func": "login",
    "sev": "mid",
    "date": "2026-11-21",
    "symptom": "用户输错 4 次后输对 1 次，再登录仍被要求验证码。",
    "fix": "登录成功分支调用 resetLoginFailures(user.id) 清零计数。",
    "test": "连续输错 4 次、输对 1 次，退出后重新登录不应触发验证码。",
    "rules": [
      {
        "type": "keep",
        "re": false,
        "p": "resetLoginFailures("
      }
    ]
  },
  {
    "id": "BUG-1088",
    "title": "导出 CSV 未转义逗号",
    "glob": "src/report/export.js",
    "func": "toCsvRow",
    "sev": "mid",
    "date": "2026-11-27",
    "symptom": "导出文件里备注含逗号，导致整行列错位。",
    "fix": "toCsvRow 内所有字段经 escapeCsv 转义。",
    "test": "备注填「a,b」的订单导出后，该单元格应被双引号包裹且列数不变。",
    "rules": [
      {
        "type": "keep",
        "re": false,
        "p": "escapeCsv("
      }
    ]
  },
  {
    "id": "BUG-1095",
    "title": "退款成功后库存未恢复",
    "glob": "src/order/refund.js",
    "func": "refundOrder",
    "sev": "mid",
    "date": "2026-12-02",
    "symptom": "订单退款后商品库存没有加回来。",
    "fix": "退款事务内调用 restock(order.items) 回补库存。",
    "test": "下单扣减 1 件后发起全额退款，再查库存应 +1。",
    "rules": [
      {
        "type": "keep",
        "re": false,
        "p": "restock(order.items)"
      }
    ]
  },
  {
    "id": "BUG-1102",
    "title": "时区导致日结日期偏移",
    "glob": "src/finance/**",
    "func": "settleDate",
    "sev": "mid",
    "date": "2026-12-09",
    "symptom": "零点后的订单被算进前一天，日结报表差一天。",
    "fix": "结算日统一按 Asia/Shanghai 时区取日期，禁止用 toISOString 截断。",
    "test": "23:59:59 与 00:00:01 的两笔订单（东八区）应分别落入不同的结算日。",
    "rules": [
      {
        "type": "forbid",
        "re": true,
        "p": "toISOString\\(\\)\\.slice\\(0,\\s*10\\)"
      },
      {
        "type": "keep",
        "re": false,
        "p": "Asia/Shanghai"
      }
    ]
  },
  {
    "id": "BUG-1110",
    "title": "分页总数取错字段",
    "glob": "src/api/pagination.js",
    "func": "paginate",
    "sev": "low",
    "date": "2026-12-11",
    "symptom": "列表显示共 1 页，实际有 3 页，翻页按钮失效。",
    "fix": "总数从 countRes.total 读取并转数字，空值兜底 0。",
    "test": "12 条数据每页 5 条，total 应为 12、pages 应为 3。",
    "rules": [
      {
        "type": "keep",
        "re": false,
        "p": "countRes.total"
      }
    ]
  }
];

export const DEFAULT_BUGS = WALKTHROUGH_BUGS.concat(DEMO_BUGS);

/** 预设名 → 展示信息（供工具描述、init 报告与 list 输出使用）。 */
export const PRESET_META = {
  default: {
    id: 'default',
    label: '内置缺陷库（走查问题库 WG-001~WG-012 + 演示示例）',
    short: '走查 12 条 + 演示 8 条',
    description: '网页版默认缺陷库：走查问题库（12 类复发模式、32 条规则）+ 8 条演示示例，共 20 条',
    count: DEFAULT_BUGS.length,
  },
  walkthrough: {
    id: 'walkthrough',
    label: '走查问题库（WG-001 ~ WG-012）',
    short: '走查 12 条',
    description: '从 135 条系统走查问题归纳的 12 类复发模式，共 12 条档案、32 条规则；配套示例变更 examples/walkthrough.patch 可一次命中全部 12 类',
    count: WALKTHROUGH_BUGS.length,
  },
  demo: {
    id: 'demo',
    label: '演示示例（8 条）',
    short: '演示 8 条',
    description: '优惠券门槛、软删列表、超卖库存、登录失败计数等 8 条演示缺陷，共 8 条',
    count: DEMO_BUGS.length,
  },
};

export const PRESET_NAMES = Object.keys(PRESET_META);

/** 返回指定预设的缺陷库深拷贝；未知预设名返回 null。 */
export function getPresetBugs(name) {
  const id = String(name || '').toLowerCase();
  if (id === 'default') return JSON.parse(JSON.stringify(DEFAULT_BUGS));
  if (id === 'walkthrough') return JSON.parse(JSON.stringify(WALKTHROUGH_BUGS));
  if (id === 'demo') return JSON.parse(JSON.stringify(DEMO_BUGS));
  return null;
}
