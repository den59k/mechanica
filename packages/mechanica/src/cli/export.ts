import { readFile, writeFile, mkdir, rm, cp, readdir, copyFile, stat, access } from 'node:fs/promises'
import { dirname, join, parse, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { buildLayout } from './build-layout'
import {
  applySeoTags,
  auditPageHtml,
  buildRobotsTxt,
  buildSitemap,
  findUnknownBlocks,
  generateProject,
  isPaginatedQuery,
  localePath,
  mergeTranslation,
  migrateContent,
  paginationVariantPath,
  registerFieldSchemas,
  resolveQueryKey,
  templateBlockIds,
  validateLinks,
  walkSchema,
  walkTree,
  type Block,
  type ComposedBlockDefinition,
  type LocalesConfig,
  type QuerySource,
  type RenderResult,
  type SitemapEntry,
  type VirtualPage,
} from 'mechanica-shared'
import { parsePage, PageParseError, type PageDoc, type RichTextCodec } from 'mechanica-shared/page-format'
import { toBlockMeta, composedBlockMeta, type BlockComponent } from '../editor/lib/block-meta'
import {
  assetFileOf,
  fsAssetStore,
  isDerivedAsset,
  UPLOADS_PREFIX,
  withHostedAssets,
  type AssetStore,
  type ImageManifest,
  type ImageManifestEntry,
} from '../server/assets-store'
import { readSiteData, readFoldersData, readFolderData, readSiteLocaleOverride } from '../server/data-store'
import { analyzeImageBuffer, hasSharp } from '../server/image-preview'
import { getPagePath, listPages, pagePathConflictMessage, pagePathConflicts, setPageCodec } from '../server/pages-store'
import { buildRichTextCodec } from '../server/rich-text-codec'
import { blockAssetLinks, BLOCKS_MANIFEST_FILE, type BlockChunkRef, type ViteManifest } from './page-assets'

interface ExportPage {
  /** The exported URL path — locale-prefixed for a translation (`/ru/about`). */
  path: string
  /** The canonical (default-locale) path — for breadcrumbs, alternates, pagination. */
  logicalPath: string
  /** The locale this page renders in (undefined = the default locale). */
  locale?: string
  /** Which locales this logical page has (default + translations), for hreflang alternates. */
  translations?: string[]
  content: any[]
  data: Record<string, any>
  /** Editor label — feeds the auto BreadcrumbList names. */
  name?: string
  /** ISO date of the page file's last change (sitemap `<lastmod>`). */
  lastmod?: string
  page?: {
    title?: string
    meta?: Record<string, unknown>
    /** The page's layout (key into the app's `layouts` map) — carried into `state.page.layout`. */
    layout?: string
    pagination?: { page: number; pageCount: number }
    /** The locale this page renders in — carried into `state.page.locale`. */
    locale?: string
    /** Which locales this logical page has — carried into `state.page.locales`. */
    locales?: string[]
    /** The logical path for `state.page.path` (a translation keeps its logical, not `/<locale>/`, path). */
    path?: string
  }
}

/** A page filename stem ending in `@<locale>` is a translation, handled per-locale. */
const VARIANT_STEM_RE = /@[A-Za-z][A-Za-z0-9_-]*$/

/** Set `<html lang>` unless the template already declares one (author wins). */
function setHtmlLang(html: string, lang: string): string {
  if (/<html\b[^>]*\blang\s*=/i.test(html)) return html
  return html.replace(/<html\b([^>]*)>/i, `<html$1 lang="${lang}">`)
}

/** Parse a page file's text, naming the file (relative to `.mech`) in a parse error. */
function parsePageFile(raw: string, file: string, richText?: RichTextCodec): PageDoc {
  try {
    return parsePage(raw, richText ? { richText } : undefined)
  } catch (error) {
    throw error instanceof PageParseError ? error.inFile(file) : error
  }
}

/** Read every page JSON under `<mech>/pages` as an exportable page. */
async function readPages(
  pagesDir: string,
  foldersData: Record<string, Record<string, any>> = {},
  richText?: RichTextCodec,
): Promise<ExportPage[]> {
  let entries: string[]
  try {
    entries = (await readdir(pagesDir, { recursive: true })) as string[]
  } catch {
    return []
  }

  const EXT = '.page.md'
  const pages: ExportPage[] = []
  const present = new Set(entries.map((entry) => entry.replace(/\\/g, '/')))
  for (const relative of entries) {
    if (!relative.endsWith(EXT)) continue
    // `foo.page.md` next to `foo/index.page.md`: the index is the page (as in
    // dev, see `pageFile`); the caller warns about the shadowed file.
    if (present.has(`${relative.replace(/\\/g, '/').slice(0, -EXT.length)}/index${EXT}`)) continue
    const parsed = parse(relative)
    const dir = parsed.dir.replace(/\\/g, '/')
    const base = parsed.base.slice(0, -EXT.length)
    // Translation files (`about@ru.page.md`) render per-locale, not as own pages.
    if (VARIANT_STEM_RE.test(base)) continue
    const filePath = join(pagesDir, relative)
    const file = parsePageFile(await readFile(filePath, 'utf-8'), `pages/${relative.replace(/\\/g, '/')}`, richText)
    // Draft pages are dev-only: never rendered, never in the sitemap.
    if (file.draft) continue
    const path = `/${dir}/${base === 'index' ? '' : base}`.replace('//', '/').replace(/\/$/, '') || '/'
    // Fold this page's folder-scoped data in; site data is applied via projectData.
    const data = { ...(dir ? foldersData[dir] : undefined), ...(file.data ?? {}) }
    // `meta.lastmod` overrides the file mtime — CI checkouts reset mtimes.
    const lastmod =
      typeof file.meta?.lastmod === 'string'
        ? file.meta.lastmod
        : await stat(filePath).then((s) => s.mtime.toISOString().slice(0, 10)).catch(() => undefined)
    // The static-host 404 page is never a search result — noindex it.
    const meta = path === '/404' ? { noindex: true, ...file.meta } : file.meta
    pages.push({
      path,
      logicalPath: path,
      content: file.content ?? [],
      data,
      name: file.name,
      lastmod,
      page: { meta, ...(file.layout ? { layout: file.layout } : {}) },
    })
  }
  return pages
}

/**
 * Read a page's translation for `locale`, returning an {@link ExportPage} at the
 * locale-prefixed path — or `null` when the translation file is missing or is a
 * per-locale draft. Content/data come from the variant file; folder-scoped data
 * merges the same as the base page.
 */
async function readTranslation(
  mechDir: string,
  base: ExportPage,
  locale: string,
  config: LocalesConfig,
  richText?: RichTextCodec,
): Promise<ExportPage | null> {
  const file = getPagePath(mechDir, base.logicalPath, locale)
  let raw: string
  try {
    raw = await readFile(file, 'utf-8')
  } catch {
    return null
  }
  const rel = relative(join(mechDir, 'pages'), file).replace(/\\/g, '/')
  const doc = parsePageFile(raw, `pages/${rel}`, richText)
  if (doc.draft) return null
  const dir = dirname(rel) === '.' ? '' : dirname(rel)
  // Overlay the sparse translation on the default-locale page: the base owns the
  // block structure, and shared fields (images, links, colors) the translation
  // doesn't override inherit — exactly like the dev server's buildPageState.
  let content = doc.content ?? []
  let pageData = doc.data ?? {}
  let pageMeta = doc.meta
  try {
    const baseDoc = parsePage(
      await readFile(getPagePath(mechDir, base.logicalPath), 'utf-8'),
      richText ? { richText } : undefined,
    )
    const merged = mergeTranslation(
      { content: baseDoc.content ?? [], data: baseDoc.data ?? {}, meta: baseDoc.meta ?? {} },
      { content: doc.content ?? [], data: doc.data ?? {}, meta: doc.meta ?? {} },
    )
    content = merged.content
    pageData = merged.data
    pageMeta = merged.meta
  } catch {
    // No base file (a standalone translation) — render the translation as-is.
  }
  // `localized` shared data: fold this locale's folder override (over the base
  // folder data) and site override in, so translated nav/footer strings render.
  // Precedence stays site < folder < page (base site rides `projectData`).
  const folderData = readFolderData(mechDir, dir || null, locale)
  const siteOverride = readSiteLocaleOverride(mechDir, locale)
  const data = { ...siteOverride, ...folderData, ...pageData }
  const lastmod =
    typeof doc.meta?.lastmod === 'string'
      ? doc.meta.lastmod
      : await stat(file).then((s) => s.mtime.toISOString().slice(0, 10)).catch(() => undefined)
  const meta = base.logicalPath === '/404' ? { noindex: true, ...pageMeta } : pageMeta
  return {
    path: localePath(base.logicalPath, locale, config),
    logicalPath: base.logicalPath,
    locale,
    content,
    data,
    name: doc.name ?? base.name,
    lastmod,
    // `state.page.path` stays the *logical* path (not the /<locale>/ export path)
    // so `<Link>` / `usePagination().pathFor` prefix it for the locale exactly
    // like the dev server does — otherwise they'd double-prefix. The layout is
    // base-owned: translations inherit the base page's.
    page: { meta, locale, path: base.logicalPath, ...(base.page?.layout ? { layout: base.page.layout } : {}) },
  }
}

/**
 * The breadcrumb trail for a path — every ancestor (root first, the page last)
 * that actually exists as a page, named by its editor label. Feeds the auto
 * BreadcrumbList JSON-LD.
 */
function breadcrumbsFor(path: string, names: Map<string, string>): { name: string; path: string }[] {
  if (path === '/') return []
  const trail = ['/']
  let current = ''
  for (const segment of path.slice(1).split('/')) {
    current += `/${segment}`
    trail.push(current)
  }
  return trail.filter((p) => names.has(p)).map((p) => ({ name: names.get(p)!, path: p }))
}

/** An already-built SSR bundle (`dist/server/ssr.js`) exposes these. */
export interface SsrBundle {
  /**
   * Render a page state to HTML. Newer bundles take a context with a
   * `resolveQuery` and return `{ html, query }` (the queries the render
   * resolved); plain-string returns are still accepted.
   */
  render: (
    state: any,
    context?: { resolveQuery?: (key: string) => Promise<unknown> | unknown },
  ) => Promise<RenderResult> | RenderResult
  blocksList: BlockComponent[]
  /** Composed-block definitions (from `virtual:mechanica/composed`). */
  composedList?: ComposedBlockDefinition[]
  dataEntries?: { id: string; props: any }[]
  /** Site identity baked in from the plugin's `siteUrl` / `siteName` options. */
  site?: { url?: string; name?: string }
  /** CDN base URL for static assets, baked from the plugin's `assetsUrl` option. */
  assetsUrl?: string | null
  /** The site's locale config baked in from the plugin's `locales` option. */
  locales?: LocalesConfig | null
  /** Programmatically generated pages (plugin `generatePages`), baked as plain
   *  data at build so they render without a `.page.md` file. */
  generatedPages?: VirtualPage[]
  /**
   * The app's layout names (`defineMechanicaApp({ layouts })` keys, first =
   * default) — for the unknown-layout lint. Absent on bundles built before
   * layouts existed, which skips the lint entirely.
   */
  layoutNames?: string[]
}

/**
 * Map a baked {@link VirtualPage} to an {@link ExportPage}. The provider emits
 * one per (logical page × locale) and self-declares `locale`/`locales`, so the
 * mapping just localizes the served `path` and carries the alternates — it never
 * goes through the file-based `readTranslation`.
 */
function virtualToExportPage(v: VirtualPage, config: LocalesConfig | null): ExportPage {
  const isDefault = !config || !v.locale || v.locale === config.default
  const locale = config ? (v.locale ?? config.default) : undefined
  const path = isDefault ? v.path : localePath(v.path, v.locale!, config!)
  const name = typeof v.meta?.title === 'string' ? v.meta.title : undefined
  return {
    path,
    logicalPath: v.path,
    locale,
    translations: v.locales,
    content: v.content ?? [],
    data: v.data ?? {},
    name,
    lastmod: v.lastmod,
    // `state.page.path` stays the logical path so `<Link>` prefixes it per locale.
    page: { meta: v.meta ?? {}, locale, locales: v.locales, path: v.path, ...(v.layout ? { layout: v.layout } : {}) },
  }
}

export interface ExportOptions {
  /**
   * Absolute site origin (e.g. `https://example.com`) — enables sitemap.xml,
   * robots.txt and the URL-based SEO tags (canonical, og:url, …). Overrides
   * the plugin's `siteUrl` option baked into the SSR bundle.
   */
  siteUrl?: string
  /** Site display name (WebSite JSON-LD). Overrides the plugin's `siteName`. */
  siteName?: string
  /**
   * Base URL (CDN origin) to serve static assets from — prefixes both the build
   * assets (`/assets/…`) and uploaded media (`/media/…`). Overrides the plugin's
   * `assetsUrl`. Files still land in `export/`; upload them to the CDN yourself.
   */
  assetsUrl?: string
  /** Warning sink (broken links, orphaned assets). Defaults to `console.warn`. */
  onWarn?: (message: string) => void
  /**
   * Where the static site is written — absolute, or relative to the project
   * root. Defaults to `export`. The directory is emptied, never removed, so it
   * may be a mount point (a hosted render writes into a volume).
   */
  outDir?: string
  /**
   * How `useFetch` queries get their JSON: receives the options the block
   * passed (`url` plus any `RequestInit` fields) and resolves with the parsed
   * body. Defaults to a plain `fetch`. A hosted render — which runs with no
   * network — supplies its own, so the request is made (and limited) by the
   * service around it.
   */
  fetchJson?: (options: { url: string } & Record<string, unknown>) => Promise<unknown>
  /**
   * Where the site's uploads are: their bytes and their image info. Defaults to
   * the project's `.mech/assets` + `.mech/images.json`. The export reads uploads
   * only through this — a linked project passes a store that also fetches the
   * ones kept by its platform, and a hosted render one that knows uploads it
   * cannot open (`withHostedAssets`): those are not copied, the host serves them.
   */
  assets?: AssetStore
}

/** What became of the uploads the pages refer to. */
export interface ExportedUploads {
  /** Copied into the export's `media/` directory. */
  copied: string[]
  /**
   * Known to the store but not readable through it — left for the host to
   * serve at `/media/<name>`. Empty for an export over a plain directory.
   */
  hosted: string[]
}

/**
 * Load the pieces needed to preload per-page block chunks: the client build's
 * Vite manifest and the plugin's block map. Older builds (or builds outside
 * `mechanica build`) may not have them — links are simply skipped then.
 */
async function readBlockAssets(
  clientDir: string,
): Promise<{ manifest: ViteManifest; blockFiles: Record<string, BlockChunkRef> } | null> {
  try {
    const [manifest, blockFiles] = await Promise.all([
      readFile(join(clientDir, '.vite/manifest.json'), 'utf-8').then(JSON.parse),
      readFile(join(clientDir, BLOCKS_MANIFEST_FILE), 'utf-8').then(JSON.parse),
    ])
    return { manifest, blockFiles }
  } catch {
    return null
  }
}

/** Where uploaded assets land in the static export. */
const MEDIA_DIR = 'media'

/**
 * Rewrite the uploaded-asset URLs a composed-block template carries — a
 * `mech:image` node's `src`, any node's `bgImage` fill — through `onFile`, in
 * the base data and every `$bp` layer. Page data goes through `collectFiles`
 * (schema-driven); templates live in the block definition, so they need their
 * own pass. Mutates the defs in place: they are the same objects the SSR
 * runtime's registered components render from.
 */
function rewriteComposedAssets(defs: ComposedBlockDefinition[], onFile: (src: string) => string): void {
  const isRecord = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v)
  const rewriteLayer = (blockId: string, layer: Record<string, unknown>): void => {
    if (blockId === 'mech:image' && typeof layer.src === 'string') layer.src = onFile(layer.src)
    const bg = layer.bgImage
    if (isRecord(bg)) {
      if (typeof bg.src === 'string') bg.src = onFile(bg.src)
      if (typeof bg.croppedSrc === 'string') bg.croppedSrc = onFile(bg.croppedSrc)
    }
  }
  for (const def of defs) {
    walkTree(def.template ?? [], (node) => {
      if (!node.data) return
      rewriteLayer(node.blockId, node.data)
      const bp = node.data.$bp
      if (isRecord(bp)) {
        for (const layer of Object.values(bp)) if (isRecord(layer)) rewriteLayer(node.blockId, layer)
      }
    })
  }
}

/** An image field value, as stored in page data. */
interface ImageFieldValue {
  src: string
  previewSrc?: string
  width?: number
  height?: number
}

/** Fill a value's missing preview/dimensions from a manifest entry. */
function fillImageValue(value: ImageFieldValue, entry: ImageManifestEntry): void {
  if (entry.previewSrc && (!value.previewSrc || value.previewSrc === value.src)) {
    value.previewSrc = entry.previewSrc
  }
  if (entry.width && !value.width) value.width = entry.width
  if (entry.height && !value.height) value.height = entry.height
}

/** Everything an upload's bytes come as, in one buffer. */
const bytesOf = async (body: ReadableStream<Uint8Array> | Uint8Array): Promise<Buffer> =>
  body instanceof Uint8Array ? Buffer.from(body) : Buffer.from(await new Response(body).arrayBuffer())

/**
 * Fill missing image metadata — LQIP `previewSrc` + intrinsic dimensions —
 * into the state being exported (page files are never touched). Sources, in
 * order: what the asset store knows (written by uploads, editor saves and
 * `mechanica images`), then the optional `sharp` dependency for anything still
 * missing that the store can open — those computed entries are saved back to
 * it. Without sharp, leftover gaps get a one-time hint.
 */
async function backfillImageMeta(
  pages: ExportPage[],
  blocksMap: Map<string, Block>,
  assets: AssetStore,
  warn: (message: string) => void,
): Promise<void> {
  const values = new Map<string, ImageFieldValue[]>()
  for (const page of pages) {
    walkTree(page.content, (block) => {
      const meta = blocksMap.get(block.blockId)
      if (!meta) return
      walkSchema(block.data, meta.props, (value: any, schema: any) => {
        if (schema.format !== 'image') return
        const file = assetFileOf(value?.src)
        if (file) values.set(file, [...(values.get(file) ?? []), value])
      })
    })
  }
  if (!values.size) return

  const known = await assets.info([...values.keys()])
  const incomplete = new Map<string, ImageFieldValue[]>()
  for (const [file, list] of values) {
    const entry = known[file]
    const lacking = list.filter((value) => {
      if (entry) fillImageValue(value, entry)
      return !value.previewSrc || value.previewSrc === value.src || !value.width || !value.height
    })
    if (lacking.length) incomplete.set(file, lacking)
  }
  if (!incomplete.size) return

  if (!(await hasSharp())) {
    warn(
      `[mechanica] ${incomplete.size} image(s) lack a preview or dimensions — install the ` +
        `optional "sharp" dependency or run \`mechanica images\` to generate them`,
    )
    return
  }

  // One decode per distinct file, shared across every value referencing it;
  // computed entries are saved for dev and future exports.
  const computed: ImageManifest = {}
  for (const [file, list] of incomplete) {
    const body = await assets.open(file).catch(() => null)
    const info = body ? await analyzeImageBuffer(await bytesOf(body)) : null
    if (!info) continue
    computed[file] = info
    for (const value of list) fillImageValue(value, info)
  }
  // A cache write, never a reason to fail the export: the values above are
  // already filled, and a hosted render reads its content from a read-only tree.
  await assets.saveInfo(computed).catch(() => {})
}

/**
 * Statically render every page of an already-built project into `export/`,
 * returning the generated page paths. This is the post-build core of
 * {@link runExport}, isolated so it can be tested without a Vite build: it
 * expects `<cwd>/dist/client` (index.html and assets), the loaded SSR bundle, and that
 * field schemas have been registered; it reads pages + scoped data from
 * `<cwd>/.mech`.
 *
 * Beyond the pages it also: rewrites + copies uploaded assets
 * (they already sit at `/media/…` in content — only a CDN base, `<assetsUrl>/media/…`,
 * or the pre-2.1 `/@mechanica/assets/…` prefix changes the URL), warns about dead internal links,
 * orphaned uploads and page-level SEO issues, emits `404.html` when a `/404`
 * page exists, and — when a site url is known (plugin `siteUrl` option or
 * `--site-url`) — injects the automatic SEO tags (canonical, `og:url`,
 * absolute social-image URLs, pagination prev/next, JSON-LD) and emits
 * `sitemap.xml` + `robots.txt`.
 */
export async function exportProject(
  cwd: string,
  ssr: SsrBundle,
  options: ExportOptions = {},
): Promise<{ pages: string[]; uploads: ExportedUploads }> {
  const warn = options.onWarn ?? ((message: string) => console.warn(message))
  const assets = options.assets ?? fsAssetStore(join(cwd, '.mech'))
  const { clientDir } = buildLayout(cwd)
  const index = await readFile(join(clientDir, 'index.html'), 'utf-8')

  // CLI flags win over the site config baked into the SSR bundle.
  const siteUrl = options.siteUrl ?? ssr.site?.url
  const siteName = options.siteName ?? ssr.site?.name
  // CDN base for static assets (plugin `assetsUrl` or `--assets-url`); trim a
  // trailing slash so we build `<base>/media/…` and `<base>/assets/…` cleanly.
  const assetsBase = (options.assetsUrl ?? ssr.assetsUrl ?? '').replace(/\/+$/, '')

  // Composed blocks join the block set: their (unfolded) schemas fill placed
  // data defaults, and they count as known blocks for link/unknown checks.
  const composedDefs = ssr.composedList ?? []
  const blocks: Block[] = [...ssr.blocksList.map(toBlockMeta), ...composedDefs.map(composedBlockMeta)]
  const blocksMap = new Map(blocks.map((block) => [block.id, block]))
  const composedMap = new Map(composedDefs.map((def) => [def.id, def]))

  const richText = buildRichTextCodec(ssr.blocksList)
  const foldersData = readFoldersData(join(cwd, '.mech'))
  const defaultPages = await readPages(join(cwd, '.mech/pages'), foldersData, richText)
  for (const conflict of pagePathConflicts(join(cwd, '.mech'))) warn(pagePathConflictMessage(conflict))
  const projectData = readSiteData(join(cwd, '.mech'))

  // Multi-language: render each translation that exists at its locale-prefixed
  // path. Untranslated pages are skipped (rendering default content at `/ru/…`
  // is an SEO liability) and reported per locale, like the link validator.
  const config = ssr.locales ?? null
  const mechDir = join(cwd, '.mech')
  const pages: ExportPage[] = [...defaultPages]
  if (config) {
    const missing: Record<string, string[]> = {}
    for (const base of defaultPages) {
      const present = [config.default]
      for (const locale of config.all) {
        if (locale === config.default) continue
        const translation = await readTranslation(mechDir, base, locale, config, richText)
        if (translation) {
          present.push(locale)
          pages.push(translation)
        } else if (!base.page?.meta?.noindex) {
          ;(missing[locale] ??= []).push(base.logicalPath)
        }
      }
      // Every locale-variant of a page advertises the same set of alternates.
      base.translations = present
      if (base.page) base.locale = config.default
      base.page = { ...base.page, locale: config.default, locales: present }
    }
    // Back-fill each translation with the shared alternates set (its base's).
    const translationsByLogical = new Map(defaultPages.map((p) => [p.logicalPath, p.translations]))
    for (const page of pages) {
      if (page.locale && page.locale !== config.default) {
        const present = translationsByLogical.get(page.logicalPath)
        page.translations = present
        page.page = { ...page.page, locales: present }
      }
    }
    for (const [locale, paths] of Object.entries(missing)) {
      if (paths.length) {
        warn(
          `[mechanica] locale "${locale}" is missing ${paths.length} translation(s) ` +
            `(rendered only in ${config.default}): ${paths.join(', ')}`,
        )
      }
    }
  }

  // Programmatically generated routes (plugin `generatePages`), baked into the
  // SSR bundle as plain data. They self-declare locale/translations, so they
  // join after the file-based i18n pass — never through `readTranslation`.
  if (ssr.generatedPages?.length) {
    const taken = new Set(pages.map((page) => page.path))
    for (const vp of ssr.generatedPages) {
      const generated = virtualToExportPage(vp, config)
      if (taken.has(generated.path)) {
        throw new Error(
          `[mechanica] generatePages produced "${generated.path}", but a page already exists ` +
            `there — change the generated path or remove the conflicting page.`,
        )
      }
      taken.add(generated.path)
      pages.push(generated)
    }
  }

  // Queries (`usePages`/`usePagination`/`useFetch`) resolve at build time
  // against the same `.mech` store, memoized per (page-number, key) across the
  // whole export — a nav query shared by 100 pages resolves once. The codec is
  // installed so page data read by `listPages` matches what pages render with.
  setPageCodec(join(cwd, '.mech'), richText)
  const querySource: QuerySource = {
    listPages: (opts) => listPages(join(cwd, '.mech'), { ...opts, generated: ssr.generatedPages }),
    fetchJson:
      options.fetchJson ??
      (async ({ url, ...init }) => {
        const res = await fetch(url, init as RequestInit)
        if (!res.ok) throw new Error(`${url} responded ${res.status}`)
        return res.json()
      }),
  }
  const queryCache = new Map<string, Promise<unknown>>()
  const resolveForPage =
    (pageNumber: number, pageLocale?: string) =>
    (key: string): Promise<unknown> => {
      // A translation resolves `getPages` in its locale (translated data,
      // translated pages only); default-locale pages use the base listing.
      const locale = config && pageLocale && pageLocale !== config.default ? pageLocale : undefined
      const cacheKey = `${pageNumber} ${locale ?? ''} ${key}`
      let hit = queryCache.get(cacheKey)
      if (!hit) {
        hit = resolveQueryKey(querySource, key, { page: pageNumber, locale })
        queryCache.set(cacheKey, hit)
      }
      return hit
    }

  // Upgrade data written with older block schemas, and surface blocks that no
  // longer exist (they render as nothing — usually a renamed/deleted block).
  for (const page of pages) {
    migrateContent(page.content, blocksMap)
    for (const id of findUnknownBlocks(page.content, blocksMap)) {
      warn(`[mechanica] Page ${page.path} references unknown block "${id}" — it renders as nothing`)
    }
  }

  // Layout lint: a typo'd `layout:` frontmatter silently falls back to the
  // default at render — surface it here instead. Once per logical page (its
  // translations inherit the layout), skipped on pre-layouts SSR bundles.
  if (ssr.layoutNames) {
    const layoutNames = ssr.layoutNames
    const seen = new Set<string>()
    for (const page of pages) {
      const layout = page.page?.layout
      if (!layout || layoutNames.includes(layout) || seen.has(page.logicalPath)) continue
      seen.add(page.logicalPath)
      warn(
        layoutNames.length === 0
          ? `[mechanica] Page ${page.logicalPath} sets layout "${layout}", but the app declares no layouts ` +
              `(defineMechanicaApp({ layouts }))`
          : `[mechanica] Page ${page.logicalPath} uses unknown layout "${layout}" — it falls back to ` +
              `"${layoutNames[0]}" (declared: ${layoutNames.join(', ')})`,
      )
    }
  }

  // Static-host 404s: without a /404 page the host serves its own error page.
  if (!pages.some((page) => page.logicalPath === '/404')) {
    warn(
      '[mechanica] No /404 page — the static host will show its own error page. ' +
        'Create a page at /404 (it exports as 404.html and is noindexed automatically).',
    )
  }

  // Dead internal links: warn (not fail) — a target may be served elsewhere.
  for (const issue of validateLinks(pages, blocksMap)) {
    warn(`[mechanica] Broken link on ${issue.page}: ${issue.url} has no matching page`)
  }

  // Fill image metadata (LQIP previews, dimensions) into the exported state:
  // manifest first, optional `sharp` for anything still missing.
  await backfillImageMeta(pages, blocksMap, assets, warn)

  const exportDir = resolve(cwd, options.outDir ?? 'export')
  await mkdir(exportDir, { recursive: true })
  for (const entry of await readdir(exportDir)) {
    await rm(join(exportDir, entry), { recursive: true, force: true })
  }

  // Only the browser build owns public output (including Vite's public/
  // files). Never enumerate dist/ here: SSR chunks can have arbitrary names.
  const privateFiles = new Set(['index.html', '.vite', BLOCKS_MANIFEST_FILE])
  for (const entry of await readdir(clientDir)) {
    if (privateFiles.has(entry)) continue
    await cp(join(clientDir, entry), join(exportDir, entry), { recursive: true })
  }

  // Uploads: remember which ones pages actually reference, so exactly those
  // are copied to `media/` — where content already points. The URL only changes
  // for a CDN base or the pre-2.1 prefix.
  const referenced = new Set<string>()
  const onFile = (src: string): string => {
    const relative = assetFileOf(src)
    if (relative == null) return src
    referenced.add(relative)
    // `assetsBase` is a trimmed CDN origin (or '' — then this stays root-relative).
    return `${assetsBase}/${MEDIA_DIR}/${relative}`
  }

  // Composed-block templates reference uploads too (`mech:image` src, a frame's
  // `bgImage` fill) — outside any page's data, so `collectFiles` never sees
  // them. Rewrite them in place: `ssr.composedList` holds the same def objects
  // the SSR runtime renders from, so every placement picks up the new URLs.
  rewriteComposedAssets(composedDefs, onFile)

  // Blocks are code-split in the client build: give each page stylesheet +
  // modulepreload links for exactly the block chunks its content uses.
  const blockAssets = await readBlockAssets(clientDir)
  const pageLinks = blockAssets
    ? (content: any[]): string[] => {
        // A placed composed block contributes the compiled blocks its template
        // renders through, so their chunks/CSS preload too (its own id and the
        // element ids have no chunk and are simply skipped by blockAssetLinks).
        const blockIds = new Set<string>()
        const add = (id: string): void => {
          if (blockIds.has(id)) return
          blockIds.add(id)
          const def = composedMap.get(id)
          if (def) for (const inner of templateBlockIds(def)) add(inner)
        }
        walkTree(content, (block) => add(block.blockId))
        return blockAssetLinks({
          blockIds,
          ...blockAssets,
          // Point the preloads at the CDN too (matches Vite's `base`), so the
          // hint and the chunk's own import resolve to the same URL.
          base: assetsBase || undefined,
          alreadyLinked: (file) => index.includes(file),
        })
      }
    : undefined

  const projectOptions = {
    index,
    blocksMap,
    dataEntries: ssr.dataEntries ?? [],
    projectData,
    site: { url: siteUrl, name: siteName },
    // Serve the build assets (`/assets/…` in the HTML) from the CDN base too, so
    // the whole `export/` tree can be hosted there. Empty = keep them local.
    assetsUrl: assetsBase || undefined,
    // Bake the locale config into each page's `state.locales` so the runtime
    // prefixes internal links for `state.page.locale`.
    locales: config ?? undefined,
    // The page number of the variant being rendered rides `state.page.pagination`;
    // its locale rides `state.page.locale` (translated listings resolve per locale).
    render: (state: any) =>
      ssr.render(state, {
        resolveQuery: resolveForPage(state.page?.pagination?.page ?? 1, state.page?.locale),
      }),
    onFile,
    pageLinks,
  }

  // Every upload, by the ways its address can be spelled in a page (as typed,
  // and percent-encoded) — to find the ones a page refers to outside the fields
  // `onFile` walks: a link typed into a plain string prop, a URL in page data.
  // Those are at `/media/…` already and only need their file copied.
  const stored = await assets.list()
  const unclaimed = new Map<string, string[]>()
  for (const name of stored) {
    const spellings = [name, encodeURI(name), encodeURIComponent(name)].map((spelled) => UPLOADS_PREFIX + spelled)
    unclaimed.set(name, [...new Set(spellings)])
  }

  const written: string[] = []
  const writePage = async (path: string, html: string): Promise<void> => {
    const dir = path === '/' ? exportDir : join(exportDir, path)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'index.html'), html)
    written.push(path)
    for (const [name, addresses] of unclaimed) {
      if (!addresses.some((address) => html.includes(address))) continue
      referenced.add(name)
      unclaimed.delete(name)
    }
  }

  // The automatic SEO output. When the template reads `page.pagination` the
  // author is handling variant titles — the "— Page N" suffix stays off.
  const templateHandlesPagination = index.includes('page.pagination')
  // Breadcrumb names are keyed by logical path (default-locale labels) — a
  // translation reuses its base page's trail.
  const pageNames = new Map(
    defaultPages.map((page) => [
      page.logicalPath,
      page.name ?? (page.logicalPath === '/' ? 'Home' : page.logicalPath.split('/').pop()!),
    ]),
  )
  // Generated pages contribute their own crumb (and any generated ancestor like
  // `/docs/api`) so the BreadcrumbList JSON-LD includes the full trail; keyed by
  // logical path, so the per-locale variants collapse to one entry.
  for (const vp of ssr.generatedPages ?? []) {
    pageNames.set(vp.path, typeof vp.meta?.title === 'string' ? vp.meta.title : vp.path.split('/').pop()!)
  }

  /** hreflang alternates for a translated page (each locale + x-default), at page N. */
  const alternatesFor = (source: ExportPage, pageNum = 1): { hreflang: string; path: string }[] | undefined => {
    if (!config || !source.translations || source.translations.length < 2) return undefined
    const at = (loc: string) => paginationVariantPath(localePath(source.logicalPath, loc, config), pageNum)
    return [
      { hreflang: 'x-default', path: at(config.default) },
      ...source.translations.map((loc) => ({ hreflang: loc, path: at(loc) })),
    ]
  }

  const finishPage = (
    html: string,
    path: string,
    source: ExportPage,
    pagination?: { page: number; pageCount: number; basePath: string },
  ): string => {
    let out = applySeoTags(html, {
      siteUrl,
      siteName,
      path,
      noindex: source.page?.meta?.noindex === true,
      pagination,
      templateHandlesPagination,
      // A variant is the same logical page — it carries the base page's trail.
      breadcrumbs: breadcrumbsFor(source.logicalPath, pageNames),
      alternates: alternatesFor(source, pagination?.page ?? 1),
    })
    // Set `<html lang>` per locale (unless the template already set it).
    if (config) out = setHtmlLang(out, source.locale ?? config.default)
    return out
  }

  const sitemapEntries: SitemapEntry[] = []
  const recordSitemap = (path: string, source: ExportPage, pageNum = 1): void => {
    if (path === '/404' || source.page?.meta?.noindex === true) return
    sitemapEntries.push({ path, lastmod: source.lastmod, alternates: alternatesFor(source, pageNum) })
  }

  // First pass: every real page. A paginated query (`usePagination`) with more
  // than one chunk marks the page for splitting into `/path/2` … `/path/N`.
  const knownPaths = new Set(pages.map((page) => page.path))
  const pageByPath = new Map(pages.map((page) => [page.path, page]))
  const variants: ExportPage[] = []
  const titlePages = new Map<string, string[]>()
  for await (const { html, path, query } of generateProject({ ...projectOptions, pages })) {
    const source = pageByPath.get(path)!

    let pageCount = 1
    for (const [key, result] of Object.entries(query)) {
      if (!isPaginatedQuery(key)) continue
      pageCount = Math.max(pageCount, (result as { pageCount?: number })?.pageCount ?? 1)
    }

    const pagination = pageCount > 1 ? { page: 1, pageCount, basePath: path } : undefined
    const finished = finishPage(html, path, source, pagination)
    await writePage(path, finished)
    recordSitemap(path, source)

    // SEO lint — warnings, like the link validator, never failures.
    for (const issue of auditPageHtml(finished)) warn(`[mechanica] SEO on ${path}: ${issue}`)
    const title = finished.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.trim()
    if (title) titlePages.set(title, [...(titlePages.get(title) ?? []), path])

    if (!pagination) continue
    const base = path === '/' ? '' : path
    for (let n = 2; n <= pageCount; n++) {
      const variantPath = `${base}/${n}`
      if (knownPaths.has(variantPath)) {
        throw new Error(
          `[mechanica] Paginated page ${path} needs ${variantPath}, but a real page already ` +
            `exists at that path — rename that page or adjust the pagination.`,
        )
      }
      variants.push({
        ...source,
        path: variantPath,
        page: { ...source.page, pagination: { page: n, pageCount } },
      })
    }
  }

  // Duplicate titles read as duplicate pages to search engines.
  for (const [title, paths] of titlePages) {
    if (paths.length > 1) {
      warn(`[mechanica] SEO: ${paths.length} pages share the title "${title}": ${paths.join(', ')}`)
    }
  }

  // Second pass: the paginated variants — same content, each rendered with its
  // own chunk of the query baked into its state.
  for await (const { html, path } of generateProject({ ...projectOptions, pages: variants })) {
    const source = variants.find((page) => page.path === path)!
    const basePath = path.replace(/\/\d+$/, '') || '/'
    const finished = finishPage(html, path, source, { ...source.page!.pagination!, basePath })
    await writePage(path, finished)
    recordSitemap(path, source, source.page!.pagination!.page)
  }

  const uploads = await copyUploads(assets, new Set(stored), join(exportDir, MEDIA_DIR), referenced, warn)

  // Static-host 404 convention: a `/404` page also lands at export/404.html.
  if (written.includes('/404')) {
    await copyFile(join(exportDir, '404/index.html'), join(exportDir, '404.html'))
  }

  if (siteUrl) {
    await writeFile(join(exportDir, 'sitemap.xml'), buildSitemap(siteUrl, sitemapEntries))
    // A default robots.txt pointing at the sitemap — the site's own (from
    // `public/robots.txt`, copied above) always wins.
    const robotsPath = join(exportDir, 'robots.txt')
    const hasOwnRobots = await access(robotsPath).then(
      () => true,
      () => false,
    )
    if (!hasOwnRobots) await writeFile(robotsPath, buildRobotsTxt(siteUrl))
  }

  return { pages: written, uploads }
}

/**
 * Put the referenced uploads into the export: copy the ones the store can open,
 * leave to the host the ones it only knows about, warn about the ones it does
 * not know — and about uploads no page refers to.
 */
async function copyUploads(
  assets: AssetStore,
  stored: Set<string>,
  outDir: string,
  referenced: Set<string>,
  warn: (message: string) => void,
): Promise<ExportedUploads> {
  const uploads: ExportedUploads = { copied: [], hosted: [] }
  for (const name of referenced) {
    const body = await assets.open(name).catch(() => null)
    if (body) {
      const target = join(outDir, name)
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, await bytesOf(body))
      uploads.copied.push(name)
    } else if (stored.has(name)) {
      uploads.hosted.push(name)
    } else {
      warn(`[mechanica] Missing upload: ${name} is referenced by a page but is not among the site's uploads`)
    }
  }

  // Orphans: uploads no page references. Report only — deleting is the user's
  // call. Cropped derivatives are a regenerable cache, not source files, so a
  // stale one (from an earlier crop) isn't worth a warning.
  const orphans = [...stored].filter((name) => /\.\w+$/.test(name) && !referenced.has(name) && !isDerivedAsset(name))
  if (orphans.length) {
    warn(`[mechanica] ${orphans.length} unused upload(s) (not exported): ${orphans.join(', ')}`)
  }
  return uploads
}

/** What {@link exportBuilt} produced. */
export interface ExportResult {
  /** The generated page paths, in render order. */
  pages: string[]
  /** Everything the export warned about (broken links, missing uploads, SEO lint). */
  warnings: string[]
  /** The uploads the pages refer to: which were copied, which the host is to serve. */
  uploads: ExportedUploads
}

/**
 * Statically render an already-built project: load `<cwd>/dist/server/ssr.js` and run
 * {@link exportProject} over `<cwd>/dist` + `<cwd>/.mech`. Never builds and
 * never loads Vite — this is the entry a hosted render service calls on a
 * bundle a developer pushed (`import { exportBuilt } from 'mechanica/export'`).
 * Warnings are collected into the result and still forwarded to `onWarn`.
 */
export async function exportBuilt(cwd: string, options: ExportOptions = {}): Promise<ExportResult> {
  // The format aliases (`image`, `richText`, …) must be registered in this
  // process, or shorthand schemas unfold to bare types and defaults go wrong.
  registerFieldSchemas()

  const warnings: string[] = []
  const onWarn = (message: string): void => {
    warnings.push(message)
    ;(options.onWarn ?? console.warn)(message)
  }

  const { serverEntry } = buildLayout(cwd)
  // A flat legacy build can mix private chunks with browser assets. Never
  // fall back to copying it as though it were a client directory.
  await access(serverEntry).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    throw new Error('Missing dist/server/ssr.js. Rebuild the project with this version of mechanica build.')
  })
  const ssr = (await import(pathToFileURL(serverEntry).href)) as SsrBundle
  const { pages, uploads } = await exportProject(cwd, ssr, { ...options, onWarn })
  return { pages, warnings, uploads }
}

// What a caller of `mechanica/export` builds its `assets` option from.
export { fsAssetStore, withHostedAssets }
export type { AssetStore, ImageManifest }
