import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { SkillLibrary } from './skills'
import { packageArgs, readPackage, type PackageSkill } from './skill-package'
import { skillReference } from './skill-reference'

async function library(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'cutline skills '))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  return { root, skills: new SkillLibrary(root) }
}

test('Remotion guides are selectable by name, independently disabled and protected from replacement', async (t) => {
  const { root, skills } = await library(t)
  const entries = await skills.list()
  const best = entries.find((item) => item.name === 'remotion-best-practices')
  const audio = entries.find((item) => item.name === 'remotion-audio')
  assert.ok(best && audio && best.enabled)
  assert.equal(best.source, 'bundled')
  assert.equal(best.category, 'Remotion')
  const youtube = entries.find((item) => item.id === 'builtin:youtube')
  assert.equal(youtube?.name, 'youtube')
  assert.equal(youtube.category, 'Media')
  assert.match((await skills.read(youtube.id)).content, /YouTube/)
  assert.equal(new Set(entries.map((e) => e.name)).size, entries.length)
  assert.match((await skills.read(best.id)).content, /search_remotion/)
  await skills.setEnabled(best.id, false)
  const reload = new SkillLibrary(root)
  await assert.rejects(reload.read(best.id), /Enable/)
  assert.match((await reload.inspect(best.id)).content, /search_remotion/)
  assert.ok((await reload.read(audio.id)).content.length)
  await assert.rejects(reload.remove(best.id), /bundled/)
  await assert.rejects(reload.save(best.name, 'Describe', 'Change'), /already taken/)
  await assert.rejects(reload.save('substitute', 'Describe', 'Change', best.id), /existing custom/)
  await reload.setEnabled(best.id, true)
  assert.ok((await reload.read(best.id)).content)
})

test('the 3D skill remains available without a modeling library and covers frame-driven animation', async (t) => {
  const { skills } = await library(t)
  const guide = await skills.read('bundled:3d')
  assert.equal(guide.name, 'remotion-3d')
  assert.match(guide.description, /3D modeling/i)
  assert.match(guide.content, /enabledLibraries/)
  assert.match(guide.content, /useCurrentFrame/)
})

test('import preserves the selected document and folded YAML, without loading neighboring files or metadata', async (t) => {
  const { root, skills } = await library(t)
  const file = join(root, 'SKILL.md')
  await writeFile(join(root, 'notes.md'), 'Hidden reference')
  const body = 'Avoid repeating frames. Read [editing notes](notes.md).'
  await writeFile(
    file,
    [
      '\ufeff---',
      'name: "pace-cuts"',
      'description: >-',
      '  Scene transitions:',
      '  hold on reactions.',
      'metadata:',
      '  source: do not send',
      'allowed-tools: shell',
      '---',
      '',
      body,
    ].join('\r\n'),
  )
  const entry = await skills.install(file)
  assert.equal(entry.source, 'installed')
  assert.equal(entry.category, 'Installed')
  assert.equal(entry.name, 'pace-cuts')
  assert.equal(entry.description, 'Scene transitions: hold on reactions.')
  await writeFile(file, 'Other text')
  const reload = new SkillLibrary(root)
  const list = JSON.stringify(await reload.list())
  assert.ok(!list.includes(root) && !list.includes('do not send') && !list.includes(body))
  assert.deepEqual(await reload.read(entry.id), {
    name: entry.name,
    description: entry.description,
    content: body,
  })
  const guide = join(root, 'Soft cuts.md')
  await writeFile(guide, '# Blend the scenes\nMaintain continuity.')
  assert.equal((await reload.install(guide)).name, 'soft-cuts')
  await reload.remove(entry.id)
  await assert.rejects(reload.read(entry.id), /unavailable/)
})

test('custom skill edits keep a stable ID and never allow a stale reference or unsafe path to access a file', async (t) => {
  const { root, skills } = await library(t)
  const [a, b] = await Promise.all([
    skills.save('Visual Style', 'Design titles', 'Use a strong typeface.'),
    skills.save('Scene Order', 'Story arc', 'Start with action.'),
  ])
  assert.equal(a.name, 'visual-style')
  await skills.setEnabled(a.id, false)
  assert.equal(a.category, 'Personal')
  const changed = await skills.save(
    'Look',
    'Design titles',
    'Use a large typeface.',
    a.id,
    '  Title   cards ',
  )
  assert.equal(
    (await new SkillLibrary(root).list()).find((item) => item.id === a.id)?.category,
    'Title cards',
  )
  assert.equal(changed.id, a.id)
  assert.equal(changed.enabled, false)
  await assert.rejects(skills.read(a.id), /Enable/)
  assert.equal((await skills.inspect(a.id)).content, 'Use a large typeface.')
  await assert.rejects(
    skills.save('scene-order', 'Conflicting name', 'Duplicate', a.id),
    /already taken/,
  )
  await skills.remove(a.id)
  await assert.rejects(skills.save('old', 'Restore', 'Anything', a.id), /existing custom/)
  await assert.rejects(skills.read('../profile'), /unavailable/)
  await assert.rejects(skills.inspect('bundled:../../profile'), /unavailable/)
  await assert.rejects(skills.install(join(root, '.hidden.md')), /visible/)
  await assert.rejects(skills.install(join(root, 'hooks.js')), /Markdown/)
  const file = join(root, 'invalid.md')
  await writeFile(file, '---\nname: [bad]\n---\nSome instructions')
  await assert.rejects(skills.install(file), /Use text/)
  await writeFile(file, 'x'.repeat(65537))
  await assert.rejects(skills.install(file), /64 KiB/)
  assert.equal((await new SkillLibrary(root).read(b.id)).content, 'Start with action.')
})

test('package input selects a source without changing the CLI, install scope or arguments', () => {
  const short = packageArgs('owner/repository@cut')
  assert.deepEqual(short.slice(2), [
    'add',
    'owner/repository@cut',
    '--agent',
    'codex',
    '--copy',
    '--yes',
    '--no-gitignore',
  ])
  assert.deepEqual(
    packageArgs('npx skills add https://github.com/owner/repository --skill cut').slice(2, 6),
    ['add', 'https://github.com/owner/repository', '--skill', 'cut'],
  )
  for (const invalid of [
    '',
    '-g',
    'owner/repository --global',
    'owner/repo --skill first --global',
    'owner/repo --skill --global',
    'owner/repo && echo bad',
    'owner/repo;whoami',
    'owner/repo|whoami',
    'owner/repo\nother',
    'https://user:token@github.com/repo',
    '../local',
    'file:///a',
    'https://example.com/%TEMP%',
  ])
    assert.throws(() => packageArgs(invalid), /Enter owner/, invalid)
})

test('package installs keep scoped text references, searchable categories and existing skills', async (t) => {
  const { root } = await library(t)
  const folder = join(root, '.agents', 'skills', 'pacing')
  await mkdir(join(folder, 'references'), { recursive: true })
  await mkdir(join(root, 'private'))
  await writeFile(join(root, 'private', 'secrets.md'), 'Private')
  await symlink(join(root, 'private'), join(folder, 'external'), 'junction')
  await writeFile(
    join(folder, 'SKILL.md'),
    '---\nname: pacing\ndescription: Rhythm\n---\nRead references/beat.md',
  )
  await writeFile(join(folder, 'references', 'beat.md'), 'A'.repeat(6000) + 'second page')
  await writeFile(join(folder, 'hook.js'), 'throw Error()')
  await writeFile(join(folder, '.hidden.md'), 'Private')
  const download = async (_: string, signal: AbortSignal) => readPackage(root, signal)
  const lib = new SkillLibrary(root, download)
  const installed = await lib.installPackage('test/pack', t.signal, 'Story')
  assert.deepEqual(installed, { installed: ['pacing'], skipped: [] })
  assert.deepEqual(await lib.installPackage('test/pack', t.signal), {
    installed: [],
    skipped: ['pacing'],
  })
  await rm(join(root, '.agents'), { recursive: true, force: true })
  const reopened = new SkillLibrary(root)
  const list = await reopened.list()
  const item = list.find((entry) => entry.name === 'pacing')!
  assert.equal(item.category, 'Story')
  await assert.rejects(reopened.setCategory('builtin:youtube', 'Extra'), /installed skill/)
  await assert.rejects(reopened.setCategory(item.id, 'x'.repeat(49)), /48 characters/)
  await reopened.setCategory(item.id, '  Sound   &   timing ')
  const updated = (await lib.list()).find((entry) => entry.id === item.id)
  assert.equal(updated?.category, 'Sound & timing')
  assert.doesNotMatch(JSON.stringify(list), /beat\.md|second page|private/i)
  const guide = await reopened.read(item.id)
  assert.equal(guide.content, 'Read references/beat.md')
  const from = (path?: string, offset?: number) =>
    skillReference([guide], { skill: 'pacing', path, offset })
  assert.deepEqual(from().files, ['references/beat.md'])
  assert.equal(from('references/beat.md').nextOffset, 6000)
  assert.equal(from('./references/beat.md', 6000).content, 'second page')
  for (const path of [
    '../private/secrets.md',
    'external/secrets.md',
    'hook.js',
    'constructor',
    '.hidden.md',
  ])
    assert.throws(() => from(path), /listed/)
  assert.throws(
    () => skillReference([], { skill: 'pacing', path: 'references/beat.md' }),
    /Select a skill/,
  )
  await reopened.setEnabled(item.id, false)
  await assert.rejects(reopened.read(item.id), /Enable/)
  await reopened.remove(item.id)
  assert.deepEqual(await readdir(join(root, 'skills')), ['library.json'])
})

test('an interrupted package batch leaves no catalog entries or orphaned text files', async (t) => {
  const { root } = await library(t)
  const controller = new AbortController()
  const lib = new SkillLibrary(root, async (): Promise<PackageSkill[]> => [
    {
      folder: 'first',
      text: '# First',
      references: { 'readme.md': 'Notes' },
      files: new Map([['SKILL.md', Buffer.from('# First')]]),
    },
    {
      folder: 'next',
      get text() {
        controller.abort()
        return '# Next'
      },
      references: {},
    },
  ])
  await assert.rejects(lib.installPackage('test/pack', controller.signal), { name: 'AbortError' })
  assert.deepEqual(await readdir(join(root, 'skills')), [])
  assert.ok((await lib.list()).every((item) => item.source === 'bundled'))
})

test('package bytes survive restart and are revoked on disable and uninstall', async (t) => {
  const { root } = await library(t)
  const folder = join(root, '.agents', 'skills', 'complete')
  const files = new Map([
    ['SKILL.md', Buffer.from('---\r\nname: complete\r\n---\r\nUse the helper.\r\n')],
    ['scripts/helper.js', Buffer.from('throw Error("must not run on import")')],
    ['assets/data.bin', Buffer.from([0, 255, 128, 10])],
    ['.config/hooks.json', Buffer.from('{}')],
    ['.config/private.md', Buffer.from('local')],
    ['notes.md', Buffer.from('visible')],
  ])
  for (const [path, bytes] of files) {
    await mkdir(join(folder, path, '..'), { recursive: true })
    await writeFile(join(folder, path), bytes)
  }
  await symlink(root, join(folder, 'external'), 'junction')
  const original = new SkillLibrary(root, async (_, signal) => readPackage(root, signal))
  await original.installPackage('test/complete', t.signal)
  await rm(join(root, '.agents'), { recursive: true })
  const lib = new SkillLibrary(root)
  const item = (await lib.list()).find((entry) => entry.name === 'complete')!
  const guide = await lib.read(item.id)
  assert.equal(guide.packageId, item.id)
  assert.deepEqual(guide.references, { 'notes.md': 'visible' })
  assert.deepEqual((await lib.readPackage(item.id)).files, files)
  const active = lib.signal(item.id)
  await lib.setCategory(item.id, 'Tools')
  assert.equal(active.aborted, false)
  await lib.setEnabled(item.id, false)
  assert.equal(active.aborted, true)
  await assert.rejects(new SkillLibrary(root).readPackage(item.id), /Enable/)
  await lib.setEnabled(item.id, true)
  const fresh = lib.signal(item.id)
  assert.equal(fresh.aborted, false)
  assert.deepEqual((await lib.readPackage(item.id)).files, files)
  await lib.remove(item.id)
  assert.equal(fresh.aborted, true)
  await assert.rejects(lib.readPackage(item.id), /unavailable/)
  assert.deepEqual(await readdir(join(root, 'skills')), ['library.json'])
})

test('package installation rejects unsafe names and reload rejects altered assets', async (t) => {
  const { root } = await library(t)
  const files = new Map([['SKILL.md', Buffer.from('# Original')]])
  const lib = new SkillLibrary(root, async () => [
    { folder: 'original', text: '# Original', references: {}, files },
  ])
  for (const path of ['../outside', '/abs', 'a\\b', 'x:ads', 'COM1.txt', 'dot.', 'space ', 'skill.md']) {
    files.set(path, Buffer.from('invalid'))
    await assert.rejects(lib.installPackage('test/source', t.signal), /path|contents/)
    files.delete(path)
  }
  await lib.installPackage('test/source', t.signal)
  const item = (await lib.list()).find((entry) => entry.name === 'original')!
  const folder = join(root, 'skills')
  const archive = (await readdir(folder)).find((file) => file.endsWith('.package.json'))!
  await writeFile(join(folder, archive), '[]')
  await assert.rejects(lib.readPackage(item.id), /changed/)
})
