/**
 * The complement of kind `roads`, version 1: the bytes `spec/catalog.md` ("The roads complement") and `spec/cddl/catalog.cddl` (`roads-v1`)
 * describe, as a {@link Roads}. {@link encodeRoads} writes them and {@link decodeRoads} reads them, rejecting at the first defect; the caller
 * (the app) then dismisses the complement and measures no road. The sha256 of the bytes is the `id` the catalog lists. No Node module is used.
 *
 * Same family as the basemap: a CBOR map compressed with deflate-raw. `{bbox, nx, ny, ea, eb, km10, sure, count, x, y}`: `nx` and `ny` are `deltas`
 * columns of the nodes; `ea`, `eb`, `km10`, `sure` and `count` are uvarints per edge (the nodes it joins, its length in tenths of km, how sure
 * the road is, how many intermediate points its trace has); `x` and `y` are `deltas` columns of those points, edge after edge. Coordinates are
 * degrees x 100. Rejected with `E_INFLATE` (not a complete deflate stream, or more than {@link ROADS_MAX_BYTES} inflated) or `E_BODY` (the
 * rest); `E_LIMIT` for CBOR nested too deep.
 */
import { deflateRaw, Inflate } from 'pako'
import { CborNestingError, type CborValue, decodeCbor, encodeDeterministic } from '../codec/cbor'
import { ColumnError, decodeDeltas, decodeUvarints, encodeDeltas, encodeUvarints } from '../codec/columns'
import { FormatError } from '../codec/errors'
import { hasOwn, isMap } from '../codec/values'
import type { RoadEdge, Roads } from '../model'

/** The most a roads complement inflates to: 8 MiB. */
export const ROADS_MAX_BYTES = 8_388_608

function bad(what: string): never {
  throw new FormatError('E_BODY', `the roads are malformed: ${what}`)
}

type Columns = { bbox: number[]; nx: number[]; ny: number[]; ea: number[]; eb: number[]; km10: number[]; sure: number[]; count: number[]; x: number[]; y: number[] }

/** The checks both directions share. */
function checkShape(c: Columns): void {
  const { bbox, nx, ny, ea, eb, km10, sure, count, x, y } = c
  if (bbox.length !== 4 || !bbox.every((n) => Number.isSafeInteger(n))) bad('bbox is not four integers')
  const [w, s, e, n] = bbox
  if (w > e || s > n) bad('bbox has its west after its east or its south after its north')
  if (w < -18000 || e > 18000 || s < -9000 || n > 9000) bad('bbox is outside the globe')
  if (nx.length !== ny.length) bad('nx and ny have different lengths')
  for (let i = 0; i < nx.length; i++) {
    if (nx[i] < w || nx[i] > e || ny[i] < s || ny[i] > n) bad(`node ${i} is outside bbox`)
  }
  const edges = ea.length
  if (eb.length !== edges || km10.length !== edges || sure.length !== edges || count.length !== edges) bad('ea, eb, km10, sure and count have different lengths')
  let total = 0
  for (let i = 0; i < edges; i++) {
    if (ea[i] >= nx.length || eb[i] >= nx.length) bad(`edge ${i} names a node that does not exist`)
    if (ea[i] === eb[i]) bad(`edge ${i} starts and ends at node ${ea[i]}`)
    if (sure[i] < 1 || sure[i] > 3) bad(`sure[${i}] is ${sure[i]}`)
    if (km10[i] < 1) bad(`km10[${i}] is ${km10[i]}`)
    total += count[i]
  }
  if (x.length !== total || y.length !== total) bad(`x and y have ${x.length} and ${y.length} values, and count adds up to ${total}`)
  for (let i = 0; i < total; i++) {
    if (x[i] < w || x[i] > e || y[i] < s || y[i] > n) bad(`point ${i} is outside bbox`)
  }
}

/** The inflated bytes of a roads complement (the CBOR map); throws `E_BODY` for a model the reader would reject. */
function roadsBody(model: Roads): Uint8Array {
  const edgeAt = (e: RoadEdge, i: number): void => {
    const a = model.nodes[e.a]
    const b = model.nodes[e.b]
    if (!a || !b) return bad(`edge ${i} names a node that does not exist`)
    if (e.points.length < 2) bad(`edge ${i} has fewer than 2 points`)
    const first = e.points[0]
    const last = e.points[e.points.length - 1]
    if (first[0] !== a[0] || first[1] !== a[1] || last[0] !== b[0] || last[1] !== b[1]) bad(`edge ${i} does not start at its node a and end at its node b`)
  }
  model.edges.forEach(edgeAt)
  const inner = model.edges.map((e) => e.points.slice(1, -1))
  const columns: Columns = {
    bbox: [...model.bbox],
    nx: model.nodes.map((p) => p[0]),
    ny: model.nodes.map((p) => p[1]),
    ea: model.edges.map((e) => e.a),
    eb: model.edges.map((e) => e.b),
    km10: model.edges.map((e) => Math.round(e.km * 10)),
    sure: model.edges.map((e) => e.sure as number),
    count: inner.map((p) => p.length),
    x: inner.flatMap((p) => p.map((pt) => pt[0])),
    y: inner.flatMap((p) => p.map((pt) => pt[1])),
  }
  for (const key of ['ea', 'eb', 'km10', 'sure', 'count'] as const) {
    if (!columns[key].every((n) => Number.isSafeInteger(n) && n >= 0)) bad(`${key} has a value that is not a non-negative integer`)
  }
  checkShape(columns)
  return encodeDeterministic({
    bbox: columns.bbox,
    nx: encodeDeltas(columns.nx),
    ny: encodeDeltas(columns.ny),
    ea: encodeUvarints(columns.ea),
    eb: encodeUvarints(columns.eb),
    km10: encodeUvarints(columns.km10),
    sure: encodeUvarints(columns.sure),
    count: encodeUvarints(columns.count),
    x: encodeDeltas(columns.x),
    y: encodeDeltas(columns.y),
  } as unknown as CborValue)
}

/**
 * The bytes of a roads complement: the CBOR map compressed with deflate-raw (pako 2.1.0, level 9). The `id` the catalog lists is the sha256 of **these bytes**, as for
 * every complement (`catalog.md`), so the version of pako and the level are part of the reproducible build.
 */
export function encodeRoads(model: Roads): Uint8Array {
  return deflateRaw(roadsBody(model), { level: 9 })
}

/**
 * The roads a client uses, from the complements of a catalog: the one of kind `roads` and version `"1"` **when exactly one is listed**; with none, with
 * two or more, or with another version, `undefined`. A reader does not reject such a catalog (`catalog.md`).
 */
export function roadsOf<T extends { kind: string; version: string }>(complements: readonly T[] | undefined): T | undefined {
  const all = (complements ?? []).filter((c) => c.kind === 'roads')
  return all.length === 1 && all[0].version === '1' ? all[0] : undefined
}

interface InflateState {
  ended: boolean
  err: number
  strm: { avail_in: number }
}

function inflate(bytes: Uint8Array): Uint8Array {
  const inflator = new Inflate({ raw: true })
  const chunks: Uint8Array[] = []
  let total = 0
  inflator.onData = (chunk) => {
    total += (chunk as Uint8Array).length
    if (total > ROADS_MAX_BYTES) throw new FormatError('E_INFLATE', `the roads inflate to more than ${ROADS_MAX_BYTES} bytes`)
    chunks.push(chunk as Uint8Array)
  }
  let ok: boolean
  try {
    ok = inflator.push(bytes)
  } catch (error) {
    if (error instanceof FormatError) throw error
    throw new FormatError('E_INFLATE', 'the roads do not inflate')
  }
  const state = inflator as unknown as InflateState
  if (!ok || state.err !== 0 || !state.ended) throw new FormatError('E_INFLATE', 'the roads are not a complete deflate stream')
  if (state.strm.avail_in > 0) throw new FormatError('E_INFLATE', 'there are bytes after the deflate stream')
  const out = new Uint8Array(total)
  let at = 0
  for (const chunk of chunks) {
    out.set(chunk, at)
    at += chunk.length
  }
  return out
}

/** The roads the bytes hold. Throws {@link FormatError} (`E_INFLATE`, `E_LIMIT` or `E_BODY`) at the first defect; a key the schema does not list is ignored. */
export function decodeRoads(bytes: Uint8Array): Roads {
  const body = inflate(bytes)
  let value: CborValue
  try {
    value = decodeCbor(body)
  } catch (error) {
    if (error instanceof CborNestingError) throw new FormatError('E_LIMIT', 'the roads are nested too deep')
    if (error instanceof ColumnError) return bad(error.message)
    throw error
  }
  try {
    if (!isMap(value)) bad('it is not a map')
    const m = value as { [key: string]: CborValue }
    for (const key of ['bbox', 'nx', 'ny', 'ea', 'eb', 'km10', 'sure', 'count', 'x', 'y']) if (!hasOwn(m, key)) bad(`there is no "${key}"`)
    const bbox = m.bbox
    if (!Array.isArray(bbox) || !bbox.every((n) => typeof n === 'number')) bad('bbox is not a list of numbers')
    for (const key of ['nx', 'ny', 'ea', 'eb', 'km10', 'sure', 'count', 'x', 'y']) if (!(m[key] instanceof Uint8Array)) bad(`${key} is not a byte string`)
    const columns: Columns = {
      bbox: bbox as number[],
      nx: decodeDeltas(m.nx as Uint8Array),
      ny: decodeDeltas(m.ny as Uint8Array),
      ea: decodeUvarints(m.ea as Uint8Array),
      eb: decodeUvarints(m.eb as Uint8Array),
      km10: decodeUvarints(m.km10 as Uint8Array),
      sure: decodeUvarints(m.sure as Uint8Array),
      count: decodeUvarints(m.count as Uint8Array),
      x: decodeDeltas(m.x as Uint8Array),
      y: decodeDeltas(m.y as Uint8Array),
    }
    checkShape(columns)
    const nodes: [number, number][] = columns.nx.map((px, i) => [px, columns.ny[i]])
    const edges: RoadEdge[] = []
    let at = 0
    columns.ea.forEach((a, i) => {
      const b = columns.eb[i]
      const points: [number, number][] = [nodes[a]]
      for (let k = 0; k < columns.count[i]; k++, at++) points.push([columns.x[at], columns.y[at]])
      points.push(nodes[b])
      edges.push({ a, b, km: columns.km10[i] / 10, sure: columns.sure[i] as 1 | 2 | 3, points })
    })
    const [w, s, e, n] = columns.bbox
    return { bbox: [w, s, e, n], nodes, edges }
  } catch (error) {
    if (error instanceof ColumnError) return bad(error.message)
    throw error
  }
}
