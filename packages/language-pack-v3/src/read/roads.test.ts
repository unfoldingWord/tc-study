import { describe, expect, test } from 'bun:test'
import { deflateRaw } from 'pako'
import { encodeDeterministic, type CborValue } from '../codec/cbor'
import { encodeDeltas, encodeUvarints } from '../codec/columns'
import { FormatError } from '../codec/errors'
import type { Roads } from '../model'
import { decodeRoads, encodeRoads, ROADS_MAX_BYTES, roadsOf } from './roads'

const model: Roads = {
  bbox: [800, 2200, 5200, 4300],
  nodes: [
    [1000, 2300],
    [2000, 3000],
    [3000, 4000],
  ],
  edges: [
    {
      a: 0,
      b: 1,
      km: 12.5,
      sure: 3,
      points: [
        [1000, 2300],
        [1400, 2500],
        [1700, 2800],
        [2000, 3000],
      ],
    },
    {
      a: 1,
      b: 2,
      km: 20,
      sure: 1,
      points: [
        [2000, 3000],
        [3000, 4000],
      ],
    },
  ],
}

const good = {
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
const build = (over: Record<string, unknown>, drop: string[] = []): Uint8Array => {
  const doc: Record<string, unknown> = { ...good, ...over }
  for (const k of drop) delete doc[k]
  return deflateRaw(encodeDeterministic(doc as unknown as CborValue), { level: 9 })
}
const message = (bytes: Uint8Array): string | undefined => {
  try {
    decodeRoads(bytes)
  } catch (error) {
    if (error instanceof FormatError) return error.message
    throw error
  }
  return undefined
}
const code = (bytes: Uint8Array): string | undefined => {
  try {
    decodeRoads(bytes)
  } catch (error) {
    if (error instanceof FormatError) return error.code
    throw error
  }
  return undefined
}

describe('roads', () => {
  test('round trip', () => {
    expect(decodeRoads(encodeRoads(model))).toEqual(model)
  })
  test('the handwritten good map decodes to the model', () => {
    expect(decodeRoads(build({}))).toEqual(model)
  })
  test('encodeRoads is deterministic', () => {
    expect(encodeRoads(model)).toEqual(encodeRoads(structuredClone(model)))
  })
  test('roadsOf', () => {
    const c = (kind: string, version: string) => ({ kind, version })
    expect(roadsOf([c('basemap', '1'), c('roads', '1')])).toEqual(c('roads', '1'))
    expect(roadsOf([c('basemap', '1')])).toBeUndefined()
    expect(roadsOf(undefined)).toBeUndefined()
    expect(roadsOf([c('roads', '1'), c('roads', '1')])).toBeUndefined()
    expect(roadsOf([c('roads', '2')])).toBeUndefined()
  })

  describe('rejections', () => {
    test('not deflate', () => expect(code(new Uint8Array([1, 2, 3, 4, 5]))).toBe('E_INFLATE'))
    test('bytes after the deflate stream', () => expect(code(new Uint8Array([...build({}), 0]))).toBe('E_INFLATE'))
    test('inflates over the cap', () => expect(code(build({ pad: new Uint8Array(ROADS_MAX_BYTES + 1) }))).toBe('E_INFLATE'))
    test('a key missing', () => {
      for (const key of Object.keys(good)) expect(code(build({}, [key]))).toBe('E_BODY')
    })
    test('not a map', () => expect(code(deflateRaw(encodeDeterministic([1, 2, 3] as never), { level: 9 }))).toBe('E_BODY'))
    test('edge columns of different lengths', () => {
      expect(code(build({ ea: encodeUvarints([0]) }))).toBe('E_BODY')
      expect(code(build({ eb: encodeUvarints([1]) }))).toBe('E_BODY')
      expect(code(build({ km10: encodeUvarints([125]) }))).toBe('E_BODY')
      expect(code(build({ sure: encodeUvarints([3]) }))).toBe('E_BODY')
      expect(code(build({ count: encodeUvarints([2]) }))).toBe('E_BODY')
    })
    test('nx and ny of different lengths', () => expect(code(build({ ny: encodeDeltas([2300, 3000]) }))).toBe('E_BODY'))
    test('a node index out of range', () => {
      expect(code(build({ ea: encodeUvarints([3, 1]) }))).toBe('E_BODY')
      expect(code(build({ eb: encodeUvarints([1, 3]) }))).toBe('E_BODY')
    })
    test('an edge from a node to itself', () => {
      expect(code(build({ eb: encodeUvarints([0, 2]) }))).toBe('E_BODY')
      expect(message(build({ eb: encodeUvarints([0, 2]) }))).toContain('starts and ends at node 0')
    })
    test('sure 0 or 4', () => {
      expect(code(build({ sure: encodeUvarints([0, 1]) }))).toBe('E_BODY')
      expect(code(build({ sure: encodeUvarints([3, 4]) }))).toBe('E_BODY')
    })
    test('km10 of 0', () => expect(code(build({ km10: encodeUvarints([125, 0]) }))).toBe('E_BODY'))
    test('x and y of another length than count adds up to', () => {
      expect(code(build({ x: encodeDeltas([1400]) }))).toBe('E_BODY')
      expect(code(build({ y: encodeDeltas([2500, 2800, 2900]) }))).toBe('E_BODY')
    })
    test('a node or a point outside bbox', () => {
      expect(code(build({ nx: encodeDeltas([1000, 2000, 5300]) }))).toBe('E_BODY')
      expect(code(build({ x: encodeDeltas([1400, 5300]) }))).toBe('E_BODY')
    })
    test('a bad bbox', () => {
      expect(code(build({ bbox: [5200, 2200, 800, 4300] }))).toBe('E_BODY')
      expect(code(build({ bbox: [800, 2200, 5200] }))).toBe('E_BODY')
    })
    test('nested too deep', () => {
      const body = encodeDeterministic({ ...good, zzzzzz: 0 } as never)
      const deep = deflateRaw(new Uint8Array([...body.subarray(0, body.length - 1), ...new Uint8Array(70).fill(0x81), 1]), { level: 9 })
      expect(code(deep)).toBe('E_LIMIT')
    })
    test('an extra key is ignored', () => expect(decodeRoads(build({ name: 'later' }))).toEqual(model))
  })

  describe('encodeRoads rejects what the reader would', () => {
    const thrown = (m: Roads): string | undefined => {
      try {
        encodeRoads(m)
      } catch (error) {
        if (error instanceof FormatError) return error.code
        throw error
      }
      return undefined
    }
    const edit = (f: (m: Roads) => void): Roads => {
      const m = structuredClone(model)
      f(m)
      return m
    }
    test('a point outside bbox', () => expect(thrown(edit((m) => (m.edges[0].points[1] = [9000, 2500])))).toBe('E_BODY'))
    test('a node outside bbox', () => expect(thrown(edit((m) => (m.nodes[2] = [9000, 4000])))).toBe('E_BODY'))
    test('a node index out of range', () => expect(thrown(edit((m) => (m.edges[1].b = 7)))).toBe('E_BODY'))
    test('an edge to itself', () => {
      // points stay valid (they start and end at node 1), so only the a == b rule can reject it
      const m = edit((x) => ((x.edges[1].b = 1), (x.edges[1].points[1] = [2000, 3000])))
      expect(thrown(m)).toBe('E_BODY')
      expect(() => encodeRoads(m)).toThrow('starts and ends at node 1')
    })
    test('sure 4', () => expect(thrown(edit((m) => (m.edges[0].sure = 4 as never)))).toBe('E_BODY'))
    test('km 0', () => expect(thrown(edit((m) => (m.edges[0].km = 0)))).toBe('E_BODY'))
    test('fewer than 2 points', () => expect(thrown(edit((m) => (m.edges[1].points = [[2000, 3000]])))).toBe('E_BODY'))
    test('does not start at a', () => expect(thrown(edit((m) => (m.edges[0].points[0] = [1001, 2300])))).toBe('E_BODY'))
    test('does not end at b', () => expect(thrown(edit((m) => (m.edges[0].points[3] = [2001, 3000])))).toBe('E_BODY'))
  })
})
