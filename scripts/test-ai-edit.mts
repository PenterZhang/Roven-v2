import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import { DiffEngine } from '../server/runtime/actions/diffEngine.ts'
import { containsUnifiedDiff } from '../server/runtime/actions/diffDetection.ts'
import { IntentClassifier } from '../server/runtime/actions/intentClassifier.ts'
import { RenameEngine } from '../server/runtime/actions/renameEngine.ts'
import { buildChatPromptRuntime } from '../server/runtime/planner/promptRuntime.ts'
import { buildCodeEditContext } from '../server/runtime/runtimes/code/edit/index.ts'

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

test('IntentClassifier prefers scoped symbol over file metadata for file-plus-symbol lookup', async () => {
  const classifier = new IntentClassifier({} as any)
  const result = await classifier.classifyQuery('解释一下 src/App.vue 里的 convertBs 是做什么的')

  assert.equal(result.intent, 'lookup')
  assert.equal(result.entity?.type, 'symbol')
  assert.equal(result.entity?.name, 'convertBs')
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
