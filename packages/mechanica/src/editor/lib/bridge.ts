import { inject, type App, type InjectionKey } from 'vue'
import { mechanicaKey } from '../../core/state'
import { servedPagePath } from '../../core/page-path'
import type { ContentBlock, PageMeta } from 'mechanica-shared'

export interface StateUpdatePayload {
  content: ContentBlock[]
  data?: Record<string, unknown>
  /** Sent when the editor switches pages in place. */
  page?: PageMeta
}

/**
 * Merge incoming data into the live data object: assign new values and drop keys
 * that disappeared from an entry, while keeping the same object references so
 * Vue reactivity stays intact.
 */
export function mergeData(target: Record<string, unknown>, incoming: Record<string, unknown>): void {
  for (const [id, value] of Object.entries(incoming)) {
    const current = (target[id] ??= {}) as Record<string, unknown>
    const next = (value ?? {}) as Record<string, unknown>
    for (const key of Object.keys(current)) {
      if (!(key in next)) delete current[key]
    }
    Object.assign(current, next)
  }
}

interface EditorBridge {
  layoutNames: string[]
  pushStateUpdate(payload: StateUpdatePayload): void
}

export const editorBridgeKey: InjectionKey<EditorBridge> = Symbol('editorBridge')

export function useEditorBridge() {
  return inject(editorBridgeKey, null)
}

// Only the editor entry imports the mounted site app. Keep this capability
// scoped to its Vue tree, including when several apps share a document.
export function createEditorBridge(app: App): EditorBridge {
  const ctx = app.runWithContext(() => inject(mechanicaKey))
  if (ctx?.mode !== 'dev') throw new Error('[mechanica] The editor requires a dev app')

  return {
    layoutNames: Object.keys(ctx.layouts ?? {}),
    pushStateUpdate({ content, data, page }) {
      ctx.content.value = content
      if (data) mergeData(ctx.data, data)
      if (!page) return

      // Preserve the reactive page object and keep active links in sync.
      for (const key of Object.keys(ctx.page)) delete (ctx.page as Record<string, unknown>)[key]
      Object.assign(ctx.page, page)
      if (page.path) ctx.router.currentRoute.path = ctx.router.normalizePath(servedPagePath(page, ctx.locales))
    },
  }
}
