import { describe, it, expect } from 'vitest'
import { mergeData, createEditorBridge } from '@/editor/lib/bridge'
import { inject } from 'vue'
import { createMechanicaApp, mechanicaKey } from '@/core'

describe('mergeData', () => {
  it('updates values, adds new keys and drops removed ones', () => {
    const target: Record<string, unknown> = { header: { a: 1, b: 2 } }
    mergeData(target, { header: { a: 9, c: 3 } })
    expect(target.header).toEqual({ a: 9, c: 3 })
  })

  it('keeps object identity for reactivity', () => {
    const target: Record<string, unknown> = { header: { a: 1 } }
    const ref = target.header
    mergeData(target, { header: { a: 2 } })
    expect(target.header).toBe(ref)
  })
})

describe('editor isolation', () => {
  it.each(['client', 'dev'] as const)('ignores legacy state messages in %s mode', (mode) => {
    const app = createMechanicaApp({ root: { render: () => null } }, {
      mode, state: { content: [], data: {}, page: { path: '/' } },
    })
    app.mount(document.createElement('div'))
    const ctx = app.runWithContext(() => inject(mechanicaKey))!
    const payload = { content: [{ id: '1', blockId: 'x', data: {} }], data: { h: { a: 1 } }, page: { path: '/x' } }
    expect('__MECHANICA_RUNTIME__' in window).toBe(false)
    window.dispatchEvent(new MessageEvent('message', {
      data: { type: 'mechanica:update-state', version: 1, payload },
    }))
    expect(ctx.content.value).toEqual([])
    expect(ctx.data).toEqual({})
    expect(ctx.page.path).toBe('/')
    if (mode === 'client') {
      expect(() => createEditorBridge(app)).toThrow('requires a dev app')
    } else {
      createEditorBridge(app).pushStateUpdate(payload)
      expect(ctx.content.value).toEqual(payload.content)
      expect(ctx.data).toEqual(payload.data)
      expect(ctx.page.path).toBe('/x')
    }
    app.unmount()
  })
})
