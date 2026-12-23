/**
 * Plugin integration tests: runs the real `lib/plugin.js` against a fake
 * Cordis context, a stub `defineTool` (schema validation is covered by the
 * real Harness at load time) and a throwaway git repository.
 *
 * Run: node test/plugin.test.mjs
 */
import { register } from 'node:module'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'

// Map the Harness-only import to a stub that records the definition as-is.
const stub = 'data:text/javascript,' + encodeURIComponent(
  'export function defineTool(options) { return { ...options, __stubDefined: true } }',
)
register('data:text/javascript,' + encodeURIComponent(
  'export async function resolve(specifier, context, nextResolve) {\n' +
  '  if (specifier === "@deepseek-ai/dsh-tools") return { url: ' + JSON.stringify(stub) + ', shortCircuit: true };\n' +
  '  return nextResolve(specifier, context);\n' +
  '}\n',
))

const plugin = await import('../lib/plugin.js')
const here = path.dirname(fileURLToPath(import.meta.url))
const exampleBugs = JSON.parse(readFileSync(path.join(here, '..', 'examples', 'bugs.example.json'), 'utf8'))

let failures = 0
async function chk(name, fn) {
  try {
    await fn()
    console.log('PASS ' + name)
  } catch (error) {
    failures++
    console.log('FAIL ' + name + ': ' + error.message)
  }
}

let registered = null
const ctx = {
  tools: { register(def) { registered = def } },
  get() { return undefined },
}
plugin.apply(ctx)

const exec = { signal: new AbortController().signal }
const call = (args) => registered.execute(args, exec)

const work = mkdtempSync(path.join(tmpdir(), 'regression-gate-plugin-'))
const repo = path.join(work, 'repo')
mkdirSync(path.join(repo, '.regression-gate'), { recursive: true })
writeFileSync(path.join(repo, '.regression-gate', 'bugs.json'), JSON.stringify(exampleBugs, null, 2))
mkdirSync(path.join(repo, 'src', 'coupon'), { recursive: true })
mkdirSync(path.join(repo, 'src', 'order'), { recursive: true })

function git(args, cwd = repo) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true })
}

const COUPON_GOOD = [
  'function applyCoupon(order, coupon) {',
  '  if (!order || !coupon) return null;',
  "  if (order.amount < coupon.threshold) throw new BizError('COUPON_THRESHOLD');",
  "  if (order.amount - coupon.amount < 0) throw new BizError('COUPON_OVERFLOW');",
  '  return buildResult(order, coupon, coupon.amount);',
  '}',
  '',
].join('\n')

const COUPON_BAD = [
  'function applyCoupon(order, coupon) {',
  '  if (!order || !coupon) return null;',
  '  const discount = coupon.amount;',
  "  if (order.amount - discount < 0) throw new BizError('COUPON_OVERFLOW');",
  '  return buildResult(order, coupon, discount);',
  '}',
  '',
].join('\n')

// git repo: commit 1 clean fix, commit 2 removes the fix and adds the old pattern
git(['init', '-q'])
git(['config', 'user.email', 'test@example.com'])
git(['config', 'user.name', 'Test'])
writeFileSync(path.join(repo, 'src', 'coupon', 'apply.js'), COUPON_GOOD)
writeFileSync(path.join(repo, 'src', 'order', 'list.js'), 'function listOrders() {\n  return db.query("SELECT * FROM orders WHERE deleted_at IS NULL");\n}\n')
git(['add', '.'])
git(['commit', '-q', '-m', 'fix coupon threshold'])
writeFileSync(path.join(repo, 'src', 'coupon', 'apply.js'), COUPON_BAD)
git(['add', '.'])
git(['commit', '-q', '-m', 'refactor coupon'])
git(['tag', 'after-refactor'])

const couponDiff = [
  'diff --git a/src/coupon/apply.js b/src/coupon/apply.js',
  '--- a/src/coupon/apply.js',
  '+++ b/src/coupon/apply.js',
  '@@ -12,8 +12,8 @@ function applyCoupon(order, coupon) {',
  "   if (!order || !coupon) return null;",
  "-  if (order.amount < coupon.threshold) throw new BizError('COUPON_THRESHOLD');",
  '+  const discount = coupon.amount;',
  '   const label = coupon.name;',
  ' }',
].join('\n')

await chk('apply registers regression_gate with lazy action enum and report renderer', () => {
  assert.equal(plugin.name, 'regression-gate')
  assert.deepEqual(plugin.inject, ['tools'])
  assert.equal(registered.name, 'regression_gate')
  assert.deepEqual(registered.parameters.action.enum, ['check', 'list', 'validate', 'init'])
  assert.deepEqual(registered.parameters.preset.enum, ['default', 'walkthrough', 'demo'])
  assert.equal(registered.parameters.force.type, 'boolean')
  assert.equal(typeof registered.execute, 'function')
  const content = registered.output.render({}, { report: '# hello' })
  assert.deepEqual(content, [{ type: 'text', text: '# hello' }])
})

await chk('check with explicit diff returns blocked verdict and structured hits', async () => {
  const r = await call({ diff: couponDiff, cwd: repo })
  assert.equal(r.ok, true)
  assert.equal(r.action, 'check')
  assert.equal(r.verdict.code, 'blocked')
  assert.equal(r.verdict.conclusion, '已拦截')
  assert.equal(r.counts.high, 1)
  assert.equal(r.registry.path, '.regression-gate/bugs.json')
  const item = r.items.find((i) => i.id === 'BUG-1042')
  assert.equal(item.risk, 'high')
  assert.ok(item.hits.some((h) => h.kind === 'keep' && h.pattern.includes('coupon.threshold')))
  assert.ok(item.hits.some((h) => h.kind === 'forbid' && h.text.includes('const discount = coupon.amount;')))
  assert.match(r.report, /# 回归闸门检测报告/)
  assert.match(r.report, /已拦截/)
  assert.match(r.report, /需人工确认/)
})

await chk('check() without diff uses git diff HEAD on the working tree', async () => {
  // Clean tree: no changes -> cleared with explanatory note.
  let r = await call({ cwd: repo })
  assert.equal(r.verdict.code, 'cleared')
  assert.equal(r.stats.files, 0)
  assert.match(r.report, /没有待检测的改动/)
  // Introduce an uncommitted change that reintroduces the forbidden line.
  const changed = readFileSync(path.join(repo, 'src', 'coupon', 'apply.js'), 'utf8')
    .replace('function applyCoupon(order, coupon) {', 'function applyCoupon(order, coupon) {\n  const discount = coupon.amount;')
  writeFileSync(path.join(repo, 'src', 'coupon', 'apply.js'), changed)
  r = await call({ cwd: repo })
  assert.match(r.source, /git diff HEAD/)
  assert.equal(r.verdict.code, 'blocked')
  assert.ok(r.items.find((i) => i.id === 'BUG-1042').hits.some((h) => h.kind === 'forbid'))
  // restore working tree
  git(['checkout', '--', 'src/coupon/apply.js'])
})

await chk('check base...head compares committed history and finds the refactor regression', async () => {
  const r = await call({ base: 'HEAD~1', head: 'HEAD', cwd: repo })
  assert.match(r.source, /^git diff HEAD~1\.\.\.HEAD（仓库 /)
  assert.equal(r.verdict.code, 'blocked')
  assert.equal(r.counts.high, 1)
})

await chk('check with only base compares working tree against base', async () => {
  const r = await call({ base: 'HEAD~1', cwd: repo })
  assert.match(r.source, /^git diff HEAD~1（仓库 /)
  assert.equal(r.verdict.code, 'blocked')
})

await chk('list returns both registered bugs and a readable report', async () => {
  const r = await call({ action: 'list', cwd: repo })
  assert.equal(r.ok, true)
  assert.equal(r.count, 2)
  assert.deepEqual(r.bugs.map((b) => b.id), ['BUG-1042', 'BUG-1057'])
  assert.match(r.report, /# 缺陷档案（2 条）/)
  assert.match(r.report, /forbid（禁止出现在新增行）/)
})

await chk('validate accepts a good registry and reports a broken one', async () => {
  let r = await call({ action: 'validate', cwd: repo })
  assert.equal(r.valid, true)
  assert.match(r.report, /校验通过/)
  // 规则体检：工作区代码是重构后的 COUPON_BAD，BUG-1042 的 keep 片段已不在
  assert.equal(r.health.checked, true)
  assert.equal(r.health.ok, false)
  assert.equal(r.health.issues.length, 1)
  assert.equal(r.health.issues[0].bugId, 'BUG-1042')
  assert.equal(r.health.issues[0].kind, 'keep-missing')
  assert.equal(r.health.issues[0].regex, false)
  assert.match(r.health.issues[0].message, /找不到/)
  assert.match(r.report, /规则体检/)
  assert.match(r.report, /可能已失效/)
  writeFileSync(path.join(repo, 'bad.json'), '[{"id":"X","title":"no rules","rules":[]}]')
  r = await call({ action: 'validate', registry: 'bad.json', cwd: repo })
  assert.equal(r.ok, false)
  assert.equal(r.valid, false)
  assert.match(r.report, /校验失败/)
  assert.match(r.error, /没有规则/)
})

await chk('validate health passes when every keep fragment still exists in code', async () => {
  const dir = path.join(work, 'health-ok')
  mkdirSync(path.join(dir, '.regression-gate'), { recursive: true })
  mkdirSync(path.join(dir, 'src', 'coupon'), { recursive: true })
  mkdirSync(path.join(dir, 'src', 'order'), { recursive: true })
  writeFileSync(path.join(dir, '.regression-gate', 'bugs.json'), JSON.stringify(exampleBugs))
  writeFileSync(path.join(dir, 'src', 'coupon', 'apply.js'), COUPON_GOOD)
  writeFileSync(path.join(dir, 'src', 'order', 'list.js'),
    'function listOrders() {\n  return db.query("SELECT * FROM orders WHERE deleted_at IS NULL");\n}\n')
  const r = await call({ action: 'validate', cwd: dir })
  assert.equal(r.valid, true)
  assert.equal(r.health.checked, true)
  assert.equal(r.health.ok, true)
  assert.deepEqual(r.health.issues, [])
  assert.equal(r.health.files, 2)
  assert.equal(r.health.keepRules, 2)
  assert.match(r.report, /全部都能在当前代码里找到/)
})

await chk('validate health flags globs that match no file', async () => {
  const dir = path.join(work, 'health-ok')
  writeFileSync(path.join(dir, 'gone.json'), JSON.stringify([
    { id: 'BUG-900', title: '已下线模块', glob: 'src/gone/**', sev: 'mid', rules: [{ type: 'keep', p: 'whatever()' }] },
  ]))
  const r = await call({ action: 'validate', registry: 'gone.json', cwd: dir })
  assert.equal(r.valid, true)
  assert.equal(r.health.ok, false)
  assert.equal(r.health.issues.length, 1)
  assert.equal(r.health.issues[0].kind, 'glob-empty')
  assert.equal(r.health.issues[0].ruleIndex, -1)
  assert.match(r.health.issues[0].message, /没有匹配到任何文件/)
})

await chk('validate health skips the registry itself, node_modules and lockfiles', async () => {
  const dir = path.join(work, 'health-ok')
  writeFileSync(path.join(dir, 'only-in-registry.json'), JSON.stringify([
    { id: 'BUG-901', title: '仅档案自身含片段', glob: '**/*', sev: 'mid', rules: [{ type: 'keep', p: 'ONLY_IN_REGISTRY_MARKER' }] },
    { id: 'BUG-902', title: '仅 node_modules 含片段', glob: '**/*', sev: 'mid', rules: [{ type: 'keep', p: 'NODE_MODULES_MARKER' }] },
    { id: 'BUG-903', title: '仅锁文件含片段', glob: '**/*', sev: 'mid', rules: [{ type: 'keep', p: 'LOCKFILE_MARKER' }] },
  ]))
  mkdirSync(path.join(dir, 'node_modules', 'pkg'), { recursive: true })
  writeFileSync(path.join(dir, 'node_modules', 'pkg', 'index.js'), '// NODE_MODULES_MARKER\n')
  writeFileSync(path.join(dir, 'package-lock.json'), '{"note":"LOCKFILE_MARKER"}')
  const r = await call({ action: 'validate', registry: 'only-in-registry.json', cwd: dir })
  assert.equal(r.valid, true)
  assert.equal(r.health.ok, false)
  assert.deepEqual(r.health.issues.map((i) => i.bugId), ['BUG-901', 'BUG-902', 'BUG-903'])
  assert.ok(r.health.issues.every((i) => i.kind === 'keep-missing'))
})

await chk('check rejects an invalid registry and a missing registry with clear messages', async () => {
  await assert.rejects(() => call({ diff: couponDiff, registry: 'bad.json', cwd: repo }), /校验失败.*没有规则/)
  await assert.rejects(() => call({ diff: couponDiff, registry: 'nope.json', cwd: repo }), /未找到缺陷档案/)
})

await chk('invalid diff text and head-without-base are rejected', async () => {
  await assert.rejects(() => call({ diff: 'hello world, not a diff', cwd: repo }), /无法从输入中解析出 diff/)
  await assert.rejects(() => call({ head: 'HEAD', cwd: repo }), /head 需要与 base 一起使用/)
})

await chk('registry accepts { "bugs": [...] } wrapper form', async () => {
  writeFileSync(path.join(repo, 'wrapped.json'), JSON.stringify({ bugs: exampleBugs }))
  const r = await call({ diff: couponDiff, registry: 'wrapped.json', cwd: repo })
  assert.equal(r.ok, true)
  assert.equal(r.verdict.code, 'blocked')
})

await chk('empty diff string is treated as no changes, not a parse error', async () => {
  const r = await call({ diff: '', cwd: repo })
  assert.equal(r.verdict.code, 'cleared')
  assert.equal(r.stats.files, 0)
  assert.match(r.report, /没有待检测的改动/)
})

await chk('default action is check', async () => {
  const r = await call({ diff: couponDiff, cwd: repo })
  assert.equal(r.action, 'check')
})

// ---- Java 仓库：影响面（改动 → 方法 → 调用链 → Controller API） ----
const javaRepo = path.join(work, 'java-repo')
function writeJava(rel, content) {
  const file = path.join(javaRepo, rel)
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, content)
}
const J_PRICE_V1 = `package com.shop.coupon;

public class PriceUtil {
    public static int calcDiscount(int amount, int threshold, int discount) {
        if (amount < threshold) {
            return 0;
        }
        return discount;
    }
}
`
const J_PRICE_V2 = J_PRICE_V1.replace('return 0;', 'return 1;')
const J_JAVA_BUGS = [
  { id: 'BUG-J1', title: '优惠券门槛未校验', glob: 'src/main/java/com/shop/**', func: 'CouponService.applyCoupon', sev: 'high',
    rules: [{ type: 'forbid', re: false, p: 'NEVER_MATCH_THIS' }], test: '回归下单接口：80 元订单用 100 元门槛券应返回 COUPON_THRESHOLD' },
  { id: 'BUG-J2', title: '折扣计算边界', glob: 'src/main/java/com/shop/**', func: 'calcDiscount', sev: 'mid',
    rules: [{ type: 'forbid', re: false, p: 'NEVER_MATCH_THIS' }] },
]
mkdirSync(path.join(javaRepo, '.regression-gate'), { recursive: true })
mkdirSync(path.join(javaRepo, 'src'), { recursive: true })
writeFileSync(path.join(javaRepo, '.regression-gate', 'bugs.json'), JSON.stringify(J_JAVA_BUGS, null, 2))
writeJava('src/main/java/com/shop/coupon/PriceUtil.java', J_PRICE_V1)
writeJava('src/main/java/com/shop/coupon/CouponService.java', `package com.shop.coupon;

import com.shop.model.Order;
import com.shop.model.Coupon;

public class CouponService {
    public int applyCoupon(Order order, Coupon coupon) {
        int discount = PriceUtil.calcDiscount(order.getAmount(), coupon.getThreshold(), coupon.getAmount());
        return discount;
    }
}
`)
writeJava('src/main/java/com/shop/order/OrderService.java', `package com.shop.order;

import com.shop.model.Order;
import com.shop.model.Coupon;
import com.shop.coupon.CouponService;

public class OrderService {
    private CouponService couponService;

    public int createOrder(Order order, Coupon coupon) {
        int discount = couponService.applyCoupon(order, coupon);
        return order.getAmount() - discount;
    }
}
`)
writeJava('src/main/java/com/shop/order/OrderController.java', `package com.shop.order;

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
`)
writeJava('src/main/java/com/shop/model/Order.java', `package com.shop.model;

public class Order {
    private int amount;
    public int getAmount() { return amount; }
}
`)
writeJava('src/main/java/com/shop/model/Coupon.java', `package com.shop.model;

public class Coupon {
    private int threshold;
    private int amount;
    public int getThreshold() { return threshold; }
    public int getAmount() { return amount; }
}
`)
git(['init', '-q'], javaRepo)
git(['config', 'user.email', 'test@example.com'], javaRepo)
git(['config', 'user.name', 'Test'], javaRepo)
git(['add', '.'], javaRepo)
git(['commit', '-q', '-m', 'java v1'], javaRepo)
writeJava('src/main/java/com/shop/coupon/PriceUtil.java', J_PRICE_V2)
git(['add', '.'], javaRepo)
git(['commit', '-q', '-m', 'java v2 change discount'], javaRepo)

await chk('check on a Java repo runs impact analysis: safe bug raised to review with chain + API', async () => {
  const r = await call({ base: 'HEAD~1', head: 'HEAD', cwd: javaRepo })
  assert.equal(r.ok, true)
  assert.equal(r.impact.ran, true)
  assert.equal(r.impact.stats.javaFiles, 6)
  assert.deepEqual(r.impact.changed.map((c) => c.class + '.' + c.method), ['PriceUtil.calcDiscount'])
  assert.equal(r.impact.apis.length, 1)
  assert.equal(r.impact.apis[0].label, 'POST /api/order/create')
  assert.equal(r.impact.apis[0].handler, 'OrderController.createOrder')
  assert.match(r.impact.apis[0].chain, /PriceUtil\.calcDiscount → CouponService\.applyCoupon → OrderService\.createOrder → OrderController\.createOrder/)
  const item = r.items.find((i) => i.id === 'BUG-J1')
  assert.equal(item.risk, 'review')
  assert.equal(item.impactRaised, true)
  assert.equal(item.impact.direct, false)
  assert.equal(item.impact.indirect[0].depth, 1)
  assert.match(item.impact.indirect[0].chain, /PriceUtil\.calcDiscount → CouponService\.applyCoupon/)
  assert.deepEqual(item.impact.relatedApis, ['POST /api/order/create'])
  const direct = r.items.find((i) => i.id === 'BUG-J2')
  assert.equal(direct.risk, 'review')
  assert.equal(direct.impact.direct, true)
  assert.equal(r.verdict.code, 'review')
  assert.match(r.report, /## 影响面与回归范围/)
  assert.match(r.report, /影响链路：PriceUtil\.calcDiscount → CouponService\.applyCoupon/)
  assert.match(r.report, /POST \/api\/order\/create/)
  assert.match(r.report, /影响面：改动 1 个方法，传播到 4 个方法、1 个上游 API/)
  assert.match(r.report, /影响面触达的缺陷条目（2 条）/)
})

await chk('check impact=false skips source scan; non-Java repos report impact as not run', async () => {
  let r = await call({ base: 'HEAD~1', head: 'HEAD', cwd: javaRepo, impact: false })
  assert.equal(r.impact, null)
  assert.doesNotMatch(r.report, /影响面/)
  assert.equal(r.items.find((i) => i.id === 'BUG-J1').risk, 'safe')
  r = await call({ diff: couponDiff, cwd: repo })
  assert.equal(r.impact.ran, false)
  assert.match(r.impact.reason, /没有 Java 源文件/)
  assert.match(r.report, /影响面：未分析/)
})

await chk('check with explicit diff on a Java repo also runs impact', async () => {
  const d = git(['diff', 'HEAD~1', 'HEAD'], javaRepo)
  const r = await call({ diff: d, cwd: javaRepo })
  assert.equal(r.impact.ran, true)
  assert.equal(r.impact.apis[0].label, 'POST /api/order/create')
  assert.equal(r.items.find((i) => i.id === 'BUG-J1').risk, 'review')
})

// ---- 判断规则：可以放行时自动整理新增缺陷 / 功能更新进缺陷库 ----
await chk('cleared change auto-organizes new feature update into registry (UPD-001); repeat and maintain=false behave', async () => {
  const dir = path.join(work, 'maint-repo')
  mkdirSync(path.join(dir, '.regression-gate'), { recursive: true })
  mkdirSync(path.join(dir, 'src', 'coupon'), { recursive: true })
  mkdirSync(path.join(dir, 'src', 'notify'), { recursive: true })
  const bugsFile = path.join(dir, '.regression-gate', 'bugs.json')
  writeFileSync(bugsFile, JSON.stringify(exampleBugs, null, 2))
  writeFileSync(path.join(dir, 'src', 'coupon', 'apply.js'), COUPON_GOOD)
  writeFileSync(path.join(dir, 'src', 'notify', 'notify.js'), 'export function sendNotice(order) {\n  return order.id;\n}\n')
  git(['init', '-q'], dir)
  git(['config', 'user.email', 'test@example.com'], dir)
  git(['config', 'user.name', 'Test'], dir)
  git(['add', '.'], dir)
  git(['commit', '-q', '-m', 'init'], dir)
  writeFileSync(path.join(dir, 'src', 'notify', 'notify.js'),
    'export function sendNotice(order) {\n  if (!order) throw new Error("NO_ORDER");\n  return order.id;\n}\n')

  let r = await call({ cwd: dir, updatedBy: '张三', version: 'v3.2.1' })
  assert.equal(r.verdict.code, 'cleared')
  assert.match(r.verdict.title, /缺陷库已自动更新/)
  assert.equal(r.maint.changed, true)
  assert.deepEqual(r.maint.added.map((x) => x.id), ['UPD-001'])
  assert.equal(r.maint.updatedBy, '张三')
  assert.equal(r.maint.version, 'v3.2.1')
  assert.deepEqual(r.unregistered, [])
  assert.equal(r.registry.bugs, 3)
  assert.equal(r.items.find((i) => i.id === 'UPD-001').risk, 'safe')
  assert.match(r.report, /## 缺陷库自动维护/)
  assert.match(r.report, /UPD-001 功能更新：notify/)
  assert.match(r.report, /缺陷库已自动更新/)
  const saved = JSON.parse(readFileSync(bugsFile, 'utf8'))
  assert.equal(saved.length, 3)
  const upd = saved.find((b) => b.id === 'UPD-001')
  assert.equal(upd.kind, 'update')
  assert.equal(upd.featureKey, 'notify')
  assert.match(upd.glob, /src\/notify\/notify\.js/)
  assert.equal(upd.updatedBy, '张三')
  assert.equal(upd.version, 'v3.2.1')
  assert.deepEqual(upd.rules, [])

  // 再跑同一份 diff：不重复新增，判定为「无需更新缺陷库」
  let r2 = await call({ cwd: dir, updatedBy: '张三', version: 'v3.2.1' })
  assert.equal(r2.verdict.code, 'cleared')
  assert.match(r2.verdict.title, /无需更新缺陷库/)
  assert.equal(r2.maint.changed, false)
  assert.deepEqual(r2.unregistered, [])
  assert.equal(JSON.parse(readFileSync(bugsFile, 'utf8')).length, 3)

  // maintain=false：只看结果，不写缺陷库
  let r3 = await call({ cwd: dir, maintain: false })
  assert.equal(r3.verdict.code, 'cleared')
  assert.match(r3.verdict.title, /自动维护已关闭/)
  assert.equal(r3.maint.skipped, true)
  assert.equal(r3.maint.changed, false)

  // 有高危命中时不改动缺陷库
  const before = readFileSync(bugsFile, 'utf8')
  let r4 = await call({ diff: couponDiff, cwd: dir })
  assert.equal(r4.verdict.code, 'blocked')
  assert.equal(r4.maint.changed, false)
  assert.equal(readFileSync(bugsFile, 'utf8'), before)
})


// ---- 内置缺陷库（最新成果）：开箱即用、init 落盘、preset 切换 ----
await chk('built-in fallback: check without registry uses default preset (20) and never creates registry file', async () => {
  const dir = path.join(work, 'builtin-fallback')
  mkdirSync(path.join(dir, 'src', 'coupon'), { recursive: true })
  writeFileSync(path.join(dir, 'src', 'coupon', 'apply.js'), COUPON_GOOD)
  git(['init', '-q'], dir)
  git(['config', 'user.email', 'test@example.com'], dir)
  git(['config', 'user.name', 'Test'], dir)
  git(['add', '.'], dir)
  git(['commit', '-q', '-m', 'init'], dir)
  writeFileSync(path.join(dir, 'src', 'coupon', 'apply.js'), COUPON_BAD)

  let r = await call({ cwd: dir, impact: false })
  assert.equal(r.ok, true)
  assert.equal(r.registry.source, 'preset')
  assert.equal(r.registry.preset, 'default')
  assert.equal(r.registry.bugs, 20)
  assert.match(r.registry.path, /内置缺陷库 default/)
  assert.equal(r.counts.high >= 1, true)
  assert.equal(existsSync(path.join(dir, '.regression-gate', 'bugs.json')), false)
  assert.equal(r.maint.skipped, true)
  assert.equal(r.maint.skippedReason, 'builtin')
  assert.match(r.report, /工作区没有 \.regression-gate\/bugs\.json/)
  assert.match(r.report, /action="init"/)
  assert.match(r.report, /缺陷库自动维护：未执行/)

  // 未命中任何内置档案的普通改动：初判可放行，但因使用内置库而不自动维护、也不落盘
  git(['checkout', '--', 'src/coupon/apply.js'], dir)
  const docsDiff = [
    'diff --git a/README.md b/README.md',
    '--- a/README.md',
    '+++ b/README.md',
    '@@ -1 +1,2 @@',
    '-old readme',
    '+new readme',
    '+extra line',
  ].join('\n')
  r = await call({ diff: docsDiff, cwd: dir, impact: false })
  assert.equal(r.verdict.code, 'cleared')
  assert.match(r.verdict.title, /使用内置缺陷库/)
  assert.equal(r.maint.skipped, true)
  assert.equal(r.maint.skippedReason, 'builtin')
  assert.deepEqual(r.unregistered, ['README.md'])
  assert.equal(existsSync(path.join(dir, '.regression-gate', 'bugs.json')), false)
})

await chk('preset=walkthrough checks the walkthrough example and hits all 12 classes', async () => {
  const dir = path.join(work, 'walkthrough-preset')
  mkdirSync(dir)
  const patchDiff = readFileSync(path.join(here, '..', 'examples', 'walkthrough.patch'), 'utf8')
  const r = await call({ diff: patchDiff, cwd: dir, preset: 'walkthrough', impact: false })
  assert.equal(r.registry.source, 'preset')
  assert.equal(r.registry.preset, 'walkthrough')
  assert.equal(r.registry.bugs, 12)
  assert.equal(r.verdict.code, 'blocked')
  assert.equal(r.counts.high, 12)
  assert.deepEqual(r.items.filter((i) => i.risk === 'high').map((i) => i.id).sort(),
    ['WG-001', 'WG-002', 'WG-003', 'WG-004', 'WG-005', 'WG-006', 'WG-007', 'WG-008', 'WG-009', 'WG-010', 'WG-011', 'WG-012'])
  assert.match(r.report, /WG-001/)
  // 显式 registry 指向不存在文件仍然报错（不被内置库兜底）
  await assert.rejects(() => call({ diff: patchDiff, cwd: dir, registry: 'nope.json' }), /未找到缺陷档案/)
  // 未知 preset 明确报错
  await assert.rejects(() => call({ diff: patchDiff, cwd: dir, preset: 'nope' }), /未知的内置缺陷库/)
})

await chk('init writes built-in library to .regression-gate/bugs.json; refuses overwrite unless force', async () => {
  const dir = path.join(work, 'init-repo')
  mkdirSync(path.join(dir, 'src', 'coupon'), { recursive: true })
  writeFileSync(path.join(dir, 'src', 'coupon', 'apply.js'), COUPON_GOOD)
  git(['init', '-q'], dir)
  git(['config', 'user.email', 'test@example.com'], dir)
  git(['config', 'user.name', 'Test'], dir)
  git(['add', '.'], dir)
  git(['commit', '-q', '-m', 'init'], dir)

  // 1) init walkthrough preset -> 12 条
  let r = await call({ action: 'init', preset: 'walkthrough', cwd: dir })
  assert.equal(r.ok, true)
  assert.equal(r.action, 'init')
  assert.equal(r.preset, 'walkthrough')
  assert.equal(r.registry.bugs, 12)
  assert.equal(r.registry.path, '.regression-gate/bugs.json')
  assert.equal(r.replaced, false)
  assert.match(r.report, /# 缺陷档案初始化/)
  assert.match(r.report, /走查问题库/)
  const regFile = path.join(dir, '.regression-gate', 'bugs.json')
  const saved = JSON.parse(readFileSync(regFile, 'utf8'))
  assert.equal(saved.length, 12)
  assert.equal(saved[0].id, 'WG-001')
  assert.equal(saved[0].rules.length, 3)

  // 2) list / validate 使用刚生成的档案
  const l = await call({ action: 'list', cwd: dir })
  assert.equal(l.registry.source, 'file')
  assert.equal(l.count, 12)
  assert.equal(l.presets.length, 3)
  assert.deepEqual(l.presets.map((p) => p.id), ['default', 'walkthrough', 'demo'])
  const v = await call({ action: 'validate', cwd: dir })
  assert.equal(v.valid, true)
  assert.equal(v.registry.source, 'file')

  // 3) 文件已存在：默认拒绝覆盖
  await assert.rejects(() => call({ action: 'init', cwd: dir }), /已存在/)
  assert.equal(JSON.parse(readFileSync(regFile, 'utf8')).length, 12)

  // 4) force=true 覆盖为 default（20 条）
  r = await call({ action: 'init', cwd: dir, force: true })
  assert.equal(r.replaced, true)
  assert.equal(r.preset, 'default')
  assert.equal(r.registry.bugs, 20)
  assert.equal(JSON.parse(readFileSync(regFile, 'utf8')).length, 20)

  // 5) 初始化后的档案可直接用于 check（走查示例补丁 12 条高危）
  const patchDiff = readFileSync(path.join(here, '..', 'examples', 'walkthrough.patch'), 'utf8')
  const c = await call({ diff: patchDiff, cwd: dir, impact: false })
  assert.equal(c.registry.source, 'file')
  assert.equal(c.verdict.code, 'blocked')
  assert.equal(c.counts.high, 12)

  // 6) 未知 preset 拒绝
  await assert.rejects(() => call({ action: 'init', preset: 'nope', cwd: dir, force: true }), /未知的内置缺陷库/)
})

rmSync(work, { recursive: true, force: true })
console.log(failures === 0 ? '\nALL PASS' : '\n' + failures + ' FAILED')
process.exit(failures ? 1 : 0)
