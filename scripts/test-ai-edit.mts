import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { DiffEngine } from '../server/runtime/actions/diffEngine.ts'
import { containsUnifiedDiff } from '../server/runtime/actions/diffDetection.ts'
import { IntentClassifier } from '../server/runtime/actions/intentClassifier.ts'
import { RenameEngine } from '../server/runtime/actions/renameEngine.ts'
import { WebCitationOutputFormatter } from '../server/routes/chat.ts'
import { CodeRuntime } from '../server/runtime/runtimes/code/index.ts'
import { buildEvidenceGraph } from '../server/runtime/planner/evidenceGraph.ts'
import { compileEvidenceRequirements, renderEvidenceRequirementPlan } from '../server/runtime/planner/evidenceRequirements.ts'
import { formatContext } from '../server/runtime/planner/evidenceFormatter.ts'
import { resolveGaps } from '../server/runtime/planner/gapResolver.ts'
import { QuestionPlanner } from '../server/runtime/planner/questionPlanner.ts'
import { buildChatPromptRuntime } from '../server/runtime/planner/promptRuntime.ts'
import { buildCodeEditContext } from '../server/runtime/runtimes/code/edit/index.ts'
import { EvidenceNeedRouter, parseEvidenceNeedDecision } from '../server/runtime/runtimes/search/evidenceNeedRouter.ts'
import { decideStaticSearch } from '../server/runtime/runtimes/search/searchDecision.ts'
import { detectWebSearchRequest, renderWebSearchEvidence } from '../server/runtime/runtimes/search/tavily.ts'
import { applyWebEvidenceFilter, WebEvidenceFilter } from '../server/runtime/runtimes/search/webEvidenceFilter.ts'
import { createTaskProfile, SkillsRuntime } from '../server/runtime/skills/skillsRuntime.ts'

type TestFn = () => void | Promise<void>

const tests: Array<{ name: string; fn: TestFn }> = []

function test(name: string, fn: TestFn) {
  tests.push({ name, fn })
}

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const fixtureRoot = path.resolve(__dirname, '../server/runtime/runtimes/code/edit/__fixtures__/report-jingjie-mini')

function lineNumberOf(content: string, needle: string): number {
  const index = content.split('\n').findIndex(line => line.includes(needle))
  assert.notEqual(index, -1, `Expected to find line containing ${needle}`)
  return index + 1
}

function referencesFor(content: string, filePath: string, needle: string) {
  const refs: Array<{ file_path: string; line: number; column: number; context: string }> = []
  const lines = content.split('\n')

  lines.forEach((line, lineIndex) => {
    let start = 0
    while (true) {
      const columnIndex = line.indexOf(needle, start)
      if (columnIndex === -1) break
      refs.push({
        file_path: filePath,
        line: lineIndex + 1,
        column: columnIndex + 1,
        context: line.trim(),
      })
      start = columnIndex + needle.length
    }
  })

  return refs
}

test('CodeRuntime edit context locates a template-line replacement target', async () => {
  const result = await buildCodeEditContext(
    fixtureRoot,
    'src/pageChild/TIRAGP.vue 里把 item.tir.common != 0 改成 item.tir.normal != 0',
  )

  const target = result.targets.find(item => item.filePath === 'src/pageChild/TIRAGP.vue')
  assert.ok(target, 'expected TIRAGP.vue target')
  assert.equal(target.kind, 'template-line')
  assert.match(target.text, /item\.tir\.common != 0/)
  assert.doesNotMatch(target.text, /<script setup>/)
})

test('CodeRuntime edit context locates duplicate watch blocks across multiple files', async () => {
  const result = await buildCodeEditContext(
    fixtureRoot,
    'src/pageChild/HighLow.vue、src/pageChild/LineBox.vue、src/pageChild/TIRAGP.vue里都有重复的 watch(() => { getPageSum(); })。请删除重复 watch，每个文件只保留一个。',
  )

  for (const filePath of ['src/pageChild/HighLow.vue', 'src/pageChild/LineBox.vue', 'src/pageChild/TIRAGP.vue']) {
    const targets = result.targets.filter(item => item.filePath === filePath)
    assert.equal(targets.length, 2, `expected two watch targets in ${filePath}`)
    for (const target of targets) {
      assert.equal(target.kind, 'watch-block')
      assert.match(target.text, /watch/)
      assert.match(target.text, /getPageSum/)
    }
  }
})

test('CodeRuntime edit context locates catch/error-handling block', async () => {
  const result = await buildCodeEditContext(
    fixtureRoot,
    'src/App.vue 的 getReport 请求失败时 catch 里只 console.log(err)，页面可能一直 loading。请改成请求失败时设置 isNotData.value = true，并且 loading.value = false。',
  )

  const target = result.targets.find(item => item.filePath === 'src/App.vue')
  assert.ok(target, 'expected App.vue target')
  assert.equal(target.kind, 'catch-block')
  assert.match(target.text, /\.catch/)
  assert.match(target.text, /console\.log\(err\)/)
  assert.doesNotMatch(target.text, /<template>/)
})

test('CodeRuntime edit context locates function expression target', async () => {
  const result = await buildCodeEditContext(
    fixtureRoot,
    'src/App.vue 里的 convertBs 函数里，把 unit == 1 改成 unit === 1。',
  )

  const target = result.targets.find(item => item.filePath === 'src/App.vue')
  assert.ok(target, 'expected App.vue function target')
  assert.match(target.text, /convertBs/)
  assert.match(target.text, /unit == 1/)
  assert.doesNotMatch(target.text, /<template>/)
})

test('DiffEngine parses valid block-replacement diff', async () => {
  const engine = new DiffEngine(fixtureRoot)
  const diff = `--- a/src/App.vue
+++ b/src/App.vue
@@ -17,3 +17,5 @@
-    }).catch( err =>{
-        console.log(err)
-    })
+    }).catch( err =>{
+        console.log(err)
+        isNotData.value = true
+        loading.value = false
+    })`

  const patches = await engine.parseUnifiedDiff(diff)
  assert.equal(patches.length, 1)
  assert.equal(patches[0].filePath, 'src/App.vue')
  assert.equal(patches[0].edits.length, 1)
  assert.ok(patches[0].edits[0].oldText.length > 0)
  assert.match(patches[0].modifiedContent, /isNotData\.value = true/)
  assert.match(patches[0].modifiedContent, /loading\.value = false/)
  assert.equal(engine.validatePatches(patches).ok, true)
})

test('DiffEngine converts contextual insertion-only diff into a replacement edit', async () => {
  const engine = new DiffEngine(fixtureRoot)
  const diff = `--- a/src/App.vue
+++ b/src/App.vue
@@ -18,2 +18,4 @@
         console.log(err)
+        isNotData.value = true
+        loading.value = false
     })`

  const parsed = await engine.parseUnifiedDiffWithDiagnostics(diff)
  assert.equal(parsed.patches.length, 1)
  assert.equal(parsed.patches[0].filePath, 'src/App.vue')
  assert.equal(parsed.patches[0].edits.length, 1)
  assert.ok(parsed.patches[0].edits[0].oldText.length > 0)
  assert.match(parsed.patches[0].modifiedContent, /isNotData\.value = true/)
  assert.match(parsed.patches[0].modifiedContent, /loading\.value = false/)
  assert.equal(engine.validatePatches(parsed.patches).ok, true)
  assert.deepEqual(engine.summarize(parsed.patches), {
    totalFiles: 1,
    totalAdditions: 2,
    totalDeletions: 0,
  })
})

test('DiffEngine rollback is idempotent when fix was already removed manually', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'roven-ai-edit-'))
  try {
    const filePath = 'src/App.vue'
    await fs.mkdir(path.join(tempRoot, 'src'), { recursive: true })

    const original = `        }).catch( err =>{
            console.log(err)
        })`
    const applied = `        }).catch( err =>{
            console.log(err)
            isNotData.value = true
            loading.value = false
        })`
    const edits = [{ oldText: original, newText: applied }]
    const absPath = path.join(tempRoot, filePath)
    const engine = new DiffEngine(tempRoot)

    await fs.writeFile(absPath, applied, 'utf-8')
    const changedRollback = await engine.rollbackEditsToFile(filePath, edits)
    assert.deepEqual(changedRollback, { ok: true, changed: true, alreadyRolledBack: false })
    assert.equal(await fs.readFile(absPath, 'utf-8'), original)

    const noOpRollback = await engine.rollbackEditsToFile(filePath, edits)
    assert.deepEqual(noOpRollback, { ok: true, changed: false, alreadyRolledBack: true })
    assert.equal(await fs.readFile(absPath, 'utf-8'), original)
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true })
  }
})

test('DiffEngine rejects context-free insertion-only diff', async () => {
  const engine = new DiffEngine(fixtureRoot)
  const diff = `--- a/src/App.vue
+++ b/src/App.vue
@@ -18,0 +18,2 @@
+        isNotData.value = true
+        loading.value = false`

  const parsed = await engine.parseUnifiedDiffWithDiagnostics(diff)
  assert.equal(parsed.patches.length, 0)
  assert.ok(parsed.errors.some(error => error.includes('without surrounding context')))
  assert.ok(parsed.diagnostics.some(diagnostic => diagnostic.code === 'INSERTION_ONLY_WITHOUT_CONTEXT'))
  assert.ok(parsed.diagnostics.some(diagnostic => diagnostic.code === 'NO_APPLICABLE_EDITS'))
})

test('DiffEngine validation rejects oversized patches', () => {
  const engine = new DiffEngine(fixtureRoot)
  const patch = {
    filePath: 'src/App.vue',
    originalContent: Array.from({ length: 10 }, (_, index) => `old-${index}`).join('\n'),
    modifiedContent: Array.from({ length: 10 }, (_, index) => `new-${index}`).join('\n'),
    edits: [{ oldText: 'old-1', newText: 'new-1' }],
  }

  const guard = engine.validatePatches([patch], { maxChangedRatio: 0.1 })
  assert.equal(guard.ok, false)
  assert.ok(guard.errors.some(error => error.includes('exceeds')))
  assert.ok(guard.diagnostics.some(diagnostic => diagnostic.code === 'PATCH_RATIO_TOO_HIGH'))
})

test('diff detector accepts fenced and bare unified diffs', () => {
  const bare = `--- a/src/App.vue
+++ b/src/App.vue
@@ -1 +1 @@
-old
+new`
  const fenced = `\`\`\`diff
${bare}
\`\`\``

  assert.equal(containsUnifiedDiff(bare), true)
  assert.equal(containsUnifiedDiff(fenced), true)
  assert.equal(containsUnifiedDiff('只是普通回答'), false)
})

test('PromptRuntime selects diff-output only when edit target context exists', () => {
  const lookupPrompt = buildChatPromptRuntime({
    projectName: 'demo',
    projectPath: '/tmp/demo',
    plannerPrompt: 'lookup context',
    includeDiffOutput: false,
  })
  assert.deepEqual(lookupPrompt.selectedSkills, ['core-grounding', 'project-context', 'lookup-symbol'])
  assert.doesNotMatch(lookupPrompt.content, /unified diff/)

  const editPrompt = buildChatPromptRuntime({
    projectName: 'demo',
    projectPath: '/tmp/demo',
    editContextPrompt: 'target block',
    includeDiffOutput: true,
  })
  assert.deepEqual(editPrompt.selectedSkills, ['core-grounding', 'project-context', 'edit-context', 'diff-output'])
  assert.match(editPrompt.content, /unified diff/)
  assert.match(editPrompt.content, /target block/)
})

test('PromptRuntime selects diff-rejection-repair when rejection context exists', () => {
  const prompt = buildChatPromptRuntime({
    projectName: 'demo',
    projectPath: '/tmp/demo',
    diffRejectionPrompt: '上一轮 diff 被拒绝：只包含新增行，缺少原始目标块。',
  })

  assert.deepEqual(prompt.selectedSkills, ['core-grounding', 'project-context', 'diff-rejection-repair'])
  assert.match(prompt.content, /上一轮 diff 被拒绝/)
})

test('SearchRuntime detects explicit input-box web search requests', () => {
  const prefixed = detectWebSearchRequest('联网搜索：Tavily search API 怎么用？\n\n📁 项目：demo')
  assert.equal(prefixed.requested, true)
  assert.equal(prefixed.query, 'Tavily search API 怎么用？')

  const slash = detectWebSearchRequest('/search Vue 3 watch 文档')
  assert.equal(slash.requested, true)
  assert.equal(slash.query, 'Vue 3 watch 文档')

  const casual = detectWebSearchRequest('联网搜一下 Tavily pricing')
  assert.equal(casual.requested, true)
  assert.equal(casual.query, 'Tavily pricing')

  const plain = detectWebSearchRequest('解释一下 src/App.vue 里的 convertBs')
  assert.equal(plain.requested, false)
})

test('SearchRuntime renders web evidence with stable source ids', () => {
  const prompt = renderWebSearchEvidence({
    provider: 'tavily',
    query: 'Roven',
    answer: 'summary',
    results: [{
      id: 'W1',
      title: 'Result title',
      url: 'https://example.com',
      content: 'Result content',
    }],
  })

  assert.match(prompt, /WEB SEARCH EVIDENCE/)
  assert.match(prompt, /\[W1\] Result title/)
  assert.match(prompt, /URL: https:\/\/example\.com/)
  assert.match(prompt, /Cite sourced claims inline with source markers/)
  assert.match(prompt, /Do not append a separate "来源" or "Sources" section/)
})

test('WebCitationOutputFormatter links inline markers and removes source section', () => {
  const formatter = new WebCitationOutputFormatter(['https://example.com/a?q=(x)', 'https://example.com/b'])
  const out = formatter.push('主要进展来自高层通话 [W1]，同时战场空袭仍在持续 [W2]。\n来源：\n[W1] Example A\n[W2] Example B')
    + formatter.flush()

  assert.match(out, /\[W1\]\(<https:\/\/example\.com\/a\?q=\(x\)>\)/)
  assert.match(out, /\[W2\]\(<https:\/\/example\.com\/b>\)/)
  assert.doesNotMatch(out, /来源/)
  assert.doesNotMatch(out, /Example A/)
})

test('SearchDecisionLayer gates only explicit and forced search without keyword auto rules', () => {
  assert.deepEqual(
    decideStaticSearch({ message: '联网搜索：Tavily API', mode: 'off' }),
    {
      decision: 'search',
      query: 'Tavily API',
      reason: 'explicit-user-request',
      confidence: 1,
    },
  )

  assert.deepEqual(
    decideStaticSearch({ message: '什么是 skill？', mode: 'force' }),
    {
      decision: 'search',
      query: '什么是 skill？',
      reason: 'force-button',
      confidence: 1,
    },
  )

  const off = decideStaticSearch({ message: '最新 Vite 版本是多少？', mode: 'off' })
  assert.equal(off.decision, 'skip')
  assert.equal(off.reason, 'not-needed')

  const auto = decideStaticSearch({ message: '今天北京天气怎么样？', mode: 'auto' })
  assert.equal(auto.decision, 'skip')
  assert.equal(auto.reason, 'not-needed')
})

test('EvidenceNeedRouter converts structured model output into web evidence decisions', async () => {
  const webRouter = new EvidenceNeedRouter(async () => JSON.stringify({
    requiresWeb: true,
    source: 'external_current',
    query: '北京 今天 天气',
    confidence: 0.92,
    reason: 'answer depends on current external evidence',
  }))
  const webDecision = await webRouter.route({
    message: '今天北京天气怎么样？',
    hasProject: true,
    currentDate: '2026-07-22',
  })
  assert.equal(webDecision.requiresWeb, true)
  assert.equal(webDecision.source, 'external_current')
  assert.equal(webDecision.query, '北京 今天 天气')
  assert.equal(webDecision.confidence, 0.92)

  const localRouter = new EvidenceNeedRouter(async () => JSON.stringify({
    requiresWeb: false,
    source: 'local_project',
    query: null,
    confidence: 0.87,
    reason: 'answer should use selected project evidence',
  }))
  const localDecision = await localRouter.route({
    message: '看看这个项目？',
    hasProject: true,
    currentDate: '2026-07-22',
  })
  assert.equal(localDecision.requiresWeb, false)
  assert.equal(localDecision.source, 'local_project')
  assert.equal(localDecision.query, null)
})

test('EvidenceNeedRouter parser falls back to user query when web query is omitted', () => {
  const decision = parseEvidenceNeedDecision(
    '{"requiresWeb":true,"source":"external_reference","query":null,"confidence":0.7,"reason":"external source needed"}',
    'Tavily API 怎么用？',
  )
  assert.equal(decision.requiresWeb, true)
  assert.equal(decision.query, 'Tavily API 怎么用？')
})

test('WebEvidenceFilter keeps primary evidence separate from related and rejected results', async () => {
  const bundle = {
    provider: 'tavily' as const,
    query: 'question',
    results: [
      { id: 'W1', title: 'Direct result', url: 'https://primary.example/a', content: 'direct answer' },
      { id: 'W2', title: 'Background result', url: 'https://related.example/b', content: 'background only' },
      { id: 'W3', title: 'Off topic result', url: 'https://noise.example/c', content: 'off topic' },
    ],
  }

  const filter = new WebEvidenceFilter(async () => JSON.stringify({
    items: [
      { id: 'W1', tier: 'primary', reason: 'directly answers query' },
      { id: 'W2', tier: 'related', reason: 'background only' },
      { id: 'W3', tier: 'rejected', reason: 'off topic' },
    ],
  }))

  const filtered = await filter.filter(bundle)
  assert.deepEqual(filtered.results.map(result => result.id), ['W1'])
  assert.deepEqual(filtered.relatedResults?.map(result => result.id), ['W2'])
  assert.deepEqual(filtered.rejectedResults?.map(result => result.id), ['W3'])

  const prompt = renderWebSearchEvidence(filtered)
  assert.match(prompt, /Primary results:/)
  assert.match(prompt, /\[W1\] Direct result/)
  assert.match(prompt, /Related results were withheld/)
  assert.doesNotMatch(prompt, /Background result/)
  assert.doesNotMatch(prompt, /\[W3\] Off topic result/)
})

test('WebEvidenceFilter withholds all results if no primary evidence remains', () => {
  const bundle = {
    provider: 'tavily' as const,
    query: 'question',
    results: [
      { id: 'W1', title: 'Only result', url: 'https://example.com', content: 'content' },
    ],
  }

  const filtered = applyWebEvidenceFilter(bundle, {
    items: [{ id: 'W1', tier: 'rejected', reason: 'not useful' }],
  })
  assert.deepEqual(filtered.results.map(result => result.id), [])
  assert.deepEqual(filtered.rejectedResults?.map(result => result.id), ['W1'])
})

test('SkillsRuntime scopes AtA protocol to investigate tasks', () => {
  const runtime = new SkillsRuntime()
  const investigate = runtime.render(createTaskProfile({
    intent: 'investigate',
    hasEvidenceContext: true,
    answerMode: 'ata',
  }), {})
  assert.deepEqual(investigate.selectedSkills, ['core-grounding', 'ata-answer-protocol'])
  assert.match(investigate.content, /MINIMAL EVIDENCE PROTOCOL/)
  assert.match(investigate.content, /HUMAN ANSWER SEED/)

  const lookup = runtime.render(createTaskProfile({
    intent: 'lookup',
    hasPlannerContext: true,
    answerMode: 'lookup',
  }), { plannerPrompt: 'lookup context' })
  assert.doesNotMatch(lookup.content, /HUMAN ANSWER SEED/)
  assert.doesNotMatch(lookup.content, /任一 closure 为 OPEN/)

  const edit = runtime.render(createTaskProfile({
    intent: 'edit',
    hasEditTargets: true,
    needsCodeChange: true,
    answerMode: 'diff',
  }), { editContextPrompt: 'target block' })
  assert.doesNotMatch(edit.content, /HUMAN ANSWER SEED/)
  assert.doesNotMatch(edit.content, /任一 closure 为 OPEN/)
})

test('SkillsRuntime separates investigate system and user prompt placements', () => {
  const runtime = new SkillsRuntime()
  const profile = createTaskProfile({
    intent: 'investigate',
    hasEvidenceContext: true,
    answerMode: 'ata',
  })

  const systemPrompt = runtime.render(profile, { evidencePrompt: 'MINIMAL EVIDENCE PROTOCOL evidence' }, { placement: 'system' })
  assert.deepEqual(systemPrompt.selectedSkills, ['core-grounding', 'ata-answer-protocol'])
  assert.match(systemPrompt.content, /AtA 调查回答协议/)
  assert.doesNotMatch(systemPrompt.content, /MINIMAL EVIDENCE PROTOCOL evidence/)

  const userPrompt = runtime.render(profile, { evidencePrompt: 'MINIMAL EVIDENCE PROTOCOL evidence' }, { placement: 'user' })
  assert.deepEqual(userPrompt.selectedSkills, ['ata-evidence-answer'])
  assert.equal(userPrompt.content, 'MINIMAL EVIDENCE PROTOCOL evidence')
  assert.doesNotMatch(userPrompt.content, /AtA 调查回答协议/)
})

test('IntentClassifier prefers scoped symbol over file metadata for file-plus-symbol lookup', async () => {
  const classifier = new IntentClassifier({} as any)
  const result = await classifier.classifyQuery('解释一下 src/App.vue 里的 convertBs 是做什么的')

  assert.equal(result.intent, 'lookup')
  assert.equal(result.entity?.type, 'symbol')
  assert.equal(result.entity?.name, 'convertBs')
})

test('IntentClassifier keeps unit mismatch questions on investigate route without template braces', async () => {
  const classifier = new IntentClassifier({} as any)
  const result = await classifier.classifyQuery("为什么单位判断 (isDefaultUnit == 0 ? 'mmol/L' : 'mg/dL') 和展示数值的量级不一致？ 📁 项目：report-jingjie")

  assert.equal(result.intent, 'investigate')
  assert.equal(result.questionPlan?.focus, 'unit-value-mismatch')
  assert.equal(result.questionPlan?.coreQuestion, "为什么单位判断 (isDefaultUnit == 0 ? 'mmol/L' : 'mg/dL') 和展示数值的量级不一致？")
  assert.equal(result.entity?.type, 'symbol')
  assert.equal(result.entity?.name, 'isDefaultUnit')
  assert.deepEqual(result.entities?.map(entity => entity.name), ['isDefaultUnit'])
  assert.ok(!result.entities?.some(entity => entity.name === 'report'))
  assert.ok(!result.entities?.some(entity => entity.name === 'jingjie'))
})

test('QuestionPlanner preserves inline unit expression and strips UI project metadata', () => {
  const plan = QuestionPlanner.plan("为什么单位判断 (isDefaultUnit == 0 ? 'mmol/L' : 'mg/dL') 和展示数值的量级不一致？ 📁 项目：report-jingjie")

  assert.equal(plan.coreQuestion, "为什么单位判断 (isDefaultUnit == 0 ? 'mmol/L' : 'mg/dL') 和展示数值的量级不一致？")
  assert.deepEqual(plan.entities.map(entity => entity.name), ['isDefaultUnit'])
  assert.ok(plan.informationLayers.some(layer => (
    layer.type === 'code-surface' &&
    layer.content.includes("isDefaultUnit == 0 ? 'mmol/L' : 'mg/dL'")
  )))
})

test('EvidenceRequirementCompiler keeps unit mismatch slots abstract', () => {
  const plan = QuestionPlanner.plan("为什么单位判断 (isDefaultUnit == 0 ? 'mmol/L' : 'mg/dL') 和展示数值的量级不一致？")
  const requirements = compileEvidenceRequirements(plan, plan.entities)

  assert.equal(renderEvidenceRequirementPlan(requirements), 'unit-behavior,value-side-flow,input-contract')
  assert.deepEqual(requirements.explicitEntities.map(entity => entity.name), ['isDefaultUnit'])
  assert.doesNotMatch(JSON.stringify(requirements), /bloodSugarRanges|TIR|report\.tir/)
})

test('CodeRuntime fills value-side slot from anchor usage evidence', () => {
  const plan = QuestionPlanner.plan("为什么单位判断 (isDefaultUnit == 0 ? 'mmol/L' : 'mg/dL') 和展示数值的量级不一致？")
  const requirements = compileEvidenceRequirements(plan, plan.entities)
  const runtime = Object.create(CodeRuntime.prototype) as CodeRuntime

  const filled = runtime.fillInvestigationRequirements(requirements, [{
    name: 'isDefaultUnit',
    kind: 'variable',
    definition: { file: 'src/App.vue', line: 37 },
    primaryReads: [{
      file: 'src/App.vue',
      line: 310,
      context: 'read',
      code: [
        'bloodSugarRanges.veryHigh = convertBs(isDefaultUnit.value, report.tir.very_high_value);',
        'bloodSugarRanges.high = convertBs(isDefaultUnit.value, report.tir.high_value);',
      ].join('\n'),
    }],
  } as any])

  assert.deepEqual(filled.entities.map(entity => entity.name), ['bloodSugarRanges'])
  assert.equal(filled.entities[0].type, 'symbol')
  assert.equal(filled.notes[0].slot, 'value-side-flow')
})

test('EvidenceFormatter renders human answer seed evidence as multiline list', () => {
  const message = "为什么单位判断 (isDefaultUnit == 0 ? 'mmol/L' : 'mg/dL') 和展示数值的量级不一致？"
  const plan = QuestionPlanner.plan(message)
  const formatted = formatContext([{
    name: 'bloodSugarRanges',
    kind: 'variable',
    definition: { file: 'src/App.vue', line: 37 },
    dataFlow: [
      { role: 'definition', file: 'src/App.vue', line: 37, note: 'bloodSugarRanges' },
      {
        role: 'assignment',
        file: 'src/App.vue',
        line: 310,
        expr: 'bloodSugarRanges.high = convertBs(isDefaultUnit.value, report.tir.high_value)',
        code: 'bloodSugarRanges.high = convertBs(isDefaultUnit.value, report.tir.high_value)',
      },
      {
        role: 'assignment',
        file: 'src/App.vue',
        line: 311,
        expr: 'bloodSugarRanges.low = convertBs(isDefaultUnit.value, report.tir.low_value)',
        code: 'bloodSugarRanges.low = convertBs(isDefaultUnit.value, report.tir.low_value)',
      },
      {
        role: 'transform',
        file: 'src/App.vue',
        line: 310,
        expr: 'bloodSugarRanges.high = convertBs(isDefaultUnit.value, report.tir.high_value)',
        code: 'bloodSugarRanges.high = convertBs(isDefaultUnit.value, report.tir.high_value)',
        functionBody: [
          'function convertBs(unit,value) {',
          '  const multiplier = unit == 1 ? 18 : 1;',
          '  const result = ((value ?? 0) * multiplier).toFixed(unit == 1 ? 0 : 1);',
          '  return unit == 1 ? Number(result) : result;',
          '}',
        ].join('\n'),
        resolution: 'RESOLVED',
        transformName: 'convertBs',
      },
    ],
    semanticFlow: [{
      role: 'display',
      file: 'src/App.vue',
      line: 68,
      code: '{{ bloodSugarRanges.high }}',
    }],
  } as any], [], message, ['bloodSugarRanges'], 2200, plan)

  assert.match(formatted.compactText, /HUMAN ANSWER SEED:\n结论先说：/)
  assert.match(formatted.compactText, /依据：\n- \[T1\][\s\S]*\n- \[T2\]/)
  assert.doesNotMatch(formatted.compactText, /依据：[^\n]+；\[T2\]/)
})

test('EvidenceGraph marks off-path gaps irrelevant and keeps frontier gap', () => {
  const dataNodes = [{
    evidenceId: 'D1',
    role: 'assignment',
    file: 'src/App.vue',
    line: 310,
    expr: 'bloodSugarRanges.high = convertBs(isDefaultUnit.value, report.tir.high_value)',
  }] as any[]
  const semanticNodes = [{
    evidenceId: 'S1',
    role: 'display',
    file: 'src/App.vue',
    line: 68,
    code: '{{ bloodSugarRanges.high }}',
  }] as any[]
  const gaps = [
    {
      target: 'report.tir.high_value',
      kind: 'missing-semantic',
      reason: '业务单位、量纲或预处理契约未知',
      retrievalHint: 'check backend contract',
    },
    {
      target: 'report.avg_bloodsugar',
      kind: 'missing-semantic',
      reason: '没有找到字段业务语义',
      retrievalHint: 'check unrelated field',
    },
  ] as any[]

  const graph = buildEvidenceGraph(dataNodes, semanticNodes, gaps)
  assert.ok(graph.frontierGapIds.includes('report.tir.high_value-missing-semantic'))
  assert.ok(graph.irrelevantGapIds.includes('report.avg_bloodsugar-missing-semantic'))
})

test('GapResolver uses EvidenceGraph path membership for blocking gaps', () => {
  const gaps = [
    {
      target: 'report.tir.high_value',
      kind: 'missing-semantic',
      reason: '业务单位、量纲或预处理契约未知',
      retrievalHint: 'check backend contract',
    },
    {
      target: 'report.avg_bloodsugar',
      kind: 'missing-semantic',
      reason: '没有找到字段业务语义',
      retrievalHint: 'check unrelated field',
    },
  ] as any[]
  const graph = buildEvidenceGraph([{
    evidenceId: 'D1',
    role: 'assignment',
    expr: 'bloodSugarRanges.high = convertBs(isDefaultUnit.value, report.tir.high_value)',
  }] as any[], [], gaps)

  const result = resolveGaps(gaps, {}, '为什么单位判断和展示数值量级不一致？', graph)
  assert.deepEqual(result.blockingGaps.map(gap => gap.gapId), ['report.tir.high_value-missing-semantic'])
  assert.ok(result.resolutions.some(item => (
    item.gapId === 'report.avg_bloodsugar-missing-semantic' &&
    item.status === 'IRRELEVANT'
  )))
})

test('IntentClassifier classifies deterministic rename with identifier punctuation', async () => {
  const apiPath = 'src/utils/api.js'
  const apiContent = await fs.readFile(path.join(fixtureRoot, apiPath), 'utf-8')
  const fakeRuntime = {
    setRootPath() {},
    async search(query: { type: string; name?: string }) {
      if (query.type === 'findSymbol' && query.name === 'getReportDate') {
        return {
          success: true,
          data: [{
            id: 1,
            name: 'getReportDate',
            kind: 'function',
            file_path: apiPath,
            line: lineNumberOf(apiContent, 'getReportDate'),
          }],
        }
      }
      return { success: false, data: [] }
    },
  }
  const classifier = new IntentClassifier(fakeRuntime as any)

  for (const message of [
    '把 getReportDate 改成 RequestReportDate',
    '把getReportDate改成RequestReportDate',
    '把 `getReportDate` 改成 `RequestReportDate`。',
  ]) {
    const result = await classifier.classify(fixtureRoot, message)
    assert.equal(result.type, 'rename')
    assert.equal(result.oldName, 'getReportDate')
    assert.equal(result.newName, 'RequestReportDate')
    assert.equal(result.symbolFile, apiPath)
    assert.equal(result.symbolLine, lineNumberOf(apiContent, 'getReportDate'))
  }
})

test('RenameEngine renames definition and indexed Vue references', async () => {
  const appPath = 'src/App.vue'
  const apiPath = 'src/utils/api.js'
  const appContent = await fs.readFile(path.join(fixtureRoot, appPath), 'utf-8')
  const apiContent = await fs.readFile(path.join(fixtureRoot, apiPath), 'utf-8')
  const appRefs = referencesFor(appContent, appPath, 'getReportDate')

  const fakeRuntime = {
    async search(query: { type: string; name?: string; symbolId?: number }) {
      if (query.type === 'findSymbol' && query.name === 'getReportDate') {
        return { success: true, data: [{ id: 1, name: 'getReportDate' }] }
      }
      if (query.type === 'findReferences' && query.symbolId === 1) {
        return { success: true, data: appRefs }
      }
      return { success: false, data: [] }
    },
  }

  const engine = new RenameEngine(fixtureRoot, fakeRuntime as any)
  const plan = await engine.rename(
    apiPath,
    lineNumberOf(apiContent, 'getReportDate'),
    14,
    'RequestReportDate',
  )

  assert.equal(plan.patches.length, 2)
  const apiPatch = plan.patches.find(patch => patch.filePath === apiPath)
  const appPatch = plan.patches.find(patch => patch.filePath === appPath)
  assert.ok(apiPatch, 'expected api.js patch')
  assert.ok(appPatch, 'expected App.vue patch')
  assert.match(apiPatch.modifiedContent, /RequestReportDate/)
  assert.doesNotMatch(apiPatch.modifiedContent, /getReportDate/)
  assert.match(appPatch.modifiedContent, /import \{ RequestReportDate \}/)
  assert.match(appPatch.modifiedContent, /RequestReportDate\(\)\.then/)
})

let failed = 0

for (const { name, fn } of tests) {
  try {
    await fn()
    console.log(`✓ ${name}`)
  } catch (error) {
    failed += 1
    console.error(`✗ ${name}`)
    console.error(error)
  }
}

if (failed > 0) {
  console.error(`\n${failed}/${tests.length} AiEdit regression test(s) failed`)
  process.exit(1)
}

console.log(`\n${tests.length} AiEdit regression tests passed`)
