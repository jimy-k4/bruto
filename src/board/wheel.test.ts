import { describe, expect, it } from 'vitest'
import { createWheelReader } from './wheel'

const wheel = (init: Partial<WheelEvent>) =>
  ({
    deltaX: 0,
    deltaY: 0,
    deltaMode: 0,
    ctrlKey: false,
    metaKey: false,
    timeStamp: 0,
    ...init,
  }) as WheelEvent

describe('createWheelReader', () => {
  it('zooms in notches with a mouse wheel', () => {
    const read = createWheelReader()

    expect(read(wheel({ deltaY: -100 }))).toEqual({ kind: 'zoom', factor: 1.1 })
    expect(read(wheel({ deltaY: 120, timeStamp: 500 }))).toEqual({ kind: 'zoom', factor: 1 / 1.1 })
    expect(read(wheel({ deltaY: 3, deltaMode: 1, timeStamp: 900 }))).toEqual({
      kind: 'zoom',
      factor: 1 / 1.1,
    })
  })

  it('pans with two fingers on a touchpad, both ways', () => {
    const read = createWheelReader()

    expect(read(wheel({ deltaX: 4, deltaY: 12 }))).toEqual({ kind: 'pan', dx: -4, dy: -12 })
    expect(read(wheel({ deltaY: 7.5, timeStamp: 1000 }))).toEqual({ kind: 'pan', dx: -0, dy: -7.5 })
  })

  it('keeps a fast flick as a pan while the gesture lasts', () => {
    const read = createWheelReader()

    read(wheel({ deltaY: 20, timeStamp: 0 }))
    expect(read(wheel({ deltaY: 100, timeStamp: 16 })).kind).toBe('pan')
    expect(read(wheel({ deltaY: 100, timeStamp: 1000 })).kind).toBe('zoom')
  })

  it('zooms smoothly with a pinch', () => {
    const read = createWheelReader()
    const zoomIn = read(wheel({ deltaY: -5, ctrlKey: true }))
    const zoomOut = read(wheel({ deltaY: 5, ctrlKey: true, timeStamp: 16 }))

    expect(zoomIn.kind === 'zoom' && zoomIn.factor).toBeCloseTo(Math.exp(0.05))
    expect(zoomOut.kind === 'zoom' && zoomOut.factor).toBeCloseTo(Math.exp(-0.05))
  })

  it('keeps Ctrl + mouse wheel in notches', () => {
    expect(createWheelReader()(wheel({ deltaY: -100, ctrlKey: true }))).toEqual({
      kind: 'zoom',
      factor: 1.1,
    })
  })
})
