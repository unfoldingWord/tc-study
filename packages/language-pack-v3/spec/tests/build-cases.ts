/**
 * Builds the conformance cases of `README.md` from their inputs and freezes them.
 *
 *     bun spec/tests/build-cases.ts [--refreeze] [--check]
 *
 * (from `packages/language-pack-v3`). Each case is a folder with its `.seg` or `.tcpack` files and, beside each file, a
 * `<name>.expected.json` with what the TypeScript reader says of it, in the form `README.md` ("Reader output") describes. The
 * container examples of `container/` come from `container/make_examples.py` and are not built here; cases 9 and 10 read
 * `container/minimal.seg` as an input.
 *
 * A case is frozen once both readers have given its expected output, so the script **refuses to overwrite** one: when a file exists
 * and the bytes now built differ, or an `.expected.json` exists and the output now read differs, it prints which and exits 1, and
 * writes nothing for that file. `--refreeze` writes the new bytes and outputs: use it when somebody has decided that the new ones are
 * right. `--check` writes nothing at all and also reports a missing file. Running it twice changes nothing: the build has no clock
 * (every date is fixed below), the registry is built in the script, and the builders are deterministic.
 *
 * The functions are exported for `src/conformance.test.ts` and `compare.ts`. The sample data is `data/` (see its README).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { deflateRaw } from 'pako'
import { bridgeZip } from '../../src/bridge/fromV2'
import { articleResources, artSegment, extractArticles } from '../../src/build/art'
import { bookSegment } from '../../src/build/book'
import { type BuiltSegment, buildCatalog, builtSegment, needsOfBook } from '../../src/build/catalog'
import { BUILDER, buildCommon, buildLanguage, type LanguageBuild } from '../../src/build/language'
import { extractObs, obsSegment } from '../../src/build/obs'
import { obsimgSegments } from '../../src/build/obsimg'
import { buildMap } from '../../src/build/map/build'
import { mapSegment } from '../../src/build/map/segment'
import { versesOf } from '../../src/build/maps/verses'
import { extractOrig, origSegment } from '../../src/build/orig'
import { buildXmap } from '../../src/build/xmap/build'
import { xmapSegment } from '../../src/build/xmap/segment'
import { topicsSegment, xtopicsSegment } from '../../src/build/topics/segment'
import { encodeDeltas, encodeUvarints } from '../../src/codec/columns'
import { encodeDeterministic } from '../../src/codec/cbor'
import { compareCodePoints } from '../../src/codec/columns'
import { FORMAT_MAJOR, FORMAT_MINOR, hex, KIND_SEGMENT, readHeader, readSegment, type Segment, writeSegment } from '../../src/codec/container'
import { bookSet, verseId } from '../../src/ids'
import type { BookModel, HelpRow, MapCore, MapPart, ObsModel, OrigModel, TextModel, Topic, TopicName, XtopicsCore } from '../../src/model'
import { partsSource } from '../../src/node/partsSource'
import { BOOK_TABLES, bookView } from '../../src/read/book'
import { CATALOG_TABLES, catalogView } from '../../src/read/catalog'
import { basemapOutput, type Json, readerOutput, roadsOutput, sortKeys } from '../../src/read/output'
import { zipSource } from '../../src/source/zipSource'
import { ORIGINALS, type ResourceRef, type Row, type RowFilter, type RowSource } from '../../src/source/rows'
import { keyId, publicKeyOf, signCatalog } from '../../src/sign'
import { writeTransfer } from '../../src/transfer'

export const TESTS_DIR = import.meta.dir
const DATA = join(TESTS_DIR, 'data')
const LIST = join(DATA, 'es-419', 'list.json')
const ORIGINALS_LIST = join(DATA, 'originals', 'list.json')
const PARTS = join(DATA, 'parts')
const ZIP = join(DATA, 'es-419-tit.langpack.zip')

const ES = 'es-419'
const GLT = 'es-419_gl/es-419/glt'
const TN = 'es-419_gl/es-419/tn'
const TW = 'es-419_gl/es-419/tw'

// Everything that would come from a clock or a machine is fixed here.
const NOW = '2026-11-01T10:00:00Z'
const ABOUT = { format: '3.0', publisher: 'unfoldingWord', origin: 'published', revision: 1, built: NOW, builder: BUILDER } as const
const DEVICE = 'test-device'
const MADE = NOW
const BY = 'build-cases 1'

const bytesOf = (path: string): Uint8Array => new Uint8Array(readFileSync(path))
const sample = () => partsSource({ list: LIST, partsDir: PARTS, originals: ORIGINALS_LIST })
const originalsOnly = () => partsSource({ list: ORIGINALS_LIST, partsDir: PARTS })

// The files of the cases

/** The `.seg` and `.tcpack` files under `root` (or the files that match `pattern`), as paths relative to it with `/`, sorted. `data/` is not a case. */
export function caseFilesOn(root: string, pattern: RegExp = /\.(seg|tcpack|basemap|roads)$/): string[] {
  const out: string[] = []
  const walk = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (prefix === '' && entry.name === 'data') continue
        walk(join(dir, entry.name), `${prefix}${entry.name}/`)
      } else if (pattern.test(entry.name)) out.push(`${prefix}${entry.name}`)
    }
  }
  walk(root, '')
  return out.sort()
}

// Case 4 (and the language the other cases take from): the es-419 Titus of the sample, and case 13: the same book from the old pack

let languageBuild: Promise<LanguageBuild> | undefined
/** The language build of the sample: es-419 with Titus, the tW group `tw:kt` and the lexicon group `G0`. Built once. */
export function language(): Promise<LanguageBuild> {
  languageBuild ??= (async () => buildLanguage({ source: await sample(), lang: ES, registry: {}, about: ABOUT }))()
  return languageBuild
}

const bookOf = (segments: BuiltSegment[]): BuiltSegment => segments.find((s) => s.seg.h.class === 'book')!

let bridged: Promise<Awaited<ReturnType<typeof bridgeZip>>> | undefined
function bridge(): Promise<Awaited<ReturnType<typeof bridgeZip>>> {
  bridged ??= (async () => bridgeZip(bytesOf(ZIP), await originalsOnly(), DEVICE, NOW))()
  return bridged
}
/** Case 13: the book segment the bridge makes from the old pack. It is not stored: its bytes are those of case 4. */
export async function bridgeBook(): Promise<BuiltSegment> {
  return bookOf((await bridge()).segments)
}
/** Case 13: the local catalog the bridge makes from the old pack. */
export async function bridgeCatalog(): Promise<BuiltSegment> {
  return (await bridge()).catalog
}

// Case 5: Titus 1:1-4 and one note on 1:2-4

/**
 * The text up to the end of verse `lastVerse` of chapter 1: the pieces before the next verse's event, the events before it (a paragraph
 * the next verse would have started is dropped, the nodes still open are closed at the cut), and the alignment of the words that stay.
 */
function cutText(text: TextModel, lastVerse: number): TextModel {
  const stop = text.events.findIndex(([, kind, arg]) => kind === 'verse' && arg === String(lastVerse + 1))
  if (stop < 0) throw new Error(`The text ${text.res} has no verse ${lastVerse + 1}`)
  const at = text.events[stop][0]
  const events = text.events.slice(0, stop)
  while (events.length > 0 && events[events.length - 1][1] === 'open' && events[events.length - 1][0] === at) events.pop()
  let open = 0
  for (const [, kind] of events) open += kind === 'open' ? 1 : kind === 'close' ? -1 : 0
  for (let i = 0; i < open; i++) events.push([at, 'close', ''])

  const pieces = text.pieces.slice(0, at)
  const words = pieces.filter(([, isWord]) => isWord).length
  const out: TextModel = { res: text.res, pieces, events }
  const attrs = Object.entries(text.attrs ?? {}).filter(([event]) => Number(event) < events.length)
  if (attrs.length > 0) out.attrs = Object.fromEntries(attrs)
  if (text.align !== undefined) out.align = text.align.slice(0, words)
  const missing = (text.alignMissing ?? []).filter(([word]) => word < words)
  if (missing.length > 0) out.alignMissing = missing
  return out
}

/** The book model of case 5: Titus 1:1-4 and one note on 1:2-4. */
async function noteModel(): Promise<BookModel> {
  const { seg } = await readSegment(bookOf((await language()).segments).bytes, { known: BOOK_TABLES })
  const full = bookView(seg)
  const glt = cutText(full.texts.find((t) => t.res === GLT)!, 4)

  // The quote: the first three original words the words of verse 2 translate, as the real notes point at them.
  const verse2 = glt.events.find(([, kind, arg]) => kind === 'verse' && arg === '2')![0]
  const firstWord = glt.pieces.slice(0, verse2).filter(([, isWord]) => isWord).length
  const positions = [...new Set((glt.align ?? []).slice(firstWord).flat())].sort((a, b) => a - b).slice(0, 3)
  if (positions.length < 3) throw new Error('Verse 2 has fewer than three aligned words')
  const orig = await extractOrig(await originalsOnly(), 'tit')

  const note: HelpRow = {
    id: 'f3a9',
    ref: '1:2-4',
    from: verseId('tit', 1, 2),
    to: verseId('tit', 1, 4),
    concept: 'ta:translate/figs-metaphor',
    cols: {
      isIntro: false,
      note: 'Pablo habla de la esperanza como si fuera una cosa que se puede tener en las manos.\nEs una metáfora.',
      quote: positions.map((p) => orig.words[p].form).join(' '),
      tags: '',
    },
    quote: positions,
  }
  return {
    lang: ES,
    book: 'tit',
    orig: full.orig,
    res: full.res.filter(([key]) => key === GLT || key === TN),
    texts: [glt],
    notes: { res: TN, rows: [note] },
  }
}

async function noteOnSeveralVerses(): Promise<Uint8Array> {
  return (await writeSegment(bookSegment(await noteModel()))).bytes
}

// The maps of cases 5, 6, 11 and 12

const bytesOfMap = async (m: MapCore | MapPart): Promise<Uint8Array> => (await writeSegment(mapSegment(m))).bytes

/** The es-419 resources of the sample, with tN given these books (it is where the notes of the maps are counted). */
async function esRefs(tnBooks: string[]): Promise<ResourceRef[]> {
  return (await (await sample()).resources(ES)).map((ref) => (ref.key === TN ? { ...ref, books: tnBooks } : ref))
}

const titVerses = async (): Promise<number[]> => versesOf(await extractOrig(await originalsOnly(), 'tit'))

/** Case 5, map half: `map-core.seg` and `map-tit.seg` over the book model of the case. In the core, the use of figs-metaphor in Titus is [1, 3]. */
async function mapOfNote(): Promise<{ core: Uint8Array; tit: Uint8Array }> {
  const model = await noteModel()
  const { core, parts } = buildMap({ lang: ES, refs: await esRefs(['tit']), books: [{ model, verses: await titVerses() }], articles: [], obs: null })
  return { core: await bytesOfMap(core), tit: await bytesOfMap(parts.find((p) => p.part === 'tit')!) }
}

/** Case 6: a Titus original whose verse 1:1 has one Strong key three times (and no other word). */
const SYNTHETIC_ORIG: OrigModel = {
  book: 'tit',
  key: 'unfoldingWord/el-x-koine/ugnt',
  stamp: 'v0#2026-01-01T00_00_00Z',
  words: [0, 1, 2].map(() => ({ form: 'a', lemma: 'a', strong: 'G54850', morph: '' })),
  pieces: [0, 1, 2].map((): [string, boolean] => ['a', true]),
  events: [[0, 'chapter', '1'], [0, 'verse', '1']],
}

/** A source that has the synthetic original and nothing else. */
const onlyOriginal: RowSource = {
  async resources(lang: string) {
    return lang === ORIGINALS ? [{ key: SYNTHETIC_ORIG.key, stamp: SYNTHETIC_ORIG.stamp, kind: 'Greek New Testament', books: ['tit'] }] : []
  },
  // biome-ignore lint/correctness/useYield: a source with no rows
  async *rows() {},
}

async function repeatedStrong(): Promise<{ core: Uint8Array; tit: Uint8Array }> {
  const { core, parts } = await buildXmap({ source: onlyOriginal, origs: [SYNTHETIC_ORIG], lang: 'en' })
  const tit = parts.find((p) => p.part === 'tit')!
  return { core: (await writeSegment(xmapSegment(core))).bytes, tit: (await writeSegment(xmapSegment(tit))).bytes }
}

/** The Ruth of case 11 is synthetic: the data has no es-419 Ruth. Its verses: 1:1-22. */
const RUTH_VERSES = Array.from({ length: 22 }, (_, i) => verseId('rut', 1, i + 1))

/** Ruth with the notes on metaphor of the sample's Titus (15) relabeled to verses of Ruth 1: the first `count` of them. */
async function ruthModel(count: number): Promise<BookModel> {
  const { seg } = await readSegment(bookOf((await language()).segments).bytes, { known: BOOK_TABLES })
  const metaphor = (bookView(seg).notes?.rows ?? []).filter((row) => row.concept === 'ta:translate/figs-metaphor')
  if (metaphor.length !== 15) throw new Error(`Case 11: Titus has ${metaphor.length} notes on metaphor and the case needs 15`)
  const rows: HelpRow[] = metaphor.slice(0, count).map((row, i) => {
    const verse = (i % 22) + 1
    const span = Math.min(row.to - row.from < 100 ? row.to - row.from : 0, 3, 22 - verse)
    const { quote: _quote, quoteKinds: _kinds, quoteMissing: _missing, ...rest } = row
    return { ...rest, ref: span === 0 ? `1:${verse}` : `1:${verse}-${verse + span}`, from: verseId('rut', 1, verse), to: verseId('rut', 1, verse + span) }
  })
  return { lang: ES, book: 'rut', orig: ['unfoldingWord/hbo/uhb', 'v0#2026-01-01T00_00_00Z'], res: [[TN, 'v37']], texts: [], notes: { res: TN, rows } }
}

/** Case 11: the catalog and map core of revision 4 (Ruth: 15 notes on metaphor) and the book segment of Ruth of revision 3 (14). */
async function mixedRevisions(): Promise<{ catalog: Uint8Array; core: Uint8Array; book: Uint8Array }> {
  const refs = (await esRefs(['rut'])).filter((ref) => ref.key === TN)
  const { core } = buildMap({ lang: ES, refs, books: [{ model: await ruthModel(15), verses: RUTH_VERSES }], articles: [], obs: null })
  const listed = await builtSegment(mapSegment(core), '4'.repeat(64))
  const languageCatalog = catalogView((await readSegment((await language()).catalog.bytes, { known: CATALOG_TABLES })).seg)
  const catalog = await buildCatalog({
    about: { ...ABOUT, catalog: ES, revision: 4 },
    resources: languageCatalog.resources.filter((resource) => resource.key === TN),
    segments: [listed],
  })
  return { catalog: catalog.bytes, core: listed.bytes, book: (await writeSegment(bookSegment(await ruthModel(14)))).bytes }
}

/** Case 12: an es-419 map whose tN covers tit, rut, 3jn and jon whole, with notes on metaphor in Titus only. */
async function partialLanguage(): Promise<Uint8Array> {
  const books = ['tit', 'rut', '3jn', 'jon']
  const bare = (book: string): BookModel => ({ lang: ES, book, orig: ['x', 'x'], res: [[TN, 'v37']], texts: [] })
  const models = [await noteModel(), ...books.slice(1).map(bare)]
  const titus = await titVerses()
  const { core } = buildMap({ lang: ES, refs: await esRefs(books), books: models.map((model) => ({ model, verses: model.book === 'tit' ? titus : [] })), articles: [], obs: null })
  return bytesOfMap(core)
}

// Case 22: a patch catalog

/**
 * Case 22: the catalog `hi-x-aquifer` (`catalog.md`, "Patch catalogs"): one book unit of Titus with no text and one note, the resource of
 * the notes with `source: "aquifer"` and `review: "none"`, and the needs of the book without any `art:` group.
 */
async function patchCatalog(): Promise<Uint8Array> {
  const key = 'aquifer/hi/tn'
  const note: HelpRow = { id: '12345', ref: '1:1', from: 56_001_001, to: 56_001_001, concept: 'ta:translate/figs-metaphor', cols: { quote: 'Παῦλος', note: 'A note' } }
  const model: BookModel = { lang: 'hi-x-aquifer', book: 'tit', orig: ['unfoldingWord/el-x-koine/ugnt', 'g987ab2025a'], res: [[key, 'UWTranslationNotes@0123456']], texts: [], notes: { res: key, rows: [note] } }
  const book = await builtSegment(bookSegment(model), '5'.repeat(64))
  const catalog = await buildCatalog({
    about: { ...ABOUT, catalog: 'hi-x-aquifer', revision: 1 },
    resources: [
      { key, title: 'Translation Notes', subject: 'TSV Translation Notes', release: 'UWTranslationNotes@0123456', license: 'CC-BY-SA-4.0', rights: '(c) 2022 unfoldingWord; adapted by Mission Mutual', attribution: 'Adapted from unfoldingWord Translation Notes by Mission Mutual', source: 'aquifer', review: 'none', books: bookSet(['tit']) },
    ],
    segments: [book],
    requires: [['common', 1, '6'.repeat(64)]],
    patch: true,
    needs: () => needsOfBook(model, undefined, { patch: true }),
  })
  return catalog.bytes
}

// Cases 7 and 8: articles

const TW_REF: ResourceRef = { key: TW, stamp: 'v37#2024-07-17T20_12_37Z', kind: 'Translation Words', books: [] }

/** A source with one tW resource that has these articles (`path` like `kt/grace`) and the title rows of the ones that give a title. */
function twSource(items: { path: string; md: string; title?: string }[]): RowSource {
  const rows: Row[] = []
  for (const { path, md, title } of items) {
    rows.push({ layer: 'sot', key: `${TW}/bible/${path}`, value: md })
    if (title !== undefined) rows.push({ layer: 'text', key: `helps-text:tw-title:${TW}@${TW_REF.stamp}:${path}`, value: { content: title, version: 1 } })
  }
  return {
    async resources() {
      return [TW_REF]
    },
    async *rows(f: RowFilter) {
      if (f.resource !== undefined && f.resource !== TW) return
      for (const row of rows) if (f.layer === undefined || row.layer === f.layer) yield row
    },
  }
}

async function artFile(source: RowSource, registry: Record<string, never> | Awaited<ReturnType<typeof extractArticles>>['registry']) {
  const { groups, registry: next } = await extractArticles(source, ES, registry, [])
  const articles = groups.get('tw:kt')!
  const seg: Segment = artSegment(ES, 'tw:kt', articleResources(articles, [TW_REF]), articles)
  return { bytes: (await writeSegment(seg)).bytes, articles, registry: next }
}

const sidsOf = (articles: { sections: { sid: string }[] }[]): string[] => articles[0].sections.map((s) => s.sid)
function expectSids(what: string, got: string[], want: string[]): void {
  if (got.join() !== want.join()) throw new Error(`${what}: the sections are ${got.join(', ')} and the case says ${want.join(', ')}`)
}

/** Case 7: one article built twice with the registry in between. The second time a section is inserted and a heading is corrected. */
async function sectionInserted(): Promise<{ build1: Uint8Array; build2: Uint8Array }> {
  const intro = '# gracia, amable\n\nLa gracia es un favor que se da sin que se haya ganado.'
  const definition = 'La palabra gracia se refiere a la ayuda que se da a quien no la merece, con generosidad y sin esperar nada a cambio.'
  const suggestions = '## Sugerencias de traducción\n\nOtras formas de traducir la palabra gracia son favor, bondad y generosidad.'
  const first = `${intro}\n\n## Definition\n\n${definition}\n\n${suggestions}`
  const second = `${intro}\n\n## Definición\n\n${definition}\n\n## Ejemplos de las historias bíblicas\n\nUn ejemplo de una historia en la que se ve la gracia de Dios.\n\n${suggestions}`

  const one = await artFile(twSource([{ path: 'kt/grace', md: first, title: 'gracia, amable' }]), {})
  expectSids('case 7, first build', sidsOf(one.articles), ['intro', 'definition', 'translation-suggestions'])
  const two = await artFile(twSource([{ path: 'kt/grace', md: second, title: 'gracia, amable' }]), one.registry)
  expectSids('case 7, second build', sidsOf(two.articles), ['intro', 'definition', 'examples', 'translation-suggestions'])
  return { build1: one.bytes, build2: two.bytes }
}

const TA = 'es-419_gl/es-419/ta'
const TA_REF: ResourceRef = { key: TA, stamp: 'v4#2024-07-17T20_15_35Z', kind: 'Translation Academy', books: [] }

/**
 * Case 21: the `related` of tA articles. Four es-419 articles of `translate`: the config of the manual says `figs-exmetaphor` and
 * `bita-part1` depend on `figs-metaphor`, and the text of `figs-simetaphor` links to it. Every tie goes both ways.
 */
async function relatedArticles(): Promise<Uint8Array> {
  const items: [string, string, string][] = [
    ['figs-metaphor', 'Metáfora', 'Una metáfora compara dos cosas sin decir «como».'],
    ['figs-simetaphor', 'Metáfora simple', 'Es una [metáfora](../figs-metaphor/01.md) con una sola idea.'],
    ['figs-exmetaphor', 'Metáforas extendidas', 'Una metáfora que sigue en varias ideas.'],
    ['bita-part1', 'Imaginería bíblica: patrones comunes', 'Imágenes que la Biblia usa a menudo.'],
  ]
  const rows: Row[] = []
  for (const [slug, title, text] of items) {
    rows.push({ layer: 'sot', key: `${TA}/translate/${slug}`, value: `# ${title}\n\n## ¿Qué es?\n\n${text}` })
    rows.push({ layer: 'text', key: `helps-text:ta-title:${TA}@${TA_REF.stamp}:translate/${slug}`, value: { content: title, version: 1 } })
  }
  const source: RowSource = {
    async resources() {
      return [TA_REF]
    },
    async *rows(f: RowFilter) {
      if (f.resource !== undefined && f.resource !== TA) return
      for (const row of rows) if (f.layer === undefined || row.layer === f.layer) yield row
    },
  }
  const config = 'figs-exmetaphor:\n  recommended:\n    - bita-part1\n  dependencies:\n    - figs-metaphor\nbita-part1:\n  recommended: []\n  dependencies:\n    - figs-metaphor\n'
  const { groups } = await extractArticles(source, ES, {}, [], new Map([[TA, new Map([['translate', config]])]]))
  const articles = groups.get('ta:translate')!
  return (await writeSegment(artSegment(ES, 'ta:translate', articleResources(articles, [TA_REF]), articles))).bytes
}

/** Case 8: an es-419 article with text before any heading, a heading no rule places and a section whose heading is in English. */
async function badlyTitled(): Promise<Uint8Array> {
  const md = [
    '# fe',
    'Este texto está antes de cualquier encabezado.',
    '## Definición',
    'La fe es confiar en alguien.',
    '## Un encabezado que ninguna regla coloca',
    'Un texto bajo un encabezado desconocido.',
    '## Translation Suggestions',
    'This section is written in English in an article of es-419.',
  ].join('\n\n')
  const { bytes, articles } = await artFile(twSource([{ path: 'kt/faith', md, title: 'fe' }]), {})
  const roles = articles[0].sections.map((s) => `${s.sid}:${s.role}:${s.lang}`).join()
  if (roles !== 'intro:intro:es-419,definition:definition:es-419,s1:unknown:es-419,translation-suggestions:translation-suggestions:en') {
    throw new Error(`case 8: the sections are ${roles}`)
  }
  return bytes
}

// Case 9: tables a reader does not know

/** Case 1 with one more table, listed in `h.tables` and present in `t`. */
async function withTable(name: string, required: boolean): Promise<Uint8Array> {
  const { seg } = await readSegment(bytesOf(join(TESTS_DIR, 'container', 'minimal.seg')), { known: BOOK_TABLES })
  const table = { rows: [1, 2, 3], what: 'a table a later version of the format adds' }
  return (await writeSegment({ h: { ...seg.h, tables: { ...seg.h.tables, [name]: [1, required] } }, t: { ...seg.t, [name]: table } })).bytes
}

// Case 15: a key of a local topic that the schema does not list

/** A topics core whose `local` entry has one more key (`x`): a reader ignores it and does not put it in the output. */
async function localWithExtraKey(): Promise<Uint8Array> {
  const coverage = new Map([[GLT, { whole: ['tit'], partial: [] as string[] }]])
  const local = { 'es-419:tema/la-gracia': { names: ['La gracia'], refs: [[56001001, 56001004]] as [number, number][] } }
  const seg = topicsSegment({ lang: ES, part: 'core', res: [[GLT, 'v42']], coverage, names: { 'per:abraham': [['Abraham', 'alignment', 1, ['tit']]] }, local })
  const t = { ...seg.t, local: { 'es-419:tema/la-gracia': { names: ['La gracia'], refs: [[56001001, 56001004]], x: 'a key a later version adds' } } }
  return (await writeSegment({ h: seg.h, t })).bytes
}

// Cases 16 to 19: signed catalogs (`catalog.md`, "Signatures")

/**
 * The cases that need keys have a `<name>.keys.json` beside the file: an object from key id to the 64 hex digits of a raw public key, the keys a
 * reader is given. It is the only thing about keys that is stored, and a public key at that.
 */
export const keysName = (name: string): string => name.replace(/\.(seg|tcpack|basemap|roads)$/, '.keys.json')
/** The trusted keys of a case file (`undefined` when it has no `.keys.json`: it is read with no keys). */
export function keysOf(root: string, name: string): Record<string, Uint8Array> | undefined {
  const path = join(root, keysName(name))
  return existsSync(path) ? keysFromText(readFileSync(path, 'utf8')) : undefined
}
function keysFromText(text: string): Record<string, Uint8Array> {
  const listed = JSON.parse(text) as Record<string, string>
  return Object.fromEntries(Object.entries(listed).map(([id, key]) => [id, Uint8Array.from(key.match(/../g) ?? [], (pair) => parseInt(pair, 16))]))
}
/**
 * The case files the Python reader (`lp3read.py`) does not read yet: `compare.ts` says so for each and does not count it a mismatch. Empty since
 * the Python reader checks signatures (phase 3, Task 10).
 */
export const PYTHON_NOT_YET: readonly string[] = []

const keysText = (publicKey: Uint8Array): string => `${JSON.stringify({ [keyId(publicKey)]: hex(publicKey) }, null, 2)}
`

/** A public key of a pair made now, whose private half is dropped as soon as it has signed: nothing secret is kept. */
async function freshKey(): Promise<{ privateKey: Uint8Array; publicKey: Uint8Array }> {
  const { privateKey } = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', privateKey))
  return { privateKey: pkcs8, publicKey: await publicKeyOf(pkcs8) }
}

/**
 * The four cases of signatures, all on the published catalog of case 11 (`revisiones-mixtas`). The signed file and the two public keys are
 * **generated once** (the first time this runs) and then frozen: the signed bytes come back from `catalog-signed/` on disk, because the
 * private key that made them does not exist any more (Ed25519 is deterministic but the key was random). The cases that follow from them are
 * built from the frozen file, so they are checked like any other.
 */
async function signedCases(catalog: Uint8Array): Promise<Map<string, Uint8Array>> {
  const onDisk = (path: string): Uint8Array | undefined => (existsSync(join(TESTS_DIR, path)) ? bytesOf(join(TESTS_DIR, path)) : undefined)
  let signed = onDisk('catalog-signed/catalog.seg')
  let keysA = onDisk('catalog-signed/catalog.keys.json')
  if (signed === undefined || keysA === undefined) {
    const a = await freshKey()
    signed = await signCatalog(catalog, a.privateKey)
    keysA = new TextEncoder().encode(keysText(a.publicKey))
  }
  const keysB = onDisk('catalog-unknown-key/catalog.keys.json') ?? new TextEncoder().encode(keysText((await freshKey()).publicKey))
  const unsigned = await readSegment(catalog, { known: CATALOG_TABLES })
  if ((await readSegment(signed, { known: CATALOG_TABLES })).id !== unsigned.id) {
    throw new Error('catalog-signed/catalog.seg is the signature of another catalog: delete the four signature cases and run again to freeze new ones')
  }
  // A flipped bit in s: the rest of the file, the body included, is the signed one.
  const { seg } = await readSegment(signed, { known: CATALOG_TABLES })
  const sig = structuredClone(readHeader(signed).header.sig) as unknown as { key: string; alg: 'ed25519'; s: Uint8Array }[]
  sig[0].s[0] ^= 1
  const flipped = (await writeSegment(seg, { sig })).bytes

  const out = new Map<string, Uint8Array>()
  const add = (folder: string, file: Uint8Array, keys: Uint8Array): void => {
    out.set(`${folder}/catalog.seg`, file)
    out.set(`${folder}/catalog.keys.json`, keys)
  }
  add('catalog-signed', signed, keysA)
  add('catalog-bad-sig', flipped, keysA)
  add('catalog-unknown-key', signed, keysB)
  add('catalog-unsigned-published', catalog, keysA)
  return out
}

// Case 10: a transfer file cut inside its last entry

/** A file the test suite stores as it is, made a `BuiltSegment` so that a transfer file can carry it. */
async function storedSegment(path: string): Promise<BuiltSegment> {
  const bytes = bytesOf(path)
  const { seg, id } = await readSegment(bytes, { known: BOOK_TABLES })
  return { seg, bytes, id, inputs: '0'.repeat(64) }
}

/** `bytes` without the second half of the last entry it holds, whose size is `size`. */
const cutMiddleOfLast = (bytes: Uint8Array, size: number): Uint8Array => bytes.subarray(0, bytes.length - Math.floor(size / 2))

async function cutTransfer(): Promise<Uint8Array> {
  const built = await language()
  const book = bookOf(built.segments)
  const languageCatalog = catalogView((await readSegment(built.catalog.bytes, { known: CATALOG_TABLES })).seg)
  const used = new Set(book.seg.h.res!.map(([key]) => key))
  const needs = languageCatalog.units.find((unit) => unit.id === 'book:tit')!.needs ?? []
  const catalog = await buildCatalog({
    about: { ...ABOUT, catalog: ES },
    resources: languageCatalog.resources.filter((resource) => used.has(resource.key)),
    segments: [book],
    needs: () => needs,
  })
  // Case 1 travels beside case 4's segment, and the catalog does not list it.
  const minimal = await storedSegment(join(TESTS_DIR, 'container', 'minimal.seg'))
  const whole = writeTransfer({ mode: 'full', catalogs: [catalog], entries: [minimal, book], made: MADE, by: BY })
  return cutMiddleOfLast(whole, book.bytes.length)
}

// Case 14: an integer out of range in a key the reader does not know

/** CBOR for 2^60, which is above 2^53 - 1: the encoder refuses it, so the bytes are written here. */
const TWO_POW_60 = Uint8Array.of(0x1b, 0x10, 0, 0, 0, 0, 0, 0, 0)
/** CBOR for -2^53, one below -(2^53 - 1). */
const MINUS_TWO_POW_53 = Uint8Array.of(0x3b, 0x00, 0x1f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff)

const compareBytes = (a: Uint8Array, b: Uint8Array): number => {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i]
  return a.length - b.length
}

/** A CBOR map (fewer than 24 keys) from already encoded values, the keys in the order of the bytes of their encoding. */
function rawMap(entries: [string, Uint8Array][]): Uint8Array {
  const pairs = entries.map(([key, value]) => ({ key: encodeDeterministic(key), value })).sort((a, b) => compareBytes(a.key, b.key))
  const parts = [Uint8Array.of(0xa0 | pairs.length), ...pairs.flatMap((pair) => [pair.key, pair.value])]
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}

/** A segment file for these exact body bytes, with one more key in the file header: `extra` is its name and its encoded value. */
async function fileOfBody(h: Uint8Array, body: Uint8Array, extra?: [string, Uint8Array]): Promise<Uint8Array> {
  const compressed = deflateRaw(body, { level: 9 })
  const id = new Uint8Array(await crypto.subtle.digest('SHA-256', body as Uint8Array<ArrayBuffer>))
  const entries: [string, Uint8Array][] = [
    ['h', h],
    ['codec', encodeDeterministic('deflate-raw')],
    ['clen', encodeDeterministic(compressed.length)],
    ['ulen', encodeDeterministic(body.length)],
    ['id', encodeDeterministic(id)],
  ]
  if (extra !== undefined) entries.push(extra)
  const header = rawMap(entries)
  const out = new Uint8Array(12 + header.length + compressed.length)
  out.set([0x89, 0x54, 0x4c, 0x50, FORMAT_MAJOR, FORMAT_MINOR, KIND_SEGMENT, 0])
  new DataView(out.buffer).setUint32(8, header.length)
  out.set(header, 12)
  out.set(compressed, 12 + header.length)
  return out
}

/**
 * Case 14: case 1 twice. `header.seg` has a key `x` in its file header holding 2^60, and `body.seg` a root key `x` in its body holding
 * -2^53: the reader does not know either key, and an integer outside -(2^53 - 1) .. 2^53 - 1 is rejected anywhere (`container.md`):
 * `E_HEADER` for the first, `E_BODY` for the second.
 */
async function integerOutOfRange(): Promise<{ header: Uint8Array; body: Uint8Array }> {
  const { seg } = await readSegment(bytesOf(join(TESTS_DIR, 'container', 'minimal.seg')), { known: BOOK_TABLES })
  const h = encodeDeterministic(seg.h as never)
  const t = encodeDeterministic(seg.t)
  return {
    header: await fileOfBody(h, rawMap([['h', h], ['t', t]]), ['x', TWO_POW_60]),
    body: await fileOfBody(h, rawMap([['h', h], ['t', t], ['x', MINUS_TWO_POW_53]])),
  }
}

// Case 23: the MACULA trees and referents of Ruth 1:1-5 (`orig` with `macula` of version 2)

/** The segment of case 23: Ruth 1:1-5 of the UHB with its MACULA, built from `data/originals-rut.langpack.zip` (real rows, trimmed; see `data/README.md`). */
async function maculaV2(): Promise<Uint8Array> {
  const orig = await extractOrig(await zipSource(bytesOf(join(DATA, 'originals-rut.langpack.zip'))), 'rut')
  return (await writeSegment(origSegment(orig))).bytes
}

// Case 24: the pictures of an Open Bible Stories story (`obsimg`)

/** The segment of case 24: story 1 with two frames of a few bytes each (the reader does not decode them) and the credit of the real catalog. */
async function obsPictures(): Promise<Uint8Array> {
  const frame = (n: number, bytes: number[]) => ({ story: 1, frame: n, bytes: Uint8Array.from(bytes), media: 'image/webp', w: 640, h: 360 })
  const meta = {
    license: 'CC BY-SA 3.0',
    credit: 'Illustrations © Sweet Publishing, https://sweetpublishing.com',
    changes: 'converted to WebP quality 75',
    source: 'https://cdn.door43.org/obs/jpg/obs-images-360px.zip',
  }
  const [seg] = obsimgSegments([frame(1, [0x52, 0x49, 0x46, 0x46, 0x00, 0x01]), frame(2, [0xff, 0x00, 0x7f])], meta, [2])
  return (await writeSegment(seg)).bytes
}

// Case 25: the Five Movements tables of an Open Bible Stories segment (`obs` with `tf-*`)

/** The segment of case 25: story 1 of an English OBS with its session (all six tables), and story 2, which the OBS unit lacks, with its frames from the manual. */
async function obsFiveMovements(): Promise<Uint8Array> {
  const OBS = 'unfoldingWord/en/obs'
  const TF = 'unfoldingWord/en/obs-tf'
  const model: ObsModel = {
    lang: 'en',
    res: [[OBS, 'v9'], [TF, 'v4']],
    stories: [{ res: OBS, n: 1, title: 'The Creation', reference: 'A Bible story from: Genesis 1-2', frames: [{ n: 1, text: 'God made it all.', image: 'https://cdn.door43.org/obs/jpg/360px/obs-en-01-01.jpg' }, { n: 2, text: 'And it was good.' }] }],
    tf: {
      res: TF,
      stories: [1, 2],
      parts: [
        { story: 1, part: 'intro', title: 'Introduction', text: '### Key Idea\nGod made everything.' },
        { story: 1, part: 'frames' },
        { story: 1, part: 'm1', title: 'Biblical Interpretation', text: 'Read the frames.' },
        { story: 1, part: 'm1', list: 'observation', title: 'Observation Questions' },
        { story: 1, part: 'm1', list: 'terms', title: 'Translation Questions' },
        { story: 1, part: 'm2', title: 'Theological Dialogue' },
        { story: 1, part: 'm2', list: 'discourse', title: 'Discourse Questions' },
        { story: 1, part: 'm2', list: 'theology', title: 'Theological Questions' },
        { story: 1, part: 'drafting', shared: 'movement_2_drafting' },
        { story: 1, part: 'm4', shared: 'movement_4' },
        { story: 2, part: 'frames', title: 'The Fall' },
      ],
      questions: [
        { story: 1, part: 'm1', list: 'observation', k: 1, frames: [101], q: 'Who made it?', a: 'God.' },
        { story: 1, part: 'm1', list: 'observation', k: 2, frames: [102], q: 'What did he say?' },
        { story: 1, part: 'm2', list: 'discourse', k: 1, frames: [101, 102], q: 'Why is it good?', a: 'Because he made it.', refText: '01-1, 01-2' },
        { story: 1, part: 'm2', list: 'theology', k: 2, frames: [], q: 'What does it show about God?' },
      ],
      terms: [
        { frame: 101, k: 1, term: 'made', text: '**made** means created.' },
        { frame: 101, k: 2, text: 'A paragraph without a term.' },
        { frame: 202, k: 1, term: 'ate', text: '**ate** means ate.', refText: '2-2' },
      ],
      shared: [
        { key: 'movement_2_drafting', title: 'Movement 2: Drafting', text: 'Draft the story.' },
        { key: 'movement_4', title: 'Movement 4: Apply' },
      ],
      frames: [{ frame: 201, text: 'The serpent spoke.' }, { frame: 202, text: 'She ate.' }],
      framework: [
        { code: 'm1', name: 'Biblical Interpretation' },
        { code: 'm2', name: 'Theological Dialogue' },
        { code: 'overview', text: 'Welcome.' },
      ],
    },
  }
  return (await writeSegment(obsSegment(model))).bytes
}

// Case 26: the people tables: `gender` of the xtopics core and `people` of a language's topics core (from ACAI)

/**
 * The files of case 26: an xtopics core with the family of Isaac (TIPNR relations, a `same-as` of TIPNR and one of ACAI) and its
 * `gender` column; an es-419 topics core with a `people` table; and the same two with one defect each, which a reader rejects.
 */
async function kinship(): Promise<Map<string, Uint8Array>> {
  const TIPNR = 'STEPBible/STEPBible-Data/TIPNR'
  const ACAI = 'BibleAquifer/ACAI'
  const person = (title: string): Topic => ({ kind: 'person', source: TIPNR, ref: `${title}@Gen.1.1`, title, ustrong: '' })
  const topics = new Map<string, Topic>([
    ['lug:hebron', { kind: 'place', source: TIPNR, ref: 'Hebron@Gen.13.18', title: 'Hebron', ustrong: '' }],
    ['per:abraham', person('Abraham')],
    ['per:esau', person('Esau')],
    ['per:hagar', person('Hagar')],
    ['per:isaac', person('Isaac')],
    ['per:ishmael', person('Ishmael')],
    ['per:israel', person('Israel')],
    ['per:jacob', person('Jacob')],
    ['per:rebekah', person('Rebekah')],
    ['per:sarah', person('Sarah')],
  ])
  const rel = (from: string, type: string, to: string, source = TIPNR, confidence = 100) => ({ from, to, type, source, confidence })
  const core: XtopicsCore = {
    part: 'core',
    res: [[ACAI, '5375d0d3'], [TIPNR, 'be4191f0']],
    coverage: new Map([[ACAI, { whole: [], partial: [] }], [TIPNR, { whole: ['gen'], partial: ['mat'] }]]),
    topics,
    occurrences: new Map([...topics.keys()].map((id) => [id, new Map([['gen', [2, 2] as [number, number]]])])),
    relations: [
      rel('per:abraham', 'parent-of', 'per:isaac'),
      rel('per:abraham', 'parent-of', 'per:ishmael'),
      rel('per:abraham', 'partner-of', 'per:sarah'),
      rel('per:esau', 'sibling-of', 'per:israel'),
      rel('per:hagar', 'parent-of', 'per:ishmael'),
      rel('per:isaac', 'parent-of', 'per:esau'),
      rel('per:isaac', 'parent-of', 'per:israel'),
      rel('per:isaac', 'partner-of', 'per:rebekah'),
      rel('per:rebekah', 'parent-of', 'per:esau'),
      rel('per:rebekah', 'parent-of', 'per:israel'),
      rel('per:sarah', 'parent-of', 'per:isaac'),
      rel('tw:names/isaac', 'same-as', 'per:isaac', TIPNR, 70),
      rel('tw:names/jacob', 'same-as', 'per:israel', TIPNR, 70),
      rel('tw:names/rebekah', 'same-as', 'per:rebekah', ACAI, 75),
    ],
    gender: { 'per:abraham': 1, 'per:esau': 1, 'per:hagar': 2, 'per:isaac': 1, 'per:ishmael': 1, 'per:israel': 1, 'per:jacob': 1, 'per:rebekah': 2, 'per:sarah': 2 },
  }
  const x = xtopicsSegment(core)
  const lang = topicsSegment({
    lang: ES,
    part: 'core',
    res: [[ACAI, '5375d0d3'], [GLT, 'v42']],
    coverage: new Map([[ACAI, { whole: [], partial: [] }], [GLT, { whole: ['gen'], partial: [] }]]),
    names: { 'per:isaac': [['Isaac', 'alignment', 3, ['gen']]] },
    people: {
      names: { 'per:esau': 'Esaú', 'per:hagar': 'Agar', 'per:rebekah': 'Rebeca', 'per:sarah': 'Sara' },
      notes: { 'per:israel': 'patriarca', 'per:jacob': 'padre de José' },
      aliases: { Abram: ['per:abraham'], Jacob: ['per:israel'], 'Ismael hijo de Agar': ['per:ishmael'] },
    },
  })
  const write = async (seg: Segment): Promise<Uint8Array> => (await writeSegment(seg)).bytes
  const withX = (t: Record<string, unknown>): Segment => ({ h: x.h, t: { ...x.t, ...t } as Segment['t'] })
  const withPeople = (people: unknown): Segment => ({ h: lang.h, t: { ...lang.t, people } as Segment['t'] })
  const ids = [...topics.keys()]
  const genderOf = (over: Record<string, number>, n = ids.length) => encodeUvarints(ids.slice(0, n).map((id) => over[id] ?? core.gender![id] ?? 0))
  const people = lang.t.people as { names: Record<string, string>; notes: Record<string, string>; aliases: Record<string, string[]> }
  const out = new Map<string, Uint8Array>()
  out.set('parentescos/xtopics-core.seg', await write(x))
  out.set('parentescos/topics-core-es-419.seg', await write(lang))
  out.set('parentescos/genero-de-un-lugar.seg', await write(withX({ gender: genderOf({ 'lug:hebron': 1 }) })))
  out.set('parentescos/genero-3.seg', await write(withX({ gender: genderOf({ 'per:isaac': 3 }) })))
  out.set('parentescos/genero-corto.seg', await write(withX({ gender: genderOf({}, ids.length - 1) })))
  out.set('parentescos/personas-id-de-lugar.seg', await write(withPeople({ ...people, names: { 'lug:hebron': 'Hebrón', ...people.names } })))
  out.set('parentescos/personas-nota-vacia.seg', await write(withPeople({ ...people, notes: { ...people.notes, 'per:jacob': '' } })))
  out.set('parentescos/personas-alias-desordenado.seg', await write(withPeople({ ...people, aliases: { ...people.aliases, Jacob: ['per:jacob', 'per:israel'] } })))
  out.set('parentescos/personas-sin-aliases.seg', await write(withPeople({ names: people.names, notes: people.notes })))
  out.set('parentescos/personas-nombre-vacio.seg', await write(withPeople({ ...people, names: { ...people.names, 'per:esau': '' } })))
  out.set('parentescos/personas-nota-de-lugar.seg', await write(withPeople({ ...people, notes: { 'lug:hebron': 'en Canaán', ...people.notes } })))
  out.set('parentescos/personas-alias-sin-ids.seg', await write(withPeople({ ...people, aliases: { ...people.aliases, Abram: [] } })))
  out.set('parentescos/personas-alias-id-de-lugar.seg', await write(withPeople({ ...people, aliases: { ...people.aliases, Hebrón: ['lug:hebron'] } })))
  out.set('parentescos/personas-alias-repetido.seg', await write(withPeople({ ...people, aliases: { ...people.aliases, Jacob: ['per:israel', 'per:israel'] } })))
  out.set('parentescos/personas-alias-vacio.seg', await write(withPeople({ ...people, aliases: { '': ['per:abraham'], ...people.aliases } })))
  out.set('parentescos/genero-no-bytes.seg', await write(withX({ gender: [1, 0, 2] })))
  // A part with a core table: the gender of the core in the part of Genesis
  const part = xtopicsSegment({ part: 'gen', occurrences: new Map([['per:isaac', [verseId('gen', 21, 3)]]]) })
  out.set('parentescos/genero-en-parte.seg', await write({ h: { ...part.h, tables: { ...part.h.tables, gender: [1, false] } }, t: { ...part.t, gender: genderOf({}) } as Segment['t'] }))
  // Accepted: three empty maps and a key the schema does not list (the reader leaves it out)
  out.set('parentescos/personas-vacia-y-clave-extra.seg', await write(withPeople({ names: {}, notes: {}, aliases: {}, descriptions: { 'per:isaac': 'a key a later version adds' } })))
  return out
}

// Case 27: the maps tables: `geo` and `routes` of the xtopics core, `places` of a language's topics core, and the `basemap` complement

/**
 * The files of case 27: an xtopics core with places (the two Bethels, Jerusalem, Emmaus with a doubtful point, Tarsus, Seleucia as a port, India as a
 * region, a place with no point), a person who was born in one, a journey event and its route, and `geo`; an es-419 topics core with `places`; a
 * `basemap` of three paths; and each with the defects a reader rejects, and one of each accepted with a key the schema does not list.
 */
async function maps(): Promise<Map<string, Uint8Array>> {
  const TIPNR = 'STEPBible/STEPBible-Data/TIPNR'
  const OB = 'openbibleinfo/Bible-Geocoding-Data'
  const THEO = 'robertrouse/theographic-bible-metadata'
  const place = (title: string, ref: string): Topic => ({ kind: 'place', source: TIPNR, ref, title, ustrong: '' })
  const topics = new Map<string, Topic>([
    ['ev:first-missionary-journey', { kind: 'event', source: THEO, ref: '1', title: 'First Missionary Journey', ustrong: '' }],
    ['lug:abel', place('Abel', 'Abel@1Sa.6.18')],
    ['lug:antioch', place('Antioch', 'Antioch@Act.6.5-Gal')],
    ['lug:bethel-gen-12-8', place('Bethel', 'Bethel@Gen.12.8-Zec')],
    ['lug:bethel-jos-19-4', place('Bethel', 'Bethel@Jos.12.16-1Sa')],
    ['lug:emmaus', place('Emmaus', 'Emmaus@Luk.24.13')],
    ['lug:india', place('India', 'India@Est.1.1-Est')],
    ['lug:jerusalem', place('Jerusalem', 'Jerusalem@Jos.10.1-Rev')],
    ['lug:seleucia', place('Seleucia', 'Seleucia@Act.13.4')],
    ['lug:tarsus', place('Tarsus', 'Tarsus@Act.9.11-Act')],
    ['per:paul', { kind: 'person', source: TIPNR, ref: 'Paul@Act.13.9-Rev', title: 'Paul', ustrong: '' }],
  ])
  const geo: NonNullable<XtopicsCore['geo']> = {
    'lug:abel': { lat: 0, lon: 0, sure: 0, form: 1 },
    'lug:antioch': { lat: 3623, lon: 3617, sure: 3, form: 1 },
    'lug:bethel-gen-12-8': { lat: 3192, lon: 3524, sure: 3, form: 1 },
    'lug:bethel-jos-19-4': { lat: 3124, lon: 3484, sure: 1, form: 1 },
    'lug:emmaus': { lat: 3180, lon: 3500, sure: 1, form: 1 },
    'lug:india': { lat: 2200, lon: 7700, sure: 1, form: 2 },
    'lug:jerusalem': { lat: 3178, lon: 3523, sure: 3, form: 1 },
    'lug:seleucia': { lat: 3612, lon: 3592, sure: 3, form: 5 },
    'lug:tarsus': { lat: 3691, lon: 3489, sure: 3, form: 1 },
  }
  const rel = (from: string, type: string, to: string, source: string, confidence: number) => ({ from, to, type, source, confidence })
  const core: XtopicsCore = {
    part: 'core',
    res: [[TIPNR, 'be4191f0'], [OB, '7eb18a5e'], [THEO, '744355c7']],
    coverage: new Map([[TIPNR, { whole: ['act'], partial: [] }], [OB, { whole: [], partial: [] }], [THEO, { whole: ['act'], partial: [] }]]),
    topics,
    occurrences: new Map([...topics.keys()].map((id) => [id, new Map([['act', [2, 2] as [number, number]]])])),
    relations: [rel('per:paul', 'born-in', 'lug:tarsus', THEO, 80)],
    geo,
    routes: [{ event: 'ev:first-missionary-journey', stops: ['lug:antioch', 'lug:seleucia', 'lug:antioch', 'lug:jerusalem', 'lug:antioch'] }],
  }
  const x = xtopicsSegment(core)
  const lang = topicsSegment({
    lang: ES,
    part: 'core',
    res: [[GLT, 'v42']],
    coverage: new Map([[GLT, { whole: ['act'], partial: [] }]]),
    names: {},
    places: {
      names: { 'lug:jerusalem': 'Jerusalén', 'lug:tarsus': 'Tarso' },
      notes: { 'lug:bethel-gen-12-8': 'de Efraín', 'lug:bethel-jos-19-4': 'de Simeón' },
      aliases: { Sion: ['lug:jerusalem'], Luz: ['lug:bethel-gen-12-8'] },
    },
  })
  const write = async (seg: Segment): Promise<Uint8Array> => (await writeSegment(seg)).bytes
  const withX = (t: Record<string, unknown>): Segment => ({ h: x.h, t: { ...x.t, ...t } as Segment['t'] })
  const withPlaces = (places: unknown): Segment => ({ h: lang.h, t: { ...lang.t, places } as Segment['t'] })
  const ids = [...topics.keys()]
  const column = (f: (id: string, i: number) => number, n = ids.length) => ids.slice(0, n).map(f)
  const geoOf = (over: Partial<Record<'lat' | 'lon' | 'sure' | 'form', (id: string, i: number) => number>> = {}, n = ids.length) => {
    const get = (key: 'lat' | 'lon' | 'sure' | 'form') => (id: string, i: number): number => (over[key] !== undefined ? over[key]!(id, i) : (geo[id]?.[key] ?? 0))
    return {
      lat: encodeDeltas(column(get('lat'), n)),
      lon: encodeDeltas(column(get('lon'), n)),
      sure: encodeUvarints(column(get('sure'), n)),
      form: encodeUvarints(column(get('form'), n)),
    }
  }
  const at = (id: string): number => ids.indexOf(id)
  const routeTable = (event: number[], count: number[], stops: number[]) => ({ event: encodeUvarints(event), count: encodeUvarints(count), stops: encodeUvarints(stops) })
  const [ev, ant, sel, jer, abel, paul, tarsus] = [at('ev:first-missionary-journey'), at('lug:antioch'), at('lug:seleucia'), at('lug:jerusalem'), at('lug:abel'), at('per:paul'), at('lug:tarsus')]
  const places = lang.t.places as { names: Record<string, string>; notes: Record<string, string>; aliases: Record<string, string[]> }
  const out = new Map<string, Uint8Array>()
  out.set('mapas/xtopics-core.seg', await write(x))
  out.set('mapas/topics-core-es-419.seg', await write(lang))
  // geo: rejected
  out.set('mapas/geo-columna-corta.seg', await write(withX({ geo: geoOf({}, ids.length - 1) })))
  out.set('mapas/geo-sure-4.seg', await write(withX({ geo: geoOf({ sure: (id) => (id === 'lug:jerusalem' ? 4 : (geo[id]?.sure ?? 0)) }) })))
  out.set('mapas/geo-form-0-en-un-lugar.seg', await write(withX({ geo: geoOf({ form: (id) => (id === 'lug:jerusalem' ? 0 : (geo[id]?.form ?? 0)) }) })))
  out.set('mapas/geo-form-6.seg', await write(withX({ geo: geoOf({ form: (id) => (id === 'lug:jerusalem' ? 6 : (geo[id]?.form ?? 0)) }) })))
  out.set('mapas/geo-valor-en-una-persona.seg', await write(withX({ geo: geoOf({ sure: (id) => (id === 'per:paul' ? 1 : (geo[id]?.sure ?? 0)) }) })))
  out.set('mapas/geo-sin-punto-con-latitud.seg', await write(withX({ geo: geoOf({ lat: (id) => (id === 'lug:abel' ? 1 : (geo[id]?.lat ?? 0)) }) })))
  out.set('mapas/geo-latitud-fuera.seg', await write(withX({ geo: geoOf({ lat: (id) => (id === 'lug:jerusalem' ? 9001 : (geo[id]?.lat ?? 0)) }) })))
  out.set('mapas/geo-longitud-fuera.seg', await write(withX({ geo: geoOf({ lon: (id) => (id === 'lug:india' ? 18001 : (geo[id]?.lon ?? 0)) }) })))
  out.set('mapas/geo-sin-columna.seg', await write(withX({ geo: { lat: geoOf().lat, lon: geoOf().lon, sure: geoOf().sure } })))
  out.set('mapas/geo-no-bytes.seg', await write(withX({ geo: { ...geoOf(), form: [1, 2] } })))
  // geo: a part with a core table
  const part = xtopicsSegment({ part: 'act', occurrences: new Map([['per:paul', [verseId('act', 9, 11)]]]) })
  out.set('mapas/geo-en-parte.seg', await write({ h: { ...part.h, tables: { ...part.h.tables, geo: [1, false] } }, t: { ...part.t, geo: geoOf() } as Segment['t'] }))
  // geo: (0, 0) with a point is valid, and a key the schema does not list is left out
  out.set('mapas/geo-clave-extra.seg', await write(withX({ geo: { ...geoOf({ lat: (id) => (id === 'lug:emmaus' ? 0 : (geo[id]?.lat ?? 0)), lon: (id) => (id === 'lug:emmaus' ? 0 : (geo[id]?.lon ?? 0)) }), accuracy: 'a key a later version adds' } })))
  // routes: rejected
  out.set('mapas/rutas-largos-distintos.seg', await write(withX({ routes: routeTable([ev], [2, 2], [ant, sel, ant, jer]) })))
  out.set('mapas/rutas-paradas-de-mas.seg', await write(withX({ routes: routeTable([ev], [3], [ant, sel, jer, ant]) })))
  out.set('mapas/rutas-una-parada.seg', await write(withX({ routes: routeTable([ev], [1], [ant]) })))
  out.set('mapas/rutas-evento-no-es-evento.seg', await write(withX({ routes: routeTable([paul], [2], [ant, sel]) })))
  out.set('mapas/rutas-parada-no-es-lugar.seg', await write(withX({ routes: routeTable([ev], [2], [ant, paul]) })))
  out.set('mapas/rutas-parada-repetida-seguida.seg', await write(withX({ routes: routeTable([ev], [3], [ant, sel, sel]) })))
  out.set('mapas/rutas-evento-repetido.seg', await write(withX({ routes: routeTable([ev, ev], [2, 2], [ant, sel, ant, jer]) })))
  out.set('mapas/rutas-evento-fuera.seg', await write(withX({ routes: routeTable([ids.length], [2], [ant, sel]) })))
  out.set('mapas/rutas-parada-sin-punto.seg', await write(withX({ routes: routeTable([ev], [2], [abel, tarsus]) })))
  out.set('mapas/rutas-en-parte.seg', await write({ h: { ...part.h, tables: { ...part.h.tables, routes: [1, false] } }, t: { ...part.t, routes: routeTable([ev], [2], [ant, sel]) } as Segment['t'] }))
  out.set('mapas/rutas-clave-extra.seg', await write(withX({ routes: { ...routeTable([ev], [2], [ant, sel]), note: 'a key a later version adds' } })))
  // places: rejected, and accepted
  out.set('mapas/lugares-id-de-persona.seg', await write(withPlaces({ ...places, names: { 'per:paul': 'Pablo', ...places.names } })))
  out.set('mapas/lugares-nota-de-persona.seg', await write(withPlaces({ ...places, notes: { 'per:paul': 'apóstol', ...places.notes } })))
  out.set('mapas/lugares-nombre-vacio.seg', await write(withPlaces({ ...places, names: { ...places.names, 'lug:tarsus': '' } })))
  out.set('mapas/lugares-nota-vacia.seg', await write(withPlaces({ ...places, notes: { ...places.notes, 'lug:bethel-gen-12-8': '' } })))
  out.set('mapas/lugares-alias-desordenado.seg', await write(withPlaces({ ...places, aliases: { ...places.aliases, Betel: ['lug:bethel-jos-19-4', 'lug:bethel-gen-12-8'] } })))
  out.set('mapas/lugares-alias-repetido.seg', await write(withPlaces({ ...places, aliases: { ...places.aliases, Betel: ['lug:bethel-gen-12-8', 'lug:bethel-gen-12-8'] } })))
  out.set('mapas/lugares-alias-sin-ids.seg', await write(withPlaces({ ...places, aliases: { ...places.aliases, Salem: [] } })))
  out.set('mapas/lugares-alias-id-de-persona.seg', await write(withPlaces({ ...places, aliases: { ...places.aliases, Saulo: ['per:paul'] } })))
  out.set('mapas/lugares-alias-vacio.seg', await write(withPlaces({ ...places, aliases: { '': ['lug:jerusalem'], ...places.aliases } })))
  out.set('mapas/lugares-sin-aliases.seg', await write(withPlaces({ names: places.names, notes: places.notes })))
  out.set('mapas/lugares-vacia-y-clave-extra.seg', await write(withPlaces({ names: {}, notes: {}, aliases: {}, descriptions: { 'lug:jerusalem': 'a key a later version adds' } })))
  // basemap: a complement, not a segment (`catalog.md`)
  const base = (doc: Record<string, unknown>): Uint8Array => deflateRaw(encodeDeterministic(doc as never), { level: 9 })
  const good = {
    bbox: [800, 2200, 5200, 4300],
    layer: encodeUvarints([1, 2, 3]),
    count: encodeUvarints([4, 3, 2]),
    x: encodeDeltas([1000, 1500, 1500, 1000, 3500, 3600, 3550, 3500, 3600]),
    y: encodeDeltas([2300, 2300, 2800, 2800, 3200, 3200, 3300, 3000, 3400]),
  }
  const withB = (over: Record<string, unknown>): Uint8Array => base({ ...good, ...over })
  out.set('mapas/mapa-base.basemap', withB({}))
  out.set('mapas/mapa-base-clave-extra.basemap', withB({ name: 'a key a later version adds' }))
  out.set('mapas/mapa-base-cerrado-de-2-puntos.basemap', withB({ count: encodeUvarints([2, 3, 2]), x: encodeDeltas([1000, 1500, 3500, 3600, 3550, 3500, 3600]), y: encodeDeltas([2300, 2300, 3200, 3200, 3300, 3000, 3400]) }))
  out.set('mapas/mapa-base-abierto-de-1-punto.basemap', withB({ count: encodeUvarints([4, 3, 1]), x: encodeDeltas([1000, 1500, 1500, 1000, 3500, 3600, 3550, 3600]), y: encodeDeltas([2300, 2300, 2800, 2800, 3200, 3200, 3300, 3400]) }))
  out.set('mapas/mapa-base-capa-4-se-salta.basemap', withB({ layer: encodeUvarints([1, 4, 3]) }))
  out.set('mapas/mapa-base-punto-fuera.basemap', withB({ x: encodeDeltas([1000, 1500, 1500, 1000, 3500, 3600, 3550, 3500, 5300]) }))
  out.set('mapas/mapa-base-borde-dentro.basemap', withB({ x: encodeDeltas([800, 5200, 5200, 800, 3500, 3600, 3550, 3500, 3600]), y: encodeDeltas([2200, 2200, 4300, 4300, 3200, 3200, 3300, 3000, 3400]) }))
  out.set('mapas/mapa-base-x-corta.basemap', withB({ x: encodeDeltas([1000, 1500, 1500, 1000, 3500, 3600, 3550, 3500]) }))
  out.set('mapas/mapa-base-capas-y-cuentas-distintas.basemap', withB({ count: encodeUvarints([4, 3]) }))
  out.set('mapas/mapa-base-bbox-invertido.basemap', withB({ bbox: [5200, 2200, 800, 4300] }))
  out.set('mapas/mapa-base-bbox-de-3.basemap', withB({ bbox: [800, 2200, 5200] }))
  out.set('mapas/mapa-base-sin-y.basemap', base({ bbox: good.bbox, layer: good.layer, count: good.count, x: good.x }))
  out.set('mapas/mapa-base-no-deflate.basemap', new Uint8Array([1, 2, 3, 4, 5]))
  out.set('mapas/mapa-base-bytes-de-mas.basemap', new Uint8Array([...withB({}), 0]))
  // basemap (Corrección 1): more defects, and what a reader accepts (an empty map, a layer above 3 skipped)
  // CBOR nested 70 levels deep, written by hand (the encoder refuses it): the last key's value 0 is replaced by 70 one-item arrays around 1
  const deepBody = encodeDeterministic({ ...good, zzzzzz: 0 } as never)
  const deep = deflateRaw(new Uint8Array([...deepBody.subarray(0, deepBody.length - 1), ...new Uint8Array(70).fill(0x81), 1]), { level: 9 })
  out.set('mapas/mapa-base-inflado-de-mas.basemap', withB({ pad: new Uint8Array(4_300_000) }))
  out.set('mapas/mapa-base-cortado.basemap', withB({}).subarray(0, withB({}).length - 4))
  out.set('mapas/mapa-base-anidado-de-mas.basemap', deep)
  out.set('mapas/mapa-base-bbox-fuera-del-globo.basemap', withB({ bbox: [800, 2200, 5200, 9100] }))
  out.set('mapas/mapa-base-bbox-texto.basemap', withB({ bbox: 'text' }))
  out.set('mapas/mapa-base-bbox-sur-mayor-que-norte.basemap', withB({ bbox: [800, 4300, 5200, 2200] }))
  // a float in bbox, written by hand (the encoder refuses it): the first element, 800 (0x19 0x03 0x20), becomes the float64 800.5
  const plain = encodeDeterministic(good as never)
  const at800 = plain.findIndex((b, i) => b === 0x19 && plain[i + 1] === 0x03 && plain[i + 2] === 0x20)
  const float = new Uint8Array(8)
  new DataView(float.buffer).setFloat64(0, 800.5, false)
  out.set('mapas/mapa-base-bbox-decimal.basemap', deflateRaw(new Uint8Array([...plain.subarray(0, at800), 0xfb, ...float, ...plain.subarray(at800 + 3)]), { level: 9 }))
  out.set('mapas/mapa-base-capa-texto.basemap', withB({ layer: 'abc' }))
  out.set('mapas/mapa-base-cuerpo-no-es-mapa.basemap', base([1, 2, 3] as never))
  out.set('mapas/mapa-base-y-larga.basemap', withB({ y: encodeDeltas([2300, 2300, 2800, 2800, 3200, 3200, 3300, 3000, 3400, 3500]) }))
  out.set('mapas/mapa-base-cuenta-menor-que-x.basemap', withB({ count: encodeUvarints([3, 3, 2]) }))
  out.set('mapas/mapa-base-capa-0.basemap', withB({ layer: encodeUvarints([0, 2, 3]) }))
  out.set('mapas/mapa-base-sin-capa.basemap', base({ bbox: good.bbox, count: good.count, x: good.x, y: good.y }))
  out.set('mapas/mapa-base-vacio.basemap', withB({ layer: encodeUvarints([]), count: encodeUvarints([]), x: encodeDeltas([]), y: encodeDeltas([]) }))
  // a path of a layer above 3 is skipped whatever its size, but its points still add up and must be inside bbox
  const land4 = [[1000, 2300], [1500, 2300], [1500, 2800], [1000, 2800]]
  const river2 = [[3500, 3200], [3600, 3300]]
  const withLayer4 = (path4: number[][]): Uint8Array =>
    withB({
      layer: encodeUvarints([1, 4, 3]),
      count: encodeUvarints([4, path4.length, 2]),
      x: encodeDeltas([...land4, ...path4, ...river2].map((q) => q[0])),
      y: encodeDeltas([...land4, ...path4, ...river2].map((q) => q[1])),
    })
  out.set('mapas/mapa-base-capa-4-un-punto.basemap', withLayer4([[2000, 2500]]))
  out.set('mapas/mapa-base-capa-4-cuenta-0.basemap', withLayer4([]))
  out.set('mapas/mapa-base-capa-4-punto-fuera.basemap', withLayer4([[2000, 2500], [9900, 2500], [2100, 2600]]))
  out.set('mapas/mapa-base-capa-5-se-salta.basemap', withB({ layer: encodeUvarints([1, 5, 3]) }))
  // roads: a complement, not a segment (`catalog.md`, "The roads complement"): three nodes, two edges (one with two intermediate points, one with none)
  const goodRoads = {
    bbox: [800, 2200, 5200, 4300],
    nx: encodeDeltas([1000, 2000, 3000]),
    ny: encodeDeltas([2300, 3000, 4000]),
    ea: encodeUvarints([0, 1]),
    eb: encodeUvarints([1, 2]),
    km10: encodeUvarints([125, 200]),
    sure: encodeUvarints([3, 1]),
    count: encodeUvarints([2, 0]),
    x: encodeDeltas([1400, 1700]),
    y: encodeDeltas([2500, 2800]),
  }
  const withR = (over: Record<string, unknown>, drop: string[] = []): Uint8Array => {
    const doc: Record<string, unknown> = { ...goodRoads, ...over }
    for (const key of drop) delete doc[key]
    return base(doc)
  }
  out.set('mapas/caminos.roads', withR({}))
  out.set('mapas/caminos-clave-extra.roads', withR({ name: 'a key a later version adds' }))
  out.set('mapas/caminos-sin-tramos.roads', withR({ ea: encodeUvarints([]), eb: encodeUvarints([]), km10: encodeUvarints([]), sure: encodeUvarints([]), count: encodeUvarints([]), x: encodeDeltas([]), y: encodeDeltas([]) }))
  out.set('mapas/caminos-borde-dentro.roads', withR({ nx: encodeDeltas([800, 2000, 5200]), ny: encodeDeltas([2200, 3000, 4300]) }))
  out.set('mapas/caminos-no-deflate.roads', new Uint8Array([1, 2, 3, 4, 5]))
  out.set('mapas/caminos-bytes-de-mas.roads', new Uint8Array([...withR({}), 0]))
  out.set('mapas/caminos-cortado.roads', withR({}).subarray(0, withR({}).length - 4))
  out.set('mapas/caminos-inflado-de-mas.roads', withR({ pad: new Uint8Array(8_400_000) }))
  const deepRoads = encodeDeterministic({ ...goodRoads, zzzzzz: 0 } as never)
  out.set('mapas/caminos-anidado-de-mas.roads', deflateRaw(new Uint8Array([...deepRoads.subarray(0, deepRoads.length - 1), ...new Uint8Array(70).fill(0x81), 1]), { level: 9 }))
  out.set('mapas/caminos-cuerpo-no-es-mapa.roads', base([1, 2, 3] as never))
  for (const key of Object.keys(goodRoads)) out.set(`mapas/caminos-sin-${key}.roads`, withR({}, [key]))
  out.set('mapas/caminos-bbox-invertido.roads', withR({ bbox: [5200, 2200, 800, 4300] }))
  out.set('mapas/caminos-bbox-de-3.roads', withR({ bbox: [800, 2200, 5200] }))
  out.set('mapas/caminos-bbox-fuera-del-globo.roads', withR({ bbox: [800, 2200, 5200, 9100] }))
  out.set('mapas/caminos-bbox-sur-mayor-que-norte.roads', withR({ bbox: [800, 4300, 5200, 2200] }))
  out.set('mapas/caminos-bbox-texto.roads', withR({ bbox: 'text' }))
  // a float in bbox, written by hand (the encoder refuses it): the first element, 800 (0x19 0x03 0x20), becomes the float64 800.5
  const plainRoads = encodeDeterministic(goodRoads as never)
  const roads800 = plainRoads.findIndex((b, i) => b === 0x19 && plainRoads[i + 1] === 0x03 && plainRoads[i + 2] === 0x20)
  const roadsFloat = new Uint8Array(8)
  new DataView(roadsFloat.buffer).setFloat64(0, 800.5, false)
  out.set('mapas/caminos-bbox-decimal.roads', deflateRaw(new Uint8Array([...plainRoads.subarray(0, roads800), 0xfb, ...roadsFloat, ...plainRoads.subarray(roads800 + 3)]), { level: 9 }))
  out.set('mapas/caminos-nx-texto.roads', withR({ nx: 'abc' }))
  out.set('mapas/caminos-nx-ny-distintos.roads', withR({ ny: encodeDeltas([2300, 3000]) }))
  out.set('mapas/caminos-columnas-de-largo-distinto.roads', withR({ ea: encodeUvarints([0]) }))
  out.set('mapas/caminos-nudo-a-fuera-de-rango.roads', withR({ ea: encodeUvarints([3, 1]) }))
  out.set('mapas/caminos-nudo-b-fuera-de-rango.roads', withR({ eb: encodeUvarints([1, 3]) }))
  out.set('mapas/caminos-tramo-a-si-mismo.roads', withR({ eb: encodeUvarints([0, 2]) }))
  out.set('mapas/caminos-sure-0.roads', withR({ sure: encodeUvarints([0, 1]) }))
  out.set('mapas/caminos-sure-4.roads', withR({ sure: encodeUvarints([3, 4]) }))
  out.set('mapas/caminos-km-0.roads', withR({ km10: encodeUvarints([125, 0]) }))
  out.set('mapas/caminos-x-corta.roads', withR({ x: encodeDeltas([1400]) }))
  out.set('mapas/caminos-y-larga.roads', withR({ y: encodeDeltas([2500, 2800, 2900]) }))
  out.set('mapas/caminos-nudo-fuera.roads', withR({ nx: encodeDeltas([1000, 2000, 5300]) }))
  out.set('mapas/caminos-punto-fuera.roads', withR({ x: encodeDeltas([1400, 5300]) }))
  // geo: more defects, and the limits of the globe, which are valid
  const only = (key: 'lat' | 'lon' | 'sure' | 'form', id: string, value: number) => ({ [key]: (i: string) => (i === id ? value : (geo[i]?.[key] ?? 0)) })
  out.set('mapas/geo-latitud-negativa-fuera.seg', await write(withX({ geo: geoOf(only('lat', 'lug:jerusalem', -9001)) })))
  out.set('mapas/geo-longitud-negativa-fuera.seg', await write(withX({ geo: geoOf(only('lon', 'lug:india', -18001)) })))
  out.set('mapas/geo-sin-punto-con-longitud.seg', await write(withX({ geo: geoOf(only('lon', 'lug:abel', 1)) })))
  out.set('mapas/geo-persona-con-forma.seg', await write(withX({ geo: geoOf(only('form', 'per:paul', 1)) })))
  out.set('mapas/geo-persona-con-latitud.seg', await write(withX({ geo: geoOf(only('lat', 'per:paul', 5)) })))
  out.set('mapas/geo-persona-con-longitud.seg', await write(withX({ geo: geoOf(only('lon', 'per:paul', 5)) })))
  const shortColumn = (key: 'lat' | 'lon' | 'sure' | 'form') => {
    const g = geoOf()
    const full = geoOf({}, ids.length - 1)
    return { ...g, [key]: full[key] }
  }
  for (const key of ['lat', 'lon', 'sure', 'form'] as const) out.set(`mapas/geo-columna-${key}-corta.seg`, await write(withX({ geo: shortColumn(key) })))
  out.set('mapas/geo-limites-del-globo.seg', await write(withX({ geo: geoOf({ lat: (i) => (i === 'lug:abel' ? 9000 : i === 'lug:india' ? -9000 : (geo[i]?.lat ?? 0)), lon: (i) => (i === 'lug:abel' ? 18000 : i === 'lug:india' ? -18000 : (geo[i]?.lon ?? 0)), sure: (i) => (i === 'lug:abel' || i === 'lug:india' ? 1 : (geo[i]?.sure ?? 0)) }) })))
  // routes: more defects, and an event with two routes, which is valid
  out.set('mapas/rutas-parada-fuera-de-ids.seg', await write(withX({ routes: routeTable([ev], [2], [ant, ids.length + 3]) })))
  out.set('mapas/rutas-sin-stops.seg', await write(withX({ routes: { event: encodeUvarints([ev]), count: encodeUvarints([2]) } })))
  out.set('mapas/rutas-cuenta-0.seg', await write(withX({ routes: routeTable([ev], [0], []) })))
  out.set('mapas/rutas-paradas-de-menos.seg', await write(withX({ routes: routeTable([ev], [3], [ant, sel]) })))
  out.set('mapas/rutas-dos-rutas-de-un-evento.seg', await write(withX({ routes: routeTable([ev, ev], [2, 3], [ant, sel, ant, jer, sel]) })))
  // places: more defects, and an id the common lacks, which is valid
  const people = { names: { 'per:paul': 'Pablo' }, notes: {}, aliases: {} }
  const topicsPart = topicsSegment({ lang: ES, part: 'act', names: new Map([['lug:jerusalem', [verseId('act', 9, 26)]]]) })
  out.set('mapas/lugares-en-parte.seg', await write({ h: { ...topicsPart.h, tables: { ...topicsPart.h.tables, places: [1, false] } }, t: { ...topicsPart.t, places } as Segment['t'] }))
  out.set('mapas/lugares-sin-names.seg', await write(withPlaces({ notes: places.notes, aliases: places.aliases })))
  out.set('mapas/lugares-sin-notes.seg', await write(withPlaces({ names: places.names, aliases: places.aliases })))
  out.set('mapas/lugares-names-no-es-mapa.seg', await write(withPlaces({ ...places, names: ['Jerusalén'] })))
  out.set('mapas/lugares-valor-no-texto.seg', await write(withPlaces({ ...places, names: { 'lug:tarsus': 5 } })))
  out.set('mapas/personas-con-id-de-lugar.seg', await write({ h: { ...lang.h, tables: { ...lang.h.tables, people: [1, false] } }, t: { ...lang.t, people: { ...people, names: { 'lug:jerusalem': 'Jerusalén' } } } as Segment['t'] }))
  out.set('mapas/lugares-id-desconocido.seg', await write(withPlaces({ ...places, names: { ...places.names, 'lug:not-in-the-common': 'Lugar' } })))
  return out
}

// All the frozen cases

/** The bytes of every frozen file the script builds, by path relative to `spec/tests`. The files of `container/` are not among them. */
export async function buildFrozenCases(): Promise<Map<string, Uint8Array>> {
  const out = new Map<string, Uint8Array>()
  out.set('tito-es419/book.seg', bookOf((await language()).segments).bytes)
  out.set('nota-varios-versiculos/book.seg', await noteOnSeveralVerses())
  const noteMap = await mapOfNote()
  out.set('nota-varios-versiculos/map-core.seg', noteMap.core)
  out.set('nota-varios-versiculos/map-tit.seg', noteMap.tit)
  const strong = await repeatedStrong()
  out.set('strong-repetido/xmap-core.seg', strong.core)
  out.set('strong-repetido/xmap-tit.seg', strong.tit)
  const mixed = await mixedRevisions()
  out.set('revisiones-mixtas/catalog.seg', mixed.catalog)
  out.set('revisiones-mixtas/map-core.seg', mixed.core)
  out.set('revisiones-mixtas/book-rut.seg', mixed.book)
  const signedFiles = await signedCases(mixed.catalog)
  for (const [name, bytes] of signedFiles) out.set(name, bytes)
  out.set('idioma-parcial/map-core.seg', await partialLanguage())
  const { build1, build2 } = await sectionInserted()
  out.set('seccion-insertada/build1.seg', build1)
  out.set('seccion-insertada/build2.seg', build2)
  out.set('articulo-mal-titulado/art.seg', await badlyTitled())
  out.set('articulos-relacionados/art.seg', await relatedArticles())
  out.set('catalogo-parche/catalog.seg', await patchCatalog())
  out.set('tabla-desconocida/future-x.seg', await withTable('future-x', false))
  out.set('tabla-desconocida/future-y.seg', await withTable('future-y', true))
  out.set('topics-local-clave-extra/core.seg', await localWithExtraKey())
  out.set('transferencia-cortada/cut.tcpack', await cutTransfer())
  const local = await bridgeCatalog()
  out.set('paquete-viejo/catalog.seg', local.bytes)
  // A local catalog in a transfer file, read with the keys of case 16 (`transfer.md`, "Receiving", step 2).
  out.set('transferencia-catalogo-local/local.tcpack', writeTransfer({ mode: 'full', catalogs: [local], entries: [], made: MADE, by: BY }))
  out.set('transferencia-catalogo-local/local.keys.json', signedFiles.get('catalog-signed/catalog.keys.json')!)
  const outOfRange = await integerOutOfRange()
  out.set('macula-v2/orig-rut.seg', await maculaV2())
  out.set('obsimg/obsimg.seg', await obsPictures())
  out.set('obs-5m/obs-5m.seg', await obsFiveMovements())
  for (const [name, bytes] of await kinship()) out.set(name, bytes)
  for (const [name, bytes] of await maps()) out.set(name, bytes)
  out.set('entero-fuera-de-rango/header.seg', outOfRange.header)
  out.set('entero-fuera-de-rango/body.seg', outOfRange.body)
  return out
}

// Expected output

/** The canonical text of `item` indented by two spaces from `pad`, as Python's `json.dumps(item, sort_keys=True, indent=2, ensure_ascii=False)` writes it. */
function indented(item: Json, pad: string): string {
  if (typeof item === 'string') return JSON.stringify(item)
  if (typeof item === 'number' || typeof item === 'boolean') return String(item)
  const inner = `${pad}  `
  if (Array.isArray(item)) return item.length === 0 ? '[]' : `[\n${item.map((value) => `${inner}${indented(value, inner)}`).join(',\n')}\n${pad}]`
  const keys = Object.keys(item).sort(compareCodePoints)
  return keys.length === 0 ? '{}' : `{\n${keys.map((key) => `${inner}${JSON.stringify(key)}: ${indented(item[key], inner)}`).join(',\n')}\n${pad}}`
}

/**
 * The text of an `expected.json`: the reader output in the canonical text indented by two spaces (keys sorted by code point, UTF-8 not
 * escaped), with a final line feed; an error object on one line, `{"error": "E_ID"}`. The same bytes as `lp3read.py` prints.
 */
export function expectedText(output: unknown): string {
  const data = sortKeys(output)
  if (typeof data === 'object' && !Array.isArray(data) && Object.keys(data).length === 1 && 'error' in data) return `{"error": ${JSON.stringify(data.error)}}\n`
  return `${indented(data, '')}\n`
}

const expectedName = (name: string): string => name.replace(/\.(seg|tcpack|basemap|roads)$/, '.expected.json')

/** What the reader says of a case file: a `.basemap` or a `.roads` is a complement (`catalog.md`), anything else a segment or a transfer file. */
export async function outputOfFile(name: string, bytes: Uint8Array, options: Parameters<typeof readerOutput>[1] = {}): Promise<unknown> {
  if (name.endsWith('.roads')) return roadsOutput(bytes)
  return name.endsWith('.basemap') ? basemapOutput(bytes) : readerOutput(bytes, options)
}

// Writing and checking

export type Report = { written: string[]; problems: string[] }

const same = (a: Uint8Array, b: Uint8Array): boolean => Buffer.from(a).equals(Buffer.from(b))

/**
 * Builds the frozen cases and writes them under `root` (default: `spec/tests`). A file that exists and differs from what is now built
 * is a problem and is not touched, unless `refreeze`; with `check` nothing is written, and a file that does not exist is a problem too.
 * `written` lists what was written, `problems` what was refused or is missing. Nothing is written for a file that is already as built.
 */
export async function runBuildCases(o: { root?: string; refreeze?: boolean; check?: boolean } = {}): Promise<Report> {
  const root = o.root ?? TESTS_DIR
  const report: Report = { written: [], problems: [] }
  const put = (name: string, data: Uint8Array | string, existing: Uint8Array | undefined, what: string): void => {
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data
    if (existing !== undefined && same(existing, bytes)) return
    if (o.check === true || (existing !== undefined && o.refreeze !== true)) {
      report.problems.push(
        existing === undefined
          ? `${name}: missing (run bun spec/tests/build-cases.ts)`
          : `${name}: frozen, and ${what} now gives other ${typeof data === 'string' ? 'output' : 'bytes'} (${existing.length} bytes on disk, ${bytes.length} now); run with --refreeze to freeze the new ones`,
      )
      return
    }
    mkdirSync(dirname(join(root, name)), { recursive: true })
    writeFileSync(join(root, name), bytes)
    report.written.push(name)
  }
  const built = await buildFrozenCases()
  for (const [name, bytes] of built) {
    const onDisk = (path: string): Uint8Array | undefined => (existsSync(join(root, path)) ? bytesOf(join(root, path)) : undefined)
    put(name, bytes, onDisk(name), 'the builders')
    if (name.endsWith('.keys.json')) continue
    const expected = expectedName(name)
    const keys = built.has(keysName(name)) ? keysFromText(new TextDecoder().decode(built.get(keysName(name)))) : undefined
    put(expected, expectedText((await outputOfFile(name, bytes, keys === undefined ? {} : { trustedKeys: keys })) as Json), onDisk(expected), 'the TypeScript reader')
  }
  return report
}

// The big segments of the sample, for the cross-reader check (`compare.ts --built`): not frozen, no expected file

/** A synthetic Open Bible Story and one note on it, in the shapes the loaders write (`src/build/obs.test.ts`). */
async function obsOfStory(): Promise<BuiltSegment> {
  const OBS = 'unfoldingWord/en/obs'
  const OBS_TN = 'unfoldingWord/en/obs-tn'
  const ref = (key: string, kind: string, stamp: string): ResourceRef => ({ key, stamp, kind, books: [] })
  const refs = [ref(OBS, 'Open Bible Stories', 'v12#2026-01-01T00_00_00Z'), ref(OBS_TN, 'TSV OBS Translation Notes', 'v7#2026-01-02T00_00_00Z')]
  const story = (nn: string, content: Record<string, unknown>): Row => ({ layer: 'sot', key: `obs:${OBS}:${nn}`, value: { content, timestamp: 1, resourceKey: OBS, storyId: nn } })
  const rows: Row[] = [
    story('10', {
      storyNumber: 10,
      title: '10. The plagues',
      sourceReference: 'A Bible story from: Exodus 5-14',
      frames: [
        { frameNumber: 1, imageUrl: 'https://cdn.door43.org/obs/jpg/360px/obs-en-10-01.jpg', text: 'God sent plagues.' },
        { frameNumber: 2, imageUrl: '', text: 'Pharaoh did not listen.' },
      ],
    }),
    story('01', { storyNumber: 1, title: '1. The Creation', sourceReference: null, frames: [{ frameNumber: 1, imageUrl: 'u1', text: 'In the beginning.' }] }),
    {
      layer: 'sot',
      key: `tn:${OBS_TN}:obs:10`,
      value: {
        content: {
          notes: [
            { reference: '10:3', id: 'ab12', tags: '', supportReference: 'rc://*/ta/man/translate/figs-metaphor', quote: 'hardened', occurrence: '1', note: 'A figure.\\nSee [[rc://*/ta/man/translate/figs-simile]].<br>End' },
            { reference: '10:03', id: 'cd34', tags: 'x', supportReference: '', quote: '', occurrence: '0', note: 'padded' },
          ],
        },
        metadata: {},
      },
    },
  ]
  const source: RowSource = {
    async resources() {
      return refs
    },
    async *rows(f: RowFilter) {
      for (const row of rows) {
        const owner = row.key.startsWith('obs:') ? OBS : OBS_TN
        if ((f.resource === undefined || f.resource === owner) && (f.layer === undefined || f.layer === row.layer)) yield row
      }
    },
  }
  const model = await extractObs(source, 'en', [])
  if (model === null) throw new Error('The synthetic story gave no Open Bible Stories')
  return builtSegment(obsSegment(model), '1'.repeat(64))
}

/** The files of `data/topics/` as `buildCommon` takes them: the TIPNR text, the four Theographic files and the OBS closing lines by story. */
function topicsInput() {
  const read = (path: string) => readFileSync(join(DATA, 'topics', path), 'utf8')
  const obs = new Map<number, string>()
  let story = 0
  for (const line of read('obs-refs.txt').split(/\r?\n/)) {
    const header = /^=== (\d+)$/.exec(line)
    if (header) obs.set((story = Number(header[1])), '')
    else if (story > 0) obs.set(story, `${obs.get(story)}${line}\n`)
  }
  const theographic = (name: string) => read(`theographic-subset/${name}.json`)
  return {
    tipnr: read('tipnr-subset.txt'),
    theographic: { events: theographic('events'), verses: theographic('verses'), people: theographic('people'), places: theographic('places') },
    obs,
  }
}

/**
 * The topics of the sample, for `compare.ts --built`: the `xtopics` core and parts `buildCommon` makes from `data/topics/` (with the
 * English tN introduction of Titus for the sections), and a `topics` core and part of es-419 built by hand (no builder of the language
 * topics exists yet). By file name.
 */
export async function topicsSegments(english: RowSource): Promise<Map<string, Uint8Array>> {
  const out = new Map<string, Uint8Array>()
  const common = await buildCommon({ source: english, about: ABOUT, mapLang: 'en', topics: topicsInput() })
  for (const seg of common.segments.filter((s) => s.seg.h.class === 'xtopics')) out.set(`xtopics-${seg.seg.h.part}.seg`, seg.bytes)
  const coverage = new Map([[GLT, { whole: ['tit'], partial: [] as string[] }]])
  const names: Record<string, TopicName[]> = {
    'per:abraham': [['Abraham', 'alignment', 5, ['gen', 'tit']], ['Abrahán', 'list', 1, []]],
    'sec:tit/1': [['Requisitos', 'outline', 1, ['tit']]],
  }
  const local = { 'es-419:tema/la-gracia': { names: ['La gracia'], refs: [[56001001, 56001004]] as [number, number][], related: ['tw:kt/grace'] } }
  const core = { lang: ES, part: 'core' as const, res: [[GLT, 'v42']] as [string, string][], coverage, names, local }
  out.set('topics-core-es-419.seg', (await writeSegment(topicsSegment(core))).bytes)
  const part = { lang: ES, part: 'tit', names: new Map([['per:abraham', [56001001, 56001002]]]) }
  out.set('topics-tit-es-419.seg', (await writeSegment(topicsSegment(part))).bytes)
  return out
}

/**
 * Big segments of the sample, built in memory: the Titus original, the `tw:kt` art group, the lexicon group `G0`, the language catalog,
 * the common catalog, an OBS segment from a synthetic story, and a `full` transfer file of them, whole (`full.tcpack`) and cut in the
 * middle of its last entry (`full-cut.tcpack`). By file name.
 */
export async function buildBigSegments(): Promise<Map<string, Uint8Array>> {
  const built = await language()
  const common = await buildCommon({ source: await originalsOnly(), about: ABOUT })
  const byClass = (cls: string) => built.segments.find((s) => s.seg.h.class === cls)!
  const orig = common.segments[0]
  const obs = await obsOfStory()
  const art = byClass('art')
  const lex = byClass('lex')

  const out = new Map<string, Uint8Array>()
  out.set('orig-tit.seg', orig.bytes)
  out.set('art-tw-kt.seg', art.bytes)
  out.set('lex-G0.seg', lex.bytes)
  out.set('catalog-es-419.seg', built.catalog.bytes)
  out.set('catalog-common.seg', common.catalog.bytes)
  out.set('obs.seg', obs.bytes)
  // The maps: the es-419 map of the sample, and the xmap of Titus from the English fixture
  for (const seg of built.segments.filter((s) => s.seg.h.class === 'map')) out.set(`map-${seg.seg.h.part}.seg`, seg.bytes)
  const english = await partsSource({ list: join(DATA, 'en', 'list.json'), partsDir: PARTS, originals: ORIGINALS_LIST })
  const xmap = await buildXmap({ source: english, origs: [await extractOrig(english, 'tit')], lang: 'en' })
  for (const part of [xmap.core, ...xmap.parts]) out.set(`xmap-${part.part}-en.seg`, (await writeSegment(xmapSegment(part))).bytes)
  for (const [name, bytes] of await topicsSegments(english)) out.set(name, bytes)
  // The index of aligned phrases (optional units): the es-419 sample built again with `aligned: true`; its catalog (with the
  // `optional` units) and one segment per part. The other segments of that build are the ones above (byte-equal), so they are not repeated.
  const withAligned = await buildLanguage({ source: await sample(), lang: ES, registry: {}, about: ABOUT, aligned: true })
  out.set('catalog-es-419-aligned.seg', withAligned.catalog.bytes)
  for (const seg of withAligned.segments.filter((s) => s.seg.h.class === 'aligned')) out.set(`aligned-${String(seg.seg.h.group).replace(/ /g, '_')}.seg`, seg.bytes)
  const whole = writeTransfer({ mode: 'full', catalogs: [built.catalog, common.catalog], entries: [orig, obs, art, lex], made: MADE, by: BY })
  out.set('full.tcpack', whole)
  out.set('full-cut.tcpack', cutMiddleOfLast(whole, lex.bytes.length))
  return out
}

// Command line

async function main(args: string[]): Promise<number> {
  const unknown = args.filter((arg) => arg !== '--refreeze' && arg !== '--check')
  if (unknown.length > 0) {
    console.error(`usage: bun spec/tests/build-cases.ts [--refreeze] [--check]   (unknown: ${unknown.join(' ')})`)
    return 2
  }
  const report = await runBuildCases({ refreeze: args.includes('--refreeze'), check: args.includes('--check') })
  for (const name of report.written) console.log(`written ${name}`)
  for (const problem of report.problems) console.error(problem)
  console.log(report.problems.length === 0 ? `ok: ${report.written.length} files written` : `${report.problems.length} problems: nothing was changed for them`)
  return report.problems.length === 0 ? 0 : 1
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)))

