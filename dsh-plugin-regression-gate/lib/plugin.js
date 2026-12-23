/**
 * Regression Gate — Cordis plugin for DeepSeek Harness.
 *
 * Registers one model-facing tool, `regression_gate`, that checks a change
 * against a workspace defect registry (`.regression-gate/bugs.json`): every
 * entry records a previously fixed bug plus static guard rules, so a later
 * change that removes the fix or reintroduces the old pattern is flagged
 * before merge / release. The conclusion is a clue for a human reviewer, not
 * an automatic merge decision.
 */
import { readFile, readdir, writeFile, rename, unlink, mkdir, stat } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import path from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { analyze, gateInfo, validateBugs, auditRules, globMatch, analyzeImpact, mergeImpact, maintainLibrary } from './engine.js'
import { PRESET_META, PRESET_NAMES, getPresetBugs } from './presets.js'
import { buildReport, buildListReport, buildInitReport, formatTimestamp, verdictAdvice } from './report.js'

const execFileAsync = promisify(execFile)

/** Cordis plugin name. */
export const name = 'regression-gate'
/** Services required by this plugin. `workingDirectory` is read opportunistically. */
export const inject = ['tools']

const TOOL_NAME = 'regression_gate'
const DEFAULT_REGISTRY = '.regression-gate/bugs.json'
const MAX_DIFF_BYTES = 32 * 1024 * 1024

// 规则体检：只读扫描与缺陷 glob 相关的文本文件，逐条核对 keep 片段是否还在。
const AUDIT_SKIP_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', 'out', 'coverage', 'vendor', 'target',
  '.next', '.nuxt', '.idea', '.vscode', '__pycache__', '.venv', 'venv', '.regression-gate',
])
const AUDIT_BIN_RE = /\.(png|jpe?g|gif|webp|bmp|ico|woff2?|ttf|eot|otf|mp[34]|avi|mov|zip|gz|tgz|tar|rar|7z|pdf|jar|class|exe|dll|so|dylib|bin|wasm|lock)$/i
const AUDIT_LOCK_RE = /^(package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/
const AUDIT_MAX_WALK = 20000
const AUDIT_MAX_FILES = 3000
const AUDIT_MAX_BYTES = 512 * 1024

// 影响面分析：读取仓库里的 Java 源码做调用链传播。
const IMPACT_MAX_FILES = 5000
const IMPACT_MAX_BYTES = 512 * 1024
const IMPACT_MAX_TOTAL = 64 * 1024 * 1024

/**
 * Walk `cwd` (skipping heavy dirs) and read text files whose path matches at least one bug glob.
 * The registry file itself is excluded: otherwise keep patterns inside `bugs.json` would always
 * "match" and hide stale rules.
 * Returns `{ files: [{ path, content }], truncated }`. Read-only, never throws on unreadable dirs.
 */
async function collectScopedFiles(cwd, bugs, registryPath) {
  const regRel = path.relative(cwd, registryPath).split(path.sep).join('/')
  const skipReg = regRel && !regRel.startsWith('..') && !path.isAbsolute(regRel) ? regRel : ''
  const files = []
  let walked = 0
  let truncated = false
  const stack = ['']
  while (stack.length) {
    const relDir = stack.pop()
    let entries
    try {
      entries = await readdir(path.join(cwd, relDir), { withFileTypes: true })
    } catch {
      continue
    }
    for (const ent of entries) {
      const rel = relDir ? relDir + '/' + ent.name : ent.name
      if (ent.isDirectory()) {
        if (!AUDIT_SKIP_DIRS.has(ent.name)) stack.push(rel)
        continue
      }
      if (!ent.isFile()) continue
      if (++walked > AUDIT_MAX_WALK) {
        truncated = true
        break
      }
      if (skipReg && rel === skipReg) continue
      if (AUDIT_BIN_RE.test(ent.name) || AUDIT_LOCK_RE.test(ent.name)) continue
      if (!bugs.some((b) => globMatch(rel, b.glob))) continue
      if (files.length >= AUDIT_MAX_FILES) {
        truncated = true
        break
      }
      let buf
      try {
        buf = await readFile(path.join(cwd, rel))
      } catch {
        continue
      }
      if (buf.length > AUDIT_MAX_BYTES || buf.includes(0)) continue
      files.push({ path: rel, content: buf.toString('utf8') })
    }
    if (truncated) break
  }
  return { files, truncated }
}

/**
 * Walk `cwd` and read `.java` source files (skipping heavy dirs, src/test and test dirs).
 * Read-only. Returns `{ files: [{ path, content }], truncated }`.
 */
async function collectJavaFiles(cwd) {
  const files = []
  let walked = 0
  let totalBytes = 0
  let truncated = false
  const stack = ['']
  while (stack.length) {
    const relDir = stack.pop()
    let entries
    try {
      entries = await readdir(path.join(cwd, relDir), { withFileTypes: true })
    } catch {
      continue
    }
    for (const ent of entries) {
      const rel = relDir ? relDir + '/' + ent.name : ent.name
      if (ent.isDirectory()) {
        if (!AUDIT_SKIP_DIRS.has(ent.name)) stack.push(rel)
        continue
      }
      if (!ent.isFile() || !/\.java$/i.test(ent.name)) continue
      if (/(^|\/)src\/test\//.test(rel) || /(^|\/)test\//.test(rel)) continue
      if (++walked > AUDIT_MAX_WALK) {
        truncated = true
        break
      }
      if (files.length >= IMPACT_MAX_FILES) {
        truncated = true
        break
      }
      let buf
      try {
        buf = await readFile(path.join(cwd, rel))
      } catch {
        continue
      }
      if (buf.length > IMPACT_MAX_BYTES || buf.includes(0)) continue
      totalBytes += buf.length
      if (totalBytes > IMPACT_MAX_TOTAL) {
        truncated = true
        break
      }
      files.push({ path: rel, content: buf.toString('utf8') })
    }
    if (truncated) break
  }
  return { files, truncated }
}

function summarizeImpact(impact, scanTruncated) {
  if (!impact) return null
  if (!impact.ran) return { ran: false, reason: impact.reason || '' }
  return {
    ran: true,
    stats: impact.stats,
    truncated: !!scanTruncated,
    changed: impact.changed.map((c) => ({
      class: c.className,
      method: c.methodName,
      file: c.file,
      kind: c.kind,
      lines: (c.lines || []).slice(0, 5).map((l) => ({ side: l.side, line: l.no, text: l.text })),
    })),
    apis: impact.apis.map((a) => ({
      label: a.label,
      method: a.method,
      path: a.path,
      handler: a.className + '.' + a.methodName,
      depth: a.depth,
      chain: a.chainText,
    })),
    affected: impact.affected.slice(0, 100).map((m) => ({
      class: m.className,
      method: m.methodName,
      file: m.file,
      depth: m.depth,
      chain: m.chainText,
    })),
    bugHits: impact.bugHits.map((h) => ({
      bugId: h.bugId,
      direct: !!h.direct,
      minDepth: h.minDepth || 0,
      indirect: (h.indirect || []).slice(0, 5).map((x) => ({ depth: x.depth, chain: x.chainText })),
      relatedApis: h.relatedApis || [],
    })),
    scope: impact.scope,
    warnings: impact.warnings || [],
    unresolvedSamples: (impact.unresolvedSamples || []).slice(0, 10),
  }
}

function buildHealthReport(health) {
  const head = '规则体检：读取 ' + health.files + ' 个相关文件，检查 ' + health.keepRules + ' 条 keep 规则'
  const cut = health.truncated ? '（仓库文件较多，只扫描了部分文件，结果可能不完整）' : ''
  if (health.ok) return head + '，全部都能在当前代码里找到对应代码。' + cut
  const lines = [head + '，发现 ' + health.issues.length + ' 条可能已失效：' + cut]
  for (const issue of health.issues) lines.push('- ' + issue.message)
  lines.push('请确认后更新规则（重构改名 → 改片段/正则；功能下线 → 删除档案），不要让失效的 keep 规则继续空转。')
  return lines.join('\n')
}

/** Resolve the working directory: explicit `cwd`, else the session working directory. */
async function resolveCwd(ctx, exec, explicit) {
  let base = ''
  if (exec.agent) {
    const wd = typeof ctx.get === 'function' ? ctx.get('workingDirectory') : undefined
    if (wd && typeof wd.ensure === 'function') {
      try {
        base = (await wd.ensure(exec.agent, exec.signal)) || ''
      } catch (e) {
        if (exec.signal && exec.signal.aborted) throw e
      }
    }
  }
  base = base || process.cwd()
  return explicit ? path.resolve(base, explicit) : base
}

function registryLabel(file, cwd) {
  const rel = path.relative(cwd, file)
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : file
}

function diffFailureMessage(error, cwd) {
  if (error && error.name === 'AbortError') return 'git diff 被取消'
  const stderr = error && error.stderr ? String(error.stderr).trim() : ''
  const detail = stderr || (error && error.message) || String(error)
  return '执行 git diff 失败（cwd=' + cwd + '）：' + detail +
    '。请确认该目录是 git 仓库且有相应提交，或改用 diff 参数直接传入 unified diff 文本。'
}

/** Run `git diff` for the requested refs. Returns `{ text, command }`. */
async function gitDiff(cwd, args, signal) {
  const base = args.base ? String(args.base).trim() : ''
  const head = args.head ? String(args.head).trim() : ''
  if (head && !base) throw new Error('head 需要与 base 一起使用：例如 base="origin/main", head="HEAD"。')

  const common = ['diff', '--no-color', '--no-ext-diff']
  let revs
  let command
  if (base && head) {
    revs = [base + '...' + head]
    command = 'git diff ' + base + '...' + head
  } else if (base) {
    revs = [base]
    command = 'git diff ' + base
  } else {
    revs = ['HEAD']
    command = 'git diff HEAD'
  }

  try {
    const { stdout } = await execFileAsync('git', ['-C', cwd, ...common, ...revs], {
      cwd,
      encoding: 'utf8',
      maxBuffer: MAX_DIFF_BYTES,
      windowsHide: true,
      signal,
    })
    return { text: stdout || '', command }
  } catch (error) {
    throw new Error(diffFailureMessage(error, cwd))
  }
}

/** Read a registry file, accepting either a plain array or `{ "bugs": [...] }`. */
async function readRegistryFile(file) {
  const label = file
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      const missing = new Error('未找到缺陷档案 ' + label + '。可以运行 action="init" 把内置缺陷库写入该文件' +
        '（preset 可选 default / walkthrough / demo），或用 preset 参数直接使用内置缺陷库，' +
        '或用 registry 参数指定其它路径；也可以从回归闸门网页版「缺陷库」的导出备份直接复制。')
      missing.code = 'REGISTRY_MISSING'
      throw missing
    }
    throw new Error('无法读取缺陷档案 ' + label + '：' + ((error && error.message) || String(error)))
  }
  let data
  try {
    data = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch (error) {
    throw new Error('缺陷档案不是合法 JSON（' + label + '）：' + ((error && error.message) || String(error)))
  }
  if (data && !Array.isArray(data) && Array.isArray(data.bugs)) data = data.bugs
  return data
}

async function loadRegistry(file) {
  const data = await readRegistryFile(file)
  const check = validateBugs(data)
  if (check !== true) throw new Error('缺陷档案校验失败（' + file + '）：' + check)
  return data
}

/** 内置缺陷库来源。name: default / walkthrough / demo。 */
function presetSource(name) {
  const id = String(name || '').trim().toLowerCase()
  const meta = PRESET_META[id]
  const bugs = meta ? getPresetBugs(id) : null
  if (!bugs) {
    throw new Error('未知的内置缺陷库 preset "' + name + '"。可选：' + PRESET_NAMES.join(' / ') + '。')
  }
  return { preset: id, bugs, label: '内置缺陷库 ' + id + ' · ' + meta.short, meta }
}

async function fileExists(file) {
  try {
    await stat(file)
    return true
  } catch {
    return false
  }
}

/**
 * 解析本次检测使用的缺陷库来源。
 * 优先级：preset 参数 > registry 参数（必须存在）> 默认 .regression-gate/bugs.json；
 * 默认文件不存在且 fallback=true 时，回退到内置默认缺陷库（走查 12 条 + 演示 8 条）。
 * 返回 { bugs, label, path, kind: 'file' | 'preset', preset, fallback, note }。
 */
async function resolveRegistry(args, cwd, opts) {
  opts = opts || {}
  if (typeof args.preset === 'string' && args.preset.trim()) {
    const p = presetSource(args.preset)
    return { bugs: p.bugs, label: p.label, path: null, kind: 'preset', preset: p.preset, fallback: false, note: '' }
  }
  const explicit = typeof args.registry === 'string' && args.registry.trim() !== ''
  const registryPath = path.resolve(cwd, args.registry || DEFAULT_REGISTRY)
  const label = registryLabel(registryPath, cwd)
  if (explicit) {
    return { bugs: await loadRegistry(registryPath), label, path: registryPath, kind: 'file', preset: null, fallback: false, note: '' }
  }
  try {
    return { bugs: await loadRegistry(registryPath), label, path: registryPath, kind: 'file', preset: null, fallback: false, note: '' }
  } catch (error) {
    if (!(opts.fallback && error && error.code === 'REGISTRY_MISSING')) throw error
  }
  const p = presetSource('default')
  return {
    bugs: p.bugs,
    label: p.label,
    path: null,
    kind: 'preset',
    preset: 'default',
    fallback: true,
    note: '工作区没有 ' + label + '，本次使用内置缺陷库 default（走查问题库 12 条 + 演示示例 8 条）；可用 action="init" 把它写入仓库。',
  }
}

function normalizeRules(rules) {
  return (rules || []).map(function (r) {
    return { type: r.type, pattern: String(r.p || ''), regex: !!r.re }
  })
}

function summarizeBug(b) {
  return {
    id: String(b.id || ''),
    title: String(b.title || ''),
    kind: b.kind === 'update' ? 'update' : 'defect',
    severity: b.sev || 'mid',
    glob: b.glob || '',
    func: b.func || '',
    date: b.date || '',
    symptom: b.symptom || '',
    fix: b.fix || '',
    advice: b.test || '',
    category: b.category || '',
    version: b.version || '',
    updatedBy: b.updatedBy || '',
    updatedAt: b.updatedAt || '',
    updateSummary: b.updateSummary || '',
    featureKey: b.featureKey || '',
    rules: normalizeRules(b.rules),
  }
}

function detectUpdaterFromDiff(text) {
  const m = String(text || '').match(/^(?:From|Author):\s*([^<\n]+?)\s*(?:<|$)/m)
  return m ? m[1].trim() : ''
}

function summarizeMaint(maint) {
  if (!maint) return null
  return {
    changed: !!maint.changed,
    skipped: !!maint.skipped,
    skippedReason: maint.skippedReason || '',
    preset: maint.preset || '',
    added: (maint.added || []).map((x) => ({ id: x.id, title: x.title, summary: x.summary || '' })),
    updated: (maint.updated || []).map((x) => ({ id: x.id, title: x.title, summary: x.summary || '' })),
    summary: maint.summary || '',
    version: maint.version || '',
    updatedBy: maint.updatedBy || '',
    updatedAt: maint.updatedAt || '',
    featureKeys: maint.featureKeys || [],
    writeError: maint.writeError || null,
  }
}

/** Atomically replace the registry file: write a sibling temp file, then rename over the target. */
async function writeRegistryFile(file, bugs) {
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now()
  const text = JSON.stringify(bugs, null, 2) + '\n'
  try {
    await writeFile(tmp, text, 'utf8')
    await rename(tmp, file)
  } catch (error) {
    try { await unlink(tmp) } catch {}
    throw error
  }
}

function summarizeItems(res) {
  return res.items.map(function (it) {
    return {
      id: String(it.bug.id || ''),
      title: String(it.bug.title || ''),
      severity: it.bug.sev || 'mid',
      risk: it.risk,
      advice: it.bug.test || null,
      scopeFiles: it.scopeFiles || [],
      touchedFiles: it.touchedFiles || [],
      hits: it.hits.map(function (h) {
        return {
          kind: h.kind,
          file: h.file,
          line: h.no || 0,
          text: h.text,
          pattern: h.rule.p,
          regex: !!h.rule.re,
          deletedFile: !!h.deletedFile,
        }
      }),
      touches: it.touches.map(function (t) {
        return {
          file: t.file,
          hunks: t.hunks,
          added: t.addCount,
          removed: t.delCount,
          deleted: !!t.deleted,
          samples: (t.samples || []).map(function (s) {
            return { change: s.t, line: s.no, text: s.text }
          }),
        }
      }),
      impact: it.impact ? {
        direct: !!it.impact.direct,
        minDepth: it.impact.minDepth || 0,
        indirect: (it.impact.indirect || []).slice(0, 5).map(function (x) {
          return { depth: x.depth, chain: x.chainText }
        }),
        relatedApis: it.impact.relatedApis || [],
      } : null,
      impactRaised: !!it.impactRaised,
    }
  })
}

/**
 * Remove file sections whose path is in `paths` from a unified diff. The defect registry
 * itself may be rewritten by auto-maintenance; its own git diff must not be checked as code.
 */
function stripDiffPaths(text, paths) {
  if (!text || !paths.length) return text
  const skip = new Set(paths)
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n')
  const out = []
  let skipping = false
  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      const m = line.match(/^diff --git a\/.+? b\/(.+)$/)
      const p = m ? m[1].replace(/^"|"$/g, '') : ''
      skipping = skip.has(p)
    }
    if (!skipping) out.push(line)
  }
  return out.join('\n')
}

async function runCheck(args, exec, ctx) {
  if (args.head && !args.base) throw new Error('head 需要与 base 一起使用：例如 base="origin/main", head="HEAD"。')

  const cwd = await resolveCwd(ctx, exec, args.cwd)
  const reg = await resolveRegistry(args, cwd, { fallback: true })
  const registryPath = reg.path
  const label = reg.label
  const bugs = reg.bugs

  let raw
  let source
  if (typeof args.diff === 'string') {
    raw = args.diff
    source = 'diff 参数（unified diff 文本）'
  } else {
    const result = await gitDiff(cwd, args, exec.signal)
    raw = result.text
    source = result.command + '（仓库 ' + cwd + '）'
  }

  // 缺陷档案自身被自动维护改写时，git diff 里会出现它的改动：不计入待检测代码。
  const ignoredPaths = reg.kind === 'file' && registryPath ? [label] : []
  const rawInputHadDiff = !!raw.trim()
  raw = stripDiffPaths(raw, ignoredPaths)

  let res = analyze(raw, bugs)
  if (raw.trim() && res.stats.files === 0) {
    const why = res.errors && res.errors.length ? res.errors.join('；') : '未识别出任何文件 hunk'
    throw new Error('无法从输入中解析出 diff：' + why + '。请传入 git diff 产生的 unified diff（包含 ---、+++ 与 @@ 行）。')
  }

  // 影响面分析（Java）：把改动行定位到方法，沿调用链向上找调用方直到 Controller API；
  // 影响到缺陷函数的条目会提升为 review，并在报告里附带影响链路与回归接口范围。
  let impact = null
  let scanTruncated = false
  if (args.impact !== false && raw.trim()) {
    try {
      const scanned = await collectJavaFiles(cwd)
      scanTruncated = scanned.truncated
      impact = analyzeImpact(raw, scanned.files, bugs)
      if (impact.ran) res = mergeImpact(res, impact)
    } catch (error) {
      impact = { ran: false, reason: '影响面分析失败：' + ((error && error.message) || String(error)) }
    }
  }

  // 判断规则（可以放行时）：自动把本次新增缺陷 / 功能更新整理进缺陷库。
  // 全部为 safe（可以放行）时按功能分组新增 / 更新 UPD-xxx 功能更新记录并写回档案；有 blocked / review 时不改动缺陷库。
  const now = formatTimestamp()
  if (raw.trim()) {
    if (args.maintain === false) {
      res.maint = { changed: false, skipped: true, skippedReason: 'disabled', added: [], updated: [], summary: '', featureKeys: [] }
    } else if (reg.kind !== 'file') {
      // 使用内置缺陷库（preset 或找不到档案时的回退）时没有可写回的档案文件，跳过自动维护。
      res.maint = { changed: false, skipped: true, skippedReason: 'builtin', preset: reg.preset, added: [], updated: [], summary: '', featureKeys: [] }
    } else {
      const maint = maintainLibrary(res, raw, bugs, {
        now,
        date: now.slice(0, 10),
        updatedBy: (args.updatedBy && String(args.updatedBy).trim()) || detectUpdaterFromDiff(raw) || '未填写',
        version: (args.version && String(args.version).trim()) || '未标注',
        source: '自动维护 · 回归闸门插件',
      })
      if (maint.changed) {
        try {
          await writeRegistryFile(registryPath, bugs)
        } catch (error) {
          maint.writeError = (error && error.message) || String(error)
        }
      }
      res.maint = maint
    }
  }

  const noteParts = []
  if (reg.fallback && reg.note) noteParts.push(reg.note)
  if (!raw.trim()) {
    noteParts.push(rawInputHadDiff ? '只有缺陷档案自身发生变化，没有待检测的改动。' : '输入为空：没有待检测的改动。')
  }
  const report = buildReport(res, {
    bugsCount: bugs.length,
    registryLabel: label,
    source,
    note: noteParts.join(' '),
    timestamp: now,
    impact,
  })

  const gate = gateInfo(res, {})

  return {
    ok: true,
    action: 'check',
    source,
    cwd,
    registry: { path: label, bugs: bugs.length, source: reg.kind, preset: reg.preset, added: (res.maint && res.maint.added && res.maint.added.length) || 0 },
    stats: res.stats,
    counts: res.counts,
    verdict: {
      code: gate.code,
      conclusion: gate.conclusion,
      title: gate.title,
      detail: verdictAdvice(gate),
    },
    items: summarizeItems(res),
    unregistered: res.unregistered || [],
    maint: summarizeMaint(res.maint),
    errors: res.errors || [],
    impact: summarizeImpact(impact, scanTruncated),
    report,
  }
}

async function runList(args, exec, ctx) {
  const cwd = await resolveCwd(ctx, exec, args.cwd)
  const reg = await resolveRegistry(args, cwd, { fallback: true })
  const bugs = reg.bugs
  const report = buildListReport(bugs, { registryLabel: reg.label })
  return {
    ok: true,
    action: 'list',
    registry: { path: reg.label, bugs: bugs.length, source: reg.kind, preset: reg.preset },
    count: bugs.length,
    presets: PRESET_NAMES.map(function (id) {
      const m = PRESET_META[id]
      return { id: id, label: m.label, count: m.count, description: m.description }
    }),
    bugs: bugs.map(summarizeBug),
    report,
  }
}

/** action="init"：把内置缺陷库写入 .regression-gate/bugs.json（默认 preset=default，20 条）。 */
async function runInit(args, exec, ctx) {
  const cwd = await resolveCwd(ctx, exec, args.cwd)
  const p = presetSource(args.preset || 'default')
  const registryPath = path.resolve(cwd, args.registry || DEFAULT_REGISTRY)
  const label = registryLabel(registryPath, cwd)
  const existed = await fileExists(registryPath)
  if (existed && args.force !== true) {
    throw new Error('缺陷档案 ' + label + ' 已存在，未覆盖。如需用内置缺陷库覆盖，请传 force: true；仅想用内置库检测可直接传 preset，不用改文件。')
  }
  await mkdir(path.dirname(registryPath), { recursive: true })
  await writeRegistryFile(registryPath, p.bugs)
  return {
    ok: true,
    action: 'init',
    cwd,
    registry: { path: label, bugs: p.bugs.length, source: 'file', preset: p.preset },
    preset: p.preset,
    count: p.bugs.length,
    replaced: existed,
    report: buildInitReport(p.preset, { label, count: p.bugs.length, replaced: existed }),
  }
}

async function runValidate(args, exec, ctx) {
  const cwd = await resolveCwd(ctx, exec, args.cwd)
  const defaultPath = path.resolve(cwd, args.registry || DEFAULT_REGISTRY)
  try {
    const reg = await resolveRegistry(args, cwd, { fallback: false })
    const registryPath = reg.path || defaultPath
    const label = reg.label
    const bugs = reg.bugs
    let health = { checked: false, files: 0, keepRules: 0, ok: true, issues: [], truncated: false }
    let report = '校验通过：' + (reg.kind === 'preset' ? '内置缺陷库 ' + label + ' 格式正确' : '缺陷档案 ' + label + ' 格式正确') + '（共 ' + bugs.length + ' 条）。'
    try {
      const scanned = await collectScopedFiles(cwd, bugs, registryPath)
      const issues = auditRules(bugs, scanned.files)
      const keepRules = bugs.reduce(
        (n, b) => n + (b.rules || []).filter((r) => r.type === 'keep').length, 0)
      health = {
        checked: true,
        files: scanned.files.length,
        keepRules,
        ok: issues.length === 0,
        issues,
        truncated: scanned.truncated,
      }
      report += '\n\n' + buildHealthReport(health)
    } catch (error) {
      report += '\n\n规则体检未执行：' + ((error && error.message) || String(error))
    }
    return {
      ok: true,
      action: 'validate',
      valid: true,
      registry: { path: label, bugs: bugs.length, source: reg.kind, preset: reg.preset },
      count: bugs.length,
      error: null,
      health,
      report,
    }
  } catch (error) {
    const message = (error && error.message) || String(error)
    const label = registryLabel(defaultPath, cwd)
    return {
      ok: false,
      action: 'validate',
      valid: false,
      registry: { path: label, bugs: 0 },
      count: 0,
      error: message,
      report: '校验失败：' + message,
    }
  }
}

/** Register the model-facing `regression_gate` tool. */
export function apply(ctx) {
  ctx.tools.register(defineTool({
    name: TOOL_NAME,
    description: [
      '回归闸门（Regression Gate）：在提交前、合并前或发版前，检查代码变更是否会让“已经修复过的 Bug”再次出现。',
      '它读取工作区缺陷档案（默认 .regression-gate/bugs.json）：每条缺陷记录文件范围、禁止再次出现的写法（forbid 规则）、',
      '修复时加入且不得被删掉的关键代码（keep 规则）以及复核建议。',
      '插件内置最新成果缺陷库，开箱即用：preset=default 为默认内置缺陷库（走查问题库 WG-001 ~ WG-012 共 12 类 / 32 条规则 + 演示示例 8 条，共 20 条），',
      'preset=walkthrough 仅走查问题库（12 条），preset=demo 仅演示示例（8 条）；工作区还没有 .regression-gate/bugs.json 时，check / list 会自动改用内置默认缺陷库（报告里会注明），',
      '需要落盘成可维护的档案时调用 action="init"（可指定 preset 与 registry 路径，已存在文件默认不覆盖，需 force=true）。',
      '工具解析 git diff（或直接传入的 unified diff 文本），逐条比对并给出四种初判：',
      '1) 已拦截（blocked）：命中高危规则，必须逐项处理；',
      '2) 需复核（review）：没命中规则，但改动落在之前出过 Bug 的文件 / 函数里（或被 Java 影响链触达），需人工确认；',
      '3) 可以放行（cleared）：没有命中或触及任何已登记缺陷，但新增了缺陷 / 功能更新——自动从 diff 提取更新摘要并按功能整理进缺陷库（新增 kind="update" 的 UPD-xxx 功能更新记录或更新已有档案，记录更新时间 / 更新人员 / 产品版本），后续改动涉及这些文件时会进入「需复核」；',
      '4) 可以放行（cleared）：没有命中或触及任何已登记缺陷，也无需更新缺陷库（仅改文档 / 测试 / 格式，或同一份变更已整理过）。',
      '返回每项风险与命中位置（文件/行号/代码）、未登记的变更文件、缺陷库自动维护结果（maint）以及可直接贴进评审的 Markdown 报告。',
      'check 默认还会做 Java 影响面分析（可用 impact=false 关闭）：把改动行定位到方法，沿调用链向上找调用方，',
      '直到 Controller 上的 API 接口；返回改动定位、影响链路、受影响 API（建议回归的接口范围）以及间接触达的缺陷条目',
      '（改动没落在缺陷函数上、但改动所在的底层方法被缺陷函数调用到时会提升为 review），报告里附「影响面与回归范围」章节。',
      '这是静态规则比对与调用链启发式分析，不执行代码，结论需人工确认，不替代测试。validate 还会顺带做规则体检：对照当前代码检查每条 keep 规则是否还对得上，找不到会提示可能已失效。',
      '当用户要在提交/合并/上线前做回归检查，或问“这次改动会不会让之前修好的问题回来/影响旧功能”时使用；',
      '用户还没建缺陷档案时可直接检查（自动用内置缺陷库），或先调用 action="init" 把走查问题库 / 内置缺陷库写入 .regression-gate/bugs.json 并提交；',
      '要换库或查看内置库可用 preset 参数配合 check / list / validate。',
    ].join(''),
    parameters: {
      action: {
        type: 'string',
        enum: ['check', 'list', 'validate', 'init'],
        description: '操作类型，默认 check。check=检测变更的回归风险；list=列出缺陷档案中的条目（也返回可用的内置缺陷库 preset 列表）；validate=校验缺陷档案 JSON 的格式，并顺带做规则体检：只读扫描当前目录下与缺陷 glob 相关的文本文件，检查每条 keep 规则（修复代码片段）是否还能找到，找不到或 glob 匹配不到文件会提示可能已失效（重构改名、功能下线或 glob 写错）；init=把内置缺陷库（默认 preset=default：走查问题库 12 条 + 演示示例 8 条）写入 .regression-gate/bugs.json（或 registry 指定路径），已存在文件默认报错不覆盖，需传 force=true。',
      },
      diff: {
        type: 'string',
        description: 'unified diff 文本（git diff 的输出）。提供后直接分析这段文本，不调用 git。',
      },
      base: {
        type: 'string',
        description: 'git 基线引用（如 origin/main、HEAD~1、某个提交）：与 head 一起用时执行 git diff base...head；单独使用时执行 git diff base（工作区相对基线）。都不传时检查工作区相对 HEAD 的未提交改动（git diff HEAD）。',
      },
      head: {
        type: 'string',
        description: 'git 目标引用，必须与 base 一起使用：执行 git diff base...head，检查分支自共同祖先以来的改动。',
      },
      registry: {
        type: 'string',
        description: '缺陷档案路径，相对 cwd 解析；默认 .regression-gate/bugs.json。显式传入时该文件必须存在；未传且默认文件不存在时，check / list 自动回退到内置默认缺陷库（init 则会写入该默认路径）。',
      },
      preset: {
        type: 'string',
        enum: ['default', 'walkthrough', 'demo'],
        description: '使用内置缺陷库而不读档案文件（优先级高于 registry）：default=内置默认缺陷库（走查问题库 WG-001~WG-012 12 条 + 演示示例 8 条，共 20 条）；walkthrough=仅走查问题库（12 类复发模式、32 条规则，配套 examples/walkthrough.patch 可一次命中全部 12 类）；demo=演示示例 8 条。init 时表示要写入哪套内置库（缺省 default）。使用内置库时不会自动维护（没有可写回的档案文件）。',
      },
      force: {
        type: 'boolean',
        description: 'action="init" 时是否覆盖已存在的缺陷档案文件，默认 false（已存在会报错，不覆盖）。',
      },
      cwd: {
        type: 'string',
        description: '仓库目录（执行 git 与解析缺陷档案的基准目录）；省略时使用当前会话工作目录。',
      },
      impact: {
        type: 'boolean',
        description: 'check 时是否顺带做影响面分析，默认 true。仅解析 Java 源码（.java）：改动行 → 所在方法 → 沿调用链向上找调用方 → 直到 Controller API，给出受影响接口（回归范围）与间接触达的缺陷条目。非 Java 仓库会自动跳过；设为 false 可跳过源码扫描。',
      },
      maintain: {
        type: 'boolean',
        description: 'check 且判定可以放行时，是否自动把新增缺陷 / 功能更新整理进缺陷库，默认 true：提取 diff 更新摘要，按功能新增 kind="update" 的 UPD-xxx 功能更新记录或更新已有档案（含更新时间 / 更新人员 / 产品版本），写入缺陷档案文件。设为 false 只检测不写入（报告与结果会注明已关闭自动维护）。',
      },
      updatedBy: {
        type: 'string',
        description: '更新人员（自动维护写入缺陷库时记录）；省略时尝试从 diff 的 From / Author 行提取，否则记为“未填写”。',
      },
      version: {
        type: 'string',
        description: '产品版本（自动维护写入缺陷库时记录）；省略时记为“未标注”。',
      },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{
        type: 'text',
        text: value && typeof value.report === 'string' ? value.report : JSON.stringify(value, null, 2),
      }],
    },
    // check may atomically rewrite the defect registry (auto-maintenance on cleared): serialize with other tools.
    isConcurrencySafe: () => false,
    timeoutMs: 60000,
    async execute(args, exec) {
      const action = args.action || 'check'
      if (action === 'list') return await runList(args, exec, ctx)
      if (action === 'validate') return await runValidate(args, exec, ctx)
      if (action === 'init') return await runInit(args, exec, ctx)
      return await runCheck(args, exec, ctx)
    },
  }))
}
