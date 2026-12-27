import { test } from 'node:test'
import assert from 'node:assert/strict'
import { link, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../store'
import { Tools } from '../tools'
import { canRead, streamFile } from '../media'
import { probeMedia } from '../perception'
import { run } from '../process'
import { checkOriginal, workshopStatus, workspaceRoot } from './engine'
import { Workshop } from './tools'
import { HostApprovals } from './approvals'

test('scripts require an editing turn, an allowed pool and validated file and package names', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'cutline workshop '))
  t.after(() => rm(folder, { recursive: true, force: true, maxRetries: 4 }))
  const store = new Store(folder)
  const command = { tool: 'run_script', args: { language: 'bash', code: 'pwd' } }
  await assert.rejects(new Tools(store).execute(command, t.signal), /editing assistant/)
  const extract = new Tools(store, undefined, true)
  extract.startAgent()
  await assert.rejects(extract.execute(command, t.signal), /Unknown tool/)
  const file = join(folder, 'still.jpg')
  await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=160x90', '-frames:v', '1', file])
  const src = await probeMedia(file, store.cache)
  await checkOriginal(store, file)
  await assert.rejects(
    checkOriginal(store, join(folder, 'workspaces', 'file.jpg')),
    /outside the workspace/,
  )
  store.putMedia([src, { ...src, id: 'outside' }])
  const edit = new Tools(store, { templateId: 'candid', version: 1, mediaIds: [src.id] })
  edit.startAgent()
  await assert.rejects(
    edit.execute({ ...command, args: { ...command.args, mediaIds: ['outside'] } }, t.signal),
    /Unknown media/,
  )
  await assert.rejects(
    edit.execute({ tool: 'write_script', args: { path: '../file', content: 'test' } }, t.signal),
  )
  for (const [ecosystem, dependency] of [
    ['npm', '--registry=example.org'],
    ['npm', 'foo@1.2.3\nCOPY x y'],
    ['pypi', 'https://example.org/a.whl'],
    ['pypi', 'foo'],
  ]) {
    await assert.rejects(
      edit.execute({ tool: 'install_packages', args: { ecosystem, packages: [dependency] } }, t.signal),
      /exact public/,
    )
  }
})

test('each script requires its own desktop decision unless full access was granted', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'host production '))
  const store = new Store(folder)
  t.after(() => rm(folder, { recursive: true, force: true, maxRetries: 4 }))
  const edit = new Tools(store)
  edit.startAgent()
  const invoke = () =>
    edit.execute(
      {
        tool: 'run_script',
        args: { language: 'node', code: 'console.log(!!process.env.WORKSHOP_TEST_KEY)' },
      },
      t.signal,
    )
  process.env.WORKSHOP_TEST_KEY = 'private'
  t.after(() => {
    delete process.env.WORKSHOP_TEST_KEY
  })
  await assert.rejects(invoke(), /not approved/)
  const approvals = new HostApprovals(() => {})
  edit.confirmHost = approvals.request
  edit.startAgent()
  const write = edit.execute(
    { tool: 'write_script', args: { path: 'greeting.js', content: 'console.log("Hi")' } },
    t.signal,
  )
  const save = approvals.pending!
  assert.equal(save.detail, 'console.log("Hi")')
  approvals.answer(save.id, true)
  await write
  const first = invoke()
  const pending = approvals.pending!
  assert.match(pending.title, /Node.js/)
  assert.equal(pending.detail, 'console.log(!!process.env.WORKSHOP_TEST_KEY)')
  assert.throws(() => approvals.answer(save.id, true), /no longer pending/)
  approvals.answer(pending.id, true)
  assert.equal(((await first).data as { output: string }).output, 'false')
  const second = invoke()
  assert.notEqual(approvals.pending!.id, pending.id)
  approvals.answer(approvals.pending!.id, false)
  await assert.rejects(second, /not approved/)
  store.configure({ hostAccess: 'full' })
  edit.startAgent()
  assert.equal(((await invoke()).data as { output: string }).output, 'false')
  await invoke()
  assert.equal(approvals.pending, null)
  assert.equal(new Store(folder).settings.hostAccess, 'full')
  store.configure({ hostAccess: 'ask' })
  edit.startAgent()
  const next = invoke()
  approvals.answer(approvals.pending!.id, false)
  await assert.rejects(next, /not approved/)
})

test('overlapping host actions wait for distinct decisions and cancellation clears the queue', async () => {
  const shown: (string | undefined)[] = []
  const approvals = new HostApprovals((action) => shown.push(action?.detail))
  const a = new AbortController()
  const b = new AbortController()
  const first = approvals.request({ title: 'Run', detail: 'first' }, a.signal)
  const second = approvals.request({ title: 'Run', detail: 'second' }, b.signal)
  const third = approvals.request({ title: 'Run', detail: 'third' }, a.signal)
  assert.deepEqual(shown, ['first'])
  a.abort()
  assert.equal(await first, false)
  assert.equal(await third, false)
  assert.deepEqual(shown, ['first', 'second'])
  approvals.answer(approvals.pending!.id, true)
  assert.equal(await second, true)
  assert.equal(approvals.pending, null)
  assert.deepEqual(shown, ['first', 'second', undefined])
})

test('three background jobs can run together and be collected out of order', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'host jobs '))
  const store = new Store(folder)
  const edit = new Tools(store)
  edit.startAgent()
  const workshop = new Workshop(edit, async () => true)
  t.after(async () => {
    await workshop.close()
    await rm(folder, { recursive: true, force: true, maxRetries: 4 })
  })
  const start = async (code: string) => {
    const args = { language: 'node', code, background: true }
    const result = await workshop.execute('run_script', args, t.signal)
    return (result.data as { jobId: string }).jobId
  }
  const collect = async (jobId: string) => {
    const result = await workshop.execute('collect_job', { jobId }, t.signal)
    return (result.data as { output: string }).output
  }

  await start(`
    import { writeFileSync } from 'node:fs'
    writeFileSync('first.ready', String(process.pid))
    setInterval(() => {}, 1000)
  `)
  const second = await start(`
    import { existsSync, writeFileSync } from 'node:fs'
    import { setTimeout } from 'node:timers/promises'
    writeFileSync('second.ready', '')
    while (!existsSync('third.ready')) await setTimeout(20)
    console.log('second')
  `)
  const root = await workspaceRoot(store)
  const timeout = AbortSignal.timeout(15000)
  let workspace: string
  for (;;) {
    timeout.throwIfAborted()
    const [scope] = await readdir(root)
    if (scope) {
      workspace = join(root, scope)
      const files = await readdir(workspace)
      if (files.includes('first.ready') && files.includes('second.ready')) break
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  const third = await start(`
    import { writeFileSync } from 'node:fs'
    writeFileSync('third.ready', '')
    console.log('third')
  `)
  assert.equal(workshop.pending, 3)
  assert.equal(await collect(third), 'third')
  assert.equal(await collect(second), 'second')
  assert.equal(workshop.pending, 1)
  const pid = Number(await readFile(join(workspace, 'first.ready'), 'utf8'))
  process.kill(pid, 0)
  await workshop.close()
  assert.equal(workshop.pending, 0)
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
})

test('host writes reject links, device names and accidental overwrites', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'host links '))
  t.after(() => rm(folder, { recursive: true, force: true, maxRetries: 4 }))
  const store = new Store(folder)
  const edit = new Tools(store)
  edit.startAgent()
  edit.workshop = new Workshop(edit, async () => true)
  const save = (path: string, replace = false) =>
    edit.execute({ tool: 'write_script', args: { path, content: 'changed', replace } }, t.signal)
  await save('document.txt')
  await assert.rejects(save('document.txt'), /EEXIST/)
  await assert.rejects(save('NUL.txt'), /regular relative path/)
  const workspace = await workspaceRoot(store)
  const scoped = join(workspace, (await readdir(workspace))[0])
  const original = join(folder, 'source.txt')
  await writeFile(original, 'unchanged')
  await link(original, join(scoped, 'hardlink.txt'))
  await symlink(folder, join(scoped, 'redirect'), 'junction')
  await assert.rejects(save('hardlink.txt', true), /without links/)
  await assert.rejects(save('redirect/source.txt', true), /without linked/)
  assert.equal(await readFile(original, 'utf8'), 'unchanged')
})

test(
  'host production renders reviewed input as a seekable Widixo preview and publishes only on request',
  { timeout: 180000 },
  async (t) => {
    const folder = await mkdtemp(join(tmpdir(), 'cutline, production '))
    const store = new Store(folder)
    t.after(() => rm(folder, { recursive: true, force: true, maxRetries: 4 }))
    const status = await workshopStatus(store, t.signal)
    assert.equal(status.runtime, 'host')
    if (!process.env.WORKSHOP_INTEGRATION)
      return t.skip('Set WORKSHOP_INTEGRATION=1 to install the pinned workspace dependencies')
    assert.ok((await workshopStatus(store, t.signal, true)).ready)
    const file = join(folder, 'photo, one.jpg')
    await run('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=red:s=160x90',
      '-frames:v',
      '1',
      file,
    ])
    const src = await probeMedia(file, store.cache)
    const original = await readFile(file)
    store.putMedia([src])
    const edit = new Tools(store, { templateId: 'candid', version: 1, mediaIds: [src.id] })
    edit.startAgent()
    edit.workshop = new Workshop(edit, async () => true)
    const call = (tool: string, args: Record<string, unknown>) => edit.execute({ tool, args }, t.signal)
    try {
      const job = await call('run_script', {
        language: 'python',
        mediaIds: [src.id],
        background: true,
        code: `import os, json
from PIL import Image
assert 'OPENAI_API_KEY' not in os.environ
src,=json.loads(os.environ['CUTLINE_INPUTS']).values()
assert Image.open(src).size==(160,90)
try: open(src, 'wb')
except OSError: pass
else: raise RuntimeError('Writable input')
Image.open(src).save("public/frame.png")
print('ready')`,
      })
      const node = await call('run_script', {
        language: 'node',
        code: "import React from 'react'; console.log(React.version)",
      })
      assert.match((node.data as { output: string }).output, /^19\./)
      const collected = await call('collect_job', { jobId: (job.data as { jobId: string }).jobId })
      assert.equal((collected.data as { output: string }).output, 'ready')
      assert.deepEqual(await readFile(file), original)
      const still = await call('publish_media', {
        path: 'public/frame.png',
        kind: 'image',
        preview: true,
      })
      assert.ok(still.images?.[0].endsWith('.jpg'))
      assert.equal(store.project.media.length, 1)
      await call('write_script', { path: 'package.json', content: '{"name":"sample"}' })
      await call('write_script', {
        path: 'src/Scene.tsx',
        content: `import React from 'react'
import {Img,Composition,registerRoot,staticFile} from 'remotion'
const Study=()=> <Img src={staticFile('frame.png')} style={{width:'100%'}}/>
registerRoot(()=> <Composition id="Study" width={320} height={180} fps={24} durationInFrames={24} component={Study}/>)`,
      })
      const preview = await call('render_composition', { entry: 'src/Scene.tsx', composition: 'Study' })
      assert.ok(preview.file && canRead(store, preview.file))
      assert.equal(store.project.media.length, 1)
      assert.equal((preview.data as { width: number }).width, 160)
      const response = await streamFile(preview.file, 'bytes=-128')
      assert.equal(response.status, 206)
      assert.equal((await response.arrayBuffer()).byteLength, 128)
      const path = (preview.data as { path: string }).path
      await call('run_script', {
        language: 'bash',
        code:
          'ffmpeg -v error -i ' +
          path +
          ' -f lavfi -i sine=frequency=440:duration=1:sample_rate=48000 -c:v copy -c:a aac scored.mp4',
      })
      const published = await call('publish_media', { path: 'scored.mp4', kind: 'video' })
      published.delivered?.()
      assert.ok(published.images?.length)
      const result = edit.media((published.data as { mediaId: string }).mediaId)
      assert.ok(result.hasAudio)
      assert.ok(Math.abs(result.duration - 1) < 0.01)
      assert.equal(edit.production.pool.length, 2)
      assert.equal(store.project.timeline.clips.length, 0)
      const other = new Tools(store)
      other.startAgent()
      other.workshop = new Workshop(other, async () => true)
      await other.execute(
        { tool: 'run_script', args: { language: 'bash', code: 'test ! -e public/frame.png' } },
        t.signal,
      )
      const wait = await call('run_script', { language: 'bash', code: 'sleep 50', background: true })
      await call('collect_job', { jobId: (wait.data as { jobId: string }).jobId, cancel: true })
      assert.equal(edit.workshop?.pending, 0)
    } finally {
      await edit.workshop?.close()
    }
  },
)
