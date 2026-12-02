/**
 * The client: refresh the catalogs, install by unit, status, prune and verify. Calls on one client run one after the other.
 */
import { artView, bookView, FormatError, KNOWN, obsView, readSegment, type RowSource } from '@bt-synergy/language-pack-v3'
import { patchedReader } from './patch'
import { complementOk, listedComplements, sha256Hex } from './complements'
import { ClientError } from './errors'
import { catalogsOf, checkConcurrency, localCatalogIds, verifiedHave, type InstallOptions, type InstallReport, type MissingCommon, loadState, readStored, runSteps, st } from './install'
import { planInstall, updates, type Want } from './plan'
import { exportTransfer, importOldPack, importTransfer, type ImportReport } from './transfer'
import { readerOfState, type PackReader } from './reader'
import type { SearchIndex } from './search/types'
import type { PackSource } from './source/http'
import { hex, type InstalledCatalog, type InstalledState, type InstalledUnit, installedOf } from './state'
import type { BlobStore } from './store/types'
import { checkRevision, type TrustPolicy, type VerifiedCatalog, verifyCatalogFile } from './verify'

export type { InstallOptions, InstallReport, Progress } from './install'
export type { ImportReport } from './transfer'

export type FetchComplementsReport = {
  /** Ids downloaded and stored by this call. */
  fetched: string[]
  /** Ids the store already held, whole. */
  present: string[]
  /** Complements that could not be had (network, a source without `complement`, wrong size or sha256); nothing of them is stored. */
  missing: { id: string; kind: string; reason: string }[]
}

export type RefreshReport = {
  catalogs: InstalledCatalog[]
  updates: ReturnType<typeof updates>
  unchanged: boolean
  missingCommon?: MissingCommon
}

export type Status = {
  lang: string
  published?: InstalledCatalog
  active?: InstalledCatalog
  /** `local`: the installed unit came from a local catalog (an old pack bridged on the device); it does not travel in an export of the published catalog. */
  units: { key: string; revision: number; installed: boolean; optional: boolean; bytes: number; local: boolean }[]
  updates: ReturnType<typeof updates>
  missingCommon?: RefreshReport['missingCommon']
}

export type OpenOptions = {
  /**
   * Patch catalogs (`hi-x-aquifer`) to merge into the answers, in order of preference. The base language always wins; a patch fills only
   * the notes, questions or links the base lacks for a book (`patch.ts`). A patch that is not installed is left out. Absent: the reader of
   * the language alone, exactly as before.
   */
  patches?: string[]
}

export interface LanguagePackClient {
  /** A reader over the installed segments of a language (its units as the installed state says). */
  open(lang: string, o?: OpenOptions): Promise<PackReader>
  refresh(lang: string, o?: { confirmDowngrade?: boolean; signal?: AbortSignal }): Promise<RefreshReport>
  /** `concurrency`: how many segment requests run at once (default 4; `1` asks one after the other, in plan order). */
  install(lang: string, want?: Want, o?: InstallOptions): Promise<InstallReport>
  status(lang: string): Promise<Status>
  /**
   * Downloads the complements (files a catalog lists that are not segments: the `basemap` of the maps) of the active catalogs of `lang` and
   * the common catalog it requires, `kinds` only when given. A complement that fails is reported in `missing`, never thrown: it is optional.
   */
  fetchComplements(lang: string, o?: { kinds?: string[]; signal?: AbortSignal }): Promise<FetchComplementsReport>
  prune(): Promise<{ removed: string[] }>
  verify(): Promise<{ bad: string[] }>
  importTransfer(bytes: Uint8Array, o?: { confirmDowngrade?: boolean }): Promise<ImportReport>
  exportTransfer(o: { lang: string; mode: 'full' | 'update'; books?: string[]; units?: string[]; base?: Uint8Array[]; complements?: boolean }): Promise<Uint8Array>
  /** Converts a format 1.1 `.langpack.zip` into a local catalog. `originals` are the original-language rows (UGNT, UHB): a book is built only with them. */
  importOldPack(zip: Uint8Array, o?: { originals?: RowSource; device?: string; now?: string; confirmDowngrade?: boolean }): Promise<ImportReport>
  /**
   * What went wrong keeping the search index up to date (the `index` option). An index failure never fails an install or an import and never touches the
   * installed state: it is recorded here, and the next install, import or `open` tries the missing segments again.
   */
  indexProblems(): { segment?: string; message: string }[]
}

export function createClient(o: { store: BlobStore; source?: PackSource; trust: TrustPolicy; index?: SearchIndex }): LanguagePackClient {
  const { store, trust } = o
  const need = (): PackSource => {
    if (o.source === undefined) throw new ClientError('E_ARG', 'this client has no source')
    return o.source
  }

  // One promise chain: a call starts when the one before has settled, and a failed call does not stop the next.
  let tail: Promise<unknown> = Promise.resolve()
  const queued = <T>(call: () => Promise<T>): Promise<T> => {
    const run = tail.then(call)
    tail = run.then(
      () => {},
      () => {},
    )
    return run
  }

  /** Steps 1 and 2 of "Order a client follows". Nothing is written until every catalog has been verified. */
  async function refreshNow(lang: string, opts: { confirmDowngrade?: boolean; signal?: AbortSignal }): Promise<RefreshReport & { name: string }> {
    const source = need()
    const state = await loadState(store)
    const signal = opts.signal
    const confirm = opts.confirmDowngrade === true
    const known = state.published[state.aliases?.[lang] ?? lang]
    // The ETag is sent only when the stored catalog still reads and verifies: a 304 must leave us a catalog to use.
    const storedLang = known?.etag !== undefined ? await readStored(store, trust, known) : undefined
    let answer = await source.catalog(lang, { ...(storedLang !== undefined ? { etag: known!.etag } : {}), ...(signal ? { signal } : {}) })
    if (answer === 'not-modified' && storedLang === undefined) answer = await source.catalog(lang, signal ? { signal } : {})

    const next: InstalledState = { ...state, published: { ...state.published } }
    const toPut: { id: string; bytes: Uint8Array }[] = []
    let langCat: VerifiedCatalog | undefined
    let unchanged = true
    if (answer === 'not-modified') {
      langCat = storedLang
      if (langCat === undefined) throw new ClientError('E_NETWORK', 'the server answered 304 to a request without If-None-Match', { status: 304 })
    } else {
      langCat = await verifyCatalogFile(answer.bytes, trust, { from: 'network' })
      // A fork or an unconfirmed lower revision throws here. A confirmed lower revision passes, so 'newer' alone proves nothing.
      checkRevision(state.published[langCat.name], langCat, confirm)
      next.published[langCat.name] = {
        ...installedOf(langCat, state.published[langCat.name]),
        ...(answer.etag !== undefined ? { etag: answer.etag } : {}),
      }
      toPut.push({ id: langCat.id, bytes: answer.bytes })
      unchanged = state.published[langCat.name]?.id === langCat.id && state.published[langCat.name]?.etag === answer.etag
    }
    // The server may answer to an alias ('es' for 'es-419'); the name is remembered in the state, so lookups need no network.
    if (langCat.name !== lang && state.aliases?.[lang] !== langCat.name) {
      next.aliases = { ...state.aliases, [lang]: langCat.name }
      toPut.push({ id: '', bytes: new Uint8Array() })
      unchanged = false
    }

    let missingCommon: MissingCommon | undefined
    for (const [rname, revision, rid] of langCat.catalog.requires ?? []) {
      const id = hex(rid)
      const have = next.published[rname]
      if (await readStored(store, trust, { name: rname, publisher: langCat.publisher, revision, id, origin: 'published' })) continue
      const wanted: MissingCommon = { name: rname, revision, id }
      let got: Awaited<ReturnType<PackSource['catalog']>>
      try {
        const etag = have?.etag !== undefined && (await readStored(store, trust, have)) !== undefined ? have.etag : undefined
        got = await source.catalog(rname, { ...(etag !== undefined ? { etag } : {}), ...(signal ? { signal } : {}) })
      } catch (e) {
        if (e instanceof ClientError && e.code === 'E_NO_PACK') {
          missingCommon ??= wanted
          continue
        }
        throw e
      }
      // 304: the server still has the catalog we already hold, and it is not the one this language names.
      const cv = got === 'not-modified' ? undefined : await verifyCatalogFile(got.bytes, trust, { from: 'network' })
      if (got === 'not-modified' || cv === undefined || cv.id !== id) {
        // E_COMMON: the server's common catalog is ahead or behind. The units that need it wait.
        missingCommon ??= wanted
        continue
      }
      // The common catalog this language names is stored by id and used for its units. It replaces the published one of its name
      // only when it may (not older, not another publisher): a language built against an older common does not undo an update.
      let publish = true
      try {
        checkRevision(have, cv, confirm)
      } catch (e) {
        if (!(e instanceof ClientError && e.code === 'E_DOWNGRADE')) throw e
        publish = false
      }
      if (publish) next.published[rname] = { ...installedOf(cv, have), ...(got.etag !== undefined ? { etag: got.etag } : {}) }
      toPut.push({ id: cv.id, bytes: got.bytes })
      unchanged = false
    }

    for (const p of toPut) if (p.id !== '') await st(() => store.put(p.id, p.bytes))
    if (toPut.length > 0) await st(() => store.setState(next))

    const found = await catalogsOf(store, trust, next, langCat.name)
    return {
      name: langCat.name,
      catalogs: found.catalogs.map((c) => (next.published[c.name]?.id === c.id ? next.published[c.name]! : installedOf(c))),
      updates: updates(next, found.catalogs, await localCatalogIds(store, next)),
      unchanged,
      ...(missingCommon !== undefined ? { missingCommon } : {}),
    }
  }

  async function installNow(lang: string, want: Want, opts: InstallOptions): Promise<InstallReport> {
    checkConcurrency(opts.concurrency)
    const first = await loadState(store)
    let name = first.aliases?.[lang] ?? lang
    // No catalog yet, or the stored one no longer verifies: fetch it first.
    if (first.published[name] === undefined || (await catalogsOf(store, trust, first, name)).lang === undefined) {
      name = (await refreshNow(lang, opts.signal ? { signal: opts.signal } : {})).name
    }
    const state = await loadState(store)
    const { catalogs } = await catalogsOf(store, trust, state, name)
    if (catalogs.length === 0) throw new ClientError('E_STORE', `the catalog of ${name} is not in the store`)
    const stored = new Set(await st(() => store.ids()))
    const plan = planInstall(catalogs, state, want, stored)
    const have = await verifiedHave(store, plan.steps, stored)
    return runSteps({ store, source: need(), localCatalogs: await localCatalogIds(store, state) }, catalogs, state, have, plan.steps, plan.unknown, opts)
  }

  async function statusNow(lang: string): Promise<Status> {
    const state = await loadState(store)
    const name = state.aliases?.[lang] ?? lang
    const { lang: langCat, catalogs, missing } = await catalogsOf(store, trust, state, name)
    const units: Status['units'] = []
    const localIds = await localCatalogIds(store, state)
    const fromLocal = (u: InstalledUnit | undefined): boolean => u !== undefined && (u.local === true || localIds.has(u.catalogId))
    for (const cat of catalogs) {
      for (const unit of cat.catalog.units) {
        const key = `${cat.name}/${unit.id}`
        const installed = state.units[key]
        units.push({
          key,
          revision: installed?.revision ?? cat.revision,
          installed: installed !== undefined,
          optional: unit.optional === true,
          bytes: unit.segments.reduce((n, i) => n + (cat.catalog.segments[i]?.size ?? 0), 0),
          local: fromLocal(installed),
        })
      }
    }
    // Installed units of these names that the catalogs do not list (a bridged book or orig the published catalog lacks), sized
    // from the catalog they came from.
    const names = new Set([name, ...catalogs.map((c) => c.name)])
    const listed = new Set(units.map((u) => u.key))
    const cats = new Map<string, VerifiedCatalog | undefined>()
    for (const [key, u] of Object.entries(state.units)) {
      if (!names.has(u.catalog) || listed.has(key)) continue
      if (!cats.has(u.catalogId)) cats.set(u.catalogId, await readStored(store, trust, { name: u.catalog, publisher: '', revision: u.revision, id: u.catalogId, origin: 'published' }))
      const cat = cats.get(u.catalogId)
      const unit = cat?.catalog.units.find((x) => `${cat.name}/${x.id}` === key)
      units.push({
        key,
        revision: u.revision,
        installed: true,
        optional: u.optional === true,
        bytes: unit === undefined ? 0 : unit.segments.reduce((n, i) => n + (cat!.catalog.segments[i]?.size ?? 0), 0),
        local: fromLocal(u),
      })
    }
    const published = state.published[name]
    const active = state.active[name]
    return {
      lang,
      ...(published !== undefined ? { published } : {}),
      ...(active !== undefined ? { active } : {}),
      units,
      updates: langCat === undefined ? [] : updates(state, catalogs, localIds),
      ...(missing !== undefined ? { missingCommon: missing } : {}),
    }
  }

  async function pruneNow(): Promise<{ removed: string[] }> {
    const state = await loadState(store)
    const used = new Set<string>()
    const kept = new Set<string>()
    // A unit keeps the catalog of the revision it came from, which can be older than `active` while its re-download is pending.
    for (const u of Object.values(state.units)) {
      for (const s of u.segments) used.add(s)
      used.add(u.catalogId)
      kept.add(u.catalogId)
    }
    // The stored catalogs of `active` and `published`, and the segments they name (some may be half-fetched, for a retry).
    const current = new Set([...Object.values(state.active), ...Object.values(state.published)].map((e) => e.id))
    for (const id of current) {
      used.add(id)
      kept.add(id)
    }
    // Every kept language catalog also keeps the catalogs it requires, by id: `published.common` may have moved on.
    for (const id of kept) {
      if (!(await st(() => store.has(id)))) continue
      const entry = [...Object.values(state.active), ...Object.values(state.published)].find((e) => e.id === id)
      // A catalog that no longer verifies (keys changed) is still read for its `requires`, without the signature: deleting the
      // common catalog its units came from would make a later fix of the trust unrecoverable without the network.
      const cat = (await readStored(store, trust, entry ?? { name: '', publisher: '', revision: 0, id, origin: 'published' })) ?? (await readTolerant(id))
      if (cat === undefined) continue
      for (const r of cat.catalog.requires ?? []) {
        const rid = hex(r[2])
        used.add(rid)
        // The complements of a required catalog (an older common a kept unit came from) stay too: fetchComplements reads it.
        const req = (await readStored(store, trust, { name: r[0], publisher: cat.publisher, revision: r[1], id: rid, origin: 'published' })) ?? (await st(() => store.has(rid)) ? await readTolerant(rid) : undefined)
        if (req !== undefined) for (const cid of listedComplements([req]).keys()) used.add(cid)
      }
      // The complements of every kept catalog stay.
      for (const cid of listedComplements([cat]).keys()) used.add(cid)
      if (current.has(id)) for (const s of cat.catalog.segments) used.add(hex(s.id))
    }
    const removed: string[] = []
    for (const id of await st(() => store.ids())) {
      if (used.has(id)) continue
      await st(() => store.delete(id))
      removed.push(id)
    }
    return { removed }
  }

  async function fetchComplementsNow(lang: string, opts: { kinds?: string[]; signal?: AbortSignal }): Promise<FetchComplementsReport> {
    const state = await loadState(store)
    const name = state.aliases?.[lang] ?? lang
    const cats: VerifiedCatalog[] = []
    const add = (c: VerifiedCatalog | undefined): void => {
      if (c !== undefined && !cats.some((x) => x.id === c.id)) cats.push(c)
    }
    // The active catalog of the language and the catalog it requires by id; then the published ones (a language not yet active).
    const active = await readStored(store, trust, state.active[name])
    add(active)
    for (const [rname, revision, rid] of active?.catalog.requires ?? []) {
      const c = await readStored(store, trust, { name: rname, publisher: active!.publisher, revision, id: hex(rid), origin: 'published' })
      if (c !== undefined && c.name === rname) add(c)
    }
    for (const c of (await catalogsOf(store, trust, state, name)).catalogs) add(c)
    const report: FetchComplementsReport = { fetched: [], present: [], missing: [] }
    for (const l of listedComplements(cats, opts.kinds).values()) {
      const held = await st(() => store.get(l.id))
      if (held !== undefined && (await complementOk(held, l.id, l.size))) {
        report.present.push(l.id)
        continue
      }
      try {
        const source = need()
        if (source.complement === undefined) throw new ClientError('E_ARG', 'this source cannot fetch complements')
        const bytes = await source.complement(l.id, opts.signal ? { signal: opts.signal } : {})
        if (!(await complementOk(bytes, l.id, l.size))) {
          throw new ClientError('E_ID', `the complement ${l.id} is not the ${l.size} bytes with that sha256 (got ${bytes.length} bytes)`)
        }
        await st(() => store.put(l.id, bytes))
        report.fetched.push(l.id)
      } catch (e) {
        if (opts.signal?.aborted) throw e
        if (e instanceof ClientError && e.code === 'E_STORE') throw e
        report.missing.push({ id: l.id, kind: l.kind, reason: e instanceof Error ? e.message : String(e) })
      }
    }
    return report
  }

  async function readTolerant(id: string): Promise<VerifiedCatalog | undefined> {
    const bytes = await st(() => store.get(id))
    if (bytes === undefined) return undefined
    try {
      return await verifyCatalogFile(bytes, {}, { from: 'store', expectedId: id })
    } catch (e) {
      if (e instanceof FormatError) return undefined
      throw e
    }
  }

  async function verifyNow(): Promise<{ bad: string[] }> {
    const state = await loadState(store)
    const classOf = new Map<string, string>()
    for (const entry of [...Object.values(state.active), ...Object.values(state.published)]) {
      classOf.set(entry.id, 'catalog')
      const cat = await readStored(store, trust, entry)
      if (cat === undefined) continue
      for (const s of cat.catalog.segments) classOf.set(hex(s.id), s.class)
    }
    const tables = KNOWN as Record<string, Record<string, number[]> | undefined>
    const bad: string[] = []
    for (const id of await st(() => store.ids())) {
      const bytes = await st(() => store.get(id))
      // Cheap exit: a blob that is the file its id names (a complement, listed by a current catalog or left over from an older one).
      // A damaged segment never passes: its id is the hash of the decompressed body, not of the stored bytes.
      let ok = bytes !== undefined && (await sha256Hex(bytes)) === id
      if (!ok && bytes !== undefined) {
        const cls = classOf.get(id)
        // A segment no stored catalog names: it is good if it reads as any known class.
        for (const known of cls !== undefined ? [tables[cls]] : Object.values(tables)) {
          if (known === undefined) continue
          try {
            await readSegment(bytes, { known, expectedId: id })
            ok = true
            break
          } catch (e) {
            if (!(e instanceof FormatError)) throw e
          }
        }
      }
      if (!ok) bad.push(id)
    }
    return { bad }
  }

  // The search index. It follows the active `book:` and `art:` segments: after every call that can change them (install, importTransfer,
  // importOldPack) and on `open`, segments not indexed yet are added, and those the call replaced or deactivated are removed.
  const indexProblems: { segment?: string; message: string }[] = []
  let indexReady: Promise<void> | undefined
  const activeBooks = (state: InstalledState): Map<string, { name: string; art: boolean }> => {
    const out = new Map<string, { name: string; art: boolean }>()
    for (const [k, u] of Object.entries(state.units)) {
      const slash = k.indexOf('/')
      const unit = k.slice(slash + 1)
      const art = unit.startsWith('art:')
      if (!art && !unit.startsWith('book:') && unit !== 'obs') continue
      for (const id of u.segments) out.set(id, { name: k.slice(0, slash), art })
    }
    return out
  }
  /** The segments of the active `obs` unit (they are read as `obsView`, the others as `bookView`). */
  const activeObs = (state: InstalledState): Set<string> => {
    const out = new Set<string>()
    for (const [k, u] of Object.entries(state.units)) if (k.slice(k.indexOf('/') + 1) === 'obs') for (const id of u.segments) out.add(id)
    return out
  }
  /** Runs `call`, then brings the index in line with the state. Index errors are recorded, never thrown. */
  async function withIndex<T>(call: () => Promise<T>): Promise<T> {
    const index = o.index
    if (index === undefined) return call()
    let before: Map<string, { name: string; art: boolean }> | undefined
    try {
      before = activeBooks(await loadState(store))
    } catch {
      // The call itself reports a store that fails.
    }
    try {
      return await call()
    } finally {
      await syncIndex(index, before)
    }
  }
  async function syncIndex(index: SearchIndex, before?: Map<string, { name: string; art: boolean }>): Promise<void> {
    try {
      const state = await loadState(store)
      const after = activeBooks(state)
      const obsIds = activeObs(state)
      await (indexReady ??= index.init())
      for (const id of before?.keys() ?? []) if (!after.has(id)) await index.removeSegment(id)
      for (const [id, { name, art }] of after) {
        if (await index.has(id)) continue
        try {
          const bytes = await st(() => store.get(id))
          if (bytes === undefined) continue
          if (obsIds.has(id)) {
            const { seg } = await readSegment(bytes, { known: KNOWN.obs, expectedId: id })
            await index.addObs(name, obsView(seg), id)
          } else if (art) {
            const { seg } = await readSegment(bytes, { known: KNOWN.art, expectedId: id })
            await index.addArticles(name, artView(seg).articles, id)
          } else {
            const { seg } = await readSegment(bytes, { known: KNOWN.book, expectedId: id })
            await index.addBook(name, bookView(seg), id)
          }
        } catch (e) {
          indexProblems.push({ segment: id, message: e instanceof Error ? e.message : String(e) })
        }
      }
    } catch (e) {
      indexReady = undefined
      indexProblems.push({ message: e instanceof Error ? e.message : String(e) })
    }
  }

  async function openNow(lang: string): Promise<PackReader> {
    if (o.index !== undefined) await syncIndex(o.index)
    const state = await loadState(store)
    const name = state.aliases?.[lang] ?? lang
    const { lang: langCat, catalogs } = await catalogsOf(store, trust, state, name)
    // The active units are read from the catalogs they came from (catalog.md: until a unit's new revision is complete, the device
    // keeps using the one it had). The published catalogs come first, so what they list (and its size) is what is offered; the
    // catalogs of the active units are added after them, by id, so a unit the published catalogs no longer reach (a common catalog
    // the server lags on, a unit a later revision dropped) stays readable.
    const all = [...catalogs]
    const tried = new Set(all.map((c) => c.id))
    const addFrom = async (names: Set<string>): Promise<void> => {
      for (const u of Object.values(state.units)) {
        if (!names.has(u.catalog) || tried.has(u.catalogId)) continue
        tried.add(u.catalogId)
        const c = await readStored(store, trust, { name: u.catalog, publisher: '', revision: u.revision, id: u.catalogId, origin: 'published' })
        if (c !== undefined && c.name === u.catalog) all.push(c)
      }
    }
    await addFrom(new Set([name]))
    const commons = new Set<string>()
    for (const c of all) if (c.name === name) for (const [rname] of c.catalog.requires ?? []) commons.add(rname)
    await addFrom(commons)
    const first = langCat ?? all.find((c) => c.name === name)
    if (first === undefined) throw new ClientError('E_NOT_INSTALLED', `the catalog of ${lang} is not installed`)
    return readerOfState({ lang: first.name, name, catalogs: all, state, get: (id) => st(() => store.get(id)), ...(o.index !== undefined ? { index: o.index } : {}) })
  }

  return {
    open: (lang, opts = {}) =>
      queued(async () => {
        const base = await openNow(lang)
        const patches: PackReader[] = []
        for (const name of opts.patches ?? []) {
          try {
            patches.push(await openNow(name))
          } catch (e) {
            if (!(e instanceof ClientError && e.code === 'E_NOT_INSTALLED')) throw e
          }
        }
        return patchedReader(base, patches)
      }),
    refresh: (lang, opts = {}) =>
      queued(async () => {
        const { name: _name, ...report } = await refreshNow(lang, opts)
        return report
      }),
    install: (lang, want = {}, opts = {}) => queued(() => withIndex(() => installNow(lang, want, opts))),
    status: (lang) => queued(() => statusNow(lang)),
    fetchComplements: (lang, opts = {}) => queued(() => fetchComplementsNow(lang, opts)),
    prune: () => queued(pruneNow),
    verify: () => queued(verifyNow),
    importTransfer: (bytes, opts = {}) => queued(() => withIndex(() => importTransfer({ store, trust }, bytes, opts))),
    exportTransfer: (opts) => queued(() => exportTransfer({ store, trust }, opts)),
    indexProblems: () => [...indexProblems],
    importOldPack: (zip, opts = {}) => queued(() => withIndex(() => importOldPack({ store, trust }, zip, opts))),
  }
}
