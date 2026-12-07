/**
 * The `roads` complement (`spec/catalog.md`, "The roads complement"; `spec/ids.md`, "Builder rules: roads"): the Roman roads of Itiner-e (GeoJSON,
 * EPSG:3395) cut to the rectangle of the first map, made a graph (nodes where roads meet, edges between them with their length and how sure the road
 * is) and simplified. The rules are those of `ids.md`, in the order of the comments below. No Node module is used.
 */
import type { RoadEdge, Roads } from '../model'
import { encodeRoads } from '../read/roads'
import { sha256 } from '../codec/sha256'
import { BASEMAP_BBOX, clipLine, simplifyLine } from './basemap'

type Pt = [number, number]

/** The tolerance of the simplification, degrees (the smallest of the three measured with a compressed size of 1 MB or less). */
export const ROADS_TOLERANCE = 0.005

/** The `roads` complement of the common catalog (`spec/catalog.md`): what the catalog says of it. */
export const ROADS_LICENSE = 'CC BY 4.0 (Itiner-e static version 2024, v1.3, 2025-09-15; credit: Itiner-e)'

/** `Segment_s` of Itiner-e to `sure`. */
const SURE: Record<string, 1 | 2 | 3> = { Certain: 3, Conjectured: 2, Hypothetical: 1 }

const A = 6378137
const E2 = 0.0066943799901413165
const E = Math.sqrt(E2)

/** Rule 0: a point of EPSG:3395 (World Mercator, ellipsoidal, WGS84, metres) as `[lon, lat]` degrees, the latitude found by iteration. */
export function mercatorInverse(x: number, y: number): Pt {
  const t = Math.exp(-y / A)
  let phi = Math.PI / 2 - 2 * Math.atan(t)
  for (let i = 0; i < 12; i++) {
    const s = E * Math.sin(phi)
    phi = Math.PI / 2 - 2 * Math.atan(t * Math.pow((1 - s) / (1 + s), E / 2))
  }
  return [(x / A) * (180 / Math.PI), phi * (180 / Math.PI)]
}

/** Great-circle distance in km (haversine, mean radius 6371.0088 km). */
function haversine(a: Pt, b: Pt): number {
  const r = Math.PI / 180
  const dl = (b[0] - a[0]) * r
  const dp = (b[1] - a[1]) * r
  const h = Math.sin(dp / 2) ** 2 + Math.cos(a[1] * r) * Math.cos(b[1] * r) * Math.sin(dl / 2) ** 2
  return 2 * 6371.0088 * Math.asin(Math.sqrt(h))
}
const lengthKm = (line: Pt[]): number => {
  let s = 0
  for (let i = 1; i < line.length; i++) s += haversine(line[i - 1], line[i])
  return s
}
/** Degrees x 100 as `Math.round` of the float64 product, a negative zero as 0. */
const r100 = (v: number): number => {
  const r = Math.round(v * 100)
  return r === 0 ? 0 : r
}
const keyOf = (p: Pt): string => `${r100(p[0])},${r100(p[1])}`

type Piece = { pts: Pt[]; sure: 1 | 2 | 3 }
type Raw = { a: Pt; b: Pt; km10: number; sure: 1 | 2 | 3; points: Pt[] }

/**
 * The roads of the GeoJSON of Itiner-e (`itinere_roads.geojson`): the model and the bytes of the complement. `tolerance` is the simplification in degrees
 * ({@link ROADS_TOLERANCE}); `report` gets one line with the counts. `clippedKm` is the length of the clipped pieces before anything is split or dropped
 * (a check that the graph kept the roads). Throws `Error` for a GeoJSON that is not a collection of lines, or a `Segment_s` that is not known.
 */
export function buildRoads(geojson: Uint8Array, tolerance: number, report: string[]): { model: Roads; bytes: Uint8Array; id: Uint8Array; clippedKm: number } {
  const parsed = JSON.parse(new TextDecoder().decode(geojson)) as { features?: { properties?: Record<string, unknown>; geometry?: { type: string; coordinates: number[][][] | number[][] } | null }[] }
  if (!Array.isArray(parsed.features)) throw new Error('the roads GeoJSON has no features')

  // Rules 0 and 1: to degrees (the height dropped), then cut to the rectangle.
  const pieces: Piece[] = []
  for (const f of parsed.features) {
    const g = f.geometry
    if (!g) continue
    const lines = g.type === 'MultiLineString' ? (g.coordinates as number[][][]) : g.type === 'LineString' ? [g.coordinates as number[][]] : []
    const raw = String(f.properties?.Segment_s)
    const sure = SURE[raw]
    if (sure === undefined) throw new Error(`the roads GeoJSON has a Segment_s that is not known: ${raw}`)
    for (const line of lines) {
      const deg = line.map((c): Pt => mercatorInverse(c[0], c[1]))
      for (const run of clipLine(deg)) pieces.push({ pts: run, sure })
    }
  }
  const clippedKm = pieces.reduce((s, p) => s + lengthKm(p.pts), 0)

  // Rule 2: the node set, the rounded endpoints of all the pieces, once, before any split.
  const nodeSet = new Set<string>()
  for (const p of pieces) {
    nodeSet.add(keyOf(p.pts[0]))
    nodeSet.add(keyOf(p.pts[p.pts.length - 1]))
  }

  // Rules 3 and 4: split at the interior points that are nodes (one pass); a loop is split at its farthest point.
  const split: Piece[] = []
  for (const p of pieces) {
    const subs: Pt[][] = []
    let cur: Pt[] = [p.pts[0]]
    for (let i = 1; i < p.pts.length; i++) {
      cur.push(p.pts[i])
      if (i < p.pts.length - 1 && nodeSet.has(keyOf(p.pts[i]))) {
        subs.push(cur)
        cur = [p.pts[i]]
      }
    }
    subs.push(cur)
    for (const s of subs) {
      if (s.length >= 3 && keyOf(s[0]) === keyOf(s[s.length - 1])) {
        let far = 1
        let best = -1
        for (let i = 1; i < s.length - 1; i++) {
          const d = haversine(s[0], s[i])
          if (d > best) {
            best = d
            far = i
          }
        }
        split.push({ pts: s.slice(0, far + 1), sure: p.sure }, { pts: s.slice(far), sure: p.sure })
      } else split.push({ pts: s, sure: p.sure })
    }
  }

  // Rules 5 and 6: the length of the unrounded clipped points, then simplify, round and drop repeats and the edges that close on a node.
  const raws: Raw[] = []
  for (const p of split) {
    const km10 = Math.max(1, Math.round(lengthKm(p.pts) * 10))
    const points: Pt[] = []
    for (const q of simplifyLine(p.pts, tolerance)) {
      const r: Pt = [r100(q[0]), r100(q[1])]
      const last = points[points.length - 1]
      if (!last || last[0] !== r[0] || last[1] !== r[1]) points.push(r)
    }
    if (points.length < 2) continue
    const a = points[0]
    const b = points[points.length - 1]
    if (a[0] === b[0] && a[1] === b[1]) continue
    raws.push({ a, b, km10, sure: p.sure, points })
  }

  // Rule 7: the nodes numbered by (lon, lat), each edge with a < b, the edges sorted, the points compared as text.
  const nodeKeys = new Map<string, Pt>()
  for (const e of raws) {
    nodeKeys.set(`${e.a[0]},${e.a[1]}`, e.a)
    nodeKeys.set(`${e.b[0]},${e.b[1]}`, e.b)
  }
  const nodes = [...nodeKeys.values()].sort((p, q) => p[0] - q[0] || p[1] - q[1])
  const index = new Map(nodes.map((n, i) => [`${n[0]},${n[1]}`, i]))
  const edges = raws.map((e) => {
    let a = index.get(`${e.a[0]},${e.a[1]}`)!
    let b = index.get(`${e.b[0]},${e.b[1]}`)!
    let points = e.points
    if (a > b) {
      ;[a, b] = [b, a]
      points = points.slice().reverse()
    }
    return { a, b, km10: e.km10, sure: e.sure, points, text: JSON.stringify(points) }
  })
  edges.sort((x, y) => x.a - y.a || x.b - y.b || x.km10 - y.km10 || x.sure - y.sure || (x.text < y.text ? -1 : x.text > y.text ? 1 : 0))

  const model: Roads = {
    bbox: [...BASEMAP_BBOX],
    nodes,
    edges: edges.map((e): RoadEdge => ({ a: e.a, b: e.b, km: e.km10 / 10, sure: e.sure, points: e.points })),
  }
  const bytes = encodeRoads(model)
  const id = sha256(bytes) // the id of a complement is the sha256 of its file bytes, so pako 2.1.0 at level 9 is part of the build
  const points = model.edges.reduce((n, e) => n + e.points.length, 0)
  report.push(`roads: ${nodes.length} nodes, ${edges.length} edges, ${points} points, ${bytes.length} bytes`)
  return { model, bytes, id, clippedKm }
}
