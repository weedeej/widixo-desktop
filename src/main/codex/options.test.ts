import test from 'node:test'
import assert from 'node:assert/strict'
import { modelCatalog, turnOptions } from './options'
import { changeModel, optionsFor } from '@widixo/core/shared/bridge'

test('unknown CLI settings do not substitute catalog defaults for an inherited selection', () => {
  const models = [
    {
      model: 'vision',
      isDefault: true,
      inputModalities: ['image'],
      defaultReasoningEffort: 'high',
      supportedReasoningEfforts: [{ reasoningEffort: 'high' }],
      serviceTiers: [{ id: 'priority', name: 'Fast' }],
    },
  ]
  const unknown = { connected: true, label: 'CLI', ...modelCatalog(models, undefined) }
  assert.equal(unknown.defaultModel, undefined)
  assert.equal(optionsFor(unknown, 'vision')?.defaultEffort, undefined)
  assert.equal(optionsFor(unknown, 'vision')?.defaultTier, undefined)
  assert.deepEqual(turnOptions(unknown, { model: '' }), {})
  assert.deepEqual(turnOptions(unknown, { model: 'vision', effort: 'high', serviceTier: 'priority' }), {
    effort: 'high',
    serviceTierForTurn: 'priority',
  })
  const known = { ...unknown, ...modelCatalog(models, {}) }
  assert.equal(optionsFor(known, '')?.defaultTier, 'default')
  assert.equal(optionsFor(known, '')?.defaultEffort, 'high')
})

test('CLI defaults stay inherited until an explicit reasoning level or speed is selected', () => {
  const provider = {
    connected: true,
    label: 'CLI',
    ...modelCatalog(
      [
        { model: 'text', inputModalities: ['text'], isDefault: true },
        {
          model: 'vision',
          inputModalities: ['image'],
          defaultReasoningEffort: 'medium',
          supportedReasoningEfforts: [
            { reasoningEffort: 'low' },
            { reasoningEffort: 'medium' },
            { reasoningEffort: 'high' },
          ],
          serviceTiers: [{ id: 'priority', name: 'Fast' }],
        },
      ],
      { model: 'vision', model_reasoning_effort: 'high', service_tier: 'priority' },
    ),
  }
  const prefs = { model: '', linked: true, tourDone: true }
  assert.deepEqual(provider.models, ['text', 'vision'])
  assert.equal(provider.capabilities.text.vision, 'unsupported')
  assert.equal(provider.capabilities.vision.vision, 'supported')
  const choices = optionsFor(provider, '')
  assert.equal(choices?.defaultEffort, 'high')
  assert.equal(choices?.defaultTier, 'priority')
  assert.deepEqual(turnOptions(provider, prefs), {})
  assert.deepEqual(turnOptions(provider, { ...prefs, effort: 'low', serviceTier: 'default' }), {
    effort: 'low',
    serviceTierForTurn: 'default',
  })
  assert.deepEqual(turnOptions(provider, { ...prefs, serviceTier: 'priority' }), {
    serviceTierForTurn: 'priority',
  })
})

test('changing models preserves supported choices and removes incompatible ones', () => {
  const provider = {
    connected: true,
    label: 'CLI',
    ...modelCatalog([
      {
        model: 'a',
        inputModalities: ['image'],
        supportedReasoningEfforts: [{ reasoningEffort: 'low' }],
        additionalSpeedTiers: ['fast'],
      },
      {
        model: 'b',
        inputModalities: ['image'],
        supportedReasoningEfforts: [{ reasoningEffort: 'low' }],
      },
    ]),
  }
  const prefs = { model: 'a', linked: true, tourDone: false, effort: 'low', serviceTier: 'priority' }
  assert.equal(turnOptions(provider, prefs).serviceTierForTurn, 'priority')
  assert.deepEqual(changeModel(provider, prefs, 'b'), { model: 'b', effort: 'low', serviceTier: '' })
  assert.equal(changeModel(provider, { ...prefs, effort: 'ultra' }, 'b').effort, '')
  assert.throws(() => turnOptions(provider, { ...prefs, model: 'b' }), /Speed tier/)
  assert.throws(() => turnOptions(provider, { ...prefs, effort: 'unknown' }), /Reasoning/)
})
