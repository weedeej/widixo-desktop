import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { CodexClient } from './client'
import { turnOptions } from './options'

test('Codex only requires sign-in and shows account limits for providers using OpenAI auth', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'widixo-codex-provider-'))
  await writeFile(
    join(cwd, 'app-server'),
    `
    const fs = require('node:fs')
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, method } = JSON.parse(line)
      if (id === undefined) return
      const results = {
        'account/read': JSON.parse(fs.readFileSync('auth.json', 'utf8')),
        'account/rateLimits/read': { rateLimits: { primary: { usedPercent: 100 } } },
        'config/read': { config: { model: 'custom', model_provider: 'private-route' } },
        'model/list': { data: [{ model: 'custom', inputModalities: ['text'],
          supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }] },
        'app/installed': { apps: [] },
      }
      console.log(JSON.stringify({ id, result: results[method] ?? {} }))
    })
    `,
  )
  const previous = process.env.CUTLINE_CODEX
  process.env.CUTLINE_CODEX = process.execPath
  const client = new CodexClient(cwd, false, 'media')
  if (previous === undefined) delete process.env.CUTLINE_CODEX
  else process.env.CUTLINE_CODEX = previous
  t.after(async () => {
    client.stop()
    await rm(cwd, { recursive: true, force: true, maxRetries: 4 })
  })
  const auth = join(cwd, 'auth.json')
  await writeFile(auth, JSON.stringify({ account: null, requiresOpenaiAuth: false }))
  await client.connect()
  const custom = await client.info()
  assert.equal(custom.connected, true)
  assert.equal(custom.label, 'Codex CLI')
  assert.deepEqual(custom.models, ['custom'])
  assert.equal(custom.defaultModel, 'custom')
  assert.deepEqual(turnOptions(custom, { model: 'custom', effort: 'high' }), { effort: 'high' })
  assert.deepEqual(custom.limits, [])
  assert.doesNotMatch(JSON.stringify(custom), /private-route/)

  for (const requiresOpenaiAuth of [true, undefined]) {
    await writeFile(auth, JSON.stringify({ account: null, requiresOpenaiAuth }))
    const signedOut = await client.info()
    assert.equal(signedOut.connected, false)
    assert.equal(signedOut.label, 'Sign in to Codex')
    assert.deepEqual(signedOut.models, [])
  }
  await writeFile(auth, JSON.stringify({ account: { planType: 'plus' }, requiresOpenaiAuth: true }))
  const signedIn = await client.info()
  assert.equal(signedIn.connected, true)
  assert.equal(signedIn.label, 'ChatGPT plus')
  assert.equal(signedIn.limits?.[0].percent, 100)
})
