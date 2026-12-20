import { describe, expect, it } from 'vitest'
import {
  applyOps, BoardDoc, besideRect, connectorPoints, connectSide, connectTo, createConnected, isConnectable, QUICK_GAP, sideNormal,
  type Board, type BoardObject, type ConnectorObject, type Rect,
} from '../src'

const sticky = (id: string, x: number, y: number, extra: Partial<BoardObject> = {}): BoardObject =>
  ({ id, type: 'sticky', color: 'pink', x, y, w: 200, h: 200, z: `a${id}`, ...extra }) as BoardObject
const boardOf = (...objects: BoardObject[]): Board => ({ version: 1, objects: Object.fromEntries(objects.map((o) => [o.id, o])) })
const overlaps = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

describe('quick connect', () => {
  it('offers dots on stickies, shapes, texts and frames only', () => {
    expect(isConnectable(sticky('s', 0, 0))).toBe(true)
    expect(isConnectable({ id: 'f', type: 'frame', x: 0, y: 0, w: 10, h: 10, z: 'a' })).toBe(true)
    expect(isConnectable({ id: 'e', type: 'emoji', char: '👍', x: 0, y: 0, w: 10, h: 10, z: 'a' })).toBe(false)
    expect(isConnectable(null)).toBe(false)
    expect(sideNormal('left')).toEqual({ x: -1, y: 0 })
  })

  it('enters the target from the side facing the source', () => {
    const a = { x: 0, y: 0, w: 100, h: 100 }
    expect(connectSide(a, 'right', { x: 300, y: 0, w: 100, h: 100 })).toBe('left')
    expect(connectSide(a, 'right', { x: 300, y: -400, w: 100, h: 100 })).toBe('left')
    expect(connectSide(a, 'bottom', { x: 0, y: 300, w: 100, h: 100 })).toBe('top')
    expect(connectSide(a, 'top', { x: 0, y: -300, w: 100, h: 100 })).toBe('bottom')
    // Behind the source side: the side of the target that faces the exit point.
    expect(connectSide(a, 'right', { x: -300, y: 0, w: 100, h: 100 })).toBe('right')
    expect(connectSide(a, 'top', { x: 0, y: 300, w: 100, h: 100 })).toBe('top')
  })

  it('places the copy beside the side, a gap away, centred', () => {
    const b = boardOf(sticky('s', 0, 0))
    expect(besideRect(b, 's', 'right')).toEqual({ x: 200 + QUICK_GAP, y: 0, w: 200, h: 200 })
    expect(besideRect(b, 's', 'top')).toEqual({ x: 0, y: -200 - QUICK_GAP, w: 200, h: 200 })
    expect(besideRect(b, 's', 'left')!.x).toBe(-200 - QUICK_GAP)
    expect(besideRect(b, 'missing', 'left')).toBeNull()
  })

  it('skips taken spots: below first, then above', () => {
    const taken = sticky('t', 280, 0)
    const b = boardOf(sticky('s', 0, 0), taken)
    const r1 = besideRect(b, 's', 'right')!
    expect(r1.x).toBe(280)
    expect(r1.y).toBeGreaterThan(200)
    const b2 = boardOf(sticky('s', 0, 0), taken, { ...r1, id: 'u', type: 'sticky', color: 'yellow', z: 'a9' } as BoardObject)
    const r2 = besideRect(b2, 's', 'right')!
    expect(r2.y).toBeLessThan(0)
    for (const o of Object.values(b2.objects)) expect(overlaps(r2, o)).toBe(false)
  })

  it('a frame around the source is not in the way; other frames are, for a frame', () => {
    const frame = { id: 'f', type: 'frame', title: '', x: -100, y: -100, w: 2000, h: 600, z: 'a0' } as BoardObject
    const b = boardOf(frame, sticky('s', 0, 0, { parent: 'f' }))
    expect(besideRect(b, 's', 'right')).toEqual({ x: 280, y: 0, w: 200, h: 200 })
    const other = { ...frame, id: 'g', x: 3000, y: -100 } as BoardObject
    const b2 = boardOf(frame, other)
    const r = besideRect(b2, 'f', 'right')!
    expect(overlaps(r, other)).toBe(false)
  })

  it('creates an empty copy of the same style and a connector to it, in one step', () => {
    const shape = { id: 'p', type: 'shape', kind: 'diamond', fill: '#fde68a', strokeStyle: 'dashed', text: 'Decide', x: 0, y: 0, w: 160, h: 100, z: 'a1' } as BoardObject
    const doc = new BoardDoc(boardOf(shape))
    const made = createConnected(doc.board, 'p', 'right')!
    doc.apply(made.ops)
    const copy = doc.board.objects[made.id]!
    expect(copy).toMatchObject({ type: 'shape', kind: 'diamond', fill: '#fde68a', strokeStyle: 'dashed', w: 160, h: 100, x: 160 + QUICK_GAP, y: 0 })
    expect('text' in copy).toBe(false)
    const c = doc.board.objects[made.connector] as ConnectorObject
    expect(c).toMatchObject({ type: 'connector', from: { id: 'p', side: 'right' }, to: { id: made.id, side: 'left' }, route: 'elbow', endArrow: 'arrow' })
    // The connector is above the copy, not on the same stacking key.
    expect(c.z > copy.z).toBe(true)
    expect(connectorPoints(c, doc.board)[0]).toEqual({ x: 160, y: 50 })
    doc.undo()
    expect(Object.keys(doc.board.objects)).toEqual(['p'])
  })

  it('a sticky copy keeps the colour; a copy dropped at a point is centred there and joins the frame under it', () => {
    const frame = { id: 'f', type: 'frame', title: '', x: 1000, y: 1000, w: 800, h: 800, z: 'a0' } as BoardObject
    const b = boardOf(frame, sticky('s', 0, 0, { text: 'Idea', fontSize: 'auto' }))
    const made = createConnected(b, 's', 'bottom', { x: 1400, y: 1400 })!
    const after = applyOps(b, made.ops).board
    expect(after.objects[made.id]).toMatchObject({ type: 'sticky', color: 'pink', fontSize: 'auto', x: 1300, y: 1300, parent: 'f' })
    expect((after.objects[made.id] as { text?: string }).text).toBeUndefined()
    expect((after.objects[made.connector] as ConnectorObject).to).toEqual({ id: made.id, side: 'top' })
  })

  it('copies a text with an empty text and a frame by its corner', () => {
    const b = boardOf(
      { id: 't', type: 'text', text: 'Title', variant: 'title', color: '#ef4444', x: 0, y: 0, w: 240, h: 40, z: 'a1' } as BoardObject,
      { id: 'f', type: 'frame', title: 'Stage', x: 0, y: 500, w: 600, h: 400, z: 'a0' } as BoardObject,
    )
    const t = createConnected(b, 't', 'right')!
    expect(applyOps(b, t.ops).board.objects[t.id]).toMatchObject({ type: 'text', text: '', variant: 'title', color: '#ef4444' })
    const f = createConnected(b, 'f', 'right')!
    expect(applyOps(b, f.ops).board.objects[f.id]).toMatchObject({ type: 'frame', title: '', x: 600 + QUICK_GAP, y: 500, w: 600, h: 400 })
    expect(createConnected(b, 'missing', 'top')).toBeNull()
  })

  it('connects to another object by the facing side', () => {
    const b = boardOf(sticky('a', 0, 0), sticky('b', 0, 600))
    const link = connectTo(b, 'a', 'bottom', 'b')!
    const c = applyOps(b, link.ops).board.objects[link.id] as ConnectorObject
    expect(c.from).toEqual({ id: 'a', side: 'bottom' })
    expect(c.to).toEqual({ id: 'b', side: 'top' })
    expect(connectTo(b, 'a', 'bottom', 'a')).toBeNull()
  })
})
