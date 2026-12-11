/**
 * What a wheel event means on the board. Browsers send touchpad gestures as
 * wheel events too: two fingers sliding come as small, often fractional deltas
 * (horizontal ones included), and a pinch comes with `ctrlKey` set. A mouse
 * wheel comes in notches of about 100 pixels, or in lines.
 */
export type WheelIntent = { kind: 'pan'; dx: number; dy: number } | { kind: 'zoom'; factor: number }

/** Zoom per mouse notch, as before touchpads were told apart. */
const NOTCH_FACTOR = 1.1
/** A touchpad gesture keeps its kind while its events keep coming. */
const GESTURE_GAP_MS = 150
/** Below this a vertical delta can't be a mouse notch. */
const NOTCH_MIN = 50

interface WheelLike {
  deltaX: number
  deltaY: number
  deltaMode: number
  ctrlKey: boolean
  metaKey: boolean
  timeStamp: number
}

/** Remembers the last touchpad event, so a fast flick isn't taken for a notch. */
export function createWheelReader() {
  let lastTouchpadAt = -Infinity

  return (event: WheelLike): WheelIntent => {
    const { deltaX, deltaY, deltaMode, timeStamp } = event
    const looksLikeTouchpad =
      deltaMode === 0 && (deltaX !== 0 || Math.abs(deltaY) < NOTCH_MIN || !Number.isInteger(deltaY))
    const touchpad =
      looksLikeTouchpad || (deltaMode === 0 && timeStamp - lastTouchpadAt < GESTURE_GAP_MS)

    if (touchpad) lastTouchpadAt = timeStamp

    // Pinch (or Ctrl + wheel): zoom by how far the fingers moved.
    if (event.ctrlKey || event.metaKey) {
      if (!touchpad) return { kind: 'zoom', factor: deltaY < 0 ? NOTCH_FACTOR : 1 / NOTCH_FACTOR }

      return { kind: 'zoom', factor: Math.exp(-clamp(deltaY, 25) * 0.01) }
    }

    if (touchpad) return { kind: 'pan', dx: -deltaX, dy: -deltaY }

    // Mouse wheel: zoom in notches, as it always has.
    return { kind: 'zoom', factor: deltaY < 0 ? NOTCH_FACTOR : 1 / NOTCH_FACTOR }
  }
}

function clamp(value: number, limit: number): number {
  return Math.max(-limit, Math.min(limit, value))
}
