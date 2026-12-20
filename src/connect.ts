import type { Board, BoardObject, Point, Rect, Side } from './model/types'
import { applyOps, type Op } from './model/ops'
import { bounds, center, facingSide, intersects, OPPOSITE, sidePoint } from './geometry'
import { createConnector, createObject } from './edit'

/**
 * Quick connect (as in Miro): from a dot beside one side of an object, a
 * click adds a copy of it next to that side, connected; a drag connects to
 * another object or drops a connected copy where it ends.
 */

export const SIDES: readonly Side[] = ['top', 'right', 'bottom', 'left']

/** The gap between an object and the copy that quick connect places beside it. */
export const QUICK_GAP = 80

type Connectable = Extract<BoardObject, { type: 'sticky' | 'shape' | 'text' | 'frame' }>

/** Objects that offer quick-connect dots: stickies, shapes, texts and frames. */
export function isConnectable(o: BoardObject | null | undefined): o is Connectable {
  return !!o && (o.type === 'sticky' || o.type === 'shape' || o.type === 'text' || o.type === 'frame')
}

/** The outward unit vector of a side. */
export function sideNormal(side: Side): Point {
  return side === 'top' ? { x: 0, y: -1 } : side === 'bottom' ? { x: 0, y: 1 } : side === 'left' ? { x: -1, y: 0 } : { x: 1, y: 0 }
}

/**
 * The side of `to` that a connector leaving `from` by `side` should enter:
 * the opposite side when `to` lies beyond that side, otherwise the side of
 * `to` that faces where the connector leaves.
 */
export function connectSide(from: Rect, side: Side, to: Rect): Side {
  const p = sidePoint(from, side)
  const opposite = OPPOSITE[side]
  const q = sidePoint(to, opposite)
  const ahead = side === 'right' ? q.x >= p.x : side === 'left' ? q.x <= p.x : side === 'bottom' ? q.y >= p.y : q.y <= p.y
  return ahead ? opposite : facingSide(to, p)
}

/**
 * Where a copy of the object goes beside `side`: `gap` away, centred on the
 * object; when that spot is taken, the nearest free one along the side
 * (then further out). Frames are not in the way, unless the object is a frame.
 */
export function besideRect(board: Board, id: string, side: Side, gap = QUICK_GAP): Rect | null {
  const o = board.objects[id]
  if (!o) return null
  const src = bounds(o)
  const { w, h } = o
  const n = sideNormal(side)
  const horizontal = n.y === 0
  const ancestors = new Set<string>()
  for (let p = o.parent; p && !ancestors.has(p); p = board.objects[p]?.parent) ancestors.add(p)
  const obstacles = Object.values(board.objects)
    .filter((x) => x.id !== id && x.type !== 'connector' && (o.type === 'frame' ? !ancestors.has(x.id) : x.type !== 'frame'))
    .map((x) => bounds(x))
  const c = center(src)
  const free = (r: Rect) => {
    const pad = { x: r.x - 8, y: r.y - 8, w: r.w + 16, h: r.h + 16 }
    return !obstacles.some((b) => intersects(pad, b))
  }
  let first: Rect | null = null
  for (let ring = 0; ring < 3; ring++) {
    // The centre of the copy along the main axis, `gap` (and further rings) beyond the side.
    const along = horizontal ? src.w / 2 + gap + w / 2 + ring * (w + gap) : src.h / 2 + gap + h / 2 + ring * (h + gap)
    const base = { x: c.x + n.x * along, y: c.y + n.y * along }
    const step = horizontal ? h + gap / 2 : w + gap / 2
    for (let i = 0; i < 9; i++) {
      // 0, +1, −1, +2, −2…: below (or to the right) first.
      const k = i === 0 ? 0 : i % 2 === 1 ? (i + 1) / 2 : -i / 2
      const cx = horizontal ? base.x : base.x + k * step
      const cy = horizontal ? base.y + k * step : base.y
      const r = { x: cx - w / 2, y: cy - h / 2, w, h }
      first ??= r
      if (free(r)) return r
    }
  }
  return first
}

const STYLE: Record<Connectable['type'], string[]> = {
  sticky: ['color', 'fontSize'],
  shape: ['kind', 'fill', 'stroke', 'strokeWidth', 'strokeStyle', 'textAlign', 'fontSize'],
  text: ['variant', 'color', 'align'],
  frame: ['fill'],
}

/**
 * An empty copy of an object (same kind, size and style, no text) and a
 * connector to it from `side` of the object — one batch of operations, so
 * it is one step of history. The copy is centred at `at`, or placed beside
 * `side` (see `besideRect`). The connector has the default route and arrow.
 */
export function createConnected(board: Board, id: string, side: Side, at?: Point): { id: string; connector: string; ops: Op[] } | null {
  const o = board.objects[id]
  if (!isConnectable(o)) return null
  const rect = at ? { x: at.x - o.w / 2, y: at.y - o.h / 2, w: o.w, h: o.h } : besideRect(board, id, side)
  if (!rect) return null
  const props: Record<string, unknown> = { w: rect.w, h: rect.h }
  const source = o as unknown as Record<string, unknown>
  for (const key of STYLE[o.type]) if (source[key] !== undefined) props[key] = source[key]
  const made = createObject(board, o.type, o.type === 'frame' ? { x: rect.x, y: rect.y } : center(rect), props)
  const after = applyOps(board, made.ops).board
  const link = createConnector(after, { id, side }, { id: made.id, side: connectSide(bounds(o), side, rect) })
  return { id: made.id, connector: link.id, ops: [...made.ops, ...link.ops] }
}

/** A connector from `side` of one object to the facing side of another (null for the same object). */
export function connectTo(board: Board, id: string, side: Side, target: string): { id: string; ops: Op[] } | null {
  const a = board.objects[id]
  const b = board.objects[target]
  if (!a || !b || id === target || b.type === 'connector') return null
  return createConnector(board, { id, side }, { id: target, side: connectSide(bounds(a), side, bounds(b)) })
}
