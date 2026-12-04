import { beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import type { Roads } from '@bt-synergy/language-pack-v3'
import { buildRoads, ROADS_TOLERANCE } from '../../../language-pack-v3/src/build/roads'
import type { PlaceRef } from './geo'
import { roadTrip, type RoadTrip } from './roads'

// The real Itiner-e GeoJSON (same location rule as the builder's own real-data test). Skipped when the file is missing.
const REAL = process.env.ITINERE_GEOJSON ?? new URL('../../../../../tcs-roads-data/itinere_roads.geojson', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')

// Fixed coordinates (no built xtopics catalog is available to this test), sure 3, form 1.
const place = (id: string, name: string, lon: number, lat: number): PlaceRef => ({ id, name, lon, lat, sure: 3, form: 1 })
const JERUSALEM = place('lug:jerusalem', 'Jerusalem', 35.2345, 31.7767)
const DAMASCUS = place('lug:damascus', 'Damascus', 36.3064, 33.5131)
const ANTIOCH = place('lug:antioch', 'Antioch (Syria)', 36.1606, 36.2025)
const TARSUS = place('lug:tarsus', 'Tarsus', 34.8954, 36.9177)
const BABYLON = place('lug:babylon', 'Babylon', 44.4206, 32.5422)

describe.skipIf(!existsSync(REAL))('roadTrip on the real Itiner-e network', () => {
  let roads: Roads
  beforeAll(() => {
    roads = buildRoads(new Uint8Array(readFileSync(REAL)), ROADS_TOLERANCE, []).model
  }, 300_000)

  const show = (name: string, t: RoadTrip): void => {
    const l = t.legs[0]
    console.log(`${name}: km=${l.km.toFixed(1)} straightKm=${l.straightKm.toFixed(1)} roadKm=${l.roadKm.toFixed(1)} offKm=${l.offKm.toFixed(1)} onRoad=${l.onRoad} foot=${JSON.stringify(l.days?.foot)} warnings=${JSON.stringify(t.warnings)}`)
  }

  test('Jerusalem to Damascus follows roads, between 1.0 and 1.4 times the straight line', () => {
    const t = roadTrip(roads, [JERUSALEM, DAMASCUS])
    show('Jerusalem-Damascus', t)
    expect(t.legs.length).toBe(1)
    const l = t.legs[0]
    expect(l.onRoad).toBe(true)
    expect(l.km).toBeGreaterThanOrEqual(l.straightKm)
    expect(l.km).toBeLessThanOrEqual(l.straightKm * 1.4)
    expect(t.warnings).toEqual([])
  })

  test('Antioch to Tarsus follows roads (round the Gulf of Iskenderun, so no ratio is asserted)', () => {
    const t = roadTrip(roads, [ANTIOCH, TARSUS])
    show('Antioch-Tarsus', t)
    expect(t.legs[0].onRoad).toBe(true)
  })

  test('Jerusalem to Babylon: a far-from-road warning for Babylon and a straight-line leg, no exception', () => {
    const t = roadTrip(roads, [JERUSALEM, BABYLON])
    show('Jerusalem-Babylon', t)
    const l = t.legs[0]
    expect(l.onRoad).toBe(false)
    expect(l.roadKm).toBe(0)
    expect(l.offKm).toBeCloseTo(l.straightKm, 6)
    expect(l.km).toBeCloseTo(l.straightKm, 6)
    const w = t.warnings.find((x) => x.kind === 'far-from-road')
    expect(w).toBeDefined()
    if (w?.kind === 'far-from-road') {
      expect(w.place).toBe(BABYLON.id)
      expect(w.km).toBeGreaterThan(25)
    }
  })
})
