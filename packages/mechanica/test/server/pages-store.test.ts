import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import { dirname, join } from 'node:path'
import { serializePage } from 'mechanica-shared/page-format'
import type { VirtualPage, LocalesConfig } from 'mechanica-shared'
import {
  getPagePath,
  readPage,
  createPage,
  duplicatePage,
  deletePage,
  savePage,
  renamePage,
  movePage,
  listFolders,
  listPages,
  setPageDraft,
  pageVersion,
  pageUrlOf,
  pageFolderOf,
  pagePathConflicts,
  translationsOf,
  setPageBlocks,
  fillImageMeta,
  harvestPageImages,
  imageNamesOf,
  PageExistsError,
} from '@/server/pages-store'

let mechDir: string

beforeEach(() => {
  mechDir = fs.mkdtempSync(join(os.tmpdir(), 'mech-'))
  fs.mkdirSync(join(mechDir, 'pages'), { recursive: true })
})
afterEach(() => fs.rmSync(mechDir, { recursive: true, force: true }))

function writePage(relative: string, data: Record<string, unknown>) {
  const file = join(mechDir, 'pages', relative)
  fs.mkdirSync(dirname(file), { recursive: true })
  fs.writeFileSync(file, serializePage({ content: [], data: {}, ...data }))
}

describe('a page file that does not parse', () => {
  it('is named in the error, by its path under .mech, with the line', () => {
    writePage('index.page.md', { name: 'Home' })
    fs.mkdirSync(join(mechDir, 'pages', 'blog'), { recursive: true })
    fs.writeFileSync(join(mechDir, 'pages', 'blog', 'post.page.md'), ['---', 'name: Post', '---', '', '::: hero #h', ':::', ':::', ''].join('\n'))
    expect(() => listPages(mechDir)).toThrow(/\(pages\/blog\/post\.page\.md, line 7\)/)
    expect(() => readPage(mechDir, '/blog/post')).toThrow(/pages\/blog\/post\.page\.md/)
  })
})

describe('image metadata manifest', () => {
  afterEach(() => setPageBlocks(mechDir, undefined))

  const picBlock = {
    id: 'pic',
    name: 'Pic',
    props: {
      type: 'object',
      properties: {
        image: { type: 'object', format: 'image', properties: { src: { type: 'string' } } },
      },
      required: ['image'],
    },
  }

  it('savePage keeps LQIP previews out of the page file, and harvestPageImages hands them over', () => {
    setPageBlocks(mechDir, [picBlock as never])
    savePage(mechDir, '/gallery', {
      content: [
        {
          id: 'g',
          blockId: 'pic',
          data: {
            image: {
              src: '/@mechanica/assets/photo.png',
              previewSrc: 'data:image/webp;base64,blob',
              width: 800,
              height: 600,
              alt: 'A photo',
            },
          },
        },
      ],
    })

    // The page file keeps the meaningful fields but not the preview blob…
    const raw = fs.readFileSync(getPagePath(mechDir, '/gallery'), 'utf-8')
    expect(raw).not.toContain('data:image/webp')
    expect(raw).toContain('width: 800')
    expect(raw).toContain('alt: A photo')

    // …which the caller takes out of the content for the asset store, keyed by asset filename.
    const content = [
      {
        id: 'g',
        blockId: 'pic',
        data: { image: { src: '/media/photo.png', previewSrc: 'data:image/webp;base64,blob', width: 800, height: 600 } },
      },
    ]
    expect(harvestPageImages(mechDir, content as never)).toEqual({
      'photo.png': { width: 800, height: 600, previewSrc: 'data:image/webp;base64,blob' },
    })
    expect(content[0]!.data.image.previewSrc).toBeUndefined()
    expect(imageNamesOf(mechDir, content as never)).toEqual(['photo.png'])
  })

  it('fillImageMeta injects image info into content read for state', () => {
    setPageBlocks(mechDir, [picBlock as never])
    const content = [{ id: 'g', blockId: 'pic', data: { image: { src: '/@mechanica/assets/photo.png' } } }]
    fillImageMeta(mechDir, content as never, {
      'photo.png': { width: 640, height: 480, previewSrc: 'data:image/webp;base64,x' },
    })
    expect((content[0]!.data as Record<string, unknown>).image).toEqual({
      src: '/@mechanica/assets/photo.png',
      previewSrc: 'data:image/webp;base64,x',
      width: 640,
      height: 480,
    })
  })
})

describe('schema migrations on read', () => {
  afterEach(() => setPageBlocks(mechDir, undefined))

  it('upgrades old block data when block metadata is configured', () => {
    writePage('home.page.md', {
      content: [{ id: 'h', blockId: 'hero', data: { title: 'Hi' } }],
    })
    setPageBlocks(mechDir, [
      {
        id: 'hero',
        name: 'Hero',
        version: 2,
        migrate(data, from) {
          if (from < 2) {
            data.heading = data.title
            delete data.title
          }
        },
      },
    ])

    const page = readPage(mechDir, '/home')
    expect(page.content[0]!.data).toEqual({ heading: 'Hi' })
    expect(page.content[0]!.v).toBe(2)

    // The read itself does not rewrite the file — the next save persists it.
    const raw = fs.readFileSync(join(mechDir, 'pages', 'home.page.md'), 'utf-8')
    expect(raw).toContain('title: Hi')
  })
})

describe('pageVersion', () => {
  it('is null for a missing page and changes with the content', () => {
    expect(pageVersion(mechDir, '/about')).toBeNull()
    writePage('about.page.md', { name: 'About' })
    const v1 = pageVersion(mechDir, '/about')
    expect(typeof v1).toBe('string')
    expect(pageVersion(mechDir, '/about')).toBe(v1)

    savePage(mechDir, '/about', { data: { seo: { title: 'About' } } })
    expect(pageVersion(mechDir, '/about')).not.toBe(v1)
  })

  it('is returned by savePage', () => {
    const version = savePage(mechDir, '/about', { content: [] })
    expect(version).toBe(pageVersion(mechDir, '/about'))
  })
})

describe('pageUrlOf', () => {
  it('inverts getPagePath', () => {
    expect(pageUrlOf(mechDir, join(mechDir, 'pages', 'index.page.md'))).toBe('/')
    expect(pageUrlOf(mechDir, join(mechDir, 'pages', 'about.page.md'))).toBe('/about')
    expect(pageUrlOf(mechDir, join(mechDir, 'pages', 'blog', 'index.page.md'))).toBe('/blog')
    expect(pageUrlOf(mechDir, join(mechDir, 'pages', 'blog', 'post.page.md'))).toBe('/blog/post')
  })

  it('returns null for files outside pages or with other extensions', () => {
    expect(pageUrlOf(mechDir, join(mechDir, 'data.json'))).toBeNull()
    expect(pageUrlOf(mechDir, join(mechDir, 'pages', 'notes.md'))).toBeNull()
    expect(pageUrlOf(mechDir, join(mechDir, '..', 'other', 'x.page.md'))).toBeNull()
  })
})

describe('getPagePath', () => {
  it('maps the root path to index.page.md', () => {
    expect(getPagePath(mechDir, '/')).toBe(join(mechDir, 'pages', 'index.page.md'))
  })
  it('maps a plain path to <name>.page.md', () => {
    expect(getPagePath(mechDir, '/about')).toBe(join(mechDir, 'pages', 'about.page.md'))
  })
  it('maps a directory path to its index.page.md', () => {
    writePage('docs/index.page.md', { content: [], data: {} })
    expect(getPagePath(mechDir, '/docs')).toBe(join(mechDir, 'pages', 'docs', 'index.page.md'))
  })
  it('maps a new page under an existing directory to its index.page.md', () => {
    writePage('docs/intro.page.md', {})
    expect(getPagePath(mechDir, '/docs')).toBe(join(mechDir, 'pages', 'docs', 'index.page.md'))
  })
})

describe('a <name>.page.md next to a <name>/ folder', () => {
  beforeEach(() => {
    writePage('foo.page.md', { name: 'Foo' })
    writePage('foo@ru.page.md', { name: 'Фу' })
    writePage('foo/bar.page.md', { name: 'Bar' })
  })

  it('is the page at that path, in every locale', () => {
    expect(getPagePath(mechDir, '/foo')).toBe(join(mechDir, 'pages', 'foo.page.md'))
    expect(getPagePath(mechDir, '/foo', 'ru')).toBe(join(mechDir, 'pages', 'foo@ru.page.md'))
    expect(readPage(mechDir, '/foo').name).toBe('Foo')
    expect(readPage(mechDir, '/foo', 'ru').name).toBe('Фу')
    expect(pageVersion(mechDir, '/foo')).not.toBeNull()
    expect(pageFolderOf(mechDir, '/foo')).toBeNull()
    expect(translationsOf(mechDir, '/foo', { default: 'en', all: ['en', 'ru'] } as LocalesConfig)).toEqual(['en', 'ru'])
  })

  it('is written in place, never shadowed by a new index file', () => {
    savePage(mechDir, '/foo', { data: { a: 1 } })
    renamePage(mechDir, '/foo', 'Renamed')
    expect(fs.existsSync(join(mechDir, 'pages', 'foo', 'index.page.md'))).toBe(false)
    expect(readPage(mechDir, '/foo')).toMatchObject({ name: 'Renamed', data: { a: 1 } })
    expect(readPage(mechDir, '/foo', 'ru').name).toBe('Renamed')
  })

  it('loses to foo/index.page.md when both exist, and that is reported', () => {
    expect(pagePathConflicts(mechDir)).toEqual([])
    writePage('foo/index.page.md', { name: 'Index' })
    expect(readPage(mechDir, '/foo').name).toBe('Index')
    expect(pagePathConflicts(mechDir)).toEqual([
      { path: '/foo', used: 'pages/foo/index.page.md', shadowed: 'pages/foo.page.md' },
    ])
  })
})

describe('createPage', () => {
  it('creates a page and rejects duplicates', () => {
    const page = createPage(mechDir, { path: '/about', name: 'About' })
    expect(page.name).toBe('About')
    expect(readPage(mechDir, '/about').name).toBe('About')
    expect(() => createPage(mechDir, { path: '/about', name: 'About' })).toThrow(PageExistsError)
  })
})

describe('duplicatePage', () => {
  it('copies content and data to a new path', () => {
    createPage(mechDir, { path: '/a', name: 'A' })
    savePage(mechDir, '/a', { content: [{ id: '1', blockId: 'x', data: {} }], data: { k: 1 } })
    const copy = duplicatePage(mechDir, '/a', { path: '/b', name: 'B' })
    expect(copy.name).toBe('B')
    const page = readPage(mechDir, '/b')
    expect(page.content).toHaveLength(1)
    expect(page.data).toEqual({ k: 1 })
  })

  it('rejects duplicating onto an existing path', () => {
    createPage(mechDir, { path: '/a', name: 'A' })
    createPage(mechDir, { path: '/b', name: 'B' })
    expect(() => duplicatePage(mechDir, '/a', { path: '/b', name: 'B2' })).toThrow(PageExistsError)
  })
})

describe('setPageDraft', () => {
  it('toggles the draft flag, persisting it and clearing it', () => {
    createPage(mechDir, { path: '/wip', name: 'WIP' })
    expect(listPages(mechDir)[0]!.draft).toBe(false)

    setPageDraft(mechDir, '/wip', true)
    expect(readPage(mechDir, '/wip').draft).toBe(true)
    expect(listPages(mechDir)[0]!.draft).toBe(true)

    setPageDraft(mechDir, '/wip', false)
    expect(readPage(mechDir, '/wip').draft).toBeUndefined()
    expect(listPages(mechDir)[0]!.draft).toBe(false)
  })

  it('preserves the draft flag across content saves and renames', () => {
    createPage(mechDir, { path: '/wip', name: 'WIP' })
    setPageDraft(mechDir, '/wip', true)
    savePage(mechDir, '/wip', { content: [{ id: '1', blockId: 'x', data: {} }], data: {} })
    renamePage(mechDir, '/wip', 'Still WIP')
    expect(readPage(mechDir, '/wip').draft).toBe(true)
  })

  it('carries the draft flag into a duplicate', () => {
    createPage(mechDir, { path: '/wip', name: 'WIP' })
    setPageDraft(mechDir, '/wip', true)
    duplicatePage(mechDir, '/wip', { path: '/wip-copy', name: 'WIP copy' })
    expect(readPage(mechDir, '/wip-copy').draft).toBe(true)
  })
})

describe('deletePage', () => {
  it('removes a page and reports whether it existed', () => {
    createPage(mechDir, { path: '/gone', name: 'Gone' })
    expect(deletePage(mechDir, '/gone')).toBe(true)
    expect(fs.existsSync(getPagePath(mechDir, '/gone'))).toBe(false)
    expect(deletePage(mechDir, '/gone')).toBe(false)
  })

  it('cleans up a folder directory once its last page is gone', () => {
    createPage(mechDir, { path: '/post', name: 'Post', folderId: 'blog' })
    deletePage(mechDir, '/blog/post')
    expect(fs.existsSync(join(mechDir, 'pages', 'blog'))).toBe(false)
  })
})

describe('movePage', () => {
  it('moves a page to a new path, preserving content and data', () => {
    createPage(mechDir, { path: '/old', name: 'Old' })
    savePage(mechDir, '/old', { content: [{ id: '1', blockId: 'x', data: {} }], data: { k: 1 } })
    const moved = movePage(mechDir, '/old', '/new')
    expect(moved.path).toBe('/new')
    expect(fs.existsSync(getPagePath(mechDir, '/old'))).toBe(false)
    const page = readPage(mechDir, '/new')
    expect(page.content).toHaveLength(1)
    expect(page.data).toEqual({ k: 1 })
    expect(page.path).toBe('/new')
  })

  it('rejects moving onto an existing page', () => {
    createPage(mechDir, { path: '/a', name: 'A' })
    createPage(mechDir, { path: '/b', name: 'B' })
    expect(() => movePage(mechDir, '/a', '/b')).toThrow(PageExistsError)
  })

  it('cleans up an emptied folder when moving a page out of it', () => {
    createPage(mechDir, { path: '/post', name: 'Post', folderId: 'blog' })
    movePage(mechDir, '/blog/post', '/post')
    expect(fs.existsSync(join(mechDir, 'pages', 'blog'))).toBe(false)
    expect(readPage(mechDir, '/post').name).toBe('Post')
  })
})

describe('savePage / renamePage', () => {
  it('merges content and data', () => {
    createPage(mechDir, { path: '/p', name: 'P' })
    savePage(mechDir, '/p', { content: [{ id: '1', blockId: 'x', data: {} }], data: { a: 1 } })
    const page = readPage(mechDir, '/p')
    expect(page.content).toHaveLength(1)
    expect(page.data).toEqual({ a: 1 })
    expect(page.name).toBe('P') // preserved
  })
  it('renames a page without touching its content', () => {
    createPage(mechDir, { path: '/p', name: 'P' })
    savePage(mechDir, '/p', { content: [{ id: '1', blockId: 'x', data: {} }], data: {} })
    renamePage(mechDir, '/p', 'Renamed')
    const page = readPage(mechDir, '/p')
    expect(page.name).toBe('Renamed')
    expect(page.content).toHaveLength(1) // preserved
  })
})

describe('listFolders', () => {
  it('lists top-level directories', () => {
    writePage('docs/index.page.md', { content: [], data: {} })
    writePage('blog/index.page.md', { content: [], data: {} })
    expect(listFolders(mechDir).map((f) => f.id).sort()).toEqual(['blog', 'docs'])
  })
})

describe('listPages', () => {
  it('orders root pages by order then orderAfter', () => {
    writePage('index.page.md', { content: [], data: {}, name: 'Home', order: 0 })
    writePage('b.page.md', { content: [], data: {}, order: 1 })
    writePage('a.page.md', { content: [], data: {}, order: 1, orderAfter: '/b' })
    expect(listPages(mechDir).map((p) => p.path)).toEqual(['/', '/b', '/a'])
  })

  it('reports an explicit layout, absent on default-layout pages', () => {
    writePage('index.page.md', { content: [], data: {}, name: 'Home' })
    writePage('404.page.md', { content: [], data: {}, name: 'Not found', layout: 'bare' })
    const byPath = new Map(listPages(mechDir).map((p) => [p.path, p]))
    expect(byPath.get('/404')?.layout).toBe('bare')
    expect(byPath.get('/')?.layout).toBeUndefined()
  })

  it('groups folder pages after root pages', () => {
    writePage('index.page.md', { content: [], data: {} })
    writePage('docs/index.page.md', { content: [], data: {} })
    writePage('docs/guide.page.md', { content: [], data: {} })
    const items = listPages(mechDir)
    expect(items[0]!.path).toBe('/')
    expect(items.slice(1).every((i) => i.folderPath === 'docs')).toBe(true)
  })

  it('embeds requested data entries', () => {
    writePage('index.page.md', { content: [], data: { header: { title: 'Hi' } } })
    const [page] = listPages(mechDir, { data: [{ id: 'header' }] })
    expect(page!.header).toEqual({ title: 'Hi' })
  })
})

describe('listPages with generated pages', () => {
  const config: LocalesConfig = { default: 'ru', all: ['ru', 'en'] }
  const gen: VirtualPage[] = [
    { path: '/docs/api', locale: 'ru', locales: ['ru', 'en'], content: [], data: { head: { title: 'Обзор' } }, meta: { title: 'API' } },
    { path: '/docs/api', locale: 'en', locales: ['ru', 'en'], content: [], data: { head: { title: 'Overview' } }, meta: { title: 'API' } },
    { path: '/docs/api/mathf', locale: 'ru', locales: ['ru', 'en'], content: [], data: {}, meta: { title: 'Mathf' } },
    { path: '/docs/api/mathf', locale: 'en', locales: ['ru', 'en'], content: [], data: {}, meta: { title: 'Mathf' } },
  ]

  it('adds one read-only row per logical generated page, merged with file pages', () => {
    writePage('index.page.md', { name: 'Home' })
    const byPath = Object.fromEntries(listPages(mechDir, { locales: config, generated: gen }).map((i) => [i.path, i]))
    expect(byPath['/']!.generated).toBeUndefined() // file page, not generated
    expect(byPath['/docs/api']).toMatchObject({ generated: true, name: 'API', folderPath: 'docs', locales: ['ru', 'en'] })
    expect(byPath['/docs/api/mathf']).toMatchObject({ generated: true, folderPath: 'docs/api' })
  })

  it('embeds the default-locale data of a generated page', () => {
    const page = listPages(mechDir, { locales: config, generated: gen, data: [{ id: 'head' }] }).find(
      (i) => i.path === '/docs/api',
    )
    expect(page!.head).toEqual({ title: 'Обзор' }) // ru = default
  })

  it('locale-scoped listing embeds that locale and skips pages absent in it', () => {
    const ruOnly: VirtualPage[] = [
      { path: '/docs/api/ruonly', locale: 'ru', locales: ['ru'], content: [], data: {}, meta: { title: 'RuOnly' } },
    ]
    const items = listPages(mechDir, { locales: config, generated: [...gen, ...ruOnly], locale: 'en', data: [{ id: 'head' }] })
    expect(items.find((i) => i.path === '/docs/api')!.head).toEqual({ title: 'Overview' }) // en data
    expect(items.some((i) => i.path === '/docs/api/ruonly')).toBe(false) // not translated to en
  })
})
