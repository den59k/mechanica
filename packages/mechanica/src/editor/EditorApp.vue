<template>
  <div class="mech-editor" :class="{ 'is-collapsed': collapsed }" data-mech-ui>
    <PanelToggle
      :collapsed="collapsed"
      :right-panel="settingsOpen ? 380 : 300"
      @toggle="collapsed = !collapsed"
    />

    <!-- The hover frame also shows over the bare page while commenting there:
         it is what a click would pin the comment to. -->
    <BlockFrame
      v-if="(!collapsed || commenting) && hovered && hovered.id !== selected?.id && !drag.payload"
      :rect="hovered"
      variant="hover"
    />
    <!-- Comment mode works with the panels hidden too (C toggles it there) —
         the whole page is only visible that way. -->
    <CommentPins v-if="commenting" :inset="collapsed ? 0 : undefined" />

    <template v-if="!collapsed">
      <BlockFrame v-if="selected" :rect="selected" variant="selected" :label="selectedName" />

      <!-- A template page's root block stays where it is: no grip, moves,
           duplicate, save-as or delete — and no toolbar once nothing is left. -->
      <div
        v-if="selected && toolbarHasActions"
        class="mech-toolbar"
        :style="{ left: `${toolbarLeft}px`, top: `${toolbarTop}px` }"
      >
        <template v-if="!selectedIsPage">
          <button
            type="button"
            class="mech-icon-button mech-toolbar__grip"
            title="Drag to move"
            @pointerdown="drag.begin({ kind: 'move', id: selected.id, label: selectedName ?? '' }, $event)"
          >
            <VIcon name="grip" />
          </button>
          <button type="button" class="mech-icon-button" title="Move up" @click="store.move(selected.id, -1)"><VIcon name="arrow-up" /></button>
          <button type="button" class="mech-icon-button" title="Move down" @click="store.move(selected.id, 1)"><VIcon name="arrow-down" /></button>
          <button type="button" class="mech-icon-button" title="Duplicate" @click="store.duplicate(selected.id)"><VIcon name="copy" /></button>
        </template>
        <!-- A composed block is edited in the composer (the only entry point for
             palette-hidden one-off page designs); anything else can become one. -->
        <template v-if="canCompose">
          <button v-if="selectedComposed" type="button" class="mech-icon-button" title="Edit in the composer" @click="editInComposer"><VIcon name="pencil" /></button>
          <button v-else-if="!selectedIsPage" type="button" class="mech-icon-button" title="Save as a reusable block" @click="saveAsBlock"><VIcon name="frame" /></button>
        </template>
        <button v-if="!selectedIsPage" type="button" class="mech-icon-button is-danger" title="Delete" @click="store.remove(selected.id)"><VIcon name="trash" /></button>
      </div>

      <div
        v-if="drag.domBox"
        class="mech-drop mech-drop--box"
        :class="{ 'mech-drop--outline': drag.domBox.outline }"
        :style="{
          transform: `translate(${drag.domBox.left}px, ${drag.domBox.top}px)`,
          width: `${drag.domBox.width}px`,
          height: `${drag.domBox.height}px`,
        }"
      >
        <span v-if="drag.domBox.label" class="mech-drop__label">{{ drag.domBox.label }}</span>
      </div>
      <div
        v-if="drag.domLine"
        class="mech-drop"
        :style="{
          transform: `translate(${drag.domLine.left}px, ${drag.domLine.top}px)`,
          width: `${drag.domLine.width}px`,
        }"
      />
      <div
        v-if="drag.payload"
        class="mech-ghost"
        :style="{ transform: `translate(${drag.x + 12}px, ${drag.y + 12}px)` }"
      >
        {{ drag.payload.label }}
      </div>
    </template>

    <Transition name="mech-slide-left">
      <aside v-if="!collapsed" class="mech-editor__panel mech-editor__panel--left">
        <PageBar />
        <LocaleSwitcher />

        <div class="mech-editor__toolbar">
          <button
            v-if="hasPageDialog"
            type="button"
            class="mech-editor__data"
            title="Edit this page's data and setup (layout, page template)"
            @click="openData"
          >
            <VIcon name="sliders" />
            <span>Page data</span>
          </button>
          <button
            v-if="comments.available"
            type="button"
            class="mech-icon-button mech-editor__comments"
            :class="{ 'is-active': comments.mode }"
            title="Comments (C)"
            :aria-pressed="comments.mode"
            @click="comments.toggleMode()"
          >
            <VIcon name="comment" />
            <span v-if="comments.openCount" class="mech-editor__badge">{{ comments.openCount }}</span>
          </button>
          <span class="mech-editor__toolbar-gap" />
          <button
            v-if="save && save.status === 'error'"
            type="button"
            class="mech-editor__save is-error"
            title="Saving to the dev server failed — click to retry"
            @click="save.retry()"
          >
            Save failed · Retry
          </button>
          <template v-else-if="save && save.status === 'conflict'">
            <span class="mech-editor__save is-error" title="This page was edited outside the editor while you had unsaved changes">
              Changed on disk
            </span>
            <button
              type="button"
              class="mech-editor__save is-action"
              title="Drop your unsaved edits and load the page from disk"
              @click="save.reloadFromDisk?.()"
            >
              Reload
            </button>
            <button
              type="button"
              class="mech-editor__save is-action"
              title="Overwrite the on-disk page with your edits"
              @click="save.keepMine?.()"
            >
              Keep mine
            </button>
          </template>
          <span v-else-if="save && save.status !== 'saved'" class="mech-editor__save">Saving…</span>
          <button type="button" class="mech-icon-button" :disabled="!canUndo" title="Undo (Ctrl+Z)" @click="history.undo()"><VIcon name="undo" /></button>
          <button type="button" class="mech-icon-button" :disabled="!canRedo" title="Redo (Ctrl+Shift+Z)" @click="history.redo()"><VIcon name="redo" /></button>
        </div>

        <!-- A slotless template is the whole page: no tree, just what it is. -->
        <PageTemplateNote
          v-if="pinnedTemplate"
          :can-change="hasPageDialog"
          :can-compose="canCompose"
          @change="openPageSetup"
          @compose="editInComposer"
        />
        <HierarchyTree v-else-if="store.content.length" />
        <p v-else class="mech-tree__empty">No blocks yet — add one from the right.</p>
      </aside>
    </Transition>

    <!-- Nothing can be added to a slotless template page, so it has no palette
         (the settings panel would only cover it); comment mode still needs this
         panel for its threads. -->
    <Transition name="mech-slide-right">
      <aside v-if="!collapsed && (commenting || !pinnedTemplate)" class="mech-editor__panel mech-editor__panel--right">
        <!-- Comment mode swaps the palette for the page's threads. -->
        <CommentsPanel v-if="commenting" />
        <template v-else>
          <div class="mech-editor__heading"><span>Blocks</span></div>
          <BlockPalette />
        </template>
      </aside>
    </Transition>

    <Transition name="mech-slide-right">
      <aside
        v-if="!collapsed && settingsOpen"
        class="mech-editor__panel mech-editor__panel--settings"
      >
        <div class="mech-editor__settings-head">
          <span class="mech-editor__settings-title">{{ selectedName }}</span>
          <!-- A slotless template's props are the page's: nothing to close to. -->
          <button
            v-if="!pinnedTemplate"
            type="button"
            class="mech-icon-button"
            title="Close"
            @click="store.select(null)"
          >
            <VIcon name="close" />
          </button>
        </div>
        <BlockSettings />
      </aside>
    </Transition>

    <VDialogHost />
    <VContextMenu />
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, provide, ref, watch, onScopeDispose, type ShallowRef } from 'vue'
import type { DataEntry, State } from 'mechanica-shared'
import { createEditorStore, editorStoreKey } from './lib/store'
import { cloneBlock } from './lib/content-tree'
import { createDragController, dragKey } from './lib/drag-controller'
import { createHistory } from './lib/history'
import { resolveShortcut } from './lib/shortcuts'
import { useEditorBridge } from './lib/bridge'
import { editorBackend } from './lib/backend'
import { useBlockFrames } from './lib/use-block-frames'
import { commentOnClick, commentsKey, createCommentsStore } from './lib/comments'
import type { BlockComponent } from './lib/block-meta'
import { dataEntryAvailableIn } from './lib/data-meta'
import type { EditorSnapshot, SaveController } from './lib/types'
import { navigationKey, fallbackNavigation, type PageNavigation } from './lib/navigation'
import { createDialogStore, dialogKey } from './ui/dialog'
import { createContextMenu, contextMenuKey } from './lib/context-menu'
import VDialogHost from './ui/VDialogHost.vue'
import VContextMenu from './components/VContextMenu.vue'
import DataDialog from './dialogs/DataDialog.vue'
import QuickSwitcher from './dialogs/QuickSwitcher.vue'
import HierarchyTree from './components/HierarchyTree.vue'
import BlockPalette from './components/BlockPalette.vue'
import BlockSettings from './components/BlockSettings.vue'
import BlockFrame from './components/BlockFrame.vue'
import CommentPins from './components/CommentPins.vue'
import CommentsPanel from './components/CommentsPanel.vue'
import PageBar from './components/PageBar.vue'
import LocaleSwitcher from './components/LocaleSwitcher.vue'
import PanelToggle from './components/PanelToggle.vue'
import PageTemplateNote from './components/PageTemplateNote.vue'
import VIcon from './components/VIcon.vue'

const props = defineProps<{
  state: State
  components: BlockComponent[]
  dataEntries?: DataEntry[]
  /** Persist a picked file and return its public src (plus dimensions + LQIP
   *  previewSrc when the backend can produce them); enables image uploads. */
  uploadFile?: (file: File) => Promise<{ src: string; previewSrc?: string; width?: number; height?: number }>
  /** Persist a cropped derivative under a caller-chosen name; enables the crop dialog. */
  uploadDerived?: (blob: Blob, name: string) => Promise<{ src: string }>
  /** List images already uploaded to the project, for the reuse-an-image picker. */
  listImages?: () => Promise<{ id: string; name: string; src: string }[]>
  onChange?: (snapshot: EditorSnapshot) => void
  /** Live save status + actions (retry / conflict resolution), surfaced in the toolbar. */
  save?: SaveController
  /** Fresh state pushed when the page changes on disk (external edit, editor clean). */
  externalState?: ShallowRef<State | null>
  /** In-place page switching (current path + switchPage), provided to dialogs. */
  navigation?: PageNavigation
}>()

// The host decides whether the composer exists; without it its entry points go.
const backend = editorBackend()
const canCompose = backend.capabilities.composer

const store = createEditorStore(props.state, props.components, props.dataEntries)
provide(editorStoreKey, store)

// Image fields look these up: the uploader powers new uploads, the library lets
// the picker reuse files already in the project, and the derived uploader stores
// cropped derivatives. Null disables each feature.
provide('mechFileUploader', props.uploadFile ?? null)
provide('mechDerivedUploader', props.uploadDerived ?? null)
provide('mechImageLibrary', props.listImages ?? null)

const bridge = useEditorBridge()
const drag = createDragController(store)
provide(dragKey, drag)

const dialog = createDialogStore()
provide(dialogKey, dialog)
const openData = () => dialog.open(DataDialog)
// "Change template" lands on the section that holds the template select.
const openPageSetup = () => dialog.open(DataDialog, { setup: true })
// The dialog also hosts the page-setup section (layout, page template), so it
// opens even on sites without any defineData entries.
const hasPageDialog = computed(
  () =>
    store.dataEntries.some((entry) => dataEntryAvailableIn(entry, store.folder)) ||
    (bridge?.layoutNames.length ?? 0) > 1 ||
    store.blocks.some((block) => block.page && !block.hidden),
)

const navigation = props.navigation ?? fallbackNavigation()
provide(navigationKey, navigation)

const contextMenu = createContextMenu()
provide(contextMenuKey, contextMenu)

const history = createHistory(store)
const { canUndo, canRedo } = history

// Review comments: threads pinned to this page's blocks, kept by the host. The
// store follows the page (its logical path — never a locale-prefixed URL — and
// the locale it is viewed in); a host without comments leaves it unavailable
// and every trace of the feature hidden. Comments made elsewhere arrive with
// the host's change events, or — a host without them — with the store's own
// periodic re-read while the tab is visible.
const comments = createCommentsStore(backend, { defaultLocale: store.defaultLocale })
provide(commentsKey, comments)
const pagePath = ref(props.state.page?.path ?? navigation.path.value)
watch([pagePath, () => store.locale], ([path, locale]) => void comments.load(path, locale), { immediate: true })
const commenting = computed(() => comments.available && comments.mode)
// Commenting suspends block selection: whatever selects a block (the tree, an
// insert) is undone at once, so the settings panel never opens over the threads.
watch(
  () => commenting.value && store.selectedId,
  (selected) => {
    if (selected) store.select(null)
  },
  { flush: 'sync' },
)

const onKeyDown = (event: KeyboardEvent) => {
  const target = event.target as HTMLElement | null
  const typing =
    !!target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)

  // Space hides/reveals the panels — but only when it isn't being typed into a
  // field, "used" by a focused control (button, link, …), or while a dialog is up.
  if ((event.key === ' ' || event.code === 'Space') && !typing && dialog.stack.length === 0) {
    const active = document.activeElement as HTMLElement | null
    const usesSpace =
      !!active &&
      active !== document.body &&
      !!active.closest('button, a, select, input, textarea, [contenteditable], [role="button"], [tabindex]')
    if (!usesSpace) {
      event.preventDefault()
      collapsed.value = !collapsed.value
      return
    }
  }

  const action = resolveShortcut({
    key: event.key,
    code: event.code,
    metaKey: event.metaKey,
    ctrlKey: event.ctrlKey,
    shiftKey: event.shiftKey,
    altKey: event.altKey,
    typing,
    hasSelection: !!store.selectedId,
  })
  if (!action) return
  if (action !== 'deselect') event.preventDefault()

  if (action === 'comment') {
    // Not under a dialog. With the panels collapsed this key is the only way
    // in and out of the mode.
    if (dialog.stack.length === 0) comments.toggleMode()
  } else if (action === 'undo') history.undo()
  else if (action === 'redo') history.redo()
  else if (action === 'quickSwitch') {
    // Toggle: Cmd/Ctrl+K closes the switcher it opened; other dialogs keep focus.
    const top = dialog.stack[dialog.stack.length - 1]
    if (top?.component === QuickSwitcher) dialog.back()
    else if (dialog.stack.length === 0) dialog.open(QuickSwitcher)
  } else if (action === 'deselect') {
    // Esc steps out of commenting first: the draft or open thread, then the mode.
    if (!(commenting.value && comments.escape())) store.select(null)
  }
  // With a template page's root selected, a paste goes inside it (its first
  // slot): the store refuses one beside it.
  else if (action === 'paste') store.paste(selectedIsPage.value ? null : store.selectedId)
  else if (store.selectedId) {
    if (action === 'delete') store.remove(store.selectedId)
    else if (action === 'duplicate') store.duplicate(store.selectedId)
    else if (action === 'copy') store.copy(store.selectedId)
    else if (action === 'cut') store.cut(store.selectedId)
  }
}
document.addEventListener('keydown', onKeyDown)
onScopeDispose(() => {
  document.removeEventListener('keydown', onKeyDown)
  history.dispose()
  comments.dispose()
})

// Turn the selected block (and its children) into a reusable composed block —
// the "create component from selection" moment. It's saved to `.mech/blocks`
// and appears in the palette after the reload. Composed blocks can't be nested
// in v1, so a composed selection is refused.
async function saveAsBlock(): Promise<void> {
  const sel = store.selected
  if (!sel) return
  const meta = store.blocksById.get(sel.blockId)
  if (meta?.composed) {
    window.alert('This is already a composed block — nest-in-composed is not supported yet.')
    return
  }
  const name = window.prompt('Save this as a reusable block. Name:', meta?.name ?? 'My block')
  if (!name?.trim()) return
  const id = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'block'
  const def = { id, name: name.trim(), template: [cloneBlock(sel)] }
  try {
    await backend.composed.create(def)
    window.location.reload() // refresh the palette + runtime with the new block
  } catch (error) {
    window.alert(`Could not save block: ${(error as Error).message}`)
  }
}

const collapsed = ref(false)
// Links clicked on the live page follow through the in-place page switch, so
// the editor (save path, page version, undo history) moves with the page.
const { hovered, selected } = useBlockFrames(store, {
  followLink: (path) => void navigation.switchPage(path),
  // Collapse the panels to hand the live page back: with the editor out of the
  // way, buttons/links/controls work natively (no block selection intercept) —
  // unless comments are being left on it.
  enabled: () => !collapsed.value || commenting.value,
  // Comment mode: a click on a block pins a comment there instead.
  onBlockClick: (id, event) => commentOnClick(comments, store.content, id, event),
})

const selectedName = computed(() =>
  store.selected ? store.blocksById.get(store.selected.blockId)?.name : '',
)
const selectedComposed = computed(
  () => !!store.selected && store.blocksById.get(store.selected.blockId)?.composed === true,
)

// Template pages. A slotless template is the whole page ("pinned"): the store
// never selects it but keeps it as the settings target, so the settings panel
// stays open with its props, the tree gives way to a note and the palette goes.
// With slots the root stays selectable, but is locked in place.
const pinnedTemplate = computed(() => (store.pagePinned ? store.pageBlock : null))
const selectedIsPage = computed(() => store.selectedId != null && store.selectedId === store.pageBlock?.id)
const toolbarHasActions = computed(() => !selectedIsPage.value || (canCompose && selectedComposed.value))
// Comment mode keeps the right side for the threads, even on a pinned template
// page (elsewhere entering the mode already clears the selection).
const settingsOpen = computed(() => !!store.selected && !commenting.value)
// Leaving for the composer flushes pending edits via the beforeunload beacon.
function editInComposer(): void {
  if (!store.selected) return
  window.location.assign(backend.urls.composer(store.selected.blockId))
}
// Toolbar sits above the block, or just inside it when near the viewport top.
const toolbarTop = computed(() => {
  if (!selected.value) return 0
  return selected.value.top > 36 ? selected.value.top - 32 : selected.value.top + 4
})
// Anchor the toolbar at the block's right edge, but keep it clear of the panel
// that overlays the page on the right — the settings panel (--mech-settings-width,
// 380px) is open whenever a block is selected. clientWidth, not innerWidth: the
// fixed panel sits left of the scrollbar, which innerWidth includes — that was
// pushing the toolbar under the panel. The 12px keeps a visible gap besides.
const TOOLBAR_PANEL_GAP = 380 + 12
const toolbarLeft = computed(() => {
  if (!selected.value) return 0
  const limit = document.documentElement.clientWidth - TOOLBAR_PANEL_GAP
  return Math.min(selected.value.left + selected.value.width, limit)
})

// On any edit: push the effective data as a live preview to the runtime, and
// report the snapshot (split into scope buckets) for the dev server to persist.
// Suppressed while applying an external (on-disk) change — that state came
// *from* the server, echoing it back as a save would be noise.
// A layout change also pushes the page meta (the runtime's <Layout/> reads
// `page.layout`), but only then — replacing the meta on every keystroke would
// ripple through everything watching it.
let applyingExternal = false
let currentPageMeta = props.state.page ? clone(props.state.page) : undefined
let lastPushedLayout = store.layout
watch(
  () => [store.content, store.siteData, store.folderData, store.pageData, store.layout],
  () => {
    if (applyingExternal) return
    const snapshot: EditorSnapshot = store.snapshot() as EditorSnapshot
    let page: typeof currentPageMeta
    if (store.layout !== lastPushedLayout) {
      lastPushedLayout = store.layout
      page = { ...currentPageMeta }
      if (store.layout) page.layout = store.layout
      else delete page.layout
      currentPageMeta = page
    }
    bridge?.pushStateUpdate({ content: snapshot.content as never, data: clone(store.effective), page })
    props.onChange?.(snapshot)
  },
  { deep: true },
)

// The page changed on disk while the editor was clean (live sync with e.g.
// Claude editing the .page.md), or the user switched pages in place: apply the
// fresh state, push it to the runtime, and keep it undoable through history.
let currentPagePath = props.state.page?.path ?? null
watch(
  () => props.externalState?.value,
  (next) => {
    if (!next) return
    applyingExternal = true
    store.replace({
      content: clone(next.content ?? []),
      siteData: clone(next.siteData ?? {}),
      folderData: clone(next.folderData ?? {}),
      pageData: clone(next.pageData ?? {}),
      layout: next.page?.layout ?? null,
    })
    store.folder = next.folder ?? null
    store.canFolder = next.folder != null
    store.locale = next.page?.locale ?? null
    store.baseContent = next.baseContent ? clone(next.baseContent) : null
    currentPageMeta = next.page ? clone(next.page) : undefined
    lastPushedLayout = store.layout
    bridge?.pushStateUpdate({
      content: clone(store.content) as never,
      data: clone(store.effective),
      page: next.page ? clone(next.page) : undefined,
    })
    // A page *switch* starts fresh undo history; a same-page external update
    // stays undoable (so a bad on-disk edit can be rolled back locally).
    const nextPath = next.page?.path ?? currentPagePath
    if (nextPath !== currentPagePath) {
      currentPagePath = nextPath
      history.reset()
    }
    if (nextPath) pagePath.value = nextPath
    void nextTick(() => {
      applyingExternal = false
    })
  },
)

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value))
}
</script>
