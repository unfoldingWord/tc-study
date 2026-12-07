/**
 * `roadTrip`: the shortest way between a list of places by the ancient roads (`diseno-caminos.md`). Pure and synchronous: it reads no pack. The caller
 * passes the {@link Roads} network its app downloaded and the {@link PlaceRef}s that `placeQuery`, `route` or `passagePlaces` give. No Node module here.
 */
import type { Roads } from '@bt-synergy/language-pack-v3'
import { ClientError } from '../errors'
import { distance, MEASURABLE, type PlaceRef, travelDaysMixed } from './geo'

/** Beyond this distance from a stop to the nearest road, the legs that touch the stop are straight lines (about one day on foot). */
export const MAX_ACCESS_KM = 25
export { ROAD_FACTORS } from './geo'

type Days = { low: number; high: number }

/** A leg of the trip, between two measurable stops that follow each other. */
export type RoadLeg = {
  /** The `lug:` id of the place of departure. */
  from: string
  /** The `lug:` id of the place of arrival. */
  to: string
  /** `true`: the leg follows roads. `false`: no usable road, and the whole leg is a straight line. */
  onRoad: boolean
  /** Km by road (0 when `onRoad` is false). Not rounded. */
  roadKm: number
  /** Km off the road: the two accesses (place to road, road to place), or the whole straight line when `onRoad` is false. */
  offKm: number
  /** `roadKm + offKm`. */
  km: number
  /** Km in a straight line between the two places, to compare. */
  straightKm: number
  /** The lowest certainty of the roads used (1 hypothetical, 2 conjectured, 3 certain); absent when no road was used. Not the certainty of the places. */
  roadSure?: 1 | 2 | 3
  /** The trace in degrees `[lon, lat]`, from the place of departure to the place of arrival, accesses included. */
  path: [number, number][]
  /** Absent under the same rules as `Trip.days`: a place with `sure` below 2, or the two places under 3 km apart (`near`). */
  days?: { foot: Days; horse: Days }
  near: boolean
}

export type RoadWarning =
  | { kind: 'far-from-road'; place: string; km: number }
  | { kind: 'no-point'; place: string }
  | { kind: 'no-path'; from: string; to: string }

export type RoadTrip = {
  /** One leg per pair of measurable stops that follow each other, in input order. */
  legs: RoadLeg[]
  /** The sum of the km of the legs. */
  km: number
  /**
   * Computed once over the totals (the summed `roadKm` and `offKm` of the legs that are not `near`), not by adding the days of each leg. Absent when a leg
   * lacks days because of the certainty of its places, when every leg is `near`, or when there are no legs.
   */
  days?: { foot: Days; horse: Days }
  warnings: RoadWarning[]
}

export type RoadOptions = {
  /** Beyond this distance to the road, the legs of the stop go in a straight line with a warning. Default {@link MAX_ACCESS_KM}. */
  maxAccessKm?: number
}

type Pt = [number, number]
type Arc = { to: number; km: number; sure: 1 | 2 | 3; pts: Pt[] }
/** A measurable stop: its place, its point, and where it hangs on the network (`node`, and the access trace). */
type Stop = { ref: PlaceRef; at: Pt; access: number; snap?: Snap; node: number }
/** The nearest point on an edge: segment `seg` of its trace, fraction `t` along it, the point and its distance in km. */
type Snap = { edge: number; seg: number; t: number; point: Pt; km: number }

const RAD = Math.PI / 180
const hav = (a: Pt, b: Pt): number => distance({ lon: a[0], lat: a[1] }, { lon: b[0], lat: b[1] }).km
const deg = (p: [number, number]): Pt => [p[0] / 100, p[1] / 100]
const same = (a: Pt, b: Pt): boolean => a[0] === b[0] && a[1] === b[1]

function dedupe(path: Pt[]): Pt[] {
  const out: Pt[] = []
  for (const p of path) if (out.length === 0 || !same(out[out.length - 1], p)) out.push(p)
  return out
}

/** The nearest point of any segment of any edge: projected in a local plane (x = lon x cos(lat of the stop), y = lat), measured with haversine. */
function nearest(trace: Pt[][], at: Pt): Snap | undefined {
  const c = Math.cos(at[1] * RAD)
  let best: Snap | undefined
  for (let e = 0; e < trace.length; e++) {
    const pts = trace[e]
    for (let i = 0; i + 1 < pts.length; i++) {
      const p = pts[i]
      const q = pts[i + 1]
      const dx = (q[0] - p[0]) * c
      const dy = q[1] - p[1]
      const l2 = dx * dx + dy * dy
      let t = l2 === 0 ? 0 : (((at[0] - p[0]) * c) * dx + (at[1] - p[1]) * dy) / l2
      t = Math.min(1, Math.max(0, t))
      const point: Pt = t === 0 ? p : t === 1 ? q : [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t]
      const km = hav(at, point)
      if (best === undefined || km < best.km) best = { edge: e, seg: i, t, point, km }
    }
  }
  return best
}

/** A binary min-heap of `[priority, node]`. */
class Heap {
  private a: [number, number][] = []
  get size(): number {
    return this.a.length
  }
  push(x: [number, number]): void {
    const a = this.a
    a.push(x)
    let i = a.length - 1
    while (i > 0) {
      const p = (i - 1) >> 1
      if (a[p][0] <= a[i][0]) break
      ;[a[p], a[i]] = [a[i], a[p]]
      i = p
    }
  }
  pop(): [number, number] {
    const a = this.a
    const top = a[0]
    const last = a.pop() as [number, number]
    if (a.length > 0) {
      a[0] = last
      let i = 0
      for (;;) {
        const l = 2 * i + 1
        const r = l + 1
        let m = i
        if (l < a.length && a[l][0] < a[m][0]) m = l
        if (r < a.length && a[r][0] < a[m][0]) m = r
        if (m === i) break
        ;[a[m], a[i]] = [a[i], a[m]]
        i = m
      }
    }
    return top
  }
}

/** The arcs used from `from` to `to` with the least km, or `undefined` when the network does not join them. */
function shortest(graph: Arc[][], from: number, to: number): Arc[] | undefined {
  const dist = new Map<number, number>([[from, 0]])
  const prev = new Map<number, { node: number; arc: Arc }>()
  const heap = new Heap()
  heap.push([0, from])
  while (heap.size > 0) {
    const [d, u] = heap.pop()
    if (d > (dist.get(u) ?? Infinity)) continue
    if (u === to) break
    for (const arc of graph[u] ?? []) {
      const nd = d + arc.km
      if (nd < (dist.get(arc.to) ?? Infinity)) {
        dist.set(arc.to, nd)
        prev.set(arc.to, { node: u, arc })
        heap.push([nd, arc.to])
      }
    }
  }
  if (!dist.has(to)) return undefined
  const arcs: Arc[] = []
  for (let n = to; n !== from; ) {
    const p = prev.get(n) as { node: number; arc: Arc }
    arcs.push(p.arc)
    n = p.node
  }
  return arcs.reverse()
}

/**
 * The trip through `stops` by the roads of `roads`. A stop without a point (`sure` 0, no `lat`/`lon`) or of form 2 or 3 is skipped with `no-point`; the legs
 * join the measurable stops in input order, so a place may come back (A, B, A). Each stop hangs on the nearest point of any segment of any road (that point
 * splits the road in two), and each leg takes the shortest way by km. A stop farther than `maxAccessKm` from the roads, or two stops the network does not
 * join, make a straight leg with a warning; a network with no edges (or none with two points) has no road to be far from: no `far-from-road`, and every leg is a
 * straight line with `no-path`, so that every `km` of a warning and of a leg is finite; two stops whose accesses sum to the straight line or more make a straight leg without one; nothing about the data throws. Throws `E_ARG` only with fewer than two stops.
 */
export function roadTrip(roads: Roads, stops: PlaceRef[], options?: RoadOptions): RoadTrip {
  if (!Array.isArray(stops) || stops.length < 2) throw new ClientError('E_ARG', 'a road trip needs at least two stops')
  const maxAccess = options?.maxAccessKm ?? MAX_ACCESS_KM
  const warnings: RoadWarning[] = []
  const measurable: Stop[] = []
  for (const ref of stops) {
    if (ref.lat === undefined || ref.lon === undefined || ref.sure === 0 || !MEASURABLE.has(ref.form)) {
      warnings.push({ kind: 'no-point', place: ref.id })
      continue
    }
    measurable.push({ ref, at: [ref.lon, ref.lat], access: Infinity, node: -1 })
  }
  const out: RoadTrip = { legs: [], km: 0, warnings }
  if (measurable.length < 2) return out

  // The network in degrees, and where each stop hangs on it
  const trace = roads.edges.map((e) => e.points.map(deg))
  const nodeAt = roads.nodes.map(deg)
  for (const s of measurable) {
    s.snap = nearest(trace, s.at)
    if (s.snap !== undefined) s.access = s.snap.km
  }
  const warned = new Set<string>()
  // A network with no segment (no edges, or edges of under two points) has nothing to be far from: no stop has a snap, its access stays Infinity and is never reported
  const empty = measurable.every((s) => s.snap === undefined)
  for (const s of measurable) {
    if (s.snap !== undefined && s.access > maxAccess && !warned.has(s.ref.id)) {
      warned.add(s.ref.id)
      warnings.push({ kind: 'far-from-road', place: s.ref.id, km: s.access })
    }
  }

  // The graph: the real nodes, plus one virtual node per stop that falls inside an edge, which splits that edge
  const graph: Arc[][] = nodeAt.map(() => [])
  const virtual = new Map<number, Stop[]>()
  for (const s of measurable) {
    const sn = s.snap
    if (sn === undefined || s.access > maxAccess) continue
    const e = roads.edges[sn.edge]
    const last = trace[sn.edge].length - 2
    if (sn.seg === 0 && sn.t === 0) s.node = e.a
    else if (sn.seg === last && sn.t === 1) s.node = e.b
    else {
      s.node = graph.length
      graph.push([])
      const list = virtual.get(sn.edge) ?? []
      list.push(s)
      virtual.set(sn.edge, list)
    }
  }
  roads.edges.forEach((e, i) => {
    const pts = trace[i]
    if (pts.length < 2) return
    const cum = [0]
    for (let k = 1; k < pts.length; k++) cum.push(cum[k - 1] + hav(pts[k - 1], pts[k]))
    const total = cum[cum.length - 1]
    type Mark = { pos: number; seg: number; point: Pt; node: number }
    const marks: Mark[] = [{ pos: 0, seg: 0, point: pts[0], node: e.a }]
    const inside = (virtual.get(i) ?? [])
      .map((s): Mark => {
        const sn = s.snap as Snap
        return { pos: cum[sn.seg] + hav(pts[sn.seg], sn.point), seg: sn.seg, point: sn.point, node: s.node }
      })
      .sort((x, y) => x.pos - y.pos)
    marks.push(...inside, { pos: total, seg: pts.length - 2, point: pts[pts.length - 1], node: e.b })
    for (let m = 0; m + 1 < marks.length; m++) {
      const from = marks[m]
      const to = marks[m + 1]
      const piece = dedupe([from.point, ...pts.slice(from.seg + 1, to.seg + 1), to.point])
      const pieceKm = marks.length === 2 ? e.km : total > 0 ? (e.km * (to.pos - from.pos)) / total : 0
      graph[from.node].push({ to: to.node, km: pieceKm, sure: e.sure, pts: piece })
      graph[to.node].push({ to: from.node, km: pieceKm, sure: e.sure, pts: [...piece].reverse() })
    }
  })

  const accessPoint = (s: Stop): Pt => (s.snap as Snap).point
  const sureKinds = { low: false }
  const sum = { roadKm: 0, offKm: 0, legs: 0 }
  for (let k = 0; k + 1 < measurable.length; k++) {
    const a = measurable[k]
    const b = measurable[k + 1]
    const straightKm = hav(a.at, b.at)
    const near = straightKm < 3
    const leg: RoadLeg = { from: a.ref.id, to: b.ref.id, onRoad: false, roadKm: 0, offKm: straightKm, km: straightKm, straightKm, path: dedupe([a.at, b.at]), near }
    // two close stops both off the road: when the two accesses are no shorter than the straight line, the leg is that line
    if (empty) warnings.push({ kind: 'no-path', from: a.ref.id, to: b.ref.id })
    else if (a.node >= 0 && b.node >= 0 && a.access + b.access < straightKm) {
      const arcs = shortest(graph, a.node, b.node)
      if (arcs === undefined) warnings.push({ kind: 'no-path', from: a.ref.id, to: b.ref.id })
      else {
        const roadKm = arcs.reduce((x, arc) => x + arc.km, 0)
        const offKm = a.access + b.access
        leg.onRoad = true
        leg.roadKm = roadKm
        leg.offKm = offKm
        leg.km = roadKm + offKm
        if (arcs.length > 0) leg.roadSure = Math.min(...arcs.map((arc) => arc.sure)) as 1 | 2 | 3
        leg.path = dedupe([a.at, accessPoint(a), ...arcs.flatMap((arc) => arc.pts), accessPoint(b), b.at])
      }
    }
    if (!near) {
      if (a.ref.sure < 2 || b.ref.sure < 2) sureKinds.low = true
      else {
        leg.days = {
          foot: travelDaysMixed({ roadKm: leg.roadKm, offKm: leg.offKm }, 'foot'),
          horse: travelDaysMixed({ roadKm: leg.roadKm, offKm: leg.offKm }, 'horse'),
        }
        sum.roadKm += leg.roadKm
        sum.offKm += leg.offKm
        sum.legs++
      }
    }
    out.legs.push(leg)
    out.km += leg.km
  }
  if (!sureKinds.low && sum.legs > 0) {
    out.days = { foot: travelDaysMixed(sum, 'foot'), horse: travelDaysMixed(sum, 'horse') }
  }
  return out
}
