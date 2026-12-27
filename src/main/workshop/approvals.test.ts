import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { HostApprovals } from './approvals'

async function profile(t: TestContext) {
  const folder = await mkdtemp(join(tmpdir(), 'widixo-approvals-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  return folder
}

function site(origin: string) {
  const key = createHash('sha256').update(origin).digest('hex')
  return {
    entry: { key, origin },
    action: {
      title: 'Send?',
      detail: origin + '/private?token=secret',
      httpOriginKey: key,
      httpOrigin: origin,
    },
  }
}

const first = site('https://example.org')
const second = site('https://example.org:8443')

test('failed writes preserve existing HTTP approvals and leave new decisions pending', async (t) => {
  const folder = await profile(t)
  const path = join(folder, 'http-approvals.json')
  await writeFile(path, JSON.stringify([first.entry.key]))
  const host = new HostApprovals(() => {}, folder)
  await rm(path)
  await rm(folder, { recursive: true })
  await writeFile(folder, '')
  assert.equal(await host.request(first.action, t.signal), true)
  assert.throws(() => host.revokeHttpApproval(first.entry.key))
  assert.deepEqual(host.listHttpApprovals(), [first.entry])
  const decision = host.request(second.action, t.signal)
  const id = host.pending!.id
  assert.throws(() => host.answer(id, true, true))
  host.answer(id, true)
  assert.equal(await decision, true)
  assert.deepEqual(host.listHttpApprovals(), [first.entry])
})

test('HTTP approvals persist per profile and revoking one site preserves the other', async (t) => {
  const folder = await profile(t)
  const host = new HostApprovals(() => {}, folder)
  for (const { action } of [first, second]) {
    const decision = host.request(action, t.signal)
    host.answer(host.pending!.id, true, true)
    assert.equal(await decision, true)
  }
  const saved = await readFile(join(folder, 'http-approvals.json'), 'utf8')
  assert.deepEqual(JSON.parse(saved), [first.entry, second.entry])
  assert.deepEqual(new HostApprovals(() => {}, await profile(t)).listHttpApprovals(), [])
  assert.deepEqual(host.revokeHttpApproval(first.entry.key), [second.entry])
  const restarted = new HostApprovals(() => {}, folder)
  assert.deepEqual(restarted.listHttpApprovals(), [second.entry])
  assert.equal(await restarted.request(second.action, t.signal), true)
  const decision = restarted.request(first.action, t.signal)
  restarted.answer(restarted.pending!.id, false)
  assert.equal(await decision, false)
  restarted.clearHttpApprovals()
  assert.deepEqual(new HostApprovals(() => {}, folder).listHttpApprovals(), [])
})

test('legacy HTTP approvals can be revoked by digest and gain names on use', async (t) => {
  const folder = await profile(t)
  const keys = [first.entry.key, second.entry.key]
  await writeFile(join(folder, 'http-approvals.json'), JSON.stringify(keys))
  const host = new HostApprovals(() => {}, folder)
  assert.deepEqual(
    host.listHttpApprovals(),
    keys.map((key) => ({ key })),
  )
  assert.deepEqual(host.revokeHttpApproval(first.entry.key), [{ key: second.entry.key }])
  assert.equal(await host.request(second.action, t.signal), true)
  assert.deepEqual(new HostApprovals(() => {}, folder).listHttpApprovals(), [second.entry])
})
