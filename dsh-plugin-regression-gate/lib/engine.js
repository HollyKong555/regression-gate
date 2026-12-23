/**
 * 回归闸门引擎（与 regression-gate/index.html 网页版同一份实现，纯函数、无 DOM 依赖）。
 *
 * 工作流：parseDiff -> analyze -> gateInfo；validateBugs 校验缺陷档案。
 * 修改规则语义时请同步更新网页版并跑 test/engine.test.mjs。
 */
/* ================= 引擎：diff 解析 ================= */
function escapeRe(s){ return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

function globMatch(path, globs){
  if(!globs || !String(globs).trim()) return true;
  return String(globs).split(/[,\s]+/).filter(Boolean).some(function(g){
    var re = new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*/g, '\u0001').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')
      .replace(/\u0001/g, '.*') + '$');
    return re.test(path);
  });
}

function cleanDiffPath(p){
  p = String(p).replace(/\t.*$/, '').trim();
  if(p === '/dev/null') return null;
  if(p.indexOf('a/') === 0 || p.indexOf('b/') === 0) p = p.slice(2);
  return p;
}

function parseDiff(text){
  var res = {files:[], errors:[], stats:{files:0, adds:0, dels:0}};
  if(!text || !text.trim()) return res;
  var lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  var cur = null, hunk = null, oldNo = 0, newNo = 0, inHunk = false, sawHunk = false;

  function newFile(path){
    cur = {path:path || '', oldPath:'', deleted:false, created:false, hunks:[]};
    res.files.push(cur);
    hunk = null; inHunk = false;
  }

  for(var i = 0; i < lines.length; i++){
    var raw = lines[i];
    if(raw.indexOf('diff --git ') === 0){
      var m = raw.match(/^diff --git a\/.+? b\/(.+)$/);
      newFile(m ? m[1].replace(/^"|"$/g, '') : '');
      continue;
    }
    if(!inHunk && raw.indexOf('new file mode') === 0){ if(cur) cur.created = true; continue; }
    if(!inHunk && raw.indexOf('deleted file mode') === 0){ if(cur) cur.deleted = true; continue; }
    if(!inHunk && raw.indexOf('--- ') === 0){
      var op = cleanDiffPath(raw.slice(4));
      if(!cur) newFile('');
      cur.oldPath = op || '';
      if(op === null) cur.created = true;
      continue;
    }
    if(!inHunk && raw.indexOf('+++ ') === 0){
      var np = cleanDiffPath(raw.slice(4));
      if(!cur) newFile('');
      if(np === null){
        cur.deleted = true;
        if(cur.oldPath) cur.path = cur.oldPath;
      } else {
        if(!cur.path) cur.path = np;
        else if(cur.path !== np) cur.path = np;
      }
      continue;
    }
    if(raw.indexOf('@@') === 0){
      var mh = raw.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@ ?(.*)$/);
      if(!mh){ res.errors.push('无法解析 hunk 头：' + raw.slice(0, 48)); continue; }
      if(!cur || !cur.path) newFile('');
      hunk = {oldStart:+mh[1], newStart:+mh[2], header:(mh[3] || '').trim(), lines:[]};
      cur.hunks.push(hunk);
      oldNo = +mh[1]; newNo = +mh[2];
      inHunk = true; sawHunk = true;
      continue;
    }
    if(!inHunk) continue;
    if(raw.charAt(0) === '\\') continue;
    if(i === lines.length - 1 && raw === '') continue;
    var ch = raw.charAt(0);
    if(ch === '+'){
      hunk.lines.push({t:'+', text:raw.slice(1), newNo:newNo});
      newNo++; res.stats.adds++;
    } else if(ch === '-'){
      hunk.lines.push({t:'-', text:raw.slice(1), oldNo:oldNo});
      oldNo++; res.stats.dels++;
    } else if(ch === ' '){
      hunk.lines.push({t:' ', text:raw.slice(1), oldNo:oldNo, newNo:newNo});
      oldNo++; newNo++;
    } else if(raw === ''){
      hunk.lines.push({t:' ', text:'', oldNo:oldNo, newNo:newNo});
      oldNo++; newNo++;
    } else {
      inHunk = false; hunk = null;
    }
  }
  res.files = res.files.filter(function(f){ return !!f.path; });
  res.stats.files = res.files.length;
  if(!sawHunk) res.errors.push('没有识别到 diff 内容。请粘贴 git diff 的输出（需要包含 ---、+++ 与 @@ 行）。');
  return res;
}

/* ================= 引擎：检测 ================= */
function compileRules(rules){
  return (rules || []).map(function(r){
    var o = {type:r.type, p:String(r.p || ''), re:!!r.re, err:null, rx:null};
    if(o.re && o.p){
      try{ o.rx = new RegExp(o.p, 'i'); }
      catch(e){ o.err = e.message; }
    }
    return o;
  });
}

function testRule(rule, text){
  if(!rule.p) return false;
  if(rule.re){ return rule.rx ? rule.rx.test(text) : false; }
  return text.indexOf(rule.p) >= 0;
}

function hunkTouchesFunc(h, func){
  var name = String(func || '').trim();
  if(!name) return true;
  var head = (h.header || '').trim();
  if(head && head.indexOf(name) >= 0) return true;
  var n = escapeRe(name);
  // 行内兜底：hunk 头没带函数名时，在改动行的上下文里找「像定义」的行。
  // 语言无关的几种形态——关键字声明（JS/TS、Python/Ruby、Kotlin/Swift、Rust、Go…）、
  // 类 C 方法签名 name(...) [throws …] [-> T] { 或 :（Java/Dart/C#/C++/TS/JS 简写方法）、
  // Go 带接收者的方法、Objective-C 的 - (void)name。
  // 只认定义，不认调用：apply(order); 不算触达。
  var defRes = [
    new RegExp('(?:function|class|const|let|var|val|def|fun|func|fn|interface|enum|struct|trait|impl|module|namespace|type)\\s+' + n + '\\b'),
    new RegExp('(?:^|[^\\w$])' + n + '\\s*\\([^)\\n]*\\)\\s*(?:throws\\s+[\\w.,\\s]+?)?(?:->\\s*[^\\s{]+\\s*)?[{\\:]'),
    new RegExp('func\\s*\\([^)]*\\)\\s*' + n + '\\b'),
    new RegExp('[-+]\\s*\\([^)]*\\)\\s*' + n + '\\b')
  ];
  for(var i = 0; i < h.lines.length; i++){
    var text = h.lines[i].text;
    for(var j = 0; j < defRes.length; j++){
      if(defRes[j].test(text)) return true;
    }
  }
  if(!head) return true;
  return false;
}

var SEV_LABEL = {high:'高', mid:'中', low:'低'};
var SEV_RANK = {high:0, mid:1, low:2};
var RISK_RANK = {high:0, review:1, safe:2};

function compareItems(a, b){
  if(RISK_RANK[a.risk] !== RISK_RANK[b.risk]) return RISK_RANK[a.risk] - RISK_RANK[b.risk];
  var sa = SEV_RANK[a.bug.sev], sb = SEV_RANK[b.bug.sev];
  if(sa === undefined) sa = 1;
  if(sb === undefined) sb = 1;
  if(sa !== sb) return sa - sb;
  if(b.hits.length !== a.hits.length) return b.hits.length - a.hits.length;
  return a.bug.id < b.bug.id ? -1 : 1;
}

function computeDiffHash(s){
  var h = 2166136261;
  for(var i = 0; i < s.length; i++){
    h ^= s.charCodeAt(i);
    h = (h + (h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24)) >>> 0;
  }
  return ('0000000' + h.toString(16)).slice(-8) + '-' + s.length;
}

function analyze(diffText, bugs){
  var parsed = parseDiff(diffText);
  var out = {
    stats:parsed.stats,
    errors:parsed.errors.slice(),
    items:[],
    counts:{high:0, review:0, safe:0, unregistered:0},
    unregistered:[]
  };
  if(!parsed.stats.files) return out;

  var selfHash = computeDiffHash(diffText);
  var covered = {};
  (bugs || []).forEach(function(bug){
    // 功能更新记录：由当前这份 diff 自动生成时，不对本次自身判为触达（但仍算已覆盖，避免重复检测时报未登记）
    if(bug.kind === 'update' && bug.lastHash && bug.lastHash === selfHash){
      parsed.files.forEach(function(f){ if(globMatch(f.path, bug.glob)) covered[f.path] = true; });
      return;
    }
    var rules = compileRules(bug.rules);
    var hits = [], touches = [], touchedFiles = [], scopeFiles = [];
    rules.forEach(function(rule){
      if(rule.err) out.errors.push(bug.id + ' 有一条正则无效，已跳过：' + rule.err);
    });
    parsed.files.forEach(function(f){
      if(!globMatch(f.path, bug.glob)) return;
      covered[f.path] = true;
      scopeFiles.push(f.path);
      var added = [], removed = [];
      f.hunks.forEach(function(h){
        h.lines.forEach(function(l){
          if(l.t === '+') added.push({file:f.path, no:l.newNo, text:l.text});
          else if(l.t === '-') removed.push({file:f.path, no:l.oldNo, text:l.text});
        });
      });
      var fileHits = [];
      rules.forEach(function(rule){
        if(rule.err || !rule.p) return;
        if(rule.type === 'forbid'){
          added.forEach(function(l){
            if(testRule(rule, l.text)){
              fileHits.push({kind:'forbid', rule:rule, file:f.path, no:l.no, text:l.text, deletedFile:false});
            }
          });
        } else if(rule.type === 'keep'){
          if(f.deleted){
            fileHits.push({kind:'keep', rule:rule, file:f.path, no:0, text:'（整个文件已删除）', deletedFile:true});
          } else {
            var removedHit = removed.filter(function(l){ return testRule(rule, l.text); });
            if(removedHit.length){
              var restored = added.some(function(l){ return testRule(rule, l.text); });
              if(!restored){
                removedHit.forEach(function(l){
                  fileHits.push({kind:'keep', rule:rule, file:f.path, no:l.no, text:l.text, deletedFile:false});
                });
              }
            }
          }
        }
      });
      hits = hits.concat(fileHits);

      if(added.length + removed.length > 0 || f.deleted) touchedFiles.push(f.path);
      var related = f.hunks.filter(function(h){ return hunkTouchesFunc(h, bug.func); });
      if(related.length && (added.length + removed.length > 0 || f.deleted)){
        var samples = [];
        related.forEach(function(h){
          h.lines.forEach(function(l){
            if((l.t === '+' || l.t === '-') && samples.length < 5){
              samples.push({t:l.t, text:l.text, no:(l.t === '+' ? l.newNo : l.oldNo)});
            }
          });
        });
        touches.push({file:f.path, hunks:related.length, addCount:added.length, delCount:removed.length, samples:samples, deleted:f.deleted});
      }
    });

    hits.sort(function(a, b){ return (a.kind === 'keep' ? 0 : 1) - (b.kind === 'keep' ? 0 : 1); });
    var risk = hits.length ? 'high' : (touches.length ? 'review' : 'safe');
    out.items.push({
      bug:bug, risk:risk, hits:hits, touches:touches,
      scopeFiles:scopeFiles, touchedFiles:touchedFiles
    });
  });

  out.items.sort(compareItems);
  out.items.forEach(function(it){ out.counts[it.risk]++; });
  out.unregistered = parsed.files.filter(function(f){ return !covered[f.path]; }).map(function(f){ return f.path; });
  out.counts.unregistered = out.unregistered.length;
  return out;
}

function gateInfo(res, decisions){
  decisions = decisions || {};
  var high = res.items.filter(function(i){ return i.risk === 'high'; });
  var review = res.items.filter(function(i){ return i.risk === 'review'; });
  var rejected = high.concat(review).filter(function(i){ return decisions[i.bug.id] === 'reject'; });
  var hiUndec = high.filter(function(i){ return !decisions[i.bug.id]; }).length;
  var rvUndec = review.filter(function(i){ return !decisions[i.bug.id]; }).length;
  var riskyCount = high.length + review.length;
  var maint = res.maint || null;
  // (1) 拦截：命中高危守卫规则，必须逐项处理
  if(rejected.length){
    return {code:'rejected', icon:'×', conclusion:'已打回',
      title:'已打回：' + rejected.length + ' 项被判定为回归',
      sub:'修复并重新提交代码后再检测一次。已判定的项可以在卡片上撤销。'};
  }
  if(hiUndec > 0){
    return {code:'blocked', icon:'!', conclusion:'已拦截',
      title:'已拦截：还有 ' + hiUndec + ' 项高危回归风险待处理',
      sub:'本次变更命中高危守卫规则，必须逐项处理：查看命中详情，判定为回归先修复再提交；确认误报的在评审记录说明理由后点「确认无影响」放行。全部处理完，闸门才会给出结论。'};
  }
  // (2) 需复核：没命中规则，但改动落在之前出过 Bug 的文件 / 函数（或被影响链触达）
  if(rvUndec > 0){
    return {code:'review', icon:'?', conclusion:'需复核',
      title:'需复核：还有 ' + rvUndec + ' 项变更触及已登记缺陷',
      sub:'没有命中明确规则，但改动落在之前出过 Bug 的文件 / 函数（或被 Java 影响链触达），需人工按复核建议确认后再放行。'};
  }
  // (3)(4) 可以放行：区分「新增了缺陷，已自动整理到缺陷库」与「无需更新缺陷库」
  if(riskyCount === 0){
    if(maint && maint.changed){
      var what = [];
      if(maint.added && maint.added.length){
        what.push('新增 ' + maint.added.length + ' 条功能更新记录（' + maint.added.map(function(x){ return x.id; }).join('、') + '）');
      }
      if(maint.updated && maint.updated.length) what.push('更新 ' + maint.updated.length + ' 条缺陷档案');
      var detail = '本次变更没有命中或触及任何已登记缺陷，已自动将新增缺陷 / 功能更新整理进缺陷库：' +
        (what.length ? what.join('、') : '缺陷库内容已更新') +
        '（版本 ' + (maint.version || '未标注') + ' · 更新人 ' + (maint.updatedBy || '未填写') + ' · ' + (maint.updatedAt || '') + '）。';
      if(maint.writeError) detail += '注意：缺陷库文件写入失败（' + maint.writeError + '），以上整理结果尚未落盘。';
      return {code:'cleared', icon:'✓', conclusion:'可以放行',
        title:'可以放行：未命中已登记缺陷，缺陷库已自动更新',
        sub:detail};
    }
    if(maint && maint.skipped){
      if(maint.skippedReason === 'builtin'){
        return {code:'cleared', icon:'✓', conclusion:'可以放行',
          title:'可以放行：未命中已登记缺陷（使用内置缺陷库）',
          sub:'本次变更没有命中或触及内置缺陷库中的任何档案；如需把新增缺陷 / 功能更新自动整理进缺陷库，请先运行 action="init" 生成 .regression-gate/bugs.json。'};
      }
      return {code:'cleared', icon:'✓', conclusion:'可以放行',
        title:'可以放行：未命中已登记缺陷（缺陷库自动维护已关闭）',
        sub:'本次变更没有命中或触及任何已登记缺陷；已指定 maintain=false，未自动把本次更新整理进缺陷库。'};
    }
    return {code:'cleared', icon:'✓', conclusion:'可以放行',
      title:'可以放行：未命中已登记缺陷，无需更新缺陷库',
      sub:'本次变更没有命中或触及任何已登记缺陷，也没有提取到需要写入缺陷库的新增缺陷 / 功能更新（如仅改文档、测试、格式，或与上次检测相同）。'};
  }
  return {code:'cleared', icon:'✓', conclusion:'可以放行',
    title:'可以放行：风险项已全部人工确认',
    sub:'共 ' + high.length + ' 项高危、' + review.length + ' 项待复核，均已确认无影响。'};
}

/* ================= 引擎：缺陷库自动维护（可以放行时整理新增缺陷 / 功能更新） =================
 * 当本次变更没有命中或触及任何已登记缺陷时，从 diff 提取功能更新摘要：
 * - 没有可写入的功能更新（仅文档/测试/格式，或同一份 diff 已维护过）→ maint.changed = false；
 * - 否则按功能模块新增 / 更新 kind:'update' 的功能更新记录（编号 UPD-xxx，无守卫规则），
 *   写入缺陷库，并把新增条目的覆盖文件从「未登记文件」里移除。
 */
var UPD_CODE_EXT = /\.(js|jsx|mjs|cjs|ts|tsx|vue|svelte|java|kt|kts|py|go|rs|cs|php|rb|swift|c|cc|cpp|h|hpp|sql|html|htm|css|scss|less|xml|sh)$/i;
var UPD_SKIP_PATH = /(^|\/)(__tests__|tests?|spec|e2e|docs?|node_modules|dist|build|target|\.git)\//i;

function isFeatureFile(path){
  var p = String(path || '');
  if(!UPD_CODE_EXT.test(p)) return false;
  if(UPD_SKIP_PATH.test(p)) return false;
  if(/\.(test|spec)\.[^.]+$/i.test(p) || /Tests?\.(java|kt|cs)$/.test(p)) return false;
  return true;
}

function featureKeyOf(path){
  var parts = String(path || '').split('/').filter(Boolean);
  var base = parts.length ? parts[parts.length - 1] : '';
  var dirs = parts.slice(0, -1);
  var skip = {src:1, main:1, java:1, com:1, org:1, cn:1, net:1, views:1, view:1, pages:1, page:1, components:1, component:1, api:1, apis:1, controller:1, controllers:1, service:1, services:1, impl:1, mapper:1, mappers:1, dao:1, entity:1, entities:1, dto:1, vo:1, store:1, stores:1, router:1, routers:1, utils:1, util:1, assets:1, modules:1, module:1, resources:1, static:1, db:1, migration:1, sql:1, webapp:1, app:1, lib:1, common:1, base:1};
  for(var i = dirs.length - 1; i >= 0; i--){
    var d = dirs[i];
    if(d && !skip[d.toLowerCase()]) return d;
  }
  var name = base.replace(/\.[^.]+$/, '').replace(/(Controller|ServiceImpl|Service|Mapper|Impl|List|Index|Apply)$/i, '');
  return name || 'root';
}

function funcNamesFromHeader(header){
  var s = String(header || '').trim();
  var out = [];
  if(!s) return out;
  var kw = {if:1, for:1, while:1, switch:1, catch:1, return:1};
  var res = [
    /(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g,
    /(?:const|let|var|val)\s+([A-Za-z_$][\w$]*)\s*=/g,
    /\b(?:def|fun|func|fn)\s+([A-Za-z_$][\w$]*)/g,
    /([A-Za-z_$][\w$]*)\s*\([^()]*\)\s*(?:throws\s+[\w.,\s]+?)?(?:->\s*[^{]+)?\{?\s*$/g
  ];
  res.forEach(function(re){
    var m;
    while((m = re.exec(s))){
      var n = m[1];
      if(n && !kw[n] && out.indexOf(n) < 0 && out.length < 8) out.push(n);
      if(m.index === re.lastIndex) re.lastIndex++;
    }
  });
  return out;
}

function isSignificantCodeLine(line){
  var t = String(line || '').trim();
  if(t.length < 3) return false;
  if(/^[{}()\[\];,.<>\/\\]+$/.test(t)) return false;
  if(/^(\/\/|\/\*|\*|\*\/|#|<!--|--)/.test(t)) return false;
  if(/^(import|package)\b/.test(t)) return false;
  return true;
}

function trimCodeLine(line){
  return String(line || '').trim().replace(/\s+/g, ' ').slice(0, 90);
}

function extractUpdateInfo(diffText){
  var parsed = parseDiff(diffText);
  var groups = [], map = {};
  var totalFiles = 0, totalAdds = 0, totalDels = 0;
  parsed.files.forEach(function(f){
    if(!isFeatureFile(f.path)) return;
    var adds = [], dels = [], funcs = [];
    var addCount = 0, delCount = 0;
    f.hunks.forEach(function(h){
      funcNamesFromHeader(h.header).forEach(function(n){
        if(funcs.indexOf(n) < 0 && funcs.length < 8) funcs.push(n);
      });
      h.lines.forEach(function(l){
        if(l.t === '+'){ addCount++; if(isSignificantCodeLine(l.text) && adds.length < 3) adds.push(trimCodeLine(l.text)); }
        else if(l.t === '-'){ delCount++; if(isSignificantCodeLine(l.text) && dels.length < 3) dels.push(trimCodeLine(l.text)); }
      });
    });
    var key = featureKeyOf(f.path);
    var g = map[key];
    if(!g){ g = {key:key, label:key, files:[], adds:0, dels:0, funcs:[], addSamples:[], delSamples:[]}; map[key] = g; groups.push(g); }
    g.files.push(f.path); g.adds += addCount; g.dels += delCount;
    funcs.forEach(function(n){ if(g.funcs.indexOf(n) < 0 && g.funcs.length < 8) g.funcs.push(n); });
    adds.forEach(function(s){ if(g.addSamples.indexOf(s) < 0 && g.addSamples.length < 3) g.addSamples.push(s); });
    dels.forEach(function(s){ if(g.delSamples.indexOf(s) < 0 && g.delSamples.length < 3) g.delSamples.push(s); });
    totalFiles++; totalAdds += addCount; totalDels += delCount;
  });
  groups.forEach(function(g){
    var parts = [];
    parts.push('涉及 ' + g.files.length + ' 个文件（+' + g.adds + ' / -' + g.dels + ' 行）');
    if(g.funcs.length) parts.push('改动函数：' + g.funcs.slice(0, 5).join('、'));
    if(g.addSamples.length) parts.push('关键新增：' + g.addSamples.slice(0, 2).join(' ／ '));
    if(g.delSamples.length) parts.push('关键删除：' + g.delSamples.slice(0, 2).join(' ／ '));
    g.summary = parts.join('；');
  });
  groups.sort(function(a, b){ return b.files.length - a.files.length; });
  return {groups:groups, files:totalFiles, adds:totalAdds, dels:totalDels,
    summary:groups.map(function(g){ return '【' + g.key + '】' + g.summary; }).join('\n')};
}

function nextUpdateId(bugs){
  var max = 0;
  (bugs || []).forEach(function(b){
    var m = String(b.id || '').match(/^UPD-(\d+)$/);
    if(m){ var n = parseInt(m[1], 10); if(n > max) max = n; }
  });
  return 'UPD-' + ('00' + (max + 1)).slice(-3);
}

/**
 * 缺陷库自动维护（纯函数，直接修改传入的 res / bugs）：
 * - 有风险项（blocked / review）：不改动缺陷库，返回 changed=false（先逐项人工处理，重新检测可放行时再整理）；
 * - 可以放行：按功能分组新增 / 更新「功能更新记录」（kind:'update'，编号 UPD-xxx，无守卫规则），
 *   并把新增条目覆盖的文件从 res.unregistered 里移除、作为 safe 条目并入 res.items；
 * - 同一份 diff 重复检测时（existing.lastHash === hash）不重复新增 / 更新 → maint.changed = false。
 * meta: { now, date, updatedBy, version, logId, source }
 * 返回 maint: { changed, added:[{id,title,summary}], updated:[{id,title,summary}], summary,
 *              version, updatedBy, updatedAt, featureKeys }
 */
function maintainLibrary(res, diffText, bugs, meta){
  meta = meta || {};
  bugs = bugs || [];
  var now = meta.now || '';
  var version = meta.version || '未标注';
  var updatedBy = meta.updatedBy || '未填写';
  var logId = meta.logId || '';
  var source = meta.source || '自动维护 · 回归闸门插件';
  var maint = {changed:false, added:[], updated:[], summary:'', version:version, updatedBy:updatedBy,
    updatedAt:now, featureKeys:[], logId:logId, source:source};
  var info = extractUpdateInfo(diffText);
  if(!info.groups.length) return maint;
  var hash = computeDiffHash(diffText);
  var impacted = {};
  var impactedList = [];
  (res.items || []).forEach(function(it){
    if(it.risk !== 'safe'){ impacted[it.bug.id] = 1; impactedList.push(it); }
  });
  if(impactedList.length){
    // 有拦截 / 待复核项：本次不自动整理缺陷库（先逐项人工处理，重新检测为可放行时再整理）
    return maint;
  }
  // 可以放行：按功能分组新增 / 更新「功能更新记录」
  var touched = [];
  info.groups.slice(0, 6).forEach(function(g){
    var existing = null;
    for(var i = 0; i < bugs.length; i++){
      if(bugs[i].kind === 'update' && bugs[i].featureKey === g.key){ existing = bugs[i]; break; }
    }
    if(existing && existing.lastHash === hash) return; // 同一份变更重复检测：缺陷库无更新
    if(existing){
      var oldFiles = String(existing.glob || '').split(/[,\s]+/).filter(Boolean);
      g.files.forEach(function(p){ if(oldFiles.indexOf(p) < 0) oldFiles.push(p); });
      existing.glob = oldFiles.slice(0, 20).join(', ');
      existing.version = version;
      existing.updatedBy = updatedBy;
      existing.updatedAt = now;
      existing.updateSummary = g.summary;
      existing.lastHash = hash;
      existing.source = source;
      existing.history = (existing.history || []).concat([{time:now, by:updatedBy, version:version, summary:g.summary, logId:logId}]).slice(-8);
      maint.updated.push({id:existing.id, title:existing.title, summary:g.summary});
      touched.push(g.key);
    } else {
      var id = nextUpdateId(bugs);
      var entry = {
        id:id, kind:'update', title:'功能更新：' + g.label,
        glob:g.files.slice(0, 12).join(', '), func:'', sev:'low', date:meta.date || '',
        category:'功能更新', source:source,
        version:version, updatedBy:updatedBy, updatedAt:now,
        featureKey:g.key, lastHash:hash, updateSummary:g.summary,
        symptom:'', fix:'', test:'后续改动涉及这些文件时，人工确认是否影响该功能。',
        rules:[],
        history:[{time:now, by:updatedBy, version:version, summary:g.summary, logId:logId}]
      };
      bugs.push(entry);
      maint.added.push({id:id, title:entry.title, summary:g.summary});
      touched.push(g.key);
    }
  });
  if(maint.added.length || maint.updated.length){
    maint.changed = true;
    maint.summary = info.summary;
    maint.featureKeys = touched;
    // 新增 / 更新的功能更新记录纳入本次检测结果（未受影响），并从「未登记文件」里移除其覆盖的文件
    var touchedIds = maint.added.concat(maint.updated).map(function(x){ return x.id; });
    touchedIds.forEach(function(id){
      for(var i = 0; i < bugs.length; i++){
        if(bugs[i].id === id){
          var b = bugs[i];
          var matched = (res.unregistered || []).filter(function(f){ return globMatch(f, b.glob); });
          var exists = (res.items || []).some(function(it){ return it.bug && it.bug.id === id; });
          if(!exists){
            res.items.push({bug:b, risk:'safe', hits:[], touches:[], scopeFiles:matched, touchedFiles:matched});
            res.counts.safe = (res.counts.safe || 0) + 1;
          }
          res.unregistered = (res.unregistered || []).filter(function(f){ return matched.indexOf(f) < 0; });
          break;
        }
      }
    });
    res.items.sort(compareItems);
    res.counts.unregistered = (res.unregistered || []).length;
  }
  return maint;
}

/**
 * 规则体检（纯函数）：对照当前文件快照，检查每条 keep 规则是否还能在对应代码里找到。
 * files: [{ path, content }] —— 当前仓库的文本文件快照（只需传入可能相关的文件）。
 * 返回 issues: [{ bugId, kind: 'keep-missing' | 'glob-empty', ruleIndex, pattern, regex, message }]
 * - keep-missing：该缺陷 glob 范围内的文件里找不到 keep 片段（重构改名 / 功能下线 / glob 写错）。
 * - glob-empty：glob 在当前文件里一个也没匹配到，规则无法核实（ruleIndex 为 -1，pattern 为 glob）。
 * forbid 规则不参与体检（旧写法本来就该消失，找不到才是正常）。
 */
function auditRules(bugs, files){
  var out = [];
  files = files || [];
  (bugs || []).forEach(function(bug){
    if(bug.kind === 'update') return;
    var globs = bug.glob ? String(bug.glob) : '';
    var scoped = files.filter(function(f){ return globMatch(f.path, globs); });
    if(globs.trim() && !scoped.length){
      out.push({bugId:bug.id, kind:'glob-empty', ruleIndex:-1, pattern:globs, regex:false,
        message: bug.id + '：glob「' + globs + '」在当前目录里没有匹配到任何文件，规则无法核实'});
      return;
    }
    var compiled = compileRules(bug.rules);
    compiled.forEach(function(rule, idx){
      if(rule.type !== 'keep' || rule.err || !rule.p) return;
      var found = scoped.some(function(f){ return testRule(rule, f.content); });
      if(found) return;
      var label = rule.re ? '/' + rule.p + '/i' : rule.p;
      out.push({bugId:bug.id, kind:'keep-missing', ruleIndex:idx, pattern:rule.p, regex:rule.re,
        message: bug.id + '：keep 规则「' + label + '」在当前代码里找不到，可能已重构改名、功能下线，或 glob 写错'});
    });
  });
  return out;
}

function validateBugs(arr){
  if(!Array.isArray(arr)) return '顶层应为数组。';
  if(!arr.length) return '数组为空。';
  var seen = {};
  for(var i = 0; i < arr.length; i++){
    var b = arr[i];
    if(!b || typeof b !== 'object') return '第 ' + (i + 1) + ' 条不是对象。';
    if(typeof b.id !== 'string' || !b.id.trim()) return '第 ' + (i + 1) + ' 条缺少 id。';
    var id = b.id.trim();
    if(seen[id]) return 'id 重复：' + id;
    seen[id] = 1;
    if(typeof b.title !== 'string' || !b.title.trim()) return id + ' 缺少 title。';
    // 功能更新记录（kind: 'update'，网页版自动维护生成）允许没有守卫规则
    var isUpdate = b.kind === 'update';
    var rulesArr = Array.isArray(b.rules) ? b.rules : [];
    if(!isUpdate && !rulesArr.length) return id + ' 没有规则。';
    for(var j = 0; j < rulesArr.length; j++){
      var r = rulesArr[j];
      if(!r || (r.type !== 'forbid' && r.type !== 'keep')) return id + ' 第 ' + (j + 1) + ' 条规则类型必须是 forbid 或 keep。';
      if(typeof r.p !== 'string' || !r.p) return id + ' 第 ' + (j + 1) + ' 条规则缺少匹配模式。';
      if(r.re){ try{ new RegExp(r.p, 'i'); }catch(e){ return id + ' 第 ' + (j + 1) + ' 条正则无效：' + e.message; } }
    }
    if(b.glob != null && typeof b.glob !== 'string') return id + ' 的 glob 应为字符串。';
    if(b.sev != null && ['high', 'mid', 'low'].indexOf(b.sev) < 0) return id + ' 的 sev 只能是 high / mid / low。';
    if(b.func != null && typeof b.func !== 'string') return id + ' 的 func 应为字符串。';
  }
  return true;
}

/* ================= 引擎：Java 解析与影响面分析 =================
 * 借鉴 JCCI（Java Code Commit Impact）的调用链传播思路：
 *   改动行 → 所在方法 → 沿调用图向上找调用方 → 直到 Controller API。
 * 纯文本静态分析，不执行代码；源码来自调用方传入的 files 快照（[{ path, content }]）。
 * 目前只解析 .java 文件；其他语言仍走 forbid / keep 规则与 hunk 触达。
 */
var JAVA_PRIM = {int:1, long:1, short:1, byte:1, char:1, float:1, double:1, boolean:1, void:1};
var JAVA_SKIP = {if:1, for:1, while:1, switch:1, catch:1, return:1, new:1, throw:1, synchronized:1, assert:1, super:1, this:1, instanceof:1, do:1, else:1, try:1, finally:1, case:1, default:1, break:1, continue:1, class:1, interface:1, enum:1, record:1, package:1, import:1, extends:1, implements:1, throws:1};
var JAVA_KEYWORDS = {if:1, for:1, while:1, switch:1, catch:1, return:1, new:1, throw:1, do:1, else:1, try:1, finally:1, case:1, default:1, break:1, continue:1, this:1, super:1, null:1, true:1, false:1, instanceof:1, synchronized:1, assert:1, public:1, private:1, protected:1, static:1, final:1, abstract:1, class:1, interface:1, enum:1, extends:1, implements:1, import:1, package:1};
var JAVA_MAPPING = {GetMapping:'GET', PostMapping:'POST', PutMapping:'PUT', DeleteMapping:'DELETE', PatchMapping:'PATCH', RequestMapping:''};
var JAVA_INDEX_SKIP_RE = /(^|\/)(\.git|node_modules|target|build|out|dist|\.idea|\.gradle|\.regression-gate)(\/|$)/;

function lineStartsOf(src){
  var starts = [0];
  for(var i = 0; i < src.length; i++){ if(src.charCodeAt(i) === 10) starts.push(i + 1); }
  return starts;
}

function offsetLineAt(starts, off){
  var lo = 0, hi = starts.length - 1;
  while(lo < hi){
    var mid = (lo + hi + 1) >> 1;
    if(starts[mid] <= off) lo = mid; else hi = mid - 1;
  }
  return lo + 1;
}

/** 注释替换为空格、字符串内容替换为空格（引号保留），结果与原文等长，便于按 offset 回查原文与行号。 */
function javaClean(src){
  var out = src.split(''), n = src.length, i = 0, st = 0;
  while(i < n){
    var c = src.charAt(i), d = i + 1 < n ? src.charAt(i + 1) : '';
    if(st === 0){
      if(c === '/' && d === '/'){ out[i] = ' '; out[i + 1] = ' '; st = 1; i += 2; continue; }
      if(c === '/' && d === '*'){ out[i] = ' '; out[i + 1] = ' '; st = 2; i += 2; continue; }
      if(c === '"'){ st = 3; i++; continue; }
      if(c === "'"){ st = 4; i++; continue; }
      i++; continue;
    }
    if(st === 1){ if(c === '\n'){ st = 0; } else { out[i] = ' '; } i++; continue; }
    if(st === 2){
      if(c === '*' && d === '/'){ out[i] = ' '; out[i + 1] = ' '; st = 0; i += 2; continue; }
      if(c !== '\n'){ out[i] = ' '; }
      i++; continue;
    }
    if(st === 3 || st === 4){
      var q = st === 3 ? '"' : "'";
      if(c === '\\'){ if(c !== '\n') out[i] = ' '; if(d && d !== '\n') out[i + 1] = ' '; i += 2; continue; }
      if(c === q){ st = 0; i++; continue; }
      if(c !== '\n'){ out[i] = ' '; }
      i++; continue;
    }
  }
  return out.join('');
}

function matchBraceAt(clean, open){
  var depth = 0;
  for(var i = open; i < clean.length; i++){
    var c = clean.charAt(i);
    if(c === '{') depth++;
    else if(c === '}'){ depth--; if(depth === 0) return i; }
  }
  return clean.length - 1;
}

function splitTopLevel(text, sep){
  var out = [], depth = 0, cur = '';
  for(var i = 0; i < text.length; i++){
    var c = text.charAt(i);
    if(c === '(' || c === '[' || c === '{' || c === '<') depth++;
    else if(c === ')' || c === ']' || c === '}' || c === '>') depth = Math.max(0, depth - 1);
    if(c === sep && depth === 0){ out.push(cur); cur = ''; continue; }
    cur += c;
  }
  out.push(cur);
  return out;
}

function parseAnnotations(raw){
  var out = [];
  var re = /@([A-Za-z_$][\w$.]*)(\s*\([^)]*\))?/g, m;
  while((m = re.exec(String(raw || '')))){
    out.push({name: m[1].split('.').pop(), arg: m[2] ? m[2].replace(/^\s*\(/, '').replace(/\)\s*$/, '') : ''});
  }
  return out;
}

function stripAnnotations(s){
  return String(s || '').replace(/@[A-Za-z_$][\w$.]*(\s*\([^)]*\))?/g, ' ').trim();
}

function simplifyType(t){
  t = String(t || '').trim().replace(/^final\s+/, '');
  for(var k = 0; k < 6; k++){
    var n = t.replace(/<[^<>]*>/g, '');
    if(n === t) break;
    t = n;
  }
  return t.replace(/\[\]/g, '').replace(/\s+/g, '').replace(/^[?]+/, '').trim();
}

function firstNonWhiteOffset(text, from, to){
  for(var i = from; i < to && i < text.length; i++){
    var c = text.charAt(i);
    if(c !== ' ' && c !== '\t' && c !== '\r' && c !== '\n') return i;
  }
  return from;
}

function parseParamList(text){
  var out = [];
  text = String(text || '').trim();
  if(!text) return out;
  splitTopLevel(text, ',').forEach(function(p){
    p = stripAnnotations(p).replace(/\bfinal\b/g, ' ').trim();
    if(!p) return;
    p = p.replace(/\.\.\./g, '[]');
    var m = p.match(/^(.*?)\s*([A-Za-z_$][\w$]*)$/);
    if(!m || !m[1]) return;
    out.push({type: simplifyType(m[1]), name: m[2]});
  });
  return out;
}

function parseMethodSignature(cleanSeg, className){
  var t = stripAnnotations(cleanSeg).replace(/\s+/g, ' ').trim();
  if(!t) return null;
  if(t.indexOf('=') >= 0) return null;
  if(/\b(class|interface|enum|record|new)\b/.test(t)) return null;
  var lp = t.lastIndexOf('(');
  if(lp < 0) return null;
  var tail = t.slice(lp);
  var rp = tail.indexOf(')');
  if(rp < 0) return null;
  var after = tail.slice(rp + 1).trim();
  if(after && !/^throws\b/.test(after)) return null;
  var head = t.slice(0, lp).trim();
  var hm = head.match(/([A-Za-z_$][\w$]*)$/);
  if(!hm) return null;
  var name = hm[1];
  var before = head.slice(0, head.length - name.length).trim();
  var isStatic = /\bstatic\b/.test(before);
  var retType = before.replace(/\b(public|protected|private|static|final|abstract|synchronized|native|default|strictfp)\b/g, ' ').replace(/\s+/g, ' ').trim();
  if(!retType && name !== className) return null;
  if(name === className && !retType) retType = className;
  return {name: name, returnType: retType, params: parseParamList(tail.slice(1, rp)), isStatic: isStatic};
}

function extractCalls(bodyClean, bodyStartOffset, starts){
  var calls = [], seen = {};
  var re = /(?<![.\w$])([A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*)\s*\.\s*([A-Za-z_$][\w$]*)\s*\(|(?<![.\w$])([A-Za-z_$][\w$]*)\s*\(/g, m;
  while((m = re.exec(bodyClean))){
    var line = offsetLineAt(starts, bodyStartOffset + m.index);
    if(m[1] !== undefined){
      var chain = m[1].replace(/\s+/g, '').split('.');
      var name = m[2];
      if(JAVA_SKIP[name]) continue;
      var key = chain.join('.') + '.' + name;
      if(seen[key]) continue;
      seen[key] = 1;
      calls.push({qualifier: chain.join('.'), chain: chain, name: name, line: line});
    } else {
      var name2 = m[3];
      if(JAVA_SKIP[name2]) continue;
      var before = bodyClean.slice(Math.max(0, m.index - 8), m.index);
      if(/\bnew\s*$/.test(before)) continue;
      if(seen['.' + name2]) continue;
      seen['.' + name2] = 1;
      calls.push({qualifier: '', chain: [], name: name2, line: line});
    }
  }
  return calls;
}

function extractLocals(bodyClean){
  var out = {};
  var re = /(?:^|[;{(\s,])([A-Za-z_$][\w$.]*(?:\s*<[^;=(){}]*?>)?(?:\s*\[\s*\])?)\s+([a-z_$][\w$]*)\s*(?=[=;:,)\]])/g, m;
  while((m = re.exec(bodyClean))){
    var type = simplifyType(m[1]);
    if(!type || JAVA_PRIM[type.toLowerCase()] || JAVA_KEYWORDS[type]) continue;
    if(!out[m[2]]) out[m[2]] = type;
  }
  return out;
}

function firstMappingPath(arg){
  arg = String(arg || '');
  var m = arg.match(/(?:value|path)\s*=\s*(?:\{[^}]*\}|"[^"]*")/);
  if(m){ var s = m[0].match(/"([^"]*)"/); return s ? s[1] : ''; }
  var m2 = arg.match(/^\s*(?:\{[^}]*\}|"[^"]*")/);
  if(m2){ var s2 = m2[0].match(/"([^"]*)"/); return s2 ? s2[1] : ''; }
  return '';
}

function joinApiPath(base, sub){
  var p = ('/' + String(base || '') + '/' + String(sub || '')).replace(/\/+/g, '/');
  if(p.length > 1 && p.charAt(p.length - 1) === '/') p = p.slice(0, -1);
  return p;
}

function parseFields(cleanSeg, cls){
  var t = stripAnnotations(cleanSeg).replace(/\s+/g, ' ').trim();
  if(!t) return;
  var eq = t.indexOf('=');
  if(eq >= 0) t = t.slice(0, eq);
  t = t.replace(/\b(public|protected|private|static|final|transient|volatile)\b/g, ' ').replace(/\s+/g, ' ').trim();
  if(!t) return;
  var curType = '';
  splitTopLevel(t, ',').forEach(function(part, idx){
    part = part.trim();
    if(idx === 0){
      var m = part.match(/^(.*?)\s*([A-Za-z_$][\w$]*)$/);
      if(!m || !m[1]) return;
      curType = simplifyType(m[1]);
      if(curType) cls.fields.push({name: m[2], type: curType});
    } else {
      var m2 = part.match(/^([A-Za-z_$][\w$]*)$/);
      if(m2 && curType) cls.fields.push({name: m2[1], type: curType});
    }
  });
}

function scanClassBody(clean, src, starts, openPos, closePos, cls){
  var i = openPos + 1, segStart = i, paren = 0;

  function handle(segEnd, hasBody, bodyEnd){
    var segClean = clean.slice(segStart, segEnd);
    var sig = parseMethodSignature(segClean, cls.name);
    if(sig){
      var firstNon = firstNonWhiteOffset(clean, segStart, segEnd);
      var rawSeg = src.slice(firstNon, segEnd);
      var anns = parseAnnotations(rawSeg);
      var method = {
        name: sig.name, className: cls.name, file: cls.file,
        returnType: sig.returnType, params: sig.params, static: sig.isStatic,
        annotations: anns, startLine: offsetLineAt(starts, firstNon),
        endLine: offsetLineAt(starts, hasBody ? bodyEnd : segEnd),
        isApi: false, apis: [], calls: [], locals: {}, body: ''
      };
      if(hasBody){
        var bodyClean = clean.slice(segEnd + 1, bodyEnd);
        method.body = bodyClean.length > 20000 ? bodyClean.slice(0, 20000) : bodyClean;
        method.calls = extractCalls(bodyClean, segEnd + 1, starts);
        method.locals = extractLocals(bodyClean);
      }
      if(cls.controller){
        var apis = [];
        anns.forEach(function(a){
          if(JAVA_MAPPING[a.name] === undefined) return;
          var hm = JAVA_MAPPING[a.name];
          var hms;
          if(hm){ hms = [hm]; }
          else {
            hms = [];
            var r = /RequestMethod\.(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)/gi, mm;
            while((mm = r.exec(a.arg))) hms.push(mm[1].toUpperCase());
            if(!hms.length) hms = ['ALL'];
          }
          var path = joinApiPath(cls.basePath, firstMappingPath(a.arg));
          hms.forEach(function(m){ apis.push({method: m, path: path, label: m + ' ' + path}); });
        });
        if(apis.length){ method.isApi = true; method.apis = apis; }
      }
      cls.methods.push(method);
      return;
    }
    if(!hasBody) parseFields(segClean, cls);
  }

  while(i < closePos){
    var c = clean.charAt(i);
    if(c === '(') paren++;
    else if(c === ')') paren = Math.max(0, paren - 1);
    else if(paren === 0 && c === ';'){
      handle(i, false, 0);
      i++; segStart = i; continue;
    } else if(paren === 0 && c === '{'){
      var end = matchBraceAt(clean, i);
      handle(i, true, end);
      i = end + 1; segStart = i; continue;
    }
    i++;
  }
}

/** 解析单个 Java 源文件：包、import、类（extends/implements/注解/字段）与方法（行范围、注解、调用点、局部变量）。 */
function parseJavaSource(filePath, content){
  var src = String(content == null ? '' : content);
  var clean = javaClean(src);
  var starts = lineStartsOf(src);
  var result = {path: filePath, packageName: '', imports: [], classes: []};
  var pm = clean.match(/\bpackage\s+([\w.]+)\s*;/);
  if(pm) result.packageName = pm[1];
  var imRe = /\bimport\s+(static\s+)?([\w.]+(?:\.\*)?)\s*;/g, im;
  while((im = imRe.exec(clean))){
    result.imports.push({path: im[2], isStatic: !!im[1], wildcard: /\.\*$/.test(im[2])});
  }
  var clsRe = /\b(class|interface|enum|record)\s+([A-Za-z_$][\w$]*)/g, cm;
  while((cm = clsRe.exec(clean))){
    if(cm.index > 0 && clean.charAt(cm.index - 1) === '.') continue;
    var kw = cm[1], cname = cm[2], kwPos = cm.index;
    var openPos = clean.indexOf('{', kwPos + cm[0].length);
    if(openPos < 0) continue;
    var semiPos = clean.indexOf(';', kwPos);
    if(semiPos >= 0 && semiPos < openPos) continue;
    var closePos = matchBraceAt(clean, openPos);
    var preStart = Math.max(clean.lastIndexOf(';', kwPos - 1), clean.lastIndexOf('}', kwPos - 1), clean.lastIndexOf('{', kwPos - 1)) + 1;
    var firstNon = firstNonWhiteOffset(clean, preStart, kwPos);
    var annotations = parseAnnotations(src.slice(firstNon, openPos));
    var header = clean.slice(kwPos, openPos);
    var extendsName = '';
    var implementsList = [];
    var exM = header.match(/\bextends\s+([\w$.]+(?:\s*<[^{]*?>)?)/);
    if(exM) extendsName = simplifyType(exM[1]);
    var implM = header.match(/\bimplements\s+([\s\S]+)$/);
    if(implM){
      implementsList = splitTopLevel(implM[1], ',').map(function(s){ return simplifyType(s); }).filter(Boolean);
    }
    var cls = {
      name: cname, kind: kw, file: filePath, packageName: result.packageName,
      outerName: '', key: '',
      extendsName: extendsName, implementsList: implementsList, extendsKey: '', implementsKeys: [],
      annotations: annotations,
      controller: annotations.some(function(a){ return a.name === 'Controller' || a.name === 'RestController'; }),
      basePath: '', fields: [], methods: [],
      startLine: offsetLineAt(starts, firstNon), endLine: offsetLineAt(starts, closePos),
      _kwPos: kwPos, _closePos: closePos
    };
    annotations.forEach(function(a){
      if(a.name === 'RequestMapping' && cls.controller && !cls.basePath){
        var bp = firstMappingPath(a.arg);
        if(bp) cls.basePath = bp;
      }
    });
    scanClassBody(clean, src, starts, openPos, closePos, cls);
    result.classes.push(cls);
  }
  result.classes.forEach(function(c){
    var outer = null;
    result.classes.forEach(function(o){
      if(o === c) return;
      if(o._kwPos < c._kwPos && o._closePos > c._closePos){
        if(!outer || (o._closePos - o._kwPos) < (outer._closePos - outer._kwPos)) outer = o;
      }
    });
    if(outer) c.outerName = outer.name;
  });
  result.classes.forEach(function(c){
    c.key = (result.packageName ? result.packageName + '.' : '') + (c.outerName ? c.outerName + '.' : '') + c.name;
  });
  return result;
}

function resolveTypeKey(idx, typeName, cls){
  var t = simplifyType(typeName);
  if(!t) return null;
  if(JAVA_PRIM[t.toLowerCase()]) return null;
  if(idx.classes[t]) return t;
  if(t.indexOf('.') >= 0 && idx.bySimple[t] && idx.bySimple[t].length === 1) return idx.bySimple[t][0];
  var simple = t.indexOf('.') >= 0 ? t.split('.').pop() : t;
  var imports = (cls && cls.imports) || [];
  var i;
  for(i = 0; i < imports.length; i++){
    var im = imports[i];
    if(im.wildcard || im.isStatic) continue;
    if(im.path.split('.').pop() === simple && idx.classes[im.path]) return im.path;
  }
  var same = ((cls && cls.packageName) ? cls.packageName + '.' : '') + simple;
  if(idx.classes[same]) return same;
  for(i = 0; i < imports.length; i++){
    var im2 = imports[i];
    if(!im2.wildcard || im2.isStatic) continue;
    var cand = im2.path.replace(/\.\*$/, '') + '.' + simple;
    if(idx.classes[cand]) return cand;
  }
  var cands = idx.bySimple[simple];
  if(cands && cands.length === 1) return cands[0];
  return null;
}

function lookupVarType(idx, node, cls, name){
  if(!name) return null;
  if(node.locals && node.locals[name]) return node.locals[name];
  if(node.paramMap && node.paramMap[name]) return node.paramMap[name];
  var seen = {}, cur = cls, hops = 0;
  while(cur && hops++ < 8){
    if(seen[cur.key]) break;
    seen[cur.key] = 1;
    var f = (cur.fields || []).filter(function(x){ return x.name === name; })[0];
    if(f) return f.type;
    cur = cur.extendsKey ? idx.classes[cur.extendsKey] : null;
  }
  return null;
}

function findMethodInHierarchy(idx, classKey, methodName){
  var seen = {}, queue = [classKey];
  while(queue.length){
    var k = queue.shift();
    if(!k || seen[k]) continue;
    seen[k] = 1;
    if(idx.nodes[k + '#' + methodName]) return k + '#' + methodName;
    var c = idx.classes[k];
    if(!c) continue;
    if(c.extendsKey) queue.push(c.extendsKey);
    (c.implementsKeys || []).forEach(function(ik){ queue.push(ik); });
  }
  var c0 = idx.classes[classKey];
  if(c0 && c0.kind === 'interface'){
    for(var i = 0; i < idx.classList.length; i++){
      var cc = idx.classList[i];
      if(cc.implementsKeys && cc.implementsKeys.indexOf(classKey) >= 0 && idx.nodes[cc.key + '#' + methodName]){
        return cc.key + '#' + methodName;
      }
    }
  }
  return null;
}

function resolveCallTarget(idx, node, cls, call){
  if(!cls) return null;
  var q = call.qualifier || '';
  var chain = call.chain || [];
  var receiverKey = null;
  if(!q || q === 'this'){
    receiverKey = node.classKey;
  } else if(q === 'super'){
    receiverKey = cls.extendsKey || null;
  } else if(chain.length === 1){
    var vt = lookupVarType(idx, node, cls, chain[0]);
    if(vt){
      receiverKey = resolveTypeKey(idx, vt, cls);
      if(!receiverKey) return null;
    } else {
      receiverKey = resolveTypeKey(idx, chain[0], cls);
    }
  } else {
    receiverKey = resolveTypeKey(idx, chain.join('.'), cls) || resolveTypeKey(idx, chain[chain.length - 1], cls);
    if(!receiverKey){
      var ft = lookupVarType(idx, node, cls, chain[0]);
      var ownerKey = ft ? resolveTypeKey(idx, ft, cls) : null;
      var owner = ownerKey ? idx.classes[ownerKey] : null;
      if(owner){
        var fd = (owner.fields || []).filter(function(x){ return x.name === chain[1]; })[0];
        if(fd) receiverKey = resolveTypeKey(idx, fd.type, owner);
      }
    }
  }
  if(!receiverKey) return null;
  return findMethodInHierarchy(idx, receiverKey, call.name);
}

/** 构建 Java 索引：类表、方法节点、调用边（callers[target] = [{from, line}]）。 */
function buildJavaIndex(files){
  var idx = {
    classes: {}, classList: [], bySimple: {}, nodes: {}, entries: [], entriesByFile: {},
    callers: {}, unresolved: {count: 0, samples: []},
    stats: {javaFiles: 0, classes: 0, methods: 0, calls: 0, resolvedCalls: 0, unresolvedCalls: 0}
  };
  var parsedList = [];
  (files || []).forEach(function(f){
    var p = String((f && f.path) || '').replace(/\\/g, '/');
    if(!/\.java$/i.test(p)) return;
    if(/(^|\/)src\/test\//.test(p) || /(^|\/)test\//.test(p)) return;
    if(JAVA_INDEX_SKIP_RE.test(p)) return;
    try {
      parsedList.push(parseJavaSource(p, f.content));
    } catch(e){ /* 单文件解析失败不影响其它文件 */ }
  });
  idx.stats.javaFiles = parsedList.length;

  parsedList.forEach(function(ps){
    ps.classes.forEach(function(c){
      if(!c.key) c.key = (ps.packageName ? ps.packageName + '.' : '') + c.name;
      if(idx.classes[c.key]) return;
      c.imports = ps.imports;
      c.packageName = ps.packageName;
      idx.classes[c.key] = c;
      idx.classList.push(c);
      if(!idx.bySimple[c.name]) idx.bySimple[c.name] = [];
      if(idx.bySimple[c.name].indexOf(c.key) < 0) idx.bySimple[c.name].push(c.key);
      var shortKey = (c.outerName ? c.outerName + '.' : '') + c.name;
      if(shortKey !== c.name){
        if(!idx.bySimple[shortKey]) idx.bySimple[shortKey] = [];
        if(idx.bySimple[shortKey].indexOf(c.key) < 0) idx.bySimple[shortKey].push(c.key);
      }
    });
  });

  idx.classList.forEach(function(c){
    c.extendsKey = resolveTypeKey(idx, c.extendsName, c) || '';
    c.implementsKeys = (c.implementsList || []).map(function(n){ return resolveTypeKey(idx, n, c); }).filter(Boolean);
  });

  parsedList.forEach(function(ps){
    ps.classes.forEach(function(c){
      var cls = idx.classes[c.key];
      if(!cls || cls !== c) return;
      c.methods.forEach(function(m){
        var nid = c.key + '#' + m.name;
        var node = idx.nodes[nid];
        if(!node){
          node = {id: nid, classKey: c.key, className: c.name, fqcn: c.key, methodName: m.name,
            file: c.file, entries: [], calls: [], isApi: false, apis: [], paramMap: {}, locals: {},
            static: false, returnType: '', body: ''};
          idx.nodes[nid] = node;
        }
        node.entries.push({startLine: m.startLine, endLine: m.endLine, file: c.file});
        if(m.static) node.static = true;
        if(!node.returnType && m.returnType) node.returnType = m.returnType;
        m.params.forEach(function(p){ if(!node.paramMap[p.name]) node.paramMap[p.name] = p.type; });
        for(var lv in m.locals){ if(Object.prototype.hasOwnProperty.call(m.locals, lv) && !node.locals[lv]) node.locals[lv] = m.locals[lv]; }
        if(m.body && node.body.length < 20000) node.body = (node.body ? node.body + '\n' : '') + m.body;
        node.calls = node.calls.concat(m.calls);
        if(m.isApi){
          node.isApi = true;
          m.apis.forEach(function(a){
            if(!node.apis.some(function(x){ return x.label === a.label; })) node.apis.push(a);
          });
        }
        var ent = {id: nid, classKey: c.key, file: c.file, startLine: m.startLine, endLine: m.endLine};
        idx.entries.push(ent);
        if(!idx.entriesByFile[c.file]) idx.entriesByFile[c.file] = [];
        idx.entriesByFile[c.file].push(ent);
      });
    });
  });

  Object.keys(idx.nodes).forEach(function(nid){
    var node = idx.nodes[nid];
    var cls = idx.classes[node.classKey];
    node.calls.forEach(function(call){
      idx.stats.calls++;
      var target = resolveCallTarget(idx, node, cls, call);
      if(!target){
        idx.stats.unresolvedCalls++;
        idx.unresolved.count++;
        if(idx.unresolved.samples.length < 25){
          idx.unresolved.samples.push(node.className + '.' + node.methodName + ' → ' + (call.qualifier ? call.qualifier + '.' : '') + call.name + '()');
        }
        return;
      }
      idx.stats.resolvedCalls++;
      if(target === nid) return;
      if(!idx.callers[target]) idx.callers[target] = [];
      var arr = idx.callers[target], dup = false;
      for(var i = 0; i < arr.length; i++){ if(arr[i].from === nid){ dup = true; break; } }
      if(!dup) arr.push({from: nid, line: call.line || 0});
    });
  });

  idx.stats.classes = idx.classList.length;
  idx.stats.methods = Object.keys(idx.nodes).length;
  return idx;
}

/** 引用某个类的方法节点（参数/字段/返回类型解析到该类，或方法体里出现了类名）；不含该类自身的方法。 */
function classRefsOf(idx, classKey){
  if(!idx._classRefsCache) idx._classRefsCache = {};
  if(idx._classRefsCache[classKey]) return idx._classRefsCache[classKey];
  var cls = idx.classes[classKey];
  var simple = cls ? cls.name : classKey.split('.').pop();
  var out = [], seen = {};
  var tokenRe = simple ? new RegExp('(^|[^\\w$])' + escapeRe(simple) + '([^\\w$]|$)') : null;
  Object.keys(idx.nodes).forEach(function(nid){
    var n = idx.nodes[nid];
    if(n.classKey === classKey) return;
    var ncls = idx.classes[n.classKey];
    var ref = false, pn, k;
    for(pn in n.paramMap){
      k = resolveTypeKey(idx, n.paramMap[pn], ncls);
      if(k === classKey){ ref = true; break; }
    }
    if(!ref && n.returnType && resolveTypeKey(idx, n.returnType, ncls) === classKey) ref = true;
    if(!ref && ncls && (ncls.fields || []).some(function(fd){ return resolveTypeKey(idx, fd.type, ncls) === classKey; })) ref = true;
    if(!ref && n.body && tokenRe && tokenRe.test(n.body)) ref = true;
    if(ref && !seen[nid]){ seen[nid] = 1; out.push(nid); }
  });
  idx._classRefsCache[classKey] = out;
  return out;
}

function isSignificantJavaLine(text){
  var t = String(text || '').trim();
  if(!t) return false;
  if(t.indexOf('//') === 0 || t.indexOf('/*') === 0 || t.indexOf('*') === 0) return false;
  if(/^import\s/.test(t) || /^package\s/.test(t)) return false;
  return true;
}

/**
 * 影响面分析（纯函数）。
 * @param {string} diffText unified diff 文本
 * @param {{path:string, content:string}[]} files 仓库源码快照（至少包含 .java 文件）
 * @param {object[]} bugs 缺陷档案条目
 * 返回 { ran, reason, stats, changed, affected, apis, chains, bugHits, scope, warnings, unresolvedSamples }
 */
function analyzeImpact(diffText, files, bugs){
  var impact = {
    ran: false, reason: '', stats: {}, changed: [], affected: [], apis: [], chains: [],
    bugHits: [], scope: {apis: [], bugs: [], methods: [], totalMethods: 0}, warnings: [], unresolvedSamples: []
  };
  if(!files || !files.length){
    impact.reason = '当前目录没有 Java 源文件（影响面分析目前只支持 Java，其他语言仍走 forbid / keep 规则与 hunk 触达）';
    return impact;
  }
  var parsed = parseDiff(diffText);
  if(!parsed.files.length){ impact.reason = '没有可分析的 diff'; return impact; }
  var idx = buildJavaIndex(files);
  impact.stats = {
    javaFiles: idx.stats.javaFiles, classes: idx.stats.classes, methods: idx.stats.methods,
    calls: idx.stats.calls, resolvedCalls: idx.stats.resolvedCalls, unresolvedCalls: idx.stats.unresolvedCalls,
    changedMethods: 0, affectedMethods: 0, affectedApis: 0
  };
  if(!idx.stats.javaFiles){
    impact.reason = '当前目录没有 Java 源文件（影响面分析目前只支持 Java，其他语言仍走 forbid / keep 规则与 hunk 触达）';
    return impact;
  }
  impact.ran = true;
  impact.unresolvedSamples = idx.unresolved.samples;

  var changedMap = {};
  function addStart(nid, kind, lineInfo){
    if(!idx.nodes[nid]) return;
    var s = changedMap[nid];
    if(!s){ s = changedMap[nid] = {id: nid, kind: kind, lines: [], file: idx.nodes[nid].file}; }
    else if(kind === 'direct' && s.kind !== 'direct'){ s.kind = 'direct'; }
    if(lineInfo && s.lines.length < 8) s.lines.push(lineInfo);
  }

  function findEntries(filePath){
    var fp = String(filePath || '').replace(/\\/g, '/');
    if(idx.entriesByFile[fp]) return idx.entriesByFile[fp];
    var out = [];
    Object.keys(idx.entriesByFile).forEach(function(k){
      if(k === fp || (k.length > fp.length && k.slice(-fp.length - 1) === '/' + fp) || (fp.length > k.length && fp.slice(-k.length - 1) === '/' + k)){
        out = out.concat(idx.entriesByFile[k]);
      }
    });
    return out;
  }
  function locate(entries, no){
    var best = null;
    for(var i = 0; i < entries.length; i++){
      var e = entries[i];
      if(e.startLine <= no && no <= e.endLine){
        if(!best || (e.endLine - e.startLine) < (best.endLine - best.startLine)) best = e;
      }
    }
    return best;
  }
  function classesOfFile(filePath){
    var fp = String(filePath || '').replace(/\\/g, '/');
    var out = [];
    idx.classList.forEach(function(c){
      var cf = String(c.file || '').replace(/\\/g, '/');
      if(cf === fp || (cf.length > fp.length && cf.slice(-fp.length - 1) === '/' + fp) || (fp.length > cf.length && fp.slice(-cf.length - 1) === '/' + cf)) out.push(c.key);
    });
    return out;
  }
  function headerFuncName(h){
    var m = (h.header || '').match(/([A-Za-z_$][\w$]*)\s*\(/);
    if(!m) return '';
    var name = m[1];
    if(JAVA_SKIP[name]) return '';
    return name;
  }
  function findByName(entries, name){
    for(var i = 0; i < entries.length; i++){
      var n = idx.nodes[entries[i].id];
      if(n && n.methodName === name) return entries[i].id;
    }
    return '';
  }

  parsed.files.forEach(function(f){
    if(!/\.java$/i.test(f.path)) return;
    var entries = findEntries(f.path);
    var addedList = [], removedList = [];
    f.hunks.forEach(function(h){
      var delta = h.newStart - h.oldStart;
      h.lines.forEach(function(l){
        if(l.t === '+' && isSignificantJavaLine(l.text)) addedList.push({no: l.newNo, text: l.text, hunk: h});
        if(l.t === '-' && isSignificantJavaLine(l.text)) removedList.push({no: l.oldNo, mapped: l.oldNo + delta, text: l.text, hunk: h});
      });
    });
    if(!addedList.length && !removedList.length) return;

    var located = {};
    function mark(entry, l, side){
      located[entry.id] = 1;
      addStart(entry.id, 'direct', {no: l.no, side: side, text: l.text});
    }
    addedList.forEach(function(l){
      var e = locate(entries, l.no);
      if(e){ mark(e, l, '+'); return; }
      var hm = headerFuncName(l.hunk);
      if(hm){
        var id = findByName(entries, hm);
        if(id){ located[id] = 1; addStart(id, 'direct', {no: l.no, side: '+', text: l.text}); }
      }
    });
    removedList.forEach(function(l){
      var e = locate(entries, l.mapped);
      if(e){ mark({id: e.id, no: l.mapped}, l, '-'); return; }
      var e2 = locate(entries, l.no);
      if(e2){ mark(e2, l, '-'); return; }
      var hm = headerFuncName(l.hunk);
      if(hm){
        var id = findByName(entries, hm);
        if(id){ located[id] = 1; addStart(id, 'direct', {no: l.no, side: '-', text: l.text}); }
      }
    });

    if(!Object.keys(located).length){
      var ckeys = classesOfFile(f.path);
      if(!ckeys.length && f.deleted){
        var base = f.path.replace(/\\/g, '/').split('/').pop().replace(/\.java$/i, '');
        ckeys = (idx.bySimple[base] || []).slice();
      }
      if(ckeys.length){
        ckeys.forEach(function(ck){
          var kind = f.deleted ? 'file-deleted' : 'class-level';
          Object.keys(idx.nodes).forEach(function(nid){
            if(idx.nodes[nid].classKey === ck) addStart(nid, kind, null);
          });
          classRefsOf(idx, ck).forEach(function(nid){ addStart(nid, kind, null); });
        });
        if(f.deleted) impact.warnings.push(f.path + ' 整个文件被删除：已按引用该类的代码扩散影响面，请确认依赖它的上游是否已同步修改');
      } else if(f.deleted){
        impact.warnings.push(f.path + ' 已删除，且找不到对应的类定义，无法做影响面传播');
      } else {
        impact.warnings.push(f.path + ' 的改动未落在任何方法内（可能是类声明/字段/注解/格式变更），未识别到所属类，跳过影响面');
      }
    }
  });

  var startIds = Object.keys(changedMap);
  if(!startIds.length){
    impact.warnings.push('没有识别到落在 Java 方法/类上的逻辑改动（可能只是注释、import 或格式变化）');
  }

  var overrideCache = {};
  function overrideParents(nid){
    if(overrideCache[nid]) return overrideCache[nid];
    var out = [], node = idx.nodes[nid], cls = node ? idx.classes[node.classKey] : null;
    if(!cls){ overrideCache[nid] = out; return out; }
    var seen = {}, queue = [];
    if(cls.extendsKey) queue.push(cls.extendsKey);
    (cls.implementsKeys || []).forEach(function(k){ queue.push(k); });
    while(queue.length){
      var k = queue.shift();
      if(!k || seen[k]) continue;
      seen[k] = 1;
      var cand = k + '#' + node.methodName;
      if(idx.nodes[cand]) out.push(cand);
      var pc = idx.classes[k];
      if(pc){
        if(pc.extendsKey) queue.push(pc.extendsKey);
        (pc.implementsKeys || []).forEach(function(x){ queue.push(x); });
      }
    }
    overrideCache[nid] = out;
    return out;
  }
  var callersCache = {};
  function callersOf(nid){
    if(callersCache[nid]) return callersCache[nid];
    var out = [], seenFrom = {};
    function collect(id, depth, seenIds){
      (idx.callers[id] || []).forEach(function(e){
        if(seenFrom[e.from]) return;
        seenFrom[e.from] = 1;
        out.push(e);
      });
      if(depth < 6){
        overrideParents(id).forEach(function(pid){
          if(seenIds[pid]) return;
          seenIds[pid] = 1;
          collect(pid, depth + 1, seenIds);
        });
      }
    }
    collect(nid, 0, {});
    out = out.filter(function(e){ return e.from !== nid; });
    callersCache[nid] = out;
    return out;
  }

  var visited = {}, queue = [], visitedCount = 0;
  startIds.forEach(function(nid){ visited[nid] = {id: nid, depth: 0, via: null}; visitedCount++; queue.push(nid); });
  var MAX_DEPTH = 20, MAX_NODES = 3000, truncated = false;
  while(queue.length){
    var cur = queue.shift();
    var info = visited[cur];
    if(info.depth >= MAX_DEPTH) continue;
    var up = callersOf(cur);
    for(var ui = 0; ui < up.length; ui++){
      var cid = up[ui].from;
      if(visited[cid]) continue;
      if(visitedCount >= MAX_NODES){ truncated = true; break; }
      visited[cid] = {id: cid, depth: info.depth + 1, via: cur};
      visitedCount++;
      queue.push(cid);
    }
    if(truncated) break;
  }
  if(truncated) impact.warnings.push('影响面节点超过上限 ' + MAX_NODES + '，已截断，结果可能不完整');

  function chainOf(nid){
    var ids = [], cur = nid, guard = 0;
    while(cur && guard++ < 64){
      ids.push(cur);
      var v = visited[cur];
      if(!v || v.depth === 0 || !v.via) break;
      cur = v.via;
    }
    return ids.reverse();
  }
  function nodeLabel(nid){
    var n = idx.nodes[nid];
    return n ? n.className + '.' + n.methodName : String(nid);
  }
  function chainText(ids){ return ids.map(nodeLabel).join(' → '); }

  var affectedList = [];
  Object.keys(visited).forEach(function(nid){
    var v = visited[nid], n = idx.nodes[nid];
    if(!n) return;
    affectedList.push({id: nid, className: n.className, methodName: n.methodName, file: n.file,
      depth: v.depth, chain: chainOf(nid), chainText: chainText(chainOf(nid))});
  });
  affectedList.sort(function(a, b){ return a.depth - b.depth || (a.id < b.id ? -1 : 1); });
  impact.affected = affectedList;

  var changedList = startIds.map(function(nid){
    var s = changedMap[nid], n = idx.nodes[nid];
    return {id: nid, className: n.className, methodName: n.methodName, file: n.file,
      kind: s.kind, lines: s.lines, apis: n.isApi ? n.apis : []};
  });
  changedList.sort(function(a, b){ return a.file < b.file ? -1 : a.file > b.file ? 1 : (a.id < b.id ? -1 : 1); });
  impact.changed = changedList;

  var apis = [], apiMap = {};
  Object.keys(visited).forEach(function(nid){
    var n = idx.nodes[nid];
    if(!n || !n.isApi || !n.apis.length) return;
    var chain = chainOf(nid);
    n.apis.forEach(function(a){
      var key = nid + '|' + a.label;
      if(apiMap[key]) return;
      apiMap[key] = 1;
      apis.push({nodeId: nid, className: n.className, methodName: n.methodName, method: a.method, path: a.path,
        label: a.label, depth: visited[nid].depth, chain: chain, chainText: chainText(chain)});
    });
  });
  apis.sort(function(a, b){ return a.depth - b.depth || (a.label < b.label ? -1 : 1); });
  impact.apis = apis;
  impact.chains = apis.map(function(a){
    return {api: a.label, to: a.nodeId, steps: a.chain, text: a.chainText + ' → ' + a.label};
  });

  function methodMatchesBug(node, bug, directOnly){
    var func = String(bug.func == null ? '' : bug.func).trim();
    var hasGlob = !!(bug.glob && String(bug.glob).trim());
    if(!func){
      if(!directOnly) return false;
      return hasGlob && globMatch(node.file, bug.glob);
    }
    var names = func.split(/[,\s]+/).filter(Boolean);
    return names.some(function(fn){
      var clsPart = '', methPart = fn;
      if(fn.indexOf('.') >= 0){
        var parts = fn.split('.');
        methPart = parts.pop();
        clsPart = parts.pop();
      }
      var ok = false;
      if(node.methodName === methPart) ok = true;
      else if(!clsPart && node.className === methPart) ok = true;
      if(clsPart && node.className !== clsPart) ok = false;
      if(!ok) return false;
      if(hasGlob && !globMatch(node.file, bug.glob)) return false;
      return true;
    });
  }

  var bugHits = [];
  (bugs || []).forEach(function(bug){
    var direct = [], indirect = [];
    startIds.forEach(function(nid){
      var n = idx.nodes[nid];
      if(n && methodMatchesBug(n, bug, true)){
        direct.push({nodeId: nid, depth: 0, chain: [nid], chainText: chainText([nid])});
      }
    });
    Object.keys(visited).forEach(function(nid){
      if(visited[nid].depth === 0) return;
      var n = idx.nodes[nid];
      if(!n) return;
      if(methodMatchesBug(n, bug, false)){
        var chain = chainOf(nid);
        indirect.push({nodeId: nid, depth: visited[nid].depth, chain: chain, chainText: chainText(chain)});
      }
    });
    indirect.sort(function(a, b){ return a.depth - b.depth || (a.nodeId < b.nodeId ? -1 : 1); });
    if(!direct.length && !indirect.length) return;
    var hitIds = {};
    direct.concat(indirect).forEach(function(x){ hitIds[x.nodeId] = 1; });
    var relatedApis = [];
    apis.forEach(function(a){
      if(relatedApis.indexOf(a.label) >= 0) return;
      for(var ci = 0; ci < a.chain.length; ci++){ if(hitIds[a.chain[ci]]){ relatedApis.push(a.label); break; } }
    });
    bugHits.push({
      bugId: bug.id, title: bug.title || '', severity: bug.sev || 'mid',
      direct: direct.length > 0, directMethods: direct,
      indirect: indirect, minDepth: indirect.length ? indirect[0].depth : 0, relatedApis: relatedApis
    });
  });
  impact.bugHits = bugHits;

  impact.scope = {
    apis: apis.map(function(a){
      return {label: a.label, path: a.path, method: a.method, handler: a.className + '.' + a.methodName, chainText: a.chainText};
    }),
    bugs: bugHits.map(function(h){
      return {bugId: h.bugId, title: h.title, direct: h.direct, indirectCount: h.indirect.length, minDepth: h.minDepth};
    }),
    methods: affectedList.slice(0, 40).map(function(m){
      return {id: m.id, label: m.className + '.' + m.methodName, depth: m.depth, file: m.file};
    }),
    totalMethods: affectedList.length
  };
  impact.stats.changedMethods = startIds.length;
  impact.stats.affectedMethods = affectedList.length;
  impact.stats.affectedApis = apis.length;
  return impact;
}

/**
 * 把影响面结果合并进 analyze() 的结果：把命中链挂到对应缺陷条目上；
 * 原本 safe、但改动直接落在缺陷函数上或影响链触及缺陷函数的条目 → 提升为 review（仍由人判定）。
 */
function mergeImpact(res, impact){
  if(!res || !impact || !impact.ran) return res;
  var hitMap = {};
  (impact.bugHits || []).forEach(function(h){ hitMap[h.bugId] = h; });
  var out = {};
  for(var k in res){ if(Object.prototype.hasOwnProperty.call(res, k)) out[k] = res[k]; }
  out.impact = impact;
  out.items = (res.items || []).map(function(it){
    var h = hitMap[it.bug.id];
    if(!h) return it;
    var copy = {};
    for(var kk in it){ if(Object.prototype.hasOwnProperty.call(it, kk)) copy[kk] = it[kk]; }
    copy.impact = h;
    if(copy.risk === 'safe' && (h.direct || (h.indirect && h.indirect.length))){
      copy.risk = 'review';
      copy.impactRaised = true;
    }
    return copy;
  });
  out.items.sort(compareItems);
  var counts = {high: 0, review: 0, safe: 0, unregistered: (res.counts && res.counts.unregistered) || 0};
  out.items.forEach(function(it){ counts[it.risk]++; });
  out.counts = counts;
  return out;
}

export { escapeRe, globMatch, cleanDiffPath, parseDiff, compileRules, testRule, hunkTouchesFunc, SEV_LABEL, SEV_RANK, RISK_RANK, computeDiffHash, analyze, gateInfo, auditRules, validateBugs, isFeatureFile, featureKeyOf, extractUpdateInfo, maintainLibrary, parseJavaSource, buildJavaIndex, analyzeImpact, mergeImpact };
