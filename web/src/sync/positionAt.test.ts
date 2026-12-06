import { describe, expect, it } from 'vitest'
import vectorsJson from '../../../fixtures/sync-vectors.json'
import {
  applyTransition,
  positionAt,
  type PlaybackEvent,
  type RoomPlaybackState,
} from './positionAt'

// The same file server/src/clock.rs tests load (TDD §3.6). Format: fixtures/README.md.

interface PositionCase {
  name: string
  kind: 'position'
  note?: string
  state: RoomPlaybackState
  nowMs: number
  expectedPositionMs: number
}

interface TransitionCase {
  name: string
  kind: 'transition'
  note?: string
  state: RoomPlaybackState
  event: PlaybackEvent
  expectedState: RoomPlaybackState
}

interface VectorFile {
  version: number
  description: string
  cases: Array<PositionCase | TransitionCase>
}

// JSON imports widen string literals to `string`, so the unions need a cast.
const vectors = vectorsJson as unknown as VectorFile

const positionCases = vectors.cases.filter((c): c is PositionCase => c.kind === 'position')
const transitionCases = vectors.cases.filter(
  (c): c is TransitionCase => c.kind === 'transition',
)

describe('sync-vectors.json', () => {
  it('is format version 1', () => {
    expect(vectors.version).toBe(1)
  })

  it('contains only known case kinds, with unique names', () => {
    expect(positionCases.length + transitionCases.length).toBe(vectors.cases.length)
    const names = vectors.cases.map((c) => c.name)
    expect(new Set(names).size).toBe(names.length)
  })

  it('holds only safe integers, so i64 and JS numbers agree', () => {
    const walk = (v: unknown, path: string): void => {
      if (typeof v === 'number') {
        expect(Number.isSafeInteger(v), `${path} = ${v}`).toBe(true)
      } else if (v !== null && typeof v === 'object') {
        for (const [k, child] of Object.entries(v)) walk(child, `${path}.${k}`)
      }
    }
    walk(vectors.cases, 'cases')
  })
})

describe('positionAt', () => {
  it.each(positionCases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    expect(positionAt(c.state, c.nowMs)).toBe(c.expectedPositionMs)
  })
})

describe('applyTransition', () => {
  it.each(transitionCases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    const input = structuredClone(c.state)
    const next = applyTransition(c.state, c.event)

    expect(next).toEqual(c.expectedState)
    // Pure: the input state is never mutated.
    expect(c.state).toEqual(input)
    // Version is monotonic: +1 on an effective transition, unchanged on a no-op.
    const changed = JSON.stringify(c.expectedState) !== JSON.stringify(c.state)
    expect(next.version).toBe(c.state.version + (changed ? 1 : 0))
  })
})
