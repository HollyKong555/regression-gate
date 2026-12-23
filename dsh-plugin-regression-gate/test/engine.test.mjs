/**
 * Engine + report unit tests: parity fixtures for the Regression Gate rules.
 * Run: node test/engine.test.mjs
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import assert from 'node:assert/strict'
import { parseDiff, analyze, gateInfo, validateBugs, auditRules, parseJavaSource, buildJavaIndex, analyzeImpact, mergeImpact, computeDiffHash, extractUpdateInfo, maintainLibrary } from '../lib/engine.js'
import { buildReport, buildListReport } from '../lib/report.js'
import { WALKTHROUGH_BUGS, DEMO_BUGS, DEFAULT_BUGS, PRESET_META, getPresetBugs } from '../lib/presets.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const exampleBugs = JSON.parse(readFileSync(path.join(here, '..', 'examples', 'bugs.example.json'), 'utf8'))

let failures = 0
function chk(name, fn) {
  try {
    fn()
  } catch (error) {
    failures++
    console.log('FAIL ' + name + ': ' + error.message)
    return
  }
  console.log('PASS ' + name)
}

function diff(path, hunkHeader, lines) {
  return [
    'diff --git a/' + path + ' b/' + path,
    '--- a/' + path,
    '+++ b/' + path,
    '@@ ' + hunkHeader + ' @@',
  ].concat(lines).join('\n')
}

function analyzeOne(diffText, bugs) {
  return analyze(diffText, bugs)
}

// ---- parsing ----
const p = parseDiff(diff('src/a.js', '-1,2 +1,3', [' x();', '+y();']))
chk('parse: one file, one added line', () => {
  assert.equal(p.stats.files, 1)
  assert.equal(p.stats.adds, 1)
  assert.equal(p.stats.dels, 0)
})

// ---- demo scenario on example registry ----
const couponDiff = [
  'diff --git a/src/coupon/apply.js b/src/coupon/apply.js',
  '--- a/src/coupon/apply.js',
  '+++ b/src/coupon/apply.js',
  '@@ -12,8 +12,8 @@ function applyCoupon(order, coupon) {',
  '   if (!order || !coupon) return null;',
  '   // 校验门槛后再计算抵扣',
  "-  if (order.amount < coupon.threshold) throw new BizError('COUPON_THRESHOLD');",
  '+  const discount = coupon.amount;',
  '   const label = coupon.name + \'已抵扣\';',
  '-  if (order.amount - coupon.amount < 0) throw new BizError(\'COUPON_OVERFLOW\');',
  '+  if (order.amount - discount < 0) throw new BizError(\'COUPON_OVERFLOW\');',
  '   audit(\'coupon.apply\', { orderId: order.id, couponId: coupon.id });',
  '-  return buildResult(order, coupon, coupon.amount);',
  '+  return buildResult(order, coupon, discount);',
  ' }',
].join('\n')

chk('example registry is valid', () => {
  assert.equal(validateBugs(exampleBugs), true)
})

const walkthroughBugs = JSON.parse(readFileSync(path.join(here, '..', 'examples', 'bugs.walkthrough.json'), 'utf8'))

chk('walkthrough registry is valid (12 patterns, 32 rules)', () => {
  assert.equal(validateBugs(walkthroughBugs), true)
  assert.equal(walkthroughBugs.length, 12)
  assert.equal(walkthroughBugs.reduce((n, b) => n + b.rules.length, 0), 32)
  assert.deepEqual(
    walkthroughBugs.map((b) => b.id),
    ['WG-001', 'WG-002', 'WG-003', 'WG-004', 'WG-005', 'WG-006', 'WG-007', 'WG-008', 'WG-009', 'WG-010', 'WG-011', 'WG-012'],
  )
})

chk('walkthrough registry: hardcoded token hits WG-004 forbid; deleting permission guard hits WG-004 keep', () => {
  const d1 = diff('src/store/user.js', '-1,1 +1,2', ["+  token: 'eyJhbGciOiJIUzI1NiJ9',"])
  const i1 = analyze(d1, walkthroughBugs).items.find((i) => i.bug.id === 'WG-004')
  assert.equal(i1.risk, 'high')
  assert.ok(i1.hits.some((h) => h.kind === 'forbid'))

  const d2 = diff('src/main/java/com/x/controller/OrderController.java', '-10,2 +10,1', [
    '-    @PreAuthorize("hasPermi(\'order:sign\')")',
    '     public void sign() {',
  ])
  const i2 = analyze(d2, walkthroughBugs).items.find((i) => i.bug.id === 'WG-004')
  assert.equal(i2.risk, 'high')
  assert.ok(i2.hits.some((h) => h.kind === 'keep'))
})

chk('walkthrough demo patch blocks all 12 WG patterns (forbid + keep)', () => {
  const patch = readFileSync(path.join(here, '..', 'examples', 'walkthrough.patch'), 'utf8')
  const res = analyze(patch, walkthroughBugs)
  assert.equal(res.errors.length, 0)
  assert.equal(res.items.length, 12)
  assert.equal(res.counts.high, 12)
  assert.ok(res.items.every((i) => i.risk === 'high'))
  assert.ok(res.items.some((i) => i.hits.some((h) => h.kind === 'forbid')))
  assert.ok(res.items.some((i) => i.hits.some((h) => h.kind === 'keep')))
})

chk('demo coupon change blocks BUG-1042 with both forbid and keep hits', () => {
  const res = analyzeOne(couponDiff, exampleBugs)
  const item = res.items.find((i) => i.bug.id === 'BUG-1042')
  assert.equal(item.risk, 'high')
  assert.equal(res.counts.high, 1)
  assert.equal(res.counts.safe, 1)
  assert.equal(res.counts.unregistered, 0)
  const kinds = item.hits.map((h) => h.kind)
  assert.ok(kinds.includes('keep'))
  assert.ok(kinds.includes('forbid'))
  assert.equal(gateInfo(res, {}).code, 'blocked')
})

chk('report mentions verdict, bug id, hits and closing disclaimer', () => {
  const res = analyzeOne(couponDiff, exampleBugs)
  const md = buildReport(res, { bugsCount: exampleBugs.length, registryLabel: '.regression-gate/bugs.json', source: 'test', timestamp: '2026-12-18 12:00:00' })
  assert.match(md, /# 回归闸门检测报告/)
  assert.match(md, /已拦截/)
  assert.match(md, /【高危】BUG-1042/)
  assert.match(md, /命中 keep/)
  assert.match(md, /命中 forbid/)
  assert.match(md, /未受影响/)
  assert.match(md, /需人工确认/)
})

chk('keep restored as an added line is not a hit (moved/reindented) -> review', () => {
  const d = [
    'diff --git a/src/coupon/apply.js b/src/coupon/apply.js',
    '--- a/src/coupon/apply.js',
    '+++ b/src/coupon/apply.js',
    '@@ -12,8 +12,8 @@ function applyCoupon(order, coupon) {',
    "-  if (order.amount < coupon.threshold) throw new BizError('COUPON_THRESHOLD');",
    "+    if (order.amount < coupon.threshold) throw new BizError('COUPON_THRESHOLD');",
    '   return null;',
  ].join('\n')
  const res = analyzeOne(d, exampleBugs)
  const item = res.items.find((i) => i.bug.id === 'BUG-1042')
  assert.equal(item.hits.length, 0)
  assert.equal(item.risk, 'review')
  assert.equal(gateInfo(res, {}).code, 'review')
})

chk('forbid only fires on added lines, never on removed lines', () => {
  const d = [
    'diff --git a/src/coupon/apply.js b/src/coupon/apply.js',
    '--- a/src/coupon/apply.js',
    '+++ b/src/coupon/apply.js',
    '@@ -12,4 +12,3 @@ function applyCoupon(order, coupon) {',
    '-  const discount = coupon.amount;',
    '   audit();',
  ].join('\n')
  const res = analyzeOne(d, exampleBugs)
  const item = res.items.find((i) => i.bug.id === 'BUG-1042')
  assert.equal(item.hits.length, 0)
  assert.equal(item.risk, 'review') // still touches the function
})

chk('deleted file with keep rule is high', () => {
  const d = [
    'diff --git a/src/order/list.js b/src/order/list.js',
    'deleted file mode 100644',
    '--- a/src/order/list.js',
    '+++ /dev/null',
    '@@ -1,2 +0,0 @@',
    '-const x = 1;',
  ].join('\n')
  const res = analyzeOne(d, exampleBugs)
  const item = res.items.find((i) => i.bug.id === 'BUG-1057')
  assert.equal(item.risk, 'high')
  assert.equal(item.hits[0].deletedFile, true)
})

chk('regex forbid is case-insensitive and checks added lines', () => {
  const d = [
    'diff --git a/src/order/list.js b/src/order/list.js',
    '--- a/src/order/list.js',
    '+++ b/src/order/list.js',
    '@@ -1,2 +1,3 @@ function listOrders() {',
    '   const base = 1;',
    '+  const sql = "SELECT * FROM orders WHERE status = 1";',
  ].join('\n')
  const res = analyzeOne(d, exampleBugs)
  const item = res.items.find((i) => i.bug.id === 'BUG-1057')
  assert.ok(item.hits.some((h) => h.kind === 'forbid' && h.rule.re === true))
  assert.equal(item.risk, 'high')
})

chk('unregistered changed files are reported', () => {
  const d = [
    'diff --git a/src/other/x.js b/src/other/x.js',
    '--- a/src/other/x.js',
    '+++ b/src/other/x.js',
    '@@ -1,1 +1,2 @@',
    ' a();',
    '+b();',
  ].join('\n')
  const res = analyzeOne(d, exampleBugs)
  assert.deepEqual(res.unregistered, ['src/other/x.js'])
  assert.equal(res.counts.unregistered, 1)
  assert.equal(res.items.every((i) => i.risk === 'safe'), true)
})

chk('clean diff yields cleared verdict', () => {
  const res = analyzeOne('', exampleBugs)
  assert.equal(res.stats.files, 0)
  assert.equal(gateInfo(res, {}).code, 'cleared')
})

chk('validateBugs rejects broken registries', () => {
  assert.match(validateBugs({}), /数组/)
  assert.match(validateBugs([{ id: 'X', title: 't', rules: [] }]), /没有规则/)
  assert.match(validateBugs([{ id: 'X', title: 't', rules: [{ type: 'bad', p: 'a' }] }]), /类型/)
  assert.match(validateBugs([{ id: 'X', title: 't', rules: [{ type: 'keep', p: '(' , re: true }] }]), /正则/)
  assert.match(validateBugs([{ id: 'X', title: 't', rules: [{ type: 'keep', p: 'a' }] }, { id: 'X', title: 'u', rules: [{ type: 'keep', p: 'b' }] }]), /重复/)
})

chk('validateBugs accepts update entries without guard rules', () => {
  assert.equal(validateBugs([{ id: 'UPD-001', title: '功能更新：notify', kind: 'update', glob: 'src/notify/push.go', rules: [] }]), true)
  assert.match(validateBugs([{ id: 'BUG-1', title: 't', rules: [] }]), /没有规则/)
})

chk('list report prints every entry and rule', () => {
  const md = buildListReport(exampleBugs, { registryLabel: '.regression-gate/bugs.json' })
  assert.match(md, /# 缺陷档案（2 条）/)
  assert.match(md, /BUG-1042/)
  assert.match(md, /forbid（禁止出现在新增行）/)
  assert.match(md, /keep（修复代码不得被删除）/)
})

// ---- 多语言函数触达：hunk 头没带函数名时，靠行内定义识别 ----
function langBugs(func) {
  return [{ id: 'LANG-1', title: '多语言触达', glob: '**/*', func, sev: 'high', rules: [{ type: 'forbid', re: false, p: 'NEVER_MATCH_9f3a' }] }]
}
function touchCase(diffText, func) {
  const it = analyze(diffText, langBugs(func)).items[0]
  return { risk: it.risk, touches: it.touches.length }
}

chk('python: hunk 头只有类名，行内 def 仍算触达 -> review', () => {
  const d = diff('app/service.py', '-20,5 +20,5 @@ class CouponService:', [
    '     def apply(self, order):',
    '-        total = order.total',
    '+        total = order.total * 0.9',
    '         return total',
  ])
  assert.deepEqual(touchCase(d, 'apply'), { risk: 'review', touches: 1 })
})

chk('python: async def 行内算触达', () => {
  const d = diff('app/service.py', '-8,3 +8,4 @@ class CouponService:', [
    '+    async def apply(self, order):',
    '         return order',
  ])
  assert.deepEqual(touchCase(d, 'apply'), { risk: 'review', touches: 1 })
})

chk('java: 方法签名带 throws / 返回类型仍算触达 -> review', () => {
  const d = diff('src/CouponService.java', '-30,5 +30,5 @@ public class CouponService {', [
    '     public void apply(Order order) throws IOException {',
    '-        int total = order.getTotal();',
    '+        int total = order.getTotal() - 1;',
    '     }',
  ])
  assert.deepEqual(touchCase(d, 'apply'), { risk: 'review', touches: 1 })
})

chk('dart: 只有方法签名也算触达 -> review', () => {
  const d = diff('lib/coupon.dart', '-30,5 +30,5 @@ class CouponService {', [
    '   void apply(Order order) {',
    '-    var total = order.total;',
    '+    var total = order.total - 1;',
    '   }',
  ])
  assert.deepEqual(touchCase(d, 'apply'), { risk: 'review', touches: 1 })
})

chk('kotlin: fun 声明算触达 -> review', () => {
  const d = diff('src/CouponService.kt', '-30,5 +30,5 @@ class CouponService {', [
    '     fun apply(order: Order): Int {',
    '-        val total = order.total',
    '+        val total = order.total - 1',
    '     }',
  ])
  assert.deepEqual(touchCase(d, 'apply'), { risk: 'review', touches: 1 })
})

chk('go: 带接收者的方法算触达 -> review', () => {
  const d = diff('service/coupon.go', '-10,5 +10,5 @@ type Service struct {', [
    ' func (s *Service) apply(order Order) {',
    '-\ttotal := order.Total',
    '+\ttotal := order.Total - 1',
    ' }',
  ])
  assert.deepEqual(touchCase(d, 'apply'), { risk: 'review', touches: 1 })
})

chk('swift: func 声明算触达 -> review', () => {
  const d = diff('Sources/CouponService.swift', '-10,5 +10,5 @@ class CouponService {', [
    '     func apply(_ order: Order) -> Int {',
    '-        let total = order.total',
    '+        let total = order.total - 1',
    '     }',
  ])
  assert.deepEqual(touchCase(d, 'apply'), { risk: 'review', touches: 1 })
})

chk('objc: - (void)apply: 方法算触达 -> review', () => {
  const d = diff('Sources/CouponService.m', '-10,5 +10,5 @@ @implementation CouponService', [
    ' - (void)apply:(Order *)order {',
    '-    int total = 1;',
    '+    int total = 2;',
    ' }',
  ])
  assert.deepEqual(touchCase(d, 'apply'), { risk: 'review', touches: 1 })
})

chk('java: 只有调用没有定义不算触达 -> safe', () => {
  const d = diff('src/CouponService.java', '-30,5 +30,5 @@ public class CouponService {', [
    '         apply(order);',
    '+        log(order);',
    '     }',
  ])
  assert.deepEqual(touchCase(d, 'apply'), { risk: 'safe', touches: 0 })
})

// ---- 规则体检 auditRules：keep 规则是否还对得上当前代码 ----
const COUPON_FIXED = "function applyCoupon(order, coupon) {\n  if (order.amount < coupon.threshold) throw new BizError('COUPON_THRESHOLD');\n  if (order.amount - coupon.amount < 0) throw new BizError('COUPON_OVERFLOW');\n  return buildResult(order, coupon, coupon.amount);\n}\n"
const ORDER_FIXED = 'function listOrders() {\n  return db.query("SELECT * FROM orders WHERE deleted_at IS NULL");\n}\n'

chk('auditRules: keep 片段都还在 -> 无问题', () => {
  const files = [
    { path: 'src/coupon/apply.js', content: COUPON_FIXED },
    { path: 'src/order/list.js', content: ORDER_FIXED },
  ]
  assert.deepEqual(auditRules(exampleBugs, files), [])
})

chk('auditRules: keep 片段被重构掉 -> keep-missing', () => {
  const refactored = COUPON_FIXED.replace("  if (order.amount < coupon.threshold) throw new BizError('COUPON_THRESHOLD');\n", '')
  const files = [
    { path: 'src/coupon/apply.js', content: refactored },
    { path: 'src/order/list.js', content: ORDER_FIXED },
  ]
  const issues = auditRules(exampleBugs, files)
  assert.equal(issues.length, 1)
  assert.equal(issues[0].bugId, 'BUG-1042')
  assert.equal(issues[0].kind, 'keep-missing')
  assert.equal(issues[0].ruleIndex, 1)
  assert.equal(issues[0].regex, false)
  assert.match(issues[0].message, /keep 规则/)
  assert.match(issues[0].message, /找不到/)
})

chk('auditRules: glob 没有匹配到文件 -> glob-empty', () => {
  const bugs2 = [{ id: 'BUG-9', title: 't', glob: 'src/nope/**', sev: 'high', rules: [{ type: 'keep', p: 'x' }] }]
  const issues = auditRules(bugs2, [{ path: 'src/coupon/apply.js', content: 'x' }])
  assert.equal(issues.length, 1)
  assert.equal(issues[0].kind, 'glob-empty')
  assert.equal(issues[0].ruleIndex, -1)
  assert.match(issues[0].message, /没有匹配到任何文件/)
})

chk('auditRules: 正则 keep 也参与体检且忽略大小写', () => {
  const bugs2 = [{ id: 'BUG-10', title: 't', glob: 'src/**', sev: 'high', rules: [
    { type: 'keep', re: true, p: 'deleted_at\\s+is\\s+null' },
    { type: 'keep', re: true, p: 'NEVER_THERE\\d+' },
  ] }]
  const issues = auditRules(bugs2, [{ path: 'src/order/list.js', content: ORDER_FIXED }])
  assert.equal(issues.length, 1)
  assert.equal(issues[0].ruleIndex, 1)
  assert.equal(issues[0].regex, true)
  assert.match(issues[0].message, /\/NEVER_THERE\\d\+\/i/)
})

chk('auditRules: forbid 规则不参与体检', () => {
  const bugs2 = [{ id: 'BUG-11', title: 't', glob: 'src/**', sev: 'high', rules: [{ type: 'forbid', p: 'OLD_BAD_PATTERN' }] }]
  assert.deepEqual(auditRules(bugs2, [{ path: 'src/a.js', content: 'const ok = 1;' }]), [])
})

// ---- Java 影响面分析（借鉴 JCCI：改动行 → 方法 → 沿调用链向上 → Controller API） ----
const J_PRICE = `package com.shop.coupon;

public class PriceUtil {
    public static int calcDiscount(int amount, int threshold, int discount) {
        if (amount < threshold) {
            return 0;
        }
        return discount;
    }
}
`
const J_COUPON = `package com.shop.coupon;

import com.shop.model.Order;
import com.shop.model.Coupon;
import org.springframework.stereotype.Service;

@Service
public class CouponService {
    public int applyCoupon(Order order, Coupon coupon) {
        int discount = PriceUtil.calcDiscount(order.getAmount(), coupon.getThreshold(), coupon.getAmount());
        if (discount > order.getAmount()) {
            throw new IllegalStateException("COUPON_OVERFLOW");
        }
        return discount;
    }
}
`
const J_ORDER_SVC = `package com.shop.order;

import com.shop.model.Order;
import com.shop.model.Coupon;
import com.shop.coupon.CouponService;
import org.springframework.stereotype.Service;

@Service
public class OrderService {
    private CouponService couponService;

    public int createOrder(Order order, Coupon coupon) {
        int discount = couponService.applyCoupon(order, coupon);
        return order.getAmount() - discount;
    }
}
`
const J_ORDER_CTL = `package com.shop.order;

import com.shop.model.Order;
import com.shop.model.Coupon;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/order")
public class OrderController {
    private OrderService orderService;

    @PostMapping("/create")
    public int createOrder(Order order, Coupon coupon) {
        return orderService.createOrder(order, coupon);
    }
}
`
const J_ORDER = `package com.shop.model;

public class Order {
    private int amount;
    public int getAmount() { return amount; }
    public void setAmount(int amount) { this.amount = amount; }
}
`
const J_COUPON_MODEL = `package com.shop.model;

public class Coupon {
    private int threshold;
    private int amount;
    public int getThreshold() { return threshold; }
    public int getAmount() { return amount; }
}
`
const J_FILES = [
  { path: 'src/main/java/com/shop/coupon/PriceUtil.java', content: J_PRICE },
  { path: 'src/main/java/com/shop/coupon/CouponService.java', content: J_COUPON },
  { path: 'src/main/java/com/shop/order/OrderService.java', content: J_ORDER_SVC },
  { path: 'src/main/java/com/shop/order/OrderController.java', content: J_ORDER_CTL },
  { path: 'src/main/java/com/shop/model/Order.java', content: J_ORDER },
  { path: 'src/main/java/com/shop/model/Coupon.java', content: J_COUPON_MODEL },
]
const J_DIFF_PRICE = diff('src/main/java/com/shop/coupon/PriceUtil.java', '-5,3 +5,3 @@ public static int calcDiscount(int amount, int threshold, int discount) {', [
  '         if (amount < threshold) {',
  '-            return 0;',
  '+            return 1;',
  '         }',
])
const J_BUG = { id: 'BUG-J1', title: '优惠券门槛未校验', glob: 'src/main/java/com/shop/coupon/**', func: 'CouponService.applyCoupon', sev: 'high', rules: [{ type: 'forbid', re: false, p: 'NEVER_MATCH_THIS' }] }

chk('parseJavaSource: 类注解、@RequestMapping 基路径、方法行范围与 API 路径', () => {
  const ps = parseJavaSource('src/main/java/com/shop/order/OrderController.java', J_ORDER_CTL)
  assert.equal(ps.packageName, 'com.shop.order')
  assert.equal(ps.classes.length, 1)
  const c = ps.classes[0]
  assert.equal(c.name, 'OrderController')
  assert.equal(c.controller, true)
  assert.equal(c.basePath, '/api/order')
  assert.equal(c.key, 'com.shop.order.OrderController')
  assert.equal(c.fields[0].name, 'orderService')
  assert.equal(c.fields[0].type, 'OrderService')
  const m = c.methods[0]
  assert.equal(m.name, 'createOrder')
  assert.equal(m.startLine, 12)
  assert.equal(m.endLine, 15)
  assert.equal(m.isApi, true)
  assert.deepEqual(m.apis.map((a) => a.label), ['POST /api/order/create'])
  assert.deepEqual(m.params.map((p) => p.type), ['Order', 'Coupon'])
  assert.equal(m.calls[0].qualifier, 'orderService')
  assert.equal(m.calls[0].name, 'createOrder')
})

chk('parseJavaSource: 普通类没有 API；接口方法无方法体也能解析', () => {
  const svc = parseJavaSource('S.java', J_ORDER_SVC).classes[0]
  assert.equal(svc.controller, false)
  assert.equal(svc.methods[0].isApi, false)
  const api = parseJavaSource('CouponApi.java', 'package com.x;\npublic interface CouponApi {\n    int apply(Order o);\n}\n').classes[0]
  assert.equal(api.kind, 'interface')
  assert.equal(api.methods[0].name, 'apply')
  assert.equal(api.methods[0].calls.length, 0)
})

chk('parseJavaSource: 多行签名、泛型返回、@RequestMapping 的 method/path', () => {
  const src = `package com.x;
@RestController
@RequestMapping(value = "/v1/sub", produces = "application/json")
public class ApiController {
    private SubService subService;
    @RequestMapping(value = "/run", method = RequestMethod.POST)
    public java.util.Map<String, java.util.List<Dto>> run(
            int page,
            int size) {
        return null;
    }
}
`
  const c = parseJavaSource('A.java', src).classes[0]
  assert.equal(c.basePath, '/v1/sub')
  const m = c.methods[0]
  assert.equal(m.name, 'run')
  assert.equal(m.params.length, 2)
  assert.equal(m.returnType.replace(/\s+/g, ''), 'java.util.Map<String,java.util.List<Dto>>')
  assert.deepEqual(m.apis.map((a) => a.label), ['POST /v1/sub/run'])
})

chk('buildJavaIndex: 静态调用、字段类型调用、同类调用都连上调用边', () => {
  const idx = buildJavaIndex(J_FILES)
  const callersOf = (id) => (idx.callers[id] || []).map((e) => e.from)
  assert.ok(callersOf('com.shop.coupon.PriceUtil#calcDiscount').includes('com.shop.coupon.CouponService#applyCoupon'))
  assert.ok(callersOf('com.shop.coupon.CouponService#applyCoupon').includes('com.shop.order.OrderService#createOrder'))
  assert.ok(callersOf('com.shop.order.OrderService#createOrder').includes('com.shop.order.OrderController#createOrder'))
  assert.equal(idx.stats.javaFiles, 6)
  assert.equal(idx.stats.unresolvedCalls, 0)
})

chk('analyzeImpact: 与 JCCI 基线一致 —— calcDiscount 改动传播到 POST /api/order/create', () => {
  const impact = analyzeImpact(J_DIFF_PRICE, J_FILES, [])
  assert.equal(impact.ran, true)
  assert.deepEqual(impact.changed.map((c) => c.className + '.' + c.methodName), ['PriceUtil.calcDiscount'])
  assert.equal(impact.changed[0].kind, 'direct')
  assert.deepEqual(impact.affected.map((a) => a.className + '.' + a.methodName + ':' + a.depth), [
    'PriceUtil.calcDiscount:0',
    'CouponService.applyCoupon:1',
    'OrderService.createOrder:2',
    'OrderController.createOrder:3',
  ])
  assert.equal(impact.apis.length, 1)
  assert.equal(impact.apis[0].label, 'POST /api/order/create')
  assert.equal(impact.apis[0].path, '/api/order/create')
  assert.equal(impact.apis[0].chainText, 'PriceUtil.calcDiscount → CouponService.applyCoupon → OrderService.createOrder → OrderController.createOrder')
  assert.equal(impact.chains[0].text, 'PriceUtil.calcDiscount → CouponService.applyCoupon → OrderService.createOrder → OrderController.createOrder → POST /api/order/create')
  assert.deepEqual(impact.bugHits, [])
  assert.deepEqual(impact.warnings, [])
})

chk('analyzeImpact: 改动没落在缺陷函数上，但影响链经过它 -> 间接触达并附链路与接口', () => {
  const impact = analyzeImpact(J_DIFF_PRICE, J_FILES, [J_BUG])
  assert.equal(impact.bugHits.length, 1)
  const h = impact.bugHits[0]
  assert.equal(h.bugId, 'BUG-J1')
  assert.equal(h.direct, false)
  assert.equal(h.indirect.length, 1)
  assert.equal(h.indirect[0].depth, 1)
  assert.equal(h.indirect[0].chainText, 'PriceUtil.calcDiscount → CouponService.applyCoupon')
  assert.deepEqual(h.relatedApis, ['POST /api/order/create'])
  assert.equal(impact.scope.apis[0].label, 'POST /api/order/create')
})

chk('mergeImpact: 原本 safe 的缺陷条目被影响面提升为 review，报告带影响链与回归范围', () => {
  const res0 = analyze(J_DIFF_PRICE, [J_BUG])
  assert.equal(res0.items[0].risk, 'safe')
  const impact = analyzeImpact(J_DIFF_PRICE, J_FILES, [J_BUG])
  const res = mergeImpact(res0, impact)
  assert.equal(res.items[0].risk, 'review')
  assert.equal(res.items[0].impactRaised, true)
  assert.equal(res.items[0].impact.direct, false)
  assert.equal(res.counts.review, 1)
  assert.equal(res.counts.safe, 0)
  assert.equal(res0.items[0].risk, 'safe') // 不改原对象
  assert.equal(gateInfo(res, {}).code, 'review')
  const report = buildReport(res, { bugsCount: 1, impact })
  assert.match(report, /## 影响面与回归范围/)
  assert.match(report, /影响链路：PriceUtil\.calcDiscount → CouponService\.applyCoupon/)
  assert.match(report, /POST \/api\/order\/create/)
  assert.match(report, /影响面：改动 1 个方法，传播到 4 个方法、1 个上游 API/)
})

chk('mergeImpact: 改动直接落在缺陷函数上（直连命中）', () => {
  const bug = { id: 'BUG-J2', title: '折扣计算', glob: 'src/main/java/com/shop/coupon/**', func: 'calcDiscount', sev: 'mid', rules: [{ type: 'forbid', p: 'NEVER_MATCH_THIS' }] }
  const impact = analyzeImpact(J_DIFF_PRICE, J_FILES, [bug])
  assert.equal(impact.bugHits[0].direct, true)
  const res = mergeImpact(analyze(J_DIFF_PRICE, [bug]), impact)
  const it = res.items.find((i) => i.bug.id === 'BUG-J2')
  assert.equal(it.risk, 'review')
  assert.equal(it.impact.direct, true)
  const report = buildReport(res, { bugsCount: 1, impact })
  assert.match(report, /影响面：改动直接落在缺陷方法上/)
})

chk('analyzeImpact: 接口 / 实现 —— 改实现类方法，经接口调用方继续传播到 API', () => {
  const files = [
    { path: 'src/main/java/com/x/CouponApi.java', content: 'package com.x;\npublic interface CouponApi {\n    int apply(Order o);\n}\n' },
    { path: 'src/main/java/com/x/CouponApiImpl.java', content: 'package com.x;\npublic class CouponApiImpl implements CouponApi {\n    @Override\n    public int apply(Order o) {\n        return calc(o);\n    }\n    private int calc(Order o) { return o.getAmount(); }\n}\n' },
    { path: 'src/main/java/com/x/OrderController.java', content: 'package com.x;\n@RestController\n@RequestMapping("/api/coupon")\npublic class OrderController {\n    private CouponApi couponApi;\n    @GetMapping("/apply")\n    public int apply(Order order) {\n        return couponApi.apply(order);\n    }\n}\n' },
    { path: 'src/main/java/com/x/Order.java', content: 'package com.x;\npublic class Order {\n    private int amount;\n    public int getAmount() { return amount; }\n}\n' },
  ]
  const d = diff('src/main/java/com/x/CouponApiImpl.java', '-4,4 +4,4', [
    '     public int apply(Order o) {',
    '-        return calc(o);',
    '+        return calc(o) + 1;',
    '     }',
  ])
  const impact = analyzeImpact(d, files, [])
  assert.deepEqual(impact.affected.map((a) => a.className + '.' + a.methodName + ':' + a.depth), [
    'CouponApiImpl.apply:0',
    'OrderController.apply:1',
  ])
  assert.deepEqual(impact.apis.map((a) => a.label), ['GET /api/coupon/apply'])
})

chk('analyzeImpact: 继承 —— 子类未重写父类方法，改父类方法经子类变量影响 Controller', () => {
  const files = [
    { path: 'src/main/java/com/x/BaseService.java', content: 'package com.x;\npublic class BaseService {\n    public int handle(int x) {\n        return x + 1;\n    }\n}\n' },
    { path: 'src/main/java/com/x/SubService.java', content: 'package com.x;\npublic class SubService extends BaseService {\n    public int run(int x) {\n        BaseService b = this;\n        return b.handle(x);\n    }\n}\n' },
    { path: 'src/main/java/com/x/ApiController.java', content: 'package com.x;\n@RestController\n@RequestMapping(value = "/v1/sub", produces = "application/json")\npublic class ApiController {\n    private SubService subService;\n    @RequestMapping(value = "/run", method = RequestMethod.POST)\n    public int run(int x) {\n        return subService.run(x);\n    }\n}\n' },
  ]
  const d = diff('src/main/java/com/x/BaseService.java', '-2,3 +2,3', [
    '     public int handle(int x) {',
    '-        return x + 1;',
    '+        return x + 2;',
    '     }',
  ])
  const impact = analyzeImpact(d, files, [])
  assert.deepEqual(impact.affected.map((a) => a.className + '.' + a.methodName + ':' + a.depth), [
    'BaseService.handle:0',
    'SubService.run:1',
    'ApiController.run:2',
  ])
  assert.deepEqual(impact.apis.map((a) => a.label), ['POST /v1/sub/run'])
})

chk('analyzeImpact: 字段（类级别）改动扩散到使用该实体的方法与 API', () => {
  const files = [
    { path: 'src/main/java/com/x/Order.java', content: 'package com.x;\npublic class Order {\n    private int amount;\n    public int getAmount() { return amount; }\n    public void setAmount(int amount) { this.amount = amount; }\n}\n' },
    { path: 'src/main/java/com/x/OrderSvc.java', content: 'package com.x;\npublic class OrderSvc {\n    public int total(Order order) {\n        return order.getAmount();\n    }\n}\n' },
    { path: 'src/main/java/com/x/OrderCtl.java', content: 'package com.x;\n@RestController\npublic class OrderCtl {\n    private OrderSvc svc;\n    @PostMapping("/orders/sum")\n    public int sum(Order order) {\n        return svc.total(order);\n    }\n}\n' },
  ]
  const d = diff('src/main/java/com/x/Order.java', '-3,2 +3,2', [
    '-    private int amount;',
    '+    private long amount;',
    '     public int getAmount() { return amount; }',
  ])
  const impact = analyzeImpact(d, files, [])
  const kinds = impact.changed.map((c) => c.className + '.' + c.methodName + '[' + c.kind + ']')
  assert.ok(kinds.includes('OrderSvc.total[class-level]'))
  assert.ok(kinds.includes('OrderCtl.sum[class-level]'))
  assert.ok(kinds.includes('Order.getAmount[class-level]'))
  assert.deepEqual(impact.apis.map((a) => a.label), ['POST /orders/sum'])
})

chk('analyzeImpact: 只改注释 / import -> 未识别到逻辑改动，不产生风险', () => {
  const d = diff('src/main/java/com/shop/coupon/PriceUtil.java', '-1,2 +1,2', [
    '-// old comment',
    '+// new comment',
    ' package com.shop.coupon;',
  ])
  const impact = analyzeImpact(d, J_FILES, [])
  assert.equal(impact.ran, true)
  assert.equal(impact.changed.length, 0)
  assert.equal(impact.apis.length, 0)
  assert.match(impact.warnings[0], /没有识别到落在 Java 方法/)
})

chk('analyzeImpact: 删除行按 hunk 偏移映射到新版本的方法', () => {
  // 旧版第 5-6 行：if (...) { / return 0;；新版在第 6 行插入 int x = 1; 并改写 return
  const d = diff('src/main/java/com/shop/coupon/PriceUtil.java', '-5,3 +5,4', [
    '         if (amount < threshold) {',
    '+            int x = 1;',
    '-            return 0;',
    '+            return x;',
    '         }',
    '         return discount;',
  ])
  const impact = analyzeImpact(d, J_FILES, [])
  assert.deepEqual(impact.changed.map((c) => c.className + '.' + c.methodName), ['PriceUtil.calcDiscount'])
  assert.ok(impact.changed[0].lines.some((l) => l.side === '-' && l.text.indexOf('return 0') >= 0))
})

chk('analyzeImpact: 非 Java 快照 / 空快照 -> ran=false 并说明原因', () => {
  let impact = analyzeImpact(J_DIFF_PRICE, [{ path: 'src/a.js', content: 'const a = 1' }], [])
  assert.equal(impact.ran, false)
  assert.match(impact.reason, /没有 Java 源文件/)
  impact = analyzeImpact(J_DIFF_PRICE, [], [])
  assert.equal(impact.ran, false)
  assert.match(impact.reason, /没有 Java 源文件/)
})

chk('analyzeImpact: src/test 下的 Java 不参与调用图；递归调用不会死循环', () => {
  const files = J_FILES.concat([
    { path: 'src/test/java/com/shop/coupon/PriceUtilTest.java', content: 'package com.shop.coupon;\npublic class PriceUtilTest {\n    public void t() {\n        PriceUtil.calcDiscount(1, 2, 3);\n    }\n}\n' },
    { path: 'src/main/java/com/shop/util/Loop.java', content: 'package com.shop.util;\npublic class Loop {\n    public int f(int n) {\n        if (n <= 0) return 0;\n        return f(n - 1) + g(n);\n    }\n    public int g(int n) {\n        return f(n);\n    }\n}\n' },
  ])
  const idx = buildJavaIndex(files)
  assert.equal(idx.stats.javaFiles, 7)
  assert.equal(idx.nodes['com.shop.coupon.PriceUtilTest#t'], undefined)
  const d = diff('src/main/java/com/shop/util/Loop.java', '-3,2 +3,2', [
    '     public int f(int n) {',
    '-        if (n <= 0) return 0;',
    '+        if (n <= 1) return 0;',
    '         return f(n - 1) + g(n);',
  ])
  const impact = analyzeImpact(d, files, [])
  assert.deepEqual(impact.affected.map((a) => a.className + '.' + a.methodName).sort(), ['Loop.f', 'Loop.g'])
})

chk('analyzeImpact: 新建文件里的方法标为 direct 改动；接口返回顶层 API 路径拼接正确', () => {
  const files = [
    { path: 'src/main/java/com/x/NewCtl.java', content: 'package com.x;\n@RestController\n@RequestMapping("/api/v2")\npublic class NewCtl {\n    @PutMapping("/items/{id}")\n    public int update(int id) {\n        return id;\n    }\n}\n' },
  ]
  const d = [
    'diff --git a/src/main/java/com/x/NewCtl.java b/src/main/java/com/x/NewCtl.java',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/src/main/java/com/x/NewCtl.java',
    '@@ -0,0 +1,9 @@',
    '+package com.x;',
    '+@RestController',
    '+@RequestMapping("/api/v2")',
    '+public class NewCtl {',
    '+    @PutMapping("/items/{id}")',
    '+    public int update(int id) {',
    '+        return id;',
    '+    }',
    '+}',
  ].join('\n')
  const impact = analyzeImpact(d, files, [])
  assert.deepEqual(impact.changed.map((c) => c.className + '.' + c.methodName + '[' + c.kind + ']'), ['NewCtl.update[direct]'])
  assert.deepEqual(impact.apis.map((a) => a.label), ['PUT /api/v2/items/{id}'])
})

chk('analyzeImpact: 缺陷 func 可写 Class.method / 仅方法名；glob 范围外不命中', () => {
  const bugs = [
    { id: 'B1', title: 't', glob: 'src/main/java/com/shop/**', func: 'CouponService.applyCoupon', sev: 'high', rules: [{ type: 'forbid', p: 'x' }] },
    { id: 'B2', title: 't', glob: 'src/main/java/com/shop/**', func: 'applyCoupon', sev: 'mid', rules: [{ type: 'forbid', p: 'x' }] },
    { id: 'B3', title: 't', glob: 'src/other/**', func: 'applyCoupon', sev: 'mid', rules: [{ type: 'forbid', p: 'x' }] },
  ]
  const impact = analyzeImpact(J_DIFF_PRICE, J_FILES, bugs)
  assert.deepEqual(impact.bugHits.map((h) => h.bugId).sort(), ['B1', 'B2'])
})

// ---- 判断规则：可以放行时自动整理新增缺陷 / 功能更新进缺陷库 ----
const NOTIFY_DIFF = [
  'diff --git a/src/notify/send.js b/src/notify/send.js',
  '--- a/src/notify/send.js',
  '+++ b/src/notify/send.js',
  '@@ -1,2 +1,3 @@ function sendNotice(order) {',
  '   const retry = 1;',
  '+  if (!order) throw new Error("no order");',
  '   return retry;',
].join('\n')

chk('extractUpdateInfo: groups code changes by feature, skips docs and test files', () => {
  const d = NOTIFY_DIFF + '\n' + [
    'diff --git a/docs/guide.md b/docs/guide.md',
    '--- a/docs/guide.md',
    '+++ b/docs/guide.md',
    '@@ -1 +1 @@',
    '-old',
    '+new',
    'diff --git a/src/notify/send.test.js b/src/notify/send.test.js',
    '--- a/src/notify/send.test.js',
    '+++ b/src/notify/send.test.js',
    '@@ -1 +1 @@',
    '-assert(1)',
    '+assert(2)',
  ].join('\n')
  const info = extractUpdateInfo(d)
  assert.equal(info.files, 1)
  assert.deepEqual(info.groups.map((g) => g.key), ['notify'])
  assert.deepEqual(info.groups[0].files, ['src/notify/send.js'])
  assert.ok(info.groups[0].funcs.includes('sendNotice'))
  assert.match(info.groups[0].summary, /涉及 1 个文件（\+1 \/ -0 行）/)
  assert.match(info.summary, /【notify】/)
})

chk('maintainLibrary: cleared change creates UPD-001 in the library and clears unregistered files', () => {
  const bugs = []
  const res = analyze(NOTIFY_DIFF, bugs)
  assert.deepEqual(res.unregistered, ['src/notify/send.js'])
  const meta = { now: '2026-12-22 16:00:00', date: '2026-12-22', updatedBy: '测试员', version: 'v2.3.0' }
  const maint = maintainLibrary(res, NOTIFY_DIFF, bugs, meta)
  assert.equal(maint.changed, true)
  assert.deepEqual(maint.added.map((x) => x.id), ['UPD-001'])
  assert.equal(bugs.length, 1)
  assert.equal(bugs[0].kind, 'update')
  assert.equal(bugs[0].title, '功能更新：notify')
  assert.equal(bugs[0].featureKey, 'notify')
  assert.equal(bugs[0].lastHash, computeDiffHash(NOTIFY_DIFF))
  assert.equal(bugs[0].version, 'v2.3.0')
  assert.equal(bugs[0].updatedBy, '测试员')
  assert.equal(bugs[0].updatedAt, '2026-12-22 16:00:00')
  assert.deepEqual(bugs[0].rules, [])
  assert.match(bugs[0].glob, /src\/notify\/send\.js/)
  assert.deepEqual(res.unregistered, [])
  assert.equal(res.counts.unregistered, 0)
  assert.equal(res.items.length, 1)
  assert.equal(res.items[0].risk, 'safe')
  assert.equal(res.counts.safe, 1)
  res.maint = maint
  const g = gateInfo(res, {})
  assert.equal(g.code, 'cleared')
  assert.match(g.title, /缺陷库已自动更新/)
  const md = buildReport(res, { bugsCount: bugs.length, timestamp: '2026-12-22 16:00:00' })
  assert.match(md, /## 缺陷库自动维护/)
  assert.match(md, /UPD-001 功能更新：notify/)
  assert.match(md, /缺陷库自动维护：新增 1 条功能更新记录/)
  const listMd = buildListReport(bugs)
  assert.match(listMd, /类型：功能更新记录/)
})

chk('maintainLibrary: repeating the same diff is cleared without updating the library', () => {
  const bugs = [{
    id: 'UPD-001', kind: 'update', title: '功能更新：notify', glob: 'src/notify/send.js', func: '', sev: 'low',
    featureKey: 'notify', lastHash: computeDiffHash(NOTIFY_DIFF), rules: [], test: '',
  }]
  const res = analyze(NOTIFY_DIFF, bugs)
  assert.equal(res.items.length, 0) // 自动生成的记录不把同一份 diff 判为触达
  assert.equal(res.unregistered.length, 0) // 但其覆盖文件算已登记
  const maint = maintainLibrary(res, NOTIFY_DIFF, bugs, { now: '2026-12-22 16:05:00', date: '2026-12-22' })
  assert.equal(maint.changed, false)
  assert.equal(bugs.length, 1)
  res.maint = maint
  const g = gateInfo(res, {})
  assert.equal(g.code, 'cleared')
  assert.match(g.title, /无需更新缺陷库/)
})

chk('maintainLibrary: same feature with a new file updates the existing UPD record in place', () => {
  const bugs = [{
    id: 'UPD-001', kind: 'update', title: '功能更新：notify', glob: 'src/notify/send.js', func: '', sev: 'low',
    featureKey: 'notify', rules: [], test: '后续改动涉及这些文件时，人工确认是否影响该功能。', history: [],
  }]
  const d = diff('src/notify/mail.js', '-1 +1', ['-  const retry = 1;', '+  const retry = 2;'])
  const res = analyze(d, bugs)
  assert.deepEqual(res.unregistered, ['src/notify/mail.js'])
  const maint = maintainLibrary(res, d, bugs, { now: '2026-12-22 16:10:00', date: '2026-12-22', updatedBy: '测试员', version: 'v2.3.1' })
  assert.equal(maint.changed, true)
  assert.equal(maint.added.length, 0)
  assert.deepEqual(maint.updated.map((x) => x.id), ['UPD-001'])
  assert.equal(bugs.length, 1)
  assert.match(bugs[0].glob, /src\/notify\/send\.js/)
  assert.match(bugs[0].glob, /src\/notify\/mail\.js/)
  assert.equal(bugs[0].lastHash, computeDiffHash(d))
  assert.deepEqual(res.unregistered, [])
  res.maint = maint
  assert.match(gateInfo(res, {}).title, /缺陷库已自动更新/)
})

chk('maintainLibrary: blocked/review results leave the defect library untouched', () => {
  const bugs = JSON.parse(JSON.stringify(exampleBugs))
  const d = diff('src/coupon/apply.js', '-1,1 +1,2', [
    ' function applyCoupon(order, coupon) {',
    '+  const discount = coupon.amount;',
  ])
  const res = analyze(d, bugs)
  assert.ok(res.items.some((i) => i.risk === 'high'))
  const snapshot = JSON.stringify(bugs)
  const maint = maintainLibrary(res, d, bugs, { now: '2026-12-22 16:20:00', date: '2026-12-22' })
  assert.equal(maint.changed, false)
  assert.equal(JSON.stringify(bugs), snapshot)
})

chk('gateInfo: cleared with maintain disabled reports skipped maintenance; auditRules skips UPD records', () => {
  const res = analyze('', exampleBugs)
  res.maint = { changed: false, skipped: true, added: [], updated: [] }
  const g = gateInfo(res, {})
  assert.equal(g.code, 'cleared')
  assert.match(g.title, /自动维护已关闭/)
  assert.deepEqual(auditRules([{ id: 'UPD-001', kind: 'update', title: 't', glob: 'src/none/**', rules: [] }], []), [])
})

chk('presets: built-in walkthrough (12 bugs / 32 rules) + demo (8) = default (20), all valid', () => {
  assert.equal(WALKTHROUGH_BUGS.length, 12)
  assert.equal(DEMO_BUGS.length, 8)
  assert.equal(DEFAULT_BUGS.length, 20)
  assert.deepEqual(WALKTHROUGH_BUGS.map((b) => b.id), ['WG-001', 'WG-002', 'WG-003', 'WG-004', 'WG-005', 'WG-006', 'WG-007', 'WG-008', 'WG-009', 'WG-010', 'WG-011', 'WG-012'])
  assert.equal(WALKTHROUGH_BUGS.reduce((n, b) => n + b.rules.length, 0), 32)
  assert.equal(validateBugs(WALKTHROUGH_BUGS), true)
  assert.equal(validateBugs(DEMO_BUGS), true)
  assert.equal(validateBugs(DEFAULT_BUGS), true)
  assert.equal(PRESET_META.default.count, 20)
  assert.equal(PRESET_META.walkthrough.count, 12)
  assert.equal(PRESET_META.demo.count, 8)
  const clone = getPresetBugs('walkthrough')
  clone[0].title = 'changed'
  assert.notEqual(WALKTHROUGH_BUGS[0].title, 'changed')
  assert.notEqual(clone, WALKTHROUGH_BUGS)
  assert.equal(getPresetBugs('nope'), null)
})

chk('presets: examples/bugs.walkthrough.json matches built-in WALKTHROUGH_BUGS; walkthrough.patch hits all 12 classes', () => {
  const wt = JSON.parse(readFileSync(path.join(here, '..', 'examples', 'bugs.walkthrough.json'), 'utf8'))
  assert.deepEqual(wt, WALKTHROUGH_BUGS)
  const patch = readFileSync(path.join(here, '..', 'examples', 'walkthrough.patch'), 'utf8')
  const res = analyze(patch, WALKTHROUGH_BUGS)
  assert.equal(res.items.filter((i) => i.risk === 'high').length, 12)
  assert.equal(res.unregistered.length, 0)
  assert.deepEqual(res.items.map((i) => i.bug.id).sort(), WALKTHROUGH_BUGS.map((b) => b.id).sort())
  assert.equal(gateInfo(res, {}).code, 'blocked')
  const res2 = analyze(patch, DEFAULT_BUGS)
  assert.equal(res2.counts.high, 12)
})

console.log(failures === 0 ? '\nALL PASS' : '\n' + failures + ' FAILED')
process.exit(failures ? 1 : 0)
