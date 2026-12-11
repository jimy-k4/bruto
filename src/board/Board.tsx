import { useEffect, useMemo, useRef, useState } from 'react'
import type { CrossLink, GhostZone, Note, Point, Workspace } from '../types'
import type { LinkedNoteInfo } from '../domain/crossLinks'
import { projectEnvironments } from '../domain/environments'
import { useI18n } from '../i18n'
import { ConnectionLayer } from './ConnectionLayer'
import { GhostArrows, GhostZones, type GhostZoneHandlers } from './GhostZones'
import { NoteCard, type NoteCardHandlers, type NoteFlash } from './NoteCard'
import { noteRect, rectsOverlap, resizedWidth, type NoteSizes, type Rect } from './geometry'
import type { BoardViewApi } from './useBoardView'
import { useStableCallback } from '../ui/useStableCallback'
import { createWheelReader } from './wheel'
import type { ZoneState } from '../workspace/ghostZones'

export interface BoardCallbacks {
  /** Replaces the selection. `open` also opens the note editor. */
  onSelect: (ids: string[], options?: { open?: boolean; focusEditor?: boolean }) => void
  onToggleSelect: (id: string) => void
  onClearSelection: () => void
  onRaise: (ids: string[]) => void
  onMove: (positions: Map<string, Point>) => void
  onMoveEnd: () => void
  onMoveBy: (ids: string[], delta: Point) => void
  /** Changes a note's width; `onMoveEnd` closes the drag, as for a move. */
  onResize: (id: string, width: number) => void
  /** Copies notes in place for an Alt+drag; returns each original's copy. */
  onDuplicateForDrag: (ids: string[]) => Map<string, string>
  onConnectingChange: (id: string | null) => void
  onConnect: (from: string, to: string) => void
  onSelectConnection: (id: string | null) => void
  onDeleteConnection: (id: string) => void
  /** Follows a link to a note in another project. */
  onOpenLink: (link: CrossLink) => void
  onMoveZone: (zone: string, offset: Point) => void
  onMoveZoneEnd: () => void
  /** Goes to a ghost zone's project, at one of its notes. */
  onOpenGhost: (zone: GhostZone, noteId: string) => void
  onRefreshZone: (zone: GhostZone) => void
}

interface BoardProps extends BoardCallbacks {
  workspace: Workspace
  view: BoardViewApi
  canvasRef: React.RefObject<HTMLDivElement | null>
  sizes: NoteSizes
  observe: (id: string, element: HTMLElement) => () => void
  selectedIds: string[]
  connectingFrom: string | null
  selectedConnectionId: string | null
  flash: { ids: string[]; kind: Exclude<NoteFlash, null> } | null
  /** Notes found by the board search; `null` when nothing is being searched. */
  matchIds: Set<string> | null
  /** Linked notes in other projects, as read from them. */
  linkInfo: Map<string, LinkedNoteInfo>
  /** How each ghost zone's copy stands this session. */
  zoneStates: Map<string, ZoneState>
}

/** A drag becomes a move only after this many screen pixels; below it, it's a click. */
const DRAG_THRESHOLD = 4
const KEYBOARD_STEP = 10
const KEYBOARD_BIG_STEP = 50

interface Marquee {
  start: Point
  end: Point
  additive: boolean
}

export function Board(props: BoardProps) {
  const { t } = useI18n()
  const {
    workspace,
    view,
    canvasRef,
    sizes,
    selectedIds,
    connectingFrom,
    selectedConnectionId,
    flash,
    matchIds,
  } = props
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const [marquee, setMarquee] = useState<Marquee | null>(null)
  const selected = useMemo(() => new Set(selectedIds), [selectedIds])
  // Stable between updates (the project's own list, or the defaults): cards stay memoised.
  const environments = projectEnvironments(workspace)

  // Handlers read the latest props without changing identity, so memoised
  // cards don't re-render on every board update.
  const latest = useRef(props)
  /** Set on pointer down: focus that comes from a click must not re-select. */
  const focusFromPointer = useRef(false)

  useEffect(() => {
    latest.current = props
  })

  const canvasPoint = (event: { clientX: number; clientY: number }): Point => {
    const rect = canvasRef.current!.getBoundingClientRect()

    return { x: event.clientX - rect.left, y: event.clientY - rect.top }
  }

  // Wheel zoom needs a non-passive listener to stop the page from zooming too.
  // The touchpad sends its gestures as wheel events: two fingers pan, a pinch zooms.
  const { zoomAround, panBy } = view

  useEffect(() => {
    const canvas = canvasRef.current

    if (!canvas) return

    const readWheel = createWheelReader()

    const onWheel = (event: WheelEvent) => {
      event.preventDefault()

      const intent = readWheel(event)

      if (intent.kind === 'pan') {
        panBy(intent.dx, intent.dy)

        return
      }

      const rect = canvas.getBoundingClientRect()

      zoomAround(intent.factor, {
        x: event.clientX - rect.left,
        y: event.clientY - rect.top,
      })
    }

    canvas.addEventListener('wheel', onWheel, { passive: false })

    return () => canvas.removeEventListener('wheel', onWheel)
  }, [canvasRef, zoomAround, panBy])

  const connectVia = useStableCallback((id: string) => {
    const current = latest.current

    current.onSelectConnection(null)

    if (!current.connectingFrom) {
      current.onConnectingChange(id)
    } else if (current.connectingFrom === id) {
      current.onConnectingChange(null)
    } else {
      current.onConnect(current.connectingFrom, id)
      current.onConnectingChange(null)
    }
  })

  const handleNotePointerDown = useStableCallback(
    (event: React.PointerEvent<HTMLElement>, note: Note) => {
      const current = latest.current

      event.stopPropagation()

      if (event.button === 1) {
        event.preventDefault()
        connectVia(note.id)
        return
      }

      if (event.button !== 0) return

      if (current.connectingFrom && current.connectingFrom !== note.id) {
        current.onConnect(current.connectingFrom, note.id)
        current.onConnectingChange(null)
        return
      }

      current.onSelectConnection(null)

      const element = event.currentTarget
      const additive = event.shiftKey || event.ctrlKey || event.metaKey
      const group =
        current.selectedIds.length > 1 && current.selectedIds.includes(note.id)
          ? current.selectedIds
          : [note.id]

      const start = { x: event.clientX, y: event.clientY }
      let origins = new Map(
        current.workspace.notes
          .filter((item) => group.includes(item.id))
          .map((item) => [item.id, { x: item.x, y: item.y }]),
      )

      let moved = false

      focusFromPointer.current = true
      element.setPointerCapture(event.pointerId)

      const move = (moveEvent: PointerEvent) => {
        const dx = moveEvent.clientX - start.x
        const dy = moveEvent.clientY - start.y

        if (!moved) {
          if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return

          moved = true

          // Alt as the drag starts: the drag carries copies, and the originals stay where they were.
          if (moveEvent.altKey || event.altKey) {
            const copies = latest.current.onDuplicateForDrag(group)

            origins = new Map([...origins].map(([id, origin]) => [copies.get(id) ?? id, origin]))
            setDraggingId(copies.get(note.id) ?? note.id)
          } else {
            current.onRaise(group)
            setDraggingId(note.id)
          }
        }

        const zoom = view.zoom
        const positions = new Map<string, Point>()

        origins.forEach((origin, id) => {
          positions.set(id, { x: origin.x + dx / zoom, y: origin.y + dy / zoom })
        })

        latest.current.onMove(positions)
      }

      const end = () => {
        focusFromPointer.current = false
        element.removeEventListener('pointermove', move)
        element.removeEventListener('pointerup', end)
        element.removeEventListener('pointercancel', end)

        if (moved) {
          setDraggingId(null)
          latest.current.onMoveEnd()
          return
        }

        // It was a click.
        const now = latest.current

        if (additive) {
          now.onToggleSelect(note.id)
        } else if (!(now.selectedIds.length > 1 && now.selectedIds.includes(note.id))) {
          now.onSelect([note.id], { open: true })
        }
      }

      element.addEventListener('pointermove', move)
      element.addEventListener('pointerup', end)
      element.addEventListener('pointercancel', end)
    },
  )

  const handleResizeStart = useStableCallback(
    (event: React.PointerEvent<HTMLElement>, note: Note) => {
      // Any other press on the edge is a press on the note: a middle click connects it.
      if (event.button !== 0 || latest.current.connectingFrom) return

      event.stopPropagation()

      const handle = event.currentTarget
      const card = handle.parentElement!
      const startX = event.clientX
      const startWidth = card.offsetWidth
      const limit = textWidth(card)
      let resizing = false

      focusFromPointer.current = true
      handle.setPointerCapture(event.pointerId)

      const move = (moveEvent: PointerEvent) => {
        const dx = moveEvent.clientX - startX

        if (!resizing && Math.abs(dx) < DRAG_THRESHOLD) return

        resizing = true

        const now = latest.current

        now.onResize(note.id, resizedWidth(startWidth + dx / now.view.zoom, limit))
      }

      const end = () => {
        focusFromPointer.current = false
        handle.removeEventListener('pointermove', move)
        handle.removeEventListener('pointerup', end)
        handle.removeEventListener('pointercancel', end)

        if (resizing) latest.current.onMoveEnd()
      }

      handle.addEventListener('pointermove', move)
      handle.addEventListener('pointerup', end)
      handle.addEventListener('pointercancel', end)
    },
  )

  // Stable like the cards' handlers: zones don't re-render on every board update.
  const ghostHandlers = useMemo<GhostZoneHandlers>(
    () => ({
      observe: props.observe,
      screenToWorld: (clientX, clientY) => latest.current.view.screenToWorld(clientX, clientY),
      onMove: (project, offset) => latest.current.onMoveZone(project, offset),
      onMoveEnd: () => latest.current.onMoveZoneEnd(),
      onOpen: (zone, noteId) => latest.current.onOpenGhost(zone, noteId),
      onRefresh: (zone) => latest.current.onRefreshZone(zone),
      isConnecting: () => latest.current.connectingFrom !== null,
      onConnectVia: connectVia,
    }),
    [props.observe, connectVia],
  )

  const handlers = useMemo<NoteCardHandlers>(
    () => ({
      observe: props.observe,
      onOpenLink: (link: CrossLink) => latest.current.onOpenLink(link),
      onPointerDown: handleNotePointerDown,
      onResizeStart: handleResizeStart,
      onDoubleClick: (event, note) => {
        event.stopPropagation()
        latest.current.onSelect([note.id], { open: true })
      },
      onFocus: (note) => {
        // A click selects on pointer up (it may be a drag or a Shift+click);
        // any other focus (Tab, a script) selects right away.
        if (focusFromPointer.current) {
          focusFromPointer.current = false
          return
        }

        const current = latest.current

        if (!current.selectedIds.includes(note.id)) current.onSelect([note.id])
      },
      onKeyDown: (event, note) => {
        if (event.target !== event.currentTarget) return

        const current = latest.current

        if (event.key === 'Enter') {
          event.preventDefault()
          current.onSelect([note.id], { open: true, focusEditor: true })
          return
        }

        if (event.key === ' ') {
          event.preventDefault()
          current.onToggleSelect(note.id)
          return
        }

        const step = event.shiftKey ? KEYBOARD_BIG_STEP : KEYBOARD_STEP
        const deltas: Record<string, Point> = {
          ArrowLeft: { x: -step, y: 0 },
          ArrowRight: { x: step, y: 0 },
          ArrowUp: { x: 0, y: -step },
          ArrowDown: { x: 0, y: step },
        }

        const delta = deltas[event.key]

        if (delta && !event.ctrlKey && !event.altKey && !event.metaKey) {
          event.preventDefault()

          const ids = current.selectedIds.includes(note.id) ? current.selectedIds : [note.id]

          current.onMoveBy(ids, delta)
        }
      },
    }),
    [props.observe, handleNotePointerDown, handleResizeStart],
  )

  const startCanvasGesture = (event: React.PointerEvent<HTMLDivElement>) => {
    const canvas = event.currentTarget

    if (event.button === 1) {
      event.preventDefault()

      let last = { x: event.clientX, y: event.clientY }

      canvas.setPointerCapture(event.pointerId)
      canvas.classList.add('is-panning')

      const move = (moveEvent: PointerEvent) => {
        view.panBy(moveEvent.clientX - last.x, moveEvent.clientY - last.y)
        last = { x: moveEvent.clientX, y: moveEvent.clientY }
      }

      const end = () => {
        canvas.classList.remove('is-panning')
        canvas.removeEventListener('pointermove', move)
        canvas.removeEventListener('pointerup', end)
        canvas.removeEventListener('pointercancel', end)
      }

      canvas.addEventListener('pointermove', move)
      canvas.addEventListener('pointerup', end)
      canvas.addEventListener('pointercancel', end)

      return
    }

    if (event.button !== 0) return

    const start = canvasPoint(event)
    const additive = event.shiftKey || event.ctrlKey || event.metaKey
    let current: Marquee = { start, end: start, additive }

    canvas.setPointerCapture(event.pointerId)
    setMarquee(current)

    const move = (moveEvent: PointerEvent) => {
      current = { ...current, end: canvasPoint(moveEvent) }
      setMarquee(current)
    }

    const end = () => {
      canvas.removeEventListener('pointermove', move)
      canvas.removeEventListener('pointerup', end)
      canvas.removeEventListener('pointercancel', end)
      setMarquee(null)
      finishMarquee(current)
    }

    canvas.addEventListener('pointermove', move)
    canvas.addEventListener('pointerup', end)
    canvas.addEventListener('pointercancel', end)
  }

  const finishMarquee = ({ start, end, additive }: Marquee) => {
    const now = latest.current
    const box = toRect(start, end)

    // A click on the empty board clears the selection.
    if (box.width < 6 && box.height < 6) {
      if (!additive) {
        now.onClearSelection()
        now.onSelectConnection(null)
      }

      return
    }

    const { pan, zoom } = view
    const world: Rect = {
      x: (box.x - pan.x) / zoom,
      y: (box.y - pan.y) / zoom,
      width: box.width / zoom,
      height: box.height / zoom,
    }

    const hits = now.workspace.notes
      .filter((note) => rectsOverlap(noteRect(note, now.sizes), world))
      .map((note) => note.id)

    now.onSelect(additive ? [...new Set([...now.selectedIds, ...hits])] : hits)
  }

  const flashed = new Set(flash?.ids)
  const transform = `translate(${view.pan.x}px, ${view.pan.y}px) scale(${view.zoom})`
  const selectedConnection = workspace.connections.find(
    (connection) => connection.id === selectedConnectionId,
  )

  return (
    <div
      ref={canvasRef}
      className={`board ${connectingFrom ? 'is-connecting' : ''}`}
      onPointerDown={startCanvasGesture}
      role="application"
      aria-label={t('board')}
      aria-describedby="board-help"
    >
      <p id="board-help" className="visually-hidden">
        {t('boardHelp')}
      </p>

      <div
        className="board__world"
        style={{ transform, '--board-zoom': view.zoom } as React.CSSProperties}
      >
        {workspace.ghosts && (
          <GhostArrows notes={workspace.notes} zones={workspace.ghosts} sizes={sizes} />
        )}

        <ConnectionLayer
          notes={workspace.notes}
          connections={workspace.connections}
          sizes={sizes}
          selectedId={selectedConnectionId}
          onSelect={props.onSelectConnection}
          onDelete={props.onDeleteConnection}
        />

        {workspace.ghosts && (
          <GhostZones
            zones={workspace.ghosts}
            states={props.zoneStates}
            sizes={sizes}
            handlers={ghostHandlers}
            connectingFrom={connectingFrom}
          />
        )}

        {workspace.notes.map((note) => (
          <NoteCard
            key={note.id}
            note={note}
            selected={selected.has(note.id)}
            connecting={connectingFrom === note.id}
            dragging={draggingId !== null && selected.has(note.id) ? true : draggingId === note.id}
            flash={flashed.has(note.id) ? flash!.kind : null}
            searchMark={matchIds ? (matchIds.has(note.id) ? 'match' : 'dimmed') : null}
            linkInfo={props.linkInfo}
            environments={environments}
            handlers={handlers}
          />
        ))}
      </div>

      {marquee && <MarqueeBox marquee={marquee} />}

      {connectingFrom && (
        <div className="board-status" onPointerDown={(event) => event.stopPropagation()}>
          <span>{t('connectingHint')}</span>

          <button
            data-superveil="click:board:cancel-connect"
            type="button"
            className="button button--small"
            onClick={() => props.onConnectingChange(null)}
          >
            {t('cancel')}
          </button>
        </div>
      )}

      {selectedConnection && !connectingFrom && (
        <div className="board-status" onPointerDown={(event) => event.stopPropagation()}>
          <span>{t('connectionSelected')}</span>

          <button
            data-superveil="click:board:delete"
            type="button"
            className="button button--small button--danger"
            onClick={() => props.onDeleteConnection(selectedConnection.id)}
          >
            {t('delete')}
          </button>

          <button
            data-superveil="click:board:clear-connection"
            type="button"
            className="button button--small"
            onClick={() => props.onSelectConnection(null)}
          >
            {t('cancel')}
          </button>
        </div>
      )}
    </div>
  )
}

/** How wide a card would be with its text on as few lines as it can: its title and description. */
function textWidth(card: HTMLElement) {
  const { width, maxWidth } = card.style
  const sized = card.classList.contains('note--sized')

  card.classList.add('note--sized')
  card.style.width = 'max-content'
  card.style.maxWidth = 'none'

  const natural = card.offsetWidth

  card.style.width = width
  card.style.maxWidth = maxWidth
  if (!sized) card.classList.remove('note--sized')

  return natural
}

function toRect(a: Point, b: Point): Rect {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    width: Math.abs(a.x - b.x),
    height: Math.abs(a.y - b.y),
  }
}

function MarqueeBox({ marquee }: { marquee: Marquee }) {
  const rect = toRect(marquee.start, marquee.end)

  return (
    <div
      className="marquee"
      style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height }}
    />
  )
}
