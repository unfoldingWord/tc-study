import { describe, expect, test } from 'bun:test'
import type { Roads } from '@bt-synergy/language-pack-v3'
import { ClientError } from '../errors'
import { distance, travelDays, travelDaysMixed, type PlaceRef } from './geo'
import { roadTrip } from './roads'

const km = (a: [number, number], b: [number, number]): number => distance({ lon: a[0] / 100, lat: a[1] / 100 }, { lon: b[0] / 100, lat: b[1] / 100 }).km

// Component 1: n0 -(sure 3)- n1 -(sure 2)- n2.  Component 2: n3 - n4.  Coordinates are degrees x 100.
const nodes: [number, number][] = [[3500, 3000], [3600, 3000], [3600, 3100], [3800, 3000], [3900, 3000]]
const e01: [number, number][] = [[3500, 3000], [3550, 3000], [3600, 3000]]
const e12: [number, number][] = [[3600, 3000], [3600, 3100]]
const e34: [number, number][] = [[3800, 3000], [3900, 3000]]
const len = (p: [number, number][]): number => p.slice(1).reduce((s, q, i) => s + km(p[i], q), 0)
const roads: Roads = {
  bbox: [3000, 2500, 4000, 3500],
  nodes,
  edges: [
    { a: 0, b: 1, km: len(e01), sure: 3, points: e01 },
    { a: 1, b: 2, km: len(e12), sure: 2, points: e12 },
    { a: 3, b: 4, km: len(e34), sure: 3, points: e34 },
  ],
}

const at = (id: string, lon: number, lat: number, extra: Partial<PlaceRef> = {}): PlaceRef => ({ id, name: id, lon, lat, sure: 3, form: 1, ...extra })
const n0 = at('lug:n0', 35, 30)
const n1 = at('lug:n1', 36, 30)
const n2 = at('lug:n2', 36, 31)
const n3 = at('lug:n3', 38, 30)

describe('travelDaysMixed', () => {
  test('road km use 1.0 and 1.1, off-road km the land factors', () => {
    expect(travelDaysMixed({ roadKm: 300, offKm: 0 }, 'foot')).toEqual({ low: 10, high: 11 })
    expect(travelDaysMixed({ roadKm: 0, offKm: 300 }, 'foot')).toEqual(travelDays(300, 'foot'))
    expect(travelDaysMixed({ roadKm: 0, offKm: 300 }, 'horse')).toEqual(travelDays(300, 'horse'))
    expect(travelDaysMixed({ roadKm: 10, offKm: 0 }, 'foot')).toEqual({ low: 0, high: 1 })
  })
})

describe('roadTrip', () => {
  test('a stop on a node and a stop 5 km off an edge', () => {
    const off = at('lug:off', 36 + 5 / (111.19 * Math.cos((30.5 * Math.PI) / 180)), 30.5)
    const t = roadTrip(roads, [n1, off])
    const l = t.legs[0]
    expect(l.onRoad).toBe(true)
    expect(l.offKm).toBeGreaterThan(4.9)
    expect(l.offKm).toBeLessThan(5.1)
    expect(l.km).toBeCloseTo(l.roadKm + l.offKm, 9)
    expect(l.roadKm).toBeCloseTo(len(e12) / 2, 0)
    expect(t.km).toBeCloseTo(l.km, 9)
  })

  test('A to B to A gives two equal legs, the second path reversed', () => {
    const t = roadTrip(roads, [n0, n2, n0])
    expect(t.legs).toHaveLength(2)
    expect(t.legs[1].km).toBeCloseTo(t.legs[0].km, 9)
    expect(t.legs[1].path).toEqual([...t.legs[0].path].reverse())
    expect(t.legs[0].roadKm).toBeCloseTo(len(e01) + len(e12), 6)
  })

  test('two stops on the same edge use only the part between them', () => {
    const a = at('lug:a', 35.2, 30)
    const b = at('lug:b', 35.8, 30)
    const l = roadTrip(roads, [a, b]).legs[0]
    expect(l.onRoad).toBe(true)
    expect(l.roadKm).toBeLessThan(len(e01))
    expect(l.roadKm).toBeCloseTo(km([3520, 3000], [3580, 3000]), 1)
    expect(l.offKm).toBeLessThan(0.5)
  })

  test('a stop far outside the roads gives one far-from-road warning and straight legs, no exception', () => {
    const far = at('lug:far', -6.3, 30)
    const t = roadTrip(roads, [n0, far, n1])
    expect(t.warnings.filter((w) => w.kind === 'far-from-road')).toHaveLength(1)
    expect(t.warnings[0]).toMatchObject({ kind: 'far-from-road', place: 'lug:far' })
    expect(t.legs).toHaveLength(2)
    for (const l of t.legs) {
      expect(l.onRoad).toBe(false)
      expect(l.roadKm).toBe(0)
      expect(l.offKm).toBeCloseTo(l.straightKm, 9)
      expect(l.path).toHaveLength(2)
    }
  })

  test('an edge stored a to b walked from b to a starts at the departure place', () => {
    const l = roadTrip(roads, [n1, n0]).legs[0]
    expect(l.path[0]).toEqual([36, 30])
    expect(l.path[l.path.length - 1]).toEqual([35, 30])
    expect(l.roadKm).toBeCloseTo(len(e01), 6)
  })

  test('stops on different components give no-path and a straight line', () => {
    const t = roadTrip(roads, [n0, n3])
    expect(t.warnings).toEqual([{ kind: 'no-path', from: 'lug:n0', to: 'lug:n3' }])
    expect(t.legs[0].onRoad).toBe(false)
    expect(t.legs[0].path).toEqual([[35, 30], [38, 30]])
    expect(t.legs[0].offKm).toBeCloseTo(t.legs[0].straightKm, 9)
  })

  test('near legs have no days, and the trip days count the others', () => {
    const c = at('lug:c', 35, 30.018)
    const t = roadTrip(roads, [n0, c, n2])
    expect(t.legs[0].near).toBe(true)
    expect(t.legs[0].days).toBeUndefined()
    expect(t.legs[1].near).toBe(false)
    expect(t.legs[1].days).toBeDefined()
    expect(t.days?.foot).toEqual(travelDaysMixed({ roadKm: t.legs[1].roadKm, offKm: t.legs[1].offKm }, 'foot'))
    expect(t.km).toBeCloseTo(t.legs[0].km + t.legs[1].km, 9)
  })

  test('a stop without a point is skipped and its neighbours are joined', () => {
    const x = { id: 'lug:x', name: 'x', sure: 0, form: 1 } as PlaceRef
    const t = roadTrip(roads, [n0, x, n2])
    expect(t.warnings).toContainEqual({ kind: 'no-point', place: 'lug:x' })
    expect(t.legs).toHaveLength(1)
    expect(t.legs[0]).toMatchObject({ from: 'lug:n0', to: 'lug:n2' })
    const area = at('lug:area', 36, 30, { form: 2 })
    expect(roadTrip(roads, [n0, area, n2]).warnings).toContainEqual({ kind: 'no-point', place: 'lug:area' })
  })

  test('a stop with sure 1 gives a leg without days and no trip days', () => {
    const t = roadTrip(roads, [n0, at('lug:u', 36, 31, { sure: 1 })])
    expect(t.legs[0].days).toBeUndefined()
    expect(t.days).toBeUndefined()
  })

  test('roadSure is the lowest sure of the edges used', () => {
    expect(roadTrip(roads, [n0, n1]).legs[0].roadSure).toBe(3)
    expect(roadTrip(roads, [n0, n2]).legs[0].roadSure).toBe(2)
  })

  test('E_ARG with fewer than two stops; two stops without points give no legs', () => {
    expect(() => roadTrip(roads, [n0])).toThrow(ClientError)
    expect(() => roadTrip(roads, [])).toThrow(ClientError)
    const x = { id: 'lug:x', name: 'x', sure: 0, form: 1 } as PlaceRef
    const y = { id: 'lug:y', name: 'y', sure: 0, form: 1 } as PlaceRef
    const t = roadTrip(roads, [x, y])
    expect(t.legs).toEqual([])
    expect(t.km).toBe(0)
    expect(t.days).toBeUndefined()
  })
})
