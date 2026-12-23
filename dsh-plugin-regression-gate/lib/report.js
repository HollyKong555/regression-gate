/**
 * Markdown rendering for `regression_gate` results.
 *
 * Kept separate from the engine so the report wording can evolve without
 * touching rule semantics. No DOM, no I/O.
 */
import { gateInfo, SEV_LABEL } from './engine.js'
import { PRESET_META } from './presets.js'

function pad2(n) { return (n < 10 ? '0' : '') + n }

/** Local timestamp `YYYY-MM-DD HH:mm:ss`, stable across locales. */
export function formatTimestamp(date) {
  var d = date || new Date()
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' +
    pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds())
}

function ruleLabel(rule) {
  return rule.re ? '正则 /' + rule.p + '/i' : '片段 `' + rule.p + '`'
}

function riskItems(res) {
  return res.items.filter(function (i) { return i.risk !== 'safe' })
}

export function verdictAdvice(gate) {
  if (gate.code === 'blocked') {
    return '命中高危守卫规则，必须逐项处理：判定为回归先修复再提交；确认误报的在评审记录说明理由后由人放行。'
  }
  if (gate.code === 'review') {
    return '没有命中明确规则，但改动落在之前出过 Bug 的文件 / 函数（或被 Java 影响链触达），需人工按复核建议逐项确认。'
  }
  return gate.sub
}

/**
 * Build the reviewable Markdown report for one `check` run.
 * @param {object} res Result of `analyze()`.
 * @param {{bugsCount:number, registryLabel?:string, source?:string, note?:string, timestamp?:string}} meta
 */
export function buildReport(res, meta) {
  meta = meta || {}
  var g = gateInfo(res, {})
  var L = []
  L.push('# 回归闸门检测报告')
  L.push('')
  L.push('- 检测时间：' + (meta.timestamp || formatTimestamp()))
  L.push('- 变更规模：' + res.stats.files + ' 个文件（+' + res.stats.adds + ' / -' + res.stats.dels + ' 行）')
  L.push('- 缺陷档案：' + (meta.bugsCount || 0) + ' 条' + (meta.registryLabel ? '（' + meta.registryLabel + '）' : ''))
  if (meta.source) L.push('- 变更来源：' + meta.source)
  if (meta.note) L.push('- 说明：' + meta.note)
  L.push('- 闸门初判：**' + g.title + '**。' + verdictAdvice(g))
  L.push('- 人工复核：待确认（本工具只给初判与线索，是否放行由人决定）')
  var maint = res.maint || meta.maint || null
  if (maint) {
    if (maint.skipped) {
      if (maint.skippedReason === 'builtin') {
        L.push('- 缺陷库自动维护：未执行（本次使用内置缺陷库' + (maint.preset ? ' ' + maint.preset : '') + ' 检测，没有可写回的档案文件；如需自动维护，请先 action="init" 生成 .regression-gate/bugs.json，或用 registry 指定档案文件）')
      } else {
        L.push('- 缺陷库自动维护：已关闭（maintain=false，未写入缺陷库）')
      }
    } else if (maint.changed) {
      var mwhat = []
      if (maint.added && maint.added.length) mwhat.push('新增 ' + maint.added.length + ' 条功能更新记录')
      if (maint.updated && maint.updated.length) mwhat.push('更新 ' + maint.updated.length + ' 条缺陷档案')
      L.push('- 缺陷库自动维护：' + (mwhat.join('、') || '已更新') +
        '（版本 ' + (maint.version || '未标注') + ' · 更新人 ' + (maint.updatedBy || '未填写') + ' · ' + (maint.updatedAt || '') + '）' +
        (maint.writeError ? '；文件写入失败：' + maint.writeError : ''))
    } else if (g.code === 'blocked' || g.code === 'review') {
      L.push('- 缺陷库自动维护：存在待处理的风险项，本次不更新缺陷库（逐项人工处理后重新检测为可放行时再整理）')
    } else {
      L.push('- 缺陷库自动维护：本次无需更新（未提取到需要写入缺陷库的新增功能更新，或已整理过相同变更）')
    }
  }
  var imp = res.impact || (meta.impact && meta.impact.ran ? meta.impact : null)
  if (imp) {
    L.push('- 影响面：改动 ' + imp.stats.changedMethods + ' 个方法，传播到 ' + imp.stats.affectedMethods +
      ' 个方法、' + imp.stats.affectedApis + ' 个上游 API（Java 源码静态分析，' + imp.stats.javaFiles + ' 个文件）')
  } else if (meta.impact && !meta.impact.ran && meta.impact.reason) {
    L.push('- 影响面：未分析（' + meta.impact.reason + '）')
  }
  L.push('')

  var risky = riskItems(res)
  if (risky.length) {
    L.push('## 风险项')
    risky.forEach(function (it) {
      var b = it.bug
      L.push('')
      L.push('### ' + (it.risk === 'high' ? '【高危】' : '【待复核】') + b.id + ' ' + b.title)
      L.push('- 严重度：' + (SEV_LABEL[b.sev] || '中') + '；范围：' + (b.glob || '所有文件') + (b.func ? '；函数：' + b.func : ''))
      it.hits.slice(0, 8).forEach(function (h) {
        var txt = String(h.text).replace(/`/g, '\\`')
        L.push('- 命中' + (h.kind === 'forbid' ? ' forbid（新增行）' : ' keep（修复指纹被删）') +
          ' ' + (h.rule.re ? '正则' : '片段') + ' `' + (h.rule.re ? '/' + h.rule.p + '/i' : h.rule.p) + '` @ ' +
          h.file + (h.no ? ' L' + h.no : '') +
          '：`' + (h.kind === 'forbid' ? '+ ' : '- ') + txt + '`')
      })
      if (it.hits.length > 8) L.push('- …… 另有 ' + (it.hits.length - 8) + ' 处命中')
      if (!it.hits.length) {
        it.touches.forEach(function (t) {
          L.push('- 触达：' + t.file + '（改动 +' + t.addCount + ' / -' + t.delCount + ' 行，' + t.hunks + ' 个 hunk）')
        })
      }
      if (it.impact) {
        if (it.impact.direct) L.push('- 影响面：改动直接落在缺陷方法上')
        ;(it.impact.indirect || []).slice(0, 3).forEach(function (x) {
          L.push('- 影响链路：' + x.chainText + '（距改动 ' + x.depth + ' 层）')
        })
        if (it.impact.relatedApis && it.impact.relatedApis.length) {
          L.push('- 受影响接口：' + it.impact.relatedApis.join('、'))
        }
      }
      if (b.test) L.push('- 复核建议：' + b.test)
    })
  } else if (!res.stats.files) {
    L.push('本次没有可检测的改动。')
  } else {
    L.push('未发现风险项。')
  }

  if (maint && maint.changed) {
    L.push('')
    L.push('## 缺陷库自动维护')
    if (maint.added && maint.added.length) {
      L.push('### 新增功能更新记录（' + maint.added.length + ' 条）')
      maint.added.forEach(function (x) {
        L.push('- ' + x.id + ' ' + x.title + '：' + String(x.summary || '').replace(/\n/g, ' '))
      })
    }
    if (maint.updated && maint.updated.length) {
      L.push('### 更新缺陷档案（' + maint.updated.length + ' 条）')
      maint.updated.forEach(function (x) {
        L.push('- ' + x.id + ' ' + x.title + '：' + String(x.summary || '').replace(/\n/g, ' '))
      })
    }
    if (maint.writeError) L.push('- 写入失败：' + maint.writeError)
  }

  if (imp) {
    L.push('')
    L.push('## 影响面与回归范围')
    L.push('')
    L.push('### 改动定位（' + imp.changed.length + ' 个方法）')
    imp.changed.slice(0, 20).forEach(function (c) {
      var kindLabel = c.kind === 'direct' ? '改动所在' : (c.kind === 'file-deleted' ? '文件删除扩散' : '类级别改动扩散')
      var lines = (c.lines || []).filter(function (x) { return x && x.side && x.no }).slice(0, 3).map(function (x) {
        return x.side + 'L' + x.no
      })
      L.push('- ' + c.className + '.' + c.methodName + ' @ ' + c.file + '（' + kindLabel + (lines.length ? '，' + lines.join(' ') : '') + '）')
    })
    if (imp.changed.length > 20) L.push('- …… 另有 ' + (imp.changed.length - 20) + ' 个方法')
    L.push('')
    L.push('### 受影响 API（建议回归的接口范围，' + imp.apis.length + ' 个）')
    if (imp.apis.length) {
      imp.apis.forEach(function (a) {
        L.push('- ' + a.label + ' ← ' + (a.chainText || (a.className + '.' + a.methodName)))
      })
    } else {
      L.push('- 未识别到受影响的上游 API（项目可能不是 Spring MVC 风格，或调用链在接口/反射处断开）')
    }
    L.push('')
    L.push('### 受影响方法（' + imp.affected.length + ' 个）')
    imp.affected.slice(0, 30).forEach(function (m) {
      L.push('- ' + m.className + '.' + m.methodName + '（距改动 ' + m.depth + ' 层，' + m.file + '）')
    })
    if (imp.affected.length > 30) L.push('- …… 另有 ' + (imp.affected.length - 30) + ' 个方法')
    if (imp.bugHits && imp.bugHits.length) {
      L.push('')
      L.push('### 影响面触达的缺陷条目（' + imp.bugHits.length + ' 条）')
      imp.bugHits.forEach(function (h) {
        L.push('- ' + h.bugId + ' ' + h.title + (h.direct ? '（直接命中）' : '（间接触达）') +
          (h.relatedApis && h.relatedApis.length ? '；相关接口：' + h.relatedApis.join('、') : ''))
        h.indirect.slice(0, 3).forEach(function (x) {
          L.push('  - 链路：' + x.chainText + '（距改动 ' + x.depth + ' 层）')
        })
      })
    }
    if (imp.warnings && imp.warnings.length) {
      L.push('')
      L.push('### 影响面提示')
      imp.warnings.forEach(function (w) { L.push('- ' + w) })
    }
  }

  if (res.errors && res.errors.length) {
    L.push('')
    L.push('## 解析提示')
    res.errors.forEach(function (e) { L.push('- ' + e) })
  }

  var safe = res.items.filter(function (i) { return i.risk === 'safe' })
  if (safe.length) {
    L.push('')
    L.push('## 未受影响')
    safe.forEach(function (it) { L.push('- ' + it.bug.id + ' ' + it.bug.title) })
  }

  if (res.unregistered && res.unregistered.length) {
    L.push('')
    L.push('## 未登记的变更文件（本次未被任何缺陷档案覆盖）')
    res.unregistered.forEach(function (f) { L.push('- ' + f) })
    L.push('')
    L.push('提示：若这些文件与历史 Bug 有关，请把它们补进缺陷档案；若确认无关，可由人工判定放行。')
  }

  L.push('')
  L.push('> 结论需人工确认：静态规则比对只提供线索，不执行代码，也不替代单元测试与代码评审。')
  L.push('')
  return L.join('\n')
}

/** Build the Markdown summary for the `init` action. */
export function buildInitReport(presetName, meta) {
  meta = meta || {}
  var m = PRESET_META[presetName] || { label: presetName, description: '' }
  var L = []
  L.push('# 缺陷档案初始化')
  L.push('')
  L.push('- 写入文件：' + meta.label + '（' + meta.count + ' 条' + (meta.replaced ? '，已覆盖原有文件' : '') + '）')
  L.push('- 预设：' + m.label + (m.description ? ' — ' + m.description : ''))
  L.push('- 下一步：把该文件提交到仓库（git add ' + meta.label + '），之后每次提交前运行 regression_gate check 即可；也可以在文件里继续增删缺陷档案，或运行 validate 做规则体检。')
  L.push('')
  return L.join('\n')
}

/** Build the Markdown listing for the `list` action. */
export function buildListReport(bugs, meta) {
  meta = meta || {}
  var L = []
  L.push('# 缺陷档案（' + bugs.length + ' 条）')
  L.push('')
  if (meta.registryLabel) L.push('- 档案路径：' + meta.registryLabel)
  L.push('')
  bugs.forEach(function (b) {
    L.push('## ' + b.id + ' ' + b.title)
    if (b.kind === 'update') {
      L.push('- 类型：功能更新记录（自动维护，无守卫规则）')
      if (b.updatedAt) {
        L.push('- 更新时间：' + b.updatedAt + (b.updatedBy ? ' · 更新人：' + b.updatedBy : '') + (b.version ? ' · 产品版本：' + b.version : ''))
      }
      if (b.glob) L.push('- 覆盖文件：' + b.glob)
      if (b.updateSummary) L.push('- 更新摘要：' + String(b.updateSummary).replace(/\n/g, ' '))
      if (b.test) L.push('- 复核建议：' + b.test)
      L.push('')
      return
    }
    L.push('- 严重度：' + (SEV_LABEL[b.sev] || '中') + '；范围：' + (b.glob || '所有文件') + (b.func ? '；函数：' + b.func : ''))
    if (b.date) L.push('- 修复日期：' + b.date)
    L.push('- 规则：')
    ;(b.rules || []).forEach(function (r) {
      L.push('  - ' + (r.type === 'forbid' ? 'forbid（禁止出现在新增行）' : 'keep（修复代码不得被删除）') + ' ' + ruleLabel(r))
    })
    if (b.symptom) L.push('- 原症状：' + b.symptom)
    if (b.fix) L.push('- 修复方式：' + b.fix)
    if (b.test) L.push('- 复核建议：' + b.test)
    L.push('')
  })
  return L.join('\n')
}
