<script setup lang="ts">
/**
 * The whiteboard editor. `v-model` holds the board (JSON); `change` reports
 * every applied operation batch (the sync engine's input). `readonly` turns
 * it into a viewer with pan, zoom and export.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, toRaw, watch } from 'vue'
import { UidButton, UidTooltip } from '@dskripchenko/ui'
import {
  AlignCenterHorizontal, AlignCenterVertical, AlignEndHorizontal, AlignEndVertical, AlignStartHorizontal, AlignStartVertical, ArrowDownToLine, ArrowUpToLine, Circle, Copy, Diamond, Download, Eraser, Frame, Hand, Hexagon, Highlighter, Lock, LockOpen, LocateFixed, Map as MapIcon, Pencil, Minus, MousePointer2, MoveUpRight, Plus, Redo2, Smile, Square, Star, StickyNote, Trash2, Triangle, Type, Undo2, LayoutTemplate,
} from 'lucide-vue-next'
import type { Board, BoardObject, ConnectorEnd, ConnectorObject, Point, Rect, ShapeKind, Side, StickyColor } from '../model/types'
import { STICKY_COLORS } from '../model/types'
import type { Op } from '../model/ops'
import { parseBoard, emptyBoard } from '../model/parse'
import { BoardDoc } from '../doc'
import { isLocked, lockOp } from '../model/ops'
import { SyncClient } from '../sync/client'
import type { BoardProvider, ConnectionStatus, Presence } from '../sync/types'
import {
  align as alignCmd, bringToFront, createConnector, createObject, deleteObjects, distribute, duplicate, moveObjects, pasteObjects,
  resizeObject, scaleObjects, sendToBack, setProps, withChildren, wrapInFrame, type AlignEdge,
} from '../edit'
import { bounds, boardBounds, center, connectorPoints, hitTest, hitsInk, objectsInRect, rotatePoint, shapePath, sidePoint, unionRects, visibleObjects } from '../geometry'
import { boardToSvg, PALETTE, renderObject, STICKY_FILL, TEXT_STYLE, type SvgNode } from '../render'
import { snapRect, type Guide } from '../snap'
import { insertTemplate, listTemplates, type TemplateId } from '../templates'
import { createInk, smoothPath } from '../ink'
import { connectSide, connectTo, createConnected, isConnectable, sideNormal, SIDES } from '../connect'
import { LINE_HEIGHT, wrapLines } from '../text'
import { toScreen } from '../viewport'
import { canvasMeasurer } from './measure'
import { useViewport } from './useViewport'
import SvgTree from './SvgTree'
import { EMOJI, resolveLabels, type BoardLabels } from './labels'

type Tool = 'select' | 'hand' | 'sticky' | 'shape' | 'text' | 'frame' | 'connector' | 'emoji' | 'pen' | 'marker' | 'eraser'

const props = withDefaults(
  defineProps<{
    modelValue?: Board | string | null
    readonly?: boolean
    locale?: string
    labels?: Partial<BoardLabels>
    /** Show the minimap initially. */
    minimap?: boolean
    /** Real-time collaboration: the transport (MemoryHub, httpProvider…). */
    provider?: BoardProvider | null
    /** Who is editing: shown to the others next to the cursor. */
    user?: { id?: string; name?: string; color?: string } | null
    /** May lock and unlock the board for everyone (default: anyone who can edit). */
    lockable?: boolean
  }>(),
  { modelValue: null, readonly: false, locale: undefined, labels: undefined, minimap: true, provider: null, user: null, lockable: true },
)
const emit = defineEmits<{
  'update:modelValue': [board: Board]
  change: [payload: { board: Board; ops: Op[]; origin: 'local' | 'undo' | 'redo' | 'remote' }]
  selection: [ids: string[]]
}>()

const L = computed(() => resolveLabels(props.locale, props.labels))
const uid = Math.random().toString(36).slice(2, 8)

// ---------- document ----------
function load(v: Board | string | null | undefined): Board {
  if (!v) return emptyBoard()
  try {
    return parseBoard(v)
  } catch {
    return emptyBoard()
  }
}
const doc = new BoardDoc(load(props.modelValue))
const board = shallowRef<Board>(doc.board)
let lastEmitted: Board | null = null
const off = doc.on((b, ops, origin) => {
  board.value = b
  if (origin !== 'remote' || ops.length) {
    lastEmitted = b
    emit('update:modelValue', b)
    emit('change', { board: b, ops, origin })
  }
  // Drop selected ids that no longer exist.
  if (selection.value.some((id) => !b.objects[id])) selection.value = selection.value.filter((id) => b.objects[id])
})
watch(
  () => props.modelValue,
  (v) => {
    // The parent's ref wraps our own value in a reactive proxy: compare the raw object.
    if (v && typeof v === 'object' && toRaw(v) === lastEmitted) return
    doc.load(load(v))
  },
)

function apply(ops: Op[], mergeKey?: string): void {
  if (props.readonly || !ready.value || ops.length === 0) return
  // A locked board takes only changes of its settings (unlocking).
  if (locked.value && ops.some((o) => o.k !== 'meta')) return
  doc.apply(ops, { mergeKey })
}

/** For hosts (the sync engine): apply remote operations. */
function applyRemote(ops: Op[]): void {
  doc.applyRemote(ops)
}

/** The board is locked for everyone: viewing only, until it is unlocked. */
const locked = computed(() => isLocked(board.value))
/** No editing here: a read-only editor or a locked board. */
const viewOnly = computed(() => props.readonly || locked.value)
const canLock = computed(() => props.lockable && !props.readonly && ready.value)
function toggleBoardLock(): void {
  if (!canLock.value) return
  editing.value = null
  select([])
  tool.value = 'select'
  apply([lockOp(!locked.value, props.user?.name)])
}

// ---------- collaboration ----------
const PRESENCE_COLORS = ['#ef4444', '#f59e0b', '#10b981', '#3b82f6', '#8b5cf6', '#ec4899', '#14b8a6', '#f97316']
let sync: SyncClient | null = null
const status = ref<ConnectionStatus | null>(null)
const ready = ref(!props.provider)
const others = ref<Presence[]>([])
const myColor = props.user?.color ?? PRESENCE_COLORS[Math.floor(Math.random() * PRESENCE_COLORS.length)]!
let presenceTimer: ReturnType<typeof setTimeout> | undefined
let presenceDue = false
let lastPresence = 0

function startSync(): void {
  if (!props.provider) return
  sync = new SyncClient(doc, props.provider, { user: props.user?.id ?? props.user?.name })
  sync.ready.then(() => {
    ready.value = true
    sendPresence()
    nextTick(() => fitAll(false))
  })
  props.provider.status?.on((s) => (status.value = s))
  props.provider.presence?.on((all) => {
    const now = Date.now()
    others.value = all.filter((p) => p.client !== sync?.client && (!p.at || now - p.at < 30_000))
  })
}
/** Sends cursor and selection, at most 10 times a second. */
function sendPresence(): void {
  if (!sync || !props.provider?.presence) return
  const now = Date.now()
  if (now - lastPresence < 100) {
    if (!presenceDue) {
      presenceDue = true
      presenceTimer = setTimeout(() => {
        presenceDue = false
        sendPresence()
      }, 100 - (now - lastPresence))
    }
    return
  }
  lastPresence = now
  sync.sendPresence({ user: props.user?.id, name: props.user?.name, color: myColor, cursor: cursorWorld, selection: selection.value })
}
let cursorWorld: Point | null = null
const heartbeat = setInterval(() => sendPresence(), 10_000)

// ---------- view ----------
const root = ref<HTMLElement | null>(null)
const svgEl = ref<SVGSVGElement | null>(null)
const vp = useViewport(root, () => ({ min: 0.1, max: 4 }))
const view = vp.view
const measure = ref(canvasMeasurer(''))
let ro: ResizeObserver | null = null

onMounted(() => {
  const el = root.value!
  measure.value = canvasMeasurer(getComputedStyle(el).fontFamily)
  const sync = () => (vp.size.value = { width: el.clientWidth, height: el.clientHeight })
  sync()
  ro = new ResizeObserver(sync)
  ro.observe(el)
  fitAll(false)
  startSync()
})
onBeforeUnmount(() => {
  clearInterval(heartbeat)
  clearTimeout(presenceTimer)
  sync?.close()
  ro?.disconnect()
  off()
  vp.dispose()
})

/** The workshop templates: one is placed in the middle of the view, selected and brought into view. */
const templatesOpen = ref(false)
const templates = computed(() => listTemplates(props.locale ?? (typeof document !== 'undefined' ? document.documentElement.lang : undefined)))
function addTemplate(id: TemplateId): void {
  templatesOpen.value = false
  const lang = props.locale ?? (typeof document !== 'undefined' ? document.documentElement.lang : undefined)
  let placed = insertTemplate(board.value, id, center(viewRect.value), lang)
  // Not on top of what is there: beside the board's content instead.
  const taken = boardBounds(board.value)
  const a = placed.bounds
  if (taken && a.x < taken.x + taken.w && taken.x < a.x + a.w && a.y < taken.y + taken.h && taken.y < a.y + a.h) {
    placed = insertTemplate(board.value, id, { x: taken.x + taken.w + 120 + a.w / 2, y: taken.y + a.h / 2 }, lang)
  }
  const { ids, ops, bounds: area } = placed
  apply(ops)
  select(ids.slice(0, 1))
  vp.fit(area, true, 64)
}

function fitAll(smooth = true): void {
  const b = boardBounds(board.value)
  if (b) vp.fit(b, smooth, 64)
  else vp.set({ x: vp.size.value.width / 2, y: vp.size.value.height / 2, k: 1 }, smooth)
}

const viewRect = computed<Rect>(() => {
  const v = view.value
  const { width, height } = vp.size.value
  return { x: -v.x / v.k, y: -v.y / v.k, w: width / v.k, h: height / v.k }
})
const visible = computed(() => visibleObjects(board.value, viewRect.value, 200 / view.value.k))

// Rendered trees, cached per object version (objects are immutable).
const cache = new WeakMap<BoardObject, SvgNode>()
function rendered(o: BoardObject): SvgNode {
  if (o.type === 'connector') return renderObject(o, board.value, { measure: measure.value })
  let node = cache.get(o)
  if (!node) {
    node = renderObject(o, board.value, { measure: measure.value })
    cache.set(o, node)
  }
  return node
}

const zoomPct = computed(() => Math.round(view.value.k * 100))
const transform = computed(() => `translate(${view.value.x} ${view.value.y}) scale(${view.value.k})`)
const dotGap = computed(() => 24 * view.value.k)

// ---------- selection ----------
const selection = ref<string[]>([])
watch(selection, (s) => {
  emit('selection', s)
  sendPresence()
})
const selectedObjects = computed(() => selection.value.map((id) => board.value.objects[id]).filter((o): o is BoardObject => !!o))
const selectionBox = computed(() => unionRects(selectedObjects.value.map((o) => bounds(o, board.value))))
const single = computed(() => (selectedObjects.value.length === 1 ? selectedObjects.value[0]! : null))
const selectedTypes = computed(() => new Set(selectedObjects.value.map((o) => o.type)))
const anyLocked = computed(() => selectedObjects.value.some((o) => o.locked))

function select(ids: string[]): void {
  selection.value = [...new Set(ids)]
}

// ---------- tools ----------
const tool = ref<Tool>('select')
const shapeKind = ref<ShapeKind>('rect')
const emojiChar = ref('👍')
const emojiOpen = ref(false)
const shapeOpen = ref(false)
const showMinimap = ref(props.minimap)
const exportOpen = ref(false)

const tools = computed(() => [
  { id: 'select' as const, icon: MousePointer2, label: L.value.select },
  { id: 'hand' as const, icon: Hand, label: L.value.hand },
  { id: 'sticky' as const, icon: StickyNote, label: L.value.sticky },
  { id: 'shape' as const, icon: shapeIcon(shapeKind.value), label: L.value.shape },
  { id: 'text' as const, icon: Type, label: L.value.text },
  { id: 'frame' as const, icon: Frame, label: L.value.frame },
  { id: 'connector' as const, icon: MoveUpRight, label: L.value.connector },
  { id: 'emoji' as const, icon: Smile, label: L.value.emoji },
  { id: 'pen' as const, icon: Pencil, label: L.value.pen },
  { id: 'marker' as const, icon: Highlighter, label: L.value.marker },
  { id: 'eraser' as const, icon: Eraser, label: L.value.eraser },
])
const PEN_COLORS = ['#1f2937', '#ef4444', '#f59e0b', '#10b981', '#3b82f6', '#8b5cf6', '#ec4899', '#ffffff']
const MARKER_COLORS = ['#fde047', '#86efac', '#93c5fd', '#f9a8d4', '#fdba74', '#c4b5fd']
const PEN_WIDTHS = [2, 4, 8]
const MARKER_WIDTHS = [12, 20, 32]
const ink = ref({ pen: { color: PEN_COLORS[0]!, width: 2 }, marker: { color: MARKER_COLORS[0]!, width: 20 } })
const inkOpen = ref(false)
const SHAPES: ShapeKind[] = ['rect', 'rounded', 'ellipse', 'diamond', 'triangle', 'parallelogram', 'hexagon', 'star']
function shapeIcon(k: ShapeKind) {
  return k === 'ellipse' ? Circle : k === 'diamond' ? Diamond : k === 'triangle' ? Triangle : k === 'hexagon' ? Hexagon : k === 'star' ? Star : Square
}
function pickTool(t: Tool): void {
  const again = tool.value === t
  tool.value = t
  shapeOpen.value = t === 'shape' ? !shapeOpen.value : false
  emojiOpen.value = t === 'emoji' ? !emojiOpen.value : false
  inkOpen.value = t === 'pen' || t === 'marker' ? !again || !inkOpen.value : false
  if (t !== 'select') editing.value = null
}

// ---------- pointer interactions ----------
type Handle = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'
type Interaction =
  | { kind: 'pan'; startX: number; startY: number; vx: number; vy: number }
  | { kind: 'move'; start: Point; ids: string[]; applied: Point; moved: boolean; others: Rect[]; box: Rect }
  | { kind: 'marquee'; start: Point; cur: Point; additive: boolean; base: string[] }
  | { kind: 'resize'; id: string; handle: Handle; start: Point; rect: Rect; aspect: number }
  | { kind: 'scale'; ids: string[]; handle: Handle; start: Point; box: Rect; board: Board; seq: number }
  | { kind: 'rotate'; id: string; c: Point }
  | { kind: 'create'; type: 'shape' | 'frame'; start: Point; cur: Point }
  | { kind: 'connect'; from: ConnectorEnd; start: Point; cur: Point }
  | { kind: 'end'; id: string; which: 'from' | 'to'; cur: Point }
  | { kind: 'draw'; tool: 'pen' | 'marker'; points: Point[] }
  | { kind: 'erase'; ids: Set<string>; last: Point }
  /** From a quick-connect dot: a click adds a connected copy, a drag connects or drops one. */
  | { kind: 'quick'; id: string; side: Side; start: Point; cur: Point; moved: boolean }

const inter = shallowRef<Interaction | null>(null)
const guides = ref<Guide[]>([])
const spaceDown = ref(false)
let lastPointer: Point = { x: 0, y: 0 }
let dragSeq = 0

function world(e: PointerEvent | MouseEvent | WheelEvent): Point {
  return vp.clientToWorld(e.clientX, e.clientY)
}

function targetFor(p: Point, exclude?: string): BoardObject | null {
  const hit = hitTest(board.value, p, 4 / view.value.k)
  if (!hit || hit.type === 'connector' || hit.id === exclude) return null
  return hit
}

function endFor(p: Point): ConnectorEnd {
  const t = targetFor(p)
  if (!t) return { x: p.x, y: p.y }
  return { id: t.id }
}

// ---------- quick connect ----------
/** Screen px between an object's side and its quick-connect dot (the same at any zoom). */
const DOT_OFFSET = 20
/** The object under the pointer that shows quick-connect dots (select tool). */
const hoverId = ref<string | null>(null)
/** The copy the last quick connect made: an empty text left unfilled goes with its connector. */
let quickMade: { id: string; connector: string } | null = null

function updateHover(p: Point, e: PointerEvent): void {
  if (tool.value !== 'select' || viewOnly.value || spaceDown.value || e.pointerType === 'touch') {
    hoverId.value = null
    return
  }
  // On a dot: keep the object it belongs to.
  if ((e.target as Element | null)?.closest?.('[data-handle^="connect-"]')) return
  const hit = hitTest(board.value, p, 4 / view.value.k)
  const cur = hoverId.value ? board.value.objects[hoverId.value] : null
  if (cur && hit?.id !== cur.id && (!hit || hit.type === 'frame' || !isConnectable(hit))) {
    // Near the hovered object (on the way to its dots): keep it.
    const r = bounds(cur)
    const m = (DOT_OFFSET + 12) / view.value.k
    if (p.x >= r.x - m && p.x <= r.x + r.w + m && p.y >= r.y - m && p.y <= r.y + r.h + m) return
  }
  hoverId.value = isConnectable(hit) && !hit.locked ? hit.id : null
}

/** What a quick-connect drag would attach to: an object, a frame only by its title or edge, no strokes. */
function quickTarget(p: Point, source: string): BoardObject | null {
  const t = targetFor(p, source)
  if (!t || t.type === 'ink') return null
  if (t.type === 'frame') {
    const edge = Math.min(p.x - t.x, t.x + t.w - p.x, p.y - t.y, t.y + t.h - p.y)
    if (p.y > t.y + 28 && edge > 12 / view.value.k) return null
  }
  return t
}

/** A connected copy of the object beside `side` (or centred at `at`), selected and open for typing: one step of history. */
function quickAdd(id: string, side: Side, at?: Point): void {
  const made = createConnected(board.value, id, side, at)
  if (!made) return
  apply(made.ops)
  const o = board.value.objects[made.id]
  if (!o) return
  quickMade = { id: made.id, connector: made.connector }
  hoverId.value = null
  select([made.id])
  if (!inView(center(o))) vp.centre(center(o), true)
  nextTick(() => startEdit(made.id))
}

function onPointerDown(e: PointerEvent): void {
  root.value?.focus({ preventScroll: true })
  if (editing.value) commitText()
  shapeOpen.value = false
  exportOpen.value = false
  inkOpen.value = false
  const p = world(e)
  lastPointer = p
  ;(e.currentTarget as Element).setPointerCapture?.(e.pointerId)
  if (e.button === 1 || tool.value === 'hand' || spaceDown.value || (viewOnly.value && e.button === 0)) {
    inter.value = { kind: 'pan', startX: e.clientX, startY: e.clientY, vx: view.value.x, vy: view.value.y }
    return
  }
  if (e.button !== 0) return
  const handleEl = (e.target as Element).closest('[data-handle]')
  const handle = handleEl?.getAttribute('data-handle')
  if (handle?.startsWith('connect-')) {
    const id = handleEl!.getAttribute('data-id')
    if (id && board.value.objects[id]) inter.value = { kind: 'quick', id, side: handle.slice(8) as Side, start: p, cur: p, moved: false }
    return
  }
  if (handle && !single.value && selectionBox.value) {
    inter.value = { kind: 'scale', ids: [...selection.value], handle: handle as Handle, start: p, box: { ...selectionBox.value }, board: board.value, seq: ++dragSeq }
    return
  }
  if (handle && single.value) {
    const o = single.value
    if (handle === 'rotate') {
      inter.value = { kind: 'rotate', id: o.id, c: center(o) }
      return
    }
    if (handle === 'from' || handle === 'to') {
      inter.value = { kind: 'end', id: o.id, which: handle, cur: p }
      return
    }
    inter.value = { kind: 'resize', id: o.id, handle: handle as Handle, start: p, rect: { x: o.x, y: o.y, w: o.w, h: o.h }, aspect: o.w / Math.max(o.h, 1) }
    return
  }
  switch (tool.value) {
    case 'sticky':
    case 'text':
    case 'emoji': {
      const type = tool.value
      const extra: Record<string, unknown> = type === 'emoji' ? { char: emojiChar.value } : {}
      const { id, ops } = createObject(board.value, type, p, extra)
      apply(ops)
      select([id])
      // The browser moves focus to the canvas after pointerdown: open the editor
      // once the click is over, or it loses focus at once (and an empty text is dropped).
      e.preventDefault()
      if (type !== 'emoji') setTimeout(() => startEdit(id), 0)
      tool.value = 'select'
      emojiOpen.value = false
      return
    }
    case 'shape':
    case 'frame':
      inter.value = { kind: 'create', type: tool.value, start: p, cur: p }
      return
    case 'connector':
      inter.value = { kind: 'connect', from: endFor(p), start: p, cur: p }
      return
    case 'pen':
    case 'marker':
      inter.value = { kind: 'draw', tool: tool.value, points: [p] }
      drawTick.value++
      return
    case 'eraser':
      inter.value = { kind: 'erase', ids: new Set(), last: p }
      eraseAt(inter.value, p)
      return
  }
  // select tool
  const hit = hitTest(board.value, p, 4 / view.value.k)
  if (!hit) {
    inter.value = { kind: 'marquee', start: p, cur: p, additive: e.shiftKey, base: e.shiftKey ? selection.value : [] }
    if (!e.shiftKey) select([])
    return
  }
  if (e.shiftKey) {
    select(selection.value.includes(hit.id) ? selection.value.filter((id) => id !== hit.id) : [...selection.value, hit.id])
    return
  }
  if (!selection.value.includes(hit.id)) select([hit.id])
  const ids = selection.value.filter((id) => !board.value.objects[id]?.locked)
  if (ids.length === 0) return
  const moving = withChildren(board.value, ids)
  const others = visible.value.filter((o) => !moving.has(o.id) && o.type !== 'connector').map((o) => bounds(o))
  inter.value = { kind: 'move', start: p, ids, applied: { x: 0, y: 0 }, moved: false, others, box: selectionBox.value ?? bounds(hit) }
  dragSeq++
}

/** Bumped while drawing: the live stroke re-renders without copying its points. */
const drawTick = ref(0)

/** Erases along the path from the last pointer position: fast moves skip no strokes. */
function eraseAt(it: { ids: Set<string>; last: Point }, p: Point): void {
  const before = it.ids.size
  const tol = 6 / view.value.k
  const steps = Math.max(1, Math.ceil(Math.hypot(p.x - it.last.x, p.y - it.last.y) / tol))
  const inks = visible.value.filter((o) => o.type === 'ink' && !o.locked && !it.ids.has(o.id))
  for (let i = 1; i <= steps; i++) {
    const q = { x: it.last.x + ((p.x - it.last.x) * i) / steps, y: it.last.y + ((p.y - it.last.y) * i) / steps }
    for (const o of inks) if (o.type === 'ink' && !it.ids.has(o.id) && hitsInk(o, q, tol)) it.ids.add(o.id)
  }
  it.last = p
  if (it.ids.size !== before) drawTick.value++
}

function onPointerMove(e: PointerEvent): void {
  const p = world(e)
  lastPointer = p
  cursorWorld = p
  sendPresence()
  const it = inter.value
  if (!it) return updateHover(p, e)
  switch (it.kind) {
    case 'pan':
      vp.set({ k: view.value.k, x: it.vx + e.clientX - it.startX, y: it.vy + e.clientY - it.startY })
      return
    case 'move': {
      let dx = p.x - it.start.x
      let dy = p.y - it.start.y
      if (!it.moved && Math.hypot(dx, dy) * view.value.k < 3) return
      it.moved = true
      if (!e.altKey) {
        const snap = snapRect({ ...it.box, x: it.box.x + dx, y: it.box.y + dy }, it.others, 6 / view.value.k)
        dx += snap.dx
        dy += snap.dy
        guides.value = snap.guides
      } else guides.value = []
      const inc = { x: dx - it.applied.x, y: dy - it.applied.y }
      if (inc.x || inc.y) apply(moveObjects(board.value, it.ids, inc.x, inc.y), `move-${dragSeq}`)
      it.applied = { x: dx, y: dy }
      return
    }
    case 'marquee': {
      it.cur = p
      inter.value = { ...it }
      const r = rectOf(it.start, p)
      const inside = objectsInRect(board.value, r).map((o) => o.id)
      select(it.additive ? [...it.base, ...inside] : inside)
      return
    }
    case 'resize': {
      const o = board.value.objects[it.id]
      if (!o) return
      const next = resized(it.rect, it.handle, p.x - it.start.x, p.y - it.start.y, e.shiftKey || o.type === 'emoji' ? it.aspect : 0)
      const ops = resizeObject(board.value, it.id, next)
      if (o.type === 'text') ops.push({ k: 'set', id: o.id, props: { h: textHeight(o.text, next.w, o.variant) } })
      apply(ops, `resize-${it.id}`)
      return
    }
    case 'scale': {
      const next = resized(it.box, it.handle, p.x - it.start.x, p.y - it.start.y, e.shiftKey ? it.box.w / Math.max(it.box.h, 1) : 0)
      apply(scaleObjects(it.board, it.ids, it.box, next), `scale-${it.seq}`)
      return
    }
    case 'rotate': {
      let deg = (Math.atan2(p.y - it.c.y, p.x - it.c.x) * 180) / Math.PI + 90
      deg = e.shiftKey ? Math.round(deg / 15) * 15 : Math.round(deg)
      deg = ((deg % 360) + 360) % 360
      apply(setProps(board.value, [it.id], { rotation: deg === 0 ? null : deg }), `rotate-${it.id}`)
      return
    }
    case 'create':
    case 'connect':
      it.cur = p
      inter.value = { ...it }
      return
    case 'end':
      it.cur = p
      inter.value = { ...it }
      return
    case 'quick':
      it.cur = p
      if (Math.hypot(p.x - it.start.x, p.y - it.start.y) * view.value.k >= 6) it.moved = true
      inter.value = { ...it }
      return
    case 'draw': {
      const last = it.points[it.points.length - 1]!
      // Coalesced events give the pen's full resolution.
      const events = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : []
      for (const ev of events.length ? events : [e]) {
        const q = world(ev)
        if (Math.hypot(q.x - last.x, q.y - last.y) * view.value.k >= 1) it.points.push(q)
      }
      drawTick.value++
      return
    }
    case 'erase':
      eraseAt(it, p)
      return
  }
}

function onPointerUp(e: PointerEvent): void {
  const it = inter.value
  inter.value = null
  guides.value = []
  doc.seal()
  if (!it) return
  const p = world(e)
  if (it.kind === 'create') {
    const r = rectOf(it.start, p)
    const small = r.w * view.value.k < 8 && r.h * view.value.k < 8
    const props: Record<string, unknown> = it.type === 'shape' ? { kind: shapeKind.value } : { title: L.value.frameTitle }
    const at = small ? it.start : it.type === 'frame' ? { x: r.x, y: r.y } : center(r)
    if (!small) Object.assign(props, { w: r.w, h: r.h })
    const { id, ops } = createObject(board.value, it.type, at, props)
    apply(ops)
    select([id])
    tool.value = 'select'
    shapeOpen.value = false
    if (it.type === 'shape') nextTick(() => startEdit(id))
  } else if (it.kind === 'connect') {
    if (Math.hypot(p.x - it.start.x, p.y - it.start.y) * view.value.k < 10) return
    const to = endFor(p)
    if ('id' in to && 'id' in it.from && to.id === it.from.id) return
    const { id, ops } = createConnector(board.value, it.from, to)
    apply(ops)
    select([id])
    tool.value = 'select'
  } else if (it.kind === 'draw') {
    const style = ink.value[it.tool]
    const created = createInk(board.value, it.points, { tool: it.tool, color: style.color, width: style.width }, 0.6 / view.value.k)
    apply(created.ops)
  } else if (it.kind === 'erase') {
    if (it.ids.size) apply(deleteObjects(board.value, it.ids))
  } else if (it.kind === 'quick') {
    const src = board.value.objects[it.id]
    if (!src) return
    if (!it.moved) return quickAdd(it.id, it.side)
    const target = quickTarget(p, it.id)
    if (target) {
      const link = connectTo(board.value, it.id, it.side, target.id)
      if (link) {
        apply(link.ops)
        select([link.id])
      }
      return
    }
    // Dropped back on the object itself: nothing.
    const r = bounds(src)
    if (p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h) return
    quickAdd(it.id, it.side, p)
  } else if (it.kind === 'end') {
    const c = board.value.objects[it.id] as ConnectorObject | undefined
    if (!c) return
    const end = endFor(p)
    const other = it.which === 'from' ? c.to : c.from
    if ('id' in end && 'id' in other && end.id === other.id) return
    apply([{ k: 'set', id: it.id, props: { [it.which]: end } }])
  }
}

function resized(r: Rect, h: Handle, dx: number, dy: number, aspect: number): Rect {
  let { x, y, w, h: hh } = r
  if (h.includes('e')) w = r.w + dx
  if (h.includes('w')) {
    w = r.w - dx
    x = r.x + dx
  }
  if (h.includes('s')) hh = r.h + dy
  if (h.includes('n')) {
    hh = r.h - dy
    y = r.y + dy
  }
  if (aspect) {
    if (h === 'n' || h === 's') w = hh * aspect
    else hh = w / aspect
    if (h.includes('n')) y = r.y + r.h - hh
    if (h.includes('w')) x = r.x + r.w - w
  }
  const minW = 16, minH = 16
  if (w < minW) {
    if (h.includes('w')) x -= minW - w
    w = minW
  }
  if (hh < minH) {
    if (h.includes('n')) y -= minH - hh
    hh = minH
  }
  return { x, y, w, h: hh }
}

function rectOf(a: Point, b: Point): Rect {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) }
}

function textHeight(text: string, w: number, variant: 'title' | 'h2' | 'body'): number {
  const st = TEXT_STYLE[variant] ?? TEXT_STYLE.body
  const lines = wrapLines(text || ' ', w, { size: st.size, weight: st.weight }, measure.value)
  return Math.ceil(lines.length * st.size * LINE_HEIGHT + 4)
}

function onWheel(e: WheelEvent): void {
  const local = vp.clientToLocal(e.clientX, e.clientY)
  if (e.ctrlKey || e.metaKey) vp.zoomBy(Math.exp(-e.deltaY * 0.0025), local)
  else vp.panBy(-e.deltaX, -e.deltaY)
}

function onDblClick(e: MouseEvent): void {
  if (viewOnly.value) return
  const p = world(e)
  const hit = hitTest(board.value, p, 4 / view.value.k)
  if (hit) {
    select([hit.id])
    startEdit(hit.id)
    return
  }
  const { id, ops } = createObject(board.value, 'sticky', p)
  apply(ops)
  select([id])
  nextTick(() => startEdit(id))
}

// ---------- text editing ----------
const editing = ref<{ id: string; field: 'text' | 'title' | 'label'; value: string } | null>(null)
const textarea = ref<HTMLTextAreaElement | null>(null)

function startEdit(id: string): void {
  const o = board.value.objects[id]
  if (!o || o.locked || viewOnly.value || o.type === 'emoji') return
  const field = o.type === 'frame' ? 'title' : o.type === 'connector' ? 'label' : 'text'
  const value = ((o as unknown as Record<string, unknown>)[field] as string | undefined) ?? ''
  editing.value = { id, field, value }
  nextTick(() => {
    textarea.value?.focus()
    textarea.value?.select()
  })
}

function commitText(): void {
  const ed = editing.value
  if (!ed) return
  editing.value = null
  const made = quickMade
  quickMade = null
  const o = board.value.objects[ed.id]
  if (!o) return
  if (o.type === 'text' && ed.value.trim() === '') {
    apply(deleteObjects(board.value, made?.id === o.id ? [o.id, made.connector] : [o.id]))
    return
  }
  // Nothing changed (e.g. Escape on a new sticky): no undo step.
  const before = ((o as unknown as Record<string, unknown>)[ed.field] as string | undefined) ?? ''
  if (before === ed.value) {
    root.value?.focus({ preventScroll: true })
    return
  }
  const ops: Op[] = setProps(board.value, [ed.id], { [ed.field]: ed.value === '' && ed.field !== 'text' ? null : ed.value })
  if (o.type === 'text') ops.push({ k: 'set', id: o.id, props: { h: textHeight(ed.value, o.w, o.variant) } })
  apply(ops)
  root.value?.focus({ preventScroll: true })
}

const editorStyle = computed((): Record<string, string | undefined> => {
  const ed = editing.value
  if (!ed) return {}
  const o = board.value.objects[ed.id]
  if (!o) return {}
  const k = view.value.k
  let r: Rect
  let size = 16
  let alignText = 'center'
  if (o.type === 'connector') {
    const pts = connectorPoints(o, board.value)
    const mid = pts[Math.floor(pts.length / 2)]!
    r = { x: mid.x - 80, y: mid.y - 14, w: 160, h: 28 }
    size = 13
  } else if (o.type === 'frame') {
    r = { x: o.x + 6, y: o.y + 2, w: Math.min(o.w - 12, 360), h: 26 }
    size = 14
    alignText = 'left'
  } else if (o.type === 'text') {
    const st = TEXT_STYLE[o.variant]
    r = { x: o.x, y: o.y, w: o.w, h: Math.max(o.h, st.size * LINE_HEIGHT) }
    size = st.size
    alignText = o.align ?? 'left'
  } else {
    r = { x: o.x + 12, y: o.y + 12, w: o.w - 24, h: o.h - 24 }
    size = o.type === 'shape' ? (o.fontSize ?? 16) : o.type === 'sticky' && typeof o.fontSize === 'number' ? o.fontSize : Math.min(28, Math.max(14, o.h / 8))
  }
  const s = toScreen(view.value, { x: r.x, y: r.y })
  return {
    left: `${s.x}px`,
    top: `${s.y}px`,
    width: `${r.w * k}px`,
    height: `${r.h * k}px`,
    fontSize: `${size * k}px`,
    lineHeight: String(LINE_HEIGHT),
    textAlign: alignText,
    fontWeight: o.type === 'text' ? String(TEXT_STYLE[o.variant].weight) : o.type === 'frame' ? '600' : '400',
    transform: o.rotation ? `rotate(${o.rotation}deg)` : undefined,
  }
})

function onEditorKey(e: KeyboardEvent): void {
  if (e.key === 'Escape' || (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) || (e.key === 'Enter' && editing.value?.field !== 'text')) {
    e.preventDefault()
    commitText()
  }
  e.stopPropagation()
}

// ---------- commands ----------
function del(): void {
  apply(deleteObjects(board.value, selection.value.filter((id) => !board.value.objects[id]?.locked)))
  select([])
}
function dup(): void {
  const d = duplicate(board.value, selection.value)
  apply(d.ops)
  select(d.ids)
}
function setSel(props: Record<string, unknown>): void {
  apply(setProps(board.value, selection.value, props))
}
function toFront(): void {
  apply(bringToFront(board.value, selection.value))
}
function toBack(): void {
  apply(sendToBack(board.value, selection.value))
}
function toggleLock(): void {
  apply(setProps(board.value, selection.value, { locked: anyLocked.value ? null : true }))
}
function wrap(): void {
  const w = wrapInFrame(board.value, selection.value, L.value.frameTitle)
  apply(w.ops)
  if (w.id) select([w.id])
}
function alignLabel(edge: AlignEdge): string {
  const key = `align${edge.charAt(0).toUpperCase()}${edge.slice(1)}` as keyof BoardLabels
  return L.value[key] as string
}
function doAlign(edge: AlignEdge): void {
  apply(alignCmd(board.value, selection.value, edge))
}
function doDistribute(axis: 'x' | 'y'): void {
  apply(distribute(board.value, selection.value, axis))
}
function undo(): void {
  doc.undo()
}
function redo(): void {
  doc.redo()
}

// ---------- clipboard ----------
const CLIP = 'dsk-board/v1'
let pasteCount = 0
function onCopy(e: ClipboardEvent, cut = false): void {
  if (editing.value || selection.value.length === 0) return
  const ids = withChildren(board.value, selection.value)
  const objects = [...ids].map((id) => board.value.objects[id]).filter(Boolean)
  e.clipboardData?.setData('text/plain', JSON.stringify({ [CLIP]: true, objects }))
  e.preventDefault()
  pasteCount = 0
  if (cut) del()
}
function onPaste(e: ClipboardEvent): void {
  if (editing.value || viewOnly.value) return
  const text = e.clipboardData?.getData('text/plain') ?? ''
  let objects: BoardObject[] | null = null
  try {
    const data = JSON.parse(text)
    if (data && data[CLIP] && Array.isArray(data.objects)) objects = data.objects
  } catch {
    // Plain text: a sticky with it.
  }
  e.preventDefault()
  if (!objects) {
    if (!text.trim()) return
    const { id, ops } = createObject(board.value, 'sticky', inView(lastPointer) ? lastPointer : center(viewRect.value), { text: text.trim().slice(0, 2000) })
    apply(ops)
    select([id])
    return
  }
  const box = unionRects(objects.filter((o) => o.type !== 'connector').map((o) => bounds(o)))
  pasteCount++
  const offset = box && !inView(center(box)) ? { x: center(viewRect.value).x - center(box).x, y: center(viewRect.value).y - center(box).y } : { x: 24 * pasteCount, y: 24 * pasteCount }
  const p = pasteObjects(board.value, objects, offset)
  apply(p.ops)
  select(p.ids)
}
function inView(p: Point): boolean {
  const r = viewRect.value
  return p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h
}

// ---------- keyboard ----------
function onKey(e: KeyboardEvent): void {
  if (editing.value) return
  const mod = e.metaKey || e.ctrlKey
  const k = e.key.toLowerCase()
  if (e.key === ' ') {
    spaceDown.value = true
    e.preventDefault()
    return
  }
  if (mod && k === 'z') {
    e.preventDefault()
    if (e.shiftKey) redo()
    else undo()
    return
  }
  if (mod && k === 'y') return void (e.preventDefault(), redo())
  if (mod && k === 'a') return void (e.preventDefault(), select(Object.keys(board.value.objects)))
  if (mod && k === 'd') return void (e.preventDefault(), dup())
  if (mod && (e.key === ']' || e.key === '}')) return void (e.preventDefault(), toFront())
  if (mod && (e.key === '[' || e.key === '{')) return void (e.preventDefault(), toBack())
  if (mod && (k === '=' || k === '+')) return void (e.preventDefault(), vp.zoomBy(1.25, undefined, true))
  if (mod && k === '-') return void (e.preventDefault(), vp.zoomBy(0.8, undefined, true))
  if (e.shiftKey && (e.key === '1' || e.key === '!')) return void (e.preventDefault(), fitAll())
  if (mod) return
  if (e.key === 'Escape') {
    select([])
    tool.value = 'select'
    shapeOpen.value = emojiOpen.value = exportOpen.value = templatesOpen.value = false
    return
  }
  if (viewOnly.value) return
  if (e.key === 'Delete' || e.key === 'Backspace') return void (e.preventDefault(), del())
  if (e.key === 'Enter' && single.value) return void (e.preventDefault(), startEdit(single.value.id))
  if (e.altKey && e.key.startsWith('Arrow')) {
    // Alt + arrow: a connected copy on that side (the keyboard's quick connect).
    e.preventDefault()
    const side = ({ ArrowUp: 'top', ArrowRight: 'right', ArrowDown: 'bottom', ArrowLeft: 'left' } as Record<string, Side>)[e.key]
    const o = single.value
    if (side && isConnectable(o) && !o.locked) quickAdd(o.id, side)
    return
  }
  if (e.key.startsWith('Arrow') && selection.value.length) {
    e.preventDefault()
    const step = e.shiftKey ? 10 : 1
    const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0
    const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0
    apply(moveObjects(board.value, selection.value, dx, dy), 'nudge')
    return
  }
  const map: Record<string, Tool> = { v: 'select', h: 'hand', n: 'sticky', s: 'shape', t: 'text', f: 'frame', l: 'connector', e: 'emoji', p: 'pen', m: 'marker', x: 'eraser' }
  if (map[k]) {
    tool.value = map[k]!
    shapeOpen.value = emojiOpen.value = inkOpen.value = false
  }
}
function onKeyUp(e: KeyboardEvent): void {
  if (e.key === ' ') spaceDown.value = false
}

// ---------- overlays (screen space) ----------
function boxHandles(r: Rect) {
  const pts: Record<string, Point> = {
    nw: { x: r.x, y: r.y }, n: { x: r.x + r.w / 2, y: r.y }, ne: { x: r.x + r.w, y: r.y }, e: { x: r.x + r.w, y: r.y + r.h / 2 },
    se: { x: r.x + r.w, y: r.y + r.h }, s: { x: r.x + r.w / 2, y: r.y + r.h }, sw: { x: r.x, y: r.y + r.h }, w: { x: r.x, y: r.y + r.h / 2 },
  }
  return Object.entries(pts).map(([id, p]) => ({ id, ...toScreen(view.value, p) }))
}

const handles = computed(() => {
  if (selectedObjects.value.length > 1) {
    const box = selectionBox.value
    if (!box || anyLocked.value || viewOnly.value || inter.value?.kind === 'move' || editing.value) return []
    return boxHandles(box)
  }
  const o = single.value
  if (!o || o.locked || viewOnly.value || inter.value?.kind === 'move' || editing.value) return []
  if (o.type === 'connector') {
    const pts = connectorPoints(o, board.value)
    return [
      { id: 'from', ...toScreen(view.value, pts[0]!) },
      { id: 'to', ...toScreen(view.value, pts[pts.length - 1]!) },
    ]
  }
  const c = center(o)
  const pts: Record<string, Point> = {
    nw: { x: o.x, y: o.y }, n: { x: o.x + o.w / 2, y: o.y }, ne: { x: o.x + o.w, y: o.y }, e: { x: o.x + o.w, y: o.y + o.h / 2 },
    se: { x: o.x + o.w, y: o.y + o.h }, s: { x: o.x + o.w / 2, y: o.y + o.h }, sw: { x: o.x, y: o.y + o.h }, w: { x: o.x, y: o.y + o.h / 2 },
  }
  const keys = o.type === 'text' ? ['e', 'w'] : o.type === 'emoji' ? ['nw', 'ne', 'se', 'sw'] : Object.keys(pts)
  const list = keys.map((id) => ({ id, ...toScreen(view.value, rotatePoint(pts[id]!, c, o.rotation ?? 0)) }))
  if (o.type !== 'frame') {
    // Off the top-right corner: the middle of the top side has the quick-connect dot.
    const corner = rotatePoint({ x: o.x + o.w + 16 / view.value.k, y: o.y - 16 / view.value.k }, c, o.rotation ?? 0)
    list.push({ id: 'rotate', ...toScreen(view.value, corner) })
  }
  return list
})

/** The quick-connect dots: on the hovered object, else on the single selected one. */
const dots = computed(() => {
  if (viewOnly.value || editing.value || inter.value || tool.value !== 'select') return []
  const id = hoverId.value ?? single.value?.id
  const o = id ? board.value.objects[id] : null
  if (!isConnectable(o) || o.locked) return []
  const r = bounds(o)
  // Too small on screen for four dots around it.
  if (Math.max(r.w, r.h) * view.value.k < 16) return []
  return SIDES.map((side) => {
    const s = toScreen(view.value, sidePoint(r, side))
    const n = sideNormal(side)
    return { id: o.id, side, x: s.x + n.x * DOT_OFFSET, y: s.y + n.y * DOT_OFFSET }
  })
})

const groupOutline = computed(() => {
  const box = selectionBox.value
  if (!box || selectedObjects.value.length < 2) return null
  const a = toScreen(view.value, box)
  return { x: a.x, y: a.y, w: box.w * view.value.k, h: box.h * view.value.k }
})

const outlines = computed(() =>
  selectedObjects.value.map((o) => {
    if (o.type === 'connector') return { id: o.id, d: 'M' + connectorPoints(o, board.value).map((p) => { const s = toScreen(view.value, p); return `${s.x} ${s.y}` }).join(' L') }
    const c = center(o)
    const corners = [
      { x: o.x, y: o.y }, { x: o.x + o.w, y: o.y }, { x: o.x + o.w, y: o.y + o.h }, { x: o.x, y: o.y + o.h },
    ].map((p) => toScreen(view.value, rotatePoint(p, c, o.rotation ?? 0)))
    return { id: o.id, d: 'M' + corners.map((p) => `${p.x} ${p.y}`).join(' L') + ' Z' }
  }),
)

const preview = computed(() => {
  const it = inter.value
  if (!it) return null
  if (it.kind === 'marquee' || it.kind === 'create') {
    const r = rectOf(it.start, it.cur)
    const s = toScreen(view.value, r)
    return { kind: it.kind, x: s.x, y: s.y, w: r.w * view.value.k, h: r.h * view.value.k }
  }
  if (it.kind === 'quick') {
    const src = board.value.objects[it.id]
    if (!src || !it.moved) return null
    const k = view.value.k
    const sr = bounds(src)
    const target = quickTarget(it.cur, it.id)
    const objects: Record<string, BoardObject> = { [src.id]: src }
    let to: ConnectorEnd
    let ghost: Rect | null = null
    let highlight: Rect | null = null
    if (target) {
      highlight = bounds(target)
      to = { id: target.id, side: connectSide(sr, it.side, highlight) }
      objects[target.id] = target
    } else if (!(it.cur.x >= sr.x && it.cur.x <= sr.x + sr.w && it.cur.y >= sr.y && it.cur.y <= sr.y + sr.h)) {
      // Where the copy would land, centred on the pointer.
      ghost = { x: it.cur.x - src.w / 2, y: it.cur.y - src.h / 2, w: src.w, h: src.h }
      to = { id: '$ghost', side: connectSide(sr, it.side, ghost) }
      objects.$ghost = { ...src, id: '$ghost', ...ghost, rotation: undefined }
    } else to = { x: it.cur.x, y: it.cur.y }
    const line = { id: '$preview', type: 'connector', x: 0, y: 0, w: 0, h: 0, z: '', from: { id: src.id, side: it.side }, to, route: 'elbow' } as ConnectorObject
    const pts = connectorPoints(line, { version: 1, objects }).map((q) => toScreen(view.value, q))
    const scr = (r: Rect) => ({ ...toScreen(view.value, r), w: r.w * k, h: r.h * k })
    const end = 'id' in to && to.side ? toScreen(view.value, sidePoint(highlight ?? ghost!, to.side)) : null
    return { kind: 'quick' as const, d: 'M' + pts.map((q) => `${q.x} ${q.y}`).join(' L'), target: highlight ? scr(highlight) : null, ghost: ghost ? scr(ghost) : null, end }
  }
  if (it.kind === 'connect' || it.kind === 'end') {
    let a: Point
    if (it.kind === 'connect') {
      a = 'id' in it.from ? center(bounds(board.value.objects[it.from.id]!)) : it.from
    } else {
      const c = board.value.objects[it.id] as ConnectorObject
      const pts = connectorPoints(c, board.value)
      a = it.which === 'to' ? pts[0]! : pts[pts.length - 1]!
    }
    const s1 = toScreen(view.value, a)
    const s2 = toScreen(view.value, it.cur)
    const target = targetFor(it.cur)
    const tr = target ? bounds(target) : null
    return { kind: 'line', x1: s1.x, y1: s1.y, x2: s2.x, y2: s2.y, target: tr ? { ...toScreen(view.value, tr), w: tr.w * view.value.k, h: tr.h * view.value.k } : null }
  }
  return null
})

const liveStroke = computed(() => {
  void drawTick.value
  const it = inter.value
  if (!it || it.kind !== 'draw') return null
  const style = ink.value[it.tool]
  return {
    d: smoothPath(it.points.map((p) => toScreen(view.value, p))),
    color: style.color,
    width: style.width * view.value.k,
    marker: it.tool === 'marker',
  }
})
const erasing = computed(() => {
  void drawTick.value
  const it = inter.value
  return it && it.kind === 'erase' ? it.ids : null
})

const guideLines = computed(() =>
  guides.value.map((g) => {
    const a = toScreen(view.value, g.axis === 'x' ? { x: g.at, y: g.from } : { x: g.from, y: g.at })
    const b = toScreen(view.value, g.axis === 'x' ? { x: g.at, y: g.to } : { x: g.to, y: g.at })
    return { x1: a.x, y1: a.y, x2: b.x, y2: b.y }
  }),
)

const barEl = ref<HTMLElement | null>(null)
const barSize = ref({ w: 0, h: 44 })
const barPos = computed(() => {
  const box = selectionBox.value
  if (!box || inter.value || editing.value || viewOnly.value) return null
  const top = toScreen(view.value, { x: box.x + box.w / 2, y: box.y })
  const bottom = toScreen(view.value, { x: box.x, y: box.y + box.h })
  const half = barSize.value.w / 2
  const width = vp.size.value.width
  const x = Math.max(8 + half, Math.min(width - 8 - half, top.x))
  // Clear of the quick-connect dots and the rotate handle.
  const gap = isConnectable(single.value) && !single.value.locked ? DOT_OFFSET + 20 : 12
  // Above the selection; below it when there is no room; never off screen.
  let y = top.y - barSize.value.h - gap
  if (y < 8) y = Math.min(bottom.y + gap, vp.size.value.height - barSize.value.h - 8)
  return { left: `${x}px`, top: `${Math.max(8, y)}px` }
})
watch(
  () => `${barPos.value === null}|${selection.value.join()}`,
  () =>
    nextTick(() => {
      const el = barEl.value
      if (el && (el.offsetWidth !== barSize.value.w || el.offsetHeight !== barSize.value.h)) barSize.value = { w: el.offsetWidth, h: el.offsetHeight }
    }),
)

const remote = computed(() =>
  others.value.map((p, i) => {
    const color = p.color ?? PRESENCE_COLORS[i % PRESENCE_COLORS.length]!
    const cursor = p.cursor ? toScreen(view.value, p.cursor) : null
    const boxes = (p.selection ?? [])
      .map((id) => board.value.objects[id])
      .filter((o): o is BoardObject => !!o)
      .map((o) => {
        const r = bounds(o, board.value)
        const a = toScreen(view.value, r)
        return { id: o.id, x: a.x - 3, y: a.y - 3, w: r.w * view.value.k + 6, h: r.h * view.value.k + 6 }
      })
    return { client: p.client, name: p.name ?? p.user ?? '', color, cursor, boxes }
  }),
)

// ---------- minimap ----------
const MINI = { w: 200, h: 140 }
const mini = computed(() => {
  const all = boardBounds(board.value)
  const r = viewRect.value
  const box = unionRects([all ?? r, r])!
  // Not laid out yet (a hidden or zero-size container): nothing to draw.
  if (!(box.w > 0 && box.h > 0)) return { objects: [], view: { x: 0, y: 0, w: 0, h: 0 }, scale: 1, ox: 0, oy: 0 }
  const scale = Math.min(MINI.w / box.w, MINI.h / box.h)
  const ox = (MINI.w - box.w * scale) / 2 - box.x * scale
  const oy = (MINI.h - box.h * scale) / 2 - box.y * scale
  const tr = (rr: Rect) => ({ x: rr.x * scale + ox, y: rr.y * scale + oy, w: Math.max(1, rr.w * scale), h: Math.max(1, rr.h * scale) })
  const objects = Object.values(board.value.objects)
    .filter((o) => o.type !== 'connector')
    .slice(0, 3000)
    .map((o) => ({ id: o.id, ...tr(bounds(o)), fill: o.type === 'sticky' ? STICKY_FILL[o.color] : o.type === 'frame' ? 'var(--bd-frame-stroke, #d5d9e0)' : 'var(--bd-mini, #9aa3af)' }))
  return { objects, view: tr(r), scale, ox, oy }
})
function onMiniPointer(e: PointerEvent): void {
  if (e.type === 'pointermove' && e.buttons !== 1) return
  const el = e.currentTarget as HTMLElement
  const rr = el.getBoundingClientRect()
  const m = mini.value
  const p = { x: (e.clientX - rr.left - m.ox) / m.scale, y: (e.clientY - rr.top - m.oy) / m.scale }
  vp.centre(p, e.type === 'pointerdown')
}

// ---------- export ----------
function download(name: string, blob: Blob): void {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 1000)
}
function svgString(): { svg: string; width: number; height: number } {
  const family = root.value ? getComputedStyle(root.value).fontFamily : undefined
  return boardToSvg(board.value, { measure: measure.value, fontFamily: family, ids: selection.value.length ? selection.value : undefined, background: '#ffffff' })
}
function exportSvg(): void {
  download('board.svg', new Blob([svgString().svg], { type: 'image/svg+xml' }))
  exportOpen.value = false
}
async function toPng(scale = 2): Promise<Blob> {
  const { svg, width, height } = svgString()
  const img = new Image()
  img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg)
  await img.decode()
  const canvas = document.createElement('canvas')
  canvas.width = width * scale
  canvas.height = height * scale
  const ctx = canvas.getContext('2d')!
  ctx.scale(scale, scale)
  ctx.drawImage(img, 0, 0, width, height)
  return new Promise((resolve) => canvas.toBlob((b) => resolve(b!), 'image/png'))
}
async function exportPng(): Promise<void> {
  download('board.png', await toPng())
  exportOpen.value = false
}
function exportJson(): void {
  download('board.json', new Blob([JSON.stringify(board.value, null, 2)], { type: 'application/json' }))
  exportOpen.value = false
}

const emptyHint = computed(() => Object.keys(board.value.objects).length === 0 && !viewOnly.value)

defineExpose({ doc, applyRemote, sync: () => sync, fit: fitAll, select, toPng, toSvg: svgString, zoomTo: vp.zoomTo })

// Swatches.
const stickySwatches = STICKY_COLORS.map((c) => ({ id: c as StickyColor, color: STICKY_FILL[c] }))
const singleShape = computed(() => (single.value?.type === 'shape' ? single.value : null))
const onlyType = computed(() => (selectedTypes.value.size === 1 ? [...selectedTypes.value][0] : null))
const firstConnector = computed(() => selectedObjects.value.find((o): o is ConnectorObject => o.type === 'connector') ?? null)
</script>

<template>
  <div
    ref="root"
    class="bd-root"
    :class="{ 'bd-root--readonly': viewOnly, [`bd-tool-${tool}`]: true, 'bd-panning': spaceDown || inter?.kind === 'pan' }"
    tabindex="0"
    @keydown="onKey"
    @keyup="onKeyUp"
    @copy="onCopy($event)"
    @cut="onCopy($event, true)"
    @paste="onPaste"
  >
    <svg
      ref="svgEl"
      class="bd-canvas"
      @pointerdown="onPointerDown"
      @pointermove="onPointerMove"
      @pointerup="onPointerUp"
      @pointercancel="onPointerUp"
      @pointerleave="hoverId = null"
      @wheel.prevent="onWheel"
      @dblclick="onDblClick"
      @contextmenu.prevent
    >
      <defs>
        <pattern
          :id="`bd-dots-${uid}`"
          :width="dotGap"
          :height="dotGap"
          patternUnits="userSpaceOnUse"
          :x="view.x % dotGap"
          :y="view.y % dotGap"
        >
          <circle
            :cx="dotGap / 2"
            :cy="dotGap / 2"
            :r="Math.max(0.6, Math.min(1.4, view.k))"
            class="bd-dot"
          />
        </pattern>
      </defs>
      <rect
        class="bd-bg"
        width="100%"
        height="100%"
        :fill="`url(#bd-dots-${uid})`"
      />
      <g :transform="transform">
        <SvgTree
          v-for="o in visible"
          :key="o.id"
          :node="rendered(o)"
          :class="{ 'bd-editing': editing?.id === o.id, 'bd-erasing': erasing?.has(o.id) }"
        />
      </g>
      <g class="bd-overlay">
        <rect
          v-if="groupOutline"
          :x="groupOutline.x"
          :y="groupOutline.y"
          :width="groupOutline.w"
          :height="groupOutline.h"
          class="bd-group-outline"
        />
        <path
          v-for="ol in outlines"
          :key="ol.id"
          :d="ol.d"
          class="bd-outline"
        />
        <path
          v-if="liveStroke"
          :d="liveStroke.d"
          fill="none"
          :stroke="liveStroke.color"
          :stroke-width="liveStroke.width"
          :stroke-opacity="liveStroke.marker ? 0.45 : 1"
          :stroke-linecap="liveStroke.marker ? 'square' : 'round'"
          stroke-linejoin="round"
          class="bd-live-stroke"
        />
        <line
          v-for="(g, i) in guideLines"
          :key="i"
          v-bind="g"
          class="bd-guide"
        />
        <template v-if="preview">
          <rect
            v-if="preview.kind === 'marquee' || preview.kind === 'create'"
            :x="preview.x"
            :y="preview.y"
            :width="preview.w"
            :height="preview.h"
            :class="preview.kind === 'marquee' ? 'bd-marquee' : 'bd-create'"
          />
          <template v-else-if="preview.kind === 'quick'">
            <rect
              v-if="preview.target"
              :x="preview.target.x - 3"
              :y="preview.target.y - 3"
              :width="preview.target.w + 6"
              :height="preview.target.h + 6"
              rx="6"
              class="bd-drop"
            />
            <rect
              v-if="preview.ghost"
              :x="preview.ghost.x"
              :y="preview.ghost.y"
              :width="preview.ghost.w"
              :height="preview.ghost.h"
              rx="4"
              class="bd-create"
            />
            <path
              :d="preview.d"
              class="bd-connect-line"
              fill="none"
            />
            <circle
              v-if="preview.end"
              :cx="preview.end.x"
              :cy="preview.end.y"
              r="5"
              class="bd-connect-end"
            />
          </template>
          <template v-else-if="preview.kind === 'line'">
            <rect
              v-if="preview.target"
              :x="preview.target.x - 3"
              :y="preview.target.y - 3"
              :width="preview.target.w + 6"
              :height="preview.target.h + 6"
              rx="6"
              class="bd-drop"
            />
            <line
              :x1="preview.x1"
              :y1="preview.y1"
              :x2="preview.x2"
              :y2="preview.y2"
              class="bd-connect-line"
            />
          </template>
        </template>
        <g
          v-for="r in remote"
          :key="r.client"
          class="bd-remote"
        >
          <rect
            v-for="bx in r.boxes"
            :key="bx.id"
            :x="bx.x"
            :y="bx.y"
            :width="bx.w"
            :height="bx.h"
            rx="4"
            fill="none"
            :stroke="r.color"
            stroke-width="2"
          />
          <g
            v-if="r.cursor"
            :transform="`translate(${r.cursor.x} ${r.cursor.y})`"
            class="bd-cursor"
          >
            <path
              d="M0 0 L0 16 L4.5 12 L7.5 19 L10 18 L7 11 L13 11 Z"
              :fill="r.color"
              stroke="#fff"
              stroke-width="1.2"
            />
            <g
              v-if="r.name"
              transform="translate(14 18)"
            >
              <rect
                :width="r.name.length * 7 + 12"
                height="20"
                rx="6"
                :fill="r.color"
              />
              <text
                x="6"
                y="14"
                font-size="12"
                fill="#fff"
              >{{ r.name }}</text>
            </g>
          </g>
        </g>
        <template
          v-for="hd in handles"
          :key="hd.id"
        >
          <circle
            v-if="hd.id === 'rotate' || hd.id === 'from' || hd.id === 'to'"
            :cx="hd.x"
            :cy="hd.y"
            r="6"
            :data-handle="hd.id"
            :class="['bd-handle', `bd-handle--${hd.id}`]"
          />
          <rect
            v-else
            :x="hd.x - 5"
            :y="hd.y - 5"
            width="10"
            height="10"
            rx="2"
            :data-handle="hd.id"
            :class="['bd-handle', `bd-handle--${hd.id}`]"
          />
        </template>
        <g
          v-for="d in dots"
          :key="d.side"
          :data-handle="`connect-${d.side}`"
          :data-id="d.id"
          :class="['bd-connect', `bd-connect--${d.side}`]"
          role="button"
          :aria-label="L.quickConnect"
        >
          <title>{{ L.quickConnect }}</title>
          <circle
            :cx="d.x"
            :cy="d.y"
            r="12"
            class="bd-connect-hit"
          />
          <circle
            :cx="d.x"
            :cy="d.y"
            r="6"
            class="bd-connect-dot"
          />
        </g>
      </g>
    </svg>

    <textarea
      v-if="editing"
      ref="textarea"
      v-model="editing.value"
      class="bd-text-editor"
      :style="editorStyle"
      spellcheck="false"
      @keydown="onEditorKey"
      @blur="commitText"
    />

    <div
      v-if="provider"
      class="bd-panel bd-status"
      :class="`bd-status--${ready ? status ?? 'online' : 'connecting'}`"
    >
      <span class="bd-status-dot" />
      <span
        v-if="user?.name"
        class="bd-avatar bd-avatar--me"
        :style="{ background: myColor }"
        :title="`${user.name} (${L.you})`"
      >{{ user.name.slice(0, 1).toUpperCase() }}</span>
      <span
        v-if="user?.name && others.length"
        class="bd-avatar-sep"
      />
      <span
        v-for="o in others.slice(0, 6)"
        :key="o.client"
        class="bd-avatar"
        :style="{ background: o.color }"
        :title="o.name ?? o.user"
      >{{ (o.name ?? o.user ?? '?').slice(0, 1).toUpperCase() }}</span>
    </div>
    <div
      v-if="emptyHint && ready"
      class="bd-hint"
    >
      {{ L.emptyHint }}
    </div>

    <!-- tools -->
    <div
      v-if="locked"
      class="bd-panel bd-locked"
    >
      <Lock :size="16" />
      <span>{{ L.boardLocked }}<template v-if="board.meta?.lockedBy"> · {{ board.meta.lockedBy }}</template></span>
      <UidButton
        v-if="canLock"
        size="sm"
        variant="secondary"
        class="bd-unlock"
        @click="toggleBoardLock"
      >
        {{ L.unlockBoard }}
      </UidButton>
    </div>
    <div
      v-if="!viewOnly"
      class="bd-panel bd-tools"
    >
      <UidTooltip
        v-for="t in tools"
        :key="t.id"
        :content="t.label"
        placement="right"
      >
        <UidButton
          size="sm"
          :variant="tool === t.id ? 'secondary' : 'ghost'"
          :icon="t.icon"
          :aria-label="t.label"
          :class="`bd-tool bd-tool--${t.id}`"
          @click="pickTool(t.id)"
        />
      </UidTooltip>
      <span class="bd-sep" />
      <UidTooltip
        :content="L.undo"
        placement="right"
      >
        <UidButton
          size="sm"
          variant="ghost"
          :icon="Undo2"
          :aria-label="L.undo"
          :disabled="!doc.canUndo"
          @click="undo"
        />
      </UidTooltip>
      <UidTooltip
        :content="L.redo"
        placement="right"
      >
        <UidButton
          size="sm"
          variant="ghost"
          :icon="Redo2"
          :aria-label="L.redo"
          :disabled="!doc.canRedo"
          @click="redo"
        />
      </UidTooltip>
      <span class="bd-sep" />
      <UidTooltip
        :content="L.templates"
        placement="right"
      >
        <UidButton
          size="sm"
          :variant="templatesOpen ? 'secondary' : 'ghost'"
          :icon="LayoutTemplate"
          :aria-label="L.templates"
          data-control="templates"
          @click="templatesOpen = !templatesOpen"
        />
      </UidTooltip>
    </div>
    <div
      v-if="templatesOpen && !viewOnly"
      class="bd-panel bd-flyout bd-flyout--templates"
      role="menu"
    >
      <button
        v-for="t in templates"
        :key="t.id"
        type="button"
        role="menuitem"
        class="bd-template"
        :data-template="t.id"
        @click="addTemplate(t.id)"
      >
        <span class="bd-template__title">{{ t.title }}</span>
        <span class="bd-template__desc">{{ t.description }}</span>
      </button>
    </div>
    <div
      v-if="shapeOpen && tool === 'shape'"
      class="bd-panel bd-flyout bd-flyout--shapes"
    >
      <button
        v-for="k in SHAPES"
        :key="k"
        type="button"
        :class="['bd-swatch-btn', { 'is-active': shapeKind === k }]"
        :title="L.shapes[k]"
        @click="shapeKind = k; shapeOpen = false"
      >
        <svg
          viewBox="-2 -2 28 22"
          width="28"
          height="22"
        ><path
          :d="shapePath(k, 24, 18)"
          fill="none"
          stroke="currentColor"
          stroke-width="1.6"
        /></svg>
      </button>
    </div>
    <div
      v-if="emojiOpen && tool === 'emoji'"
      class="bd-panel bd-flyout bd-flyout--emoji"
    >
      <button
        v-for="em in EMOJI"
        :key="em"
        type="button"
        :class="['bd-emoji-btn', { 'is-active': emojiChar === em }]"
        @click="emojiChar = em; emojiOpen = false"
      >
        {{ em }}
      </button>
    </div>

    <div
      v-if="inkOpen && (tool === 'pen' || tool === 'marker')"
      class="bd-panel bd-flyout bd-flyout--ink"
    >
      <button
        v-for="c in (tool === 'pen' ? PEN_COLORS : MARKER_COLORS)"
        :key="c"
        type="button"
        :class="['bd-color', { 'is-active': ink[tool].color === c }]"
        :style="{ background: c }"
        :aria-label="c"
        @click="ink[tool].color = c"
      />
      <span class="bd-flyout-break" />
      <button
        v-for="w in (tool === 'pen' ? PEN_WIDTHS : MARKER_WIDTHS)"
        :key="w"
        type="button"
        :class="['bd-swatch-btn', { 'is-active': ink[tool].width === w }]"
        :aria-label="`${L.width} ${w}`"
        @click="ink[tool].width = w"
      >
        <span
          class="bd-width-dot"
          :style="{ width: `${Math.min(24, w)}px`, height: `${Math.min(24, w)}px`, background: ink[tool].color, opacity: tool === 'marker' ? 0.6 : 1 }"
        />
      </button>
    </div>

    <!-- context bar -->
    <div
      v-if="barPos && selectedObjects.length"
      ref="barEl"
      class="bd-panel bd-bar"
      :style="barPos"
      @pointerdown.stop
    >
      <template v-if="onlyType === 'sticky'">
        <button
          v-for="sw in stickySwatches"
          :key="sw.id"
          type="button"
          class="bd-color"
          :style="{ background: sw.color }"
          :aria-label="sw.id"
          @click="setSel({ color: sw.id })"
        />
        <span class="bd-sep" />
      </template>
      <template v-if="onlyType === 'ink'">
        <button
          v-for="c in [...PEN_COLORS.slice(0, 7), ...MARKER_COLORS.slice(0, 3)]"
          :key="'i' + c"
          type="button"
          class="bd-color bd-color--sm"
          :style="{ background: c }"
          @click="setSel({ color: c })"
        />
        <UidButton
          v-for="w in [2, 4, 8, 20]"
          :key="'w' + w"
          size="sm"
          :variant="single?.type === 'ink' && single.width === w ? 'secondary' : 'ghost'"
          @click="setSel({ width: w })"
        >
          {{ w }}
        </UidButton>
        <span class="bd-sep" />
      </template>
      <template v-if="onlyType === 'shape'">
        <select
          v-if="singleShape"
          class="bd-select"
          :value="singleShape.kind"
          @change="setSel({ kind: ($event.target as HTMLSelectElement).value })"
        >
          <option
            v-for="k in SHAPES"
            :key="k"
            :value="k"
          >
            {{ L.shapes[k] }}
          </option>
        </select>
        <span class="bd-label">{{ L.fill }}</span>
        <button
          v-for="c in PALETTE"
          :key="'f' + c"
          type="button"
          class="bd-color bd-color--sm"
          :style="{ background: c }"
          @click="setSel({ fill: c })"
        />
        <span class="bd-label">{{ L.stroke }}</span>
        <button
          v-for="c in PALETTE.slice(0, 9)"
          :key="'s' + c"
          type="button"
          class="bd-color bd-color--sm bd-color--ring"
          :style="{ borderColor: c }"
          @click="setSel({ stroke: c })"
        />
        <UidButton
          size="sm"
          :variant="singleShape?.strokeStyle === 'dashed' ? 'secondary' : 'ghost'"
          @click="setSel({ strokeStyle: singleShape?.strokeStyle === 'dashed' ? null : 'dashed' })"
        >
          {{ L.dashed }}
        </UidButton>
        <span class="bd-sep" />
      </template>
      <template v-if="onlyType === 'text'">
        <UidButton
          v-for="vr in (['title', 'h2', 'body'] as const)"
          :key="vr"
          size="sm"
          :variant="single?.type === 'text' && single.variant === vr ? 'secondary' : 'ghost'"
          @click="setSel({ variant: vr })"
        >
          {{ L[vr] }}
        </UidButton>
        <button
          v-for="c in PALETTE.slice(0, 9)"
          :key="'t' + c"
          type="button"
          class="bd-color bd-color--sm"
          :style="{ background: c }"
          @click="setSel({ color: c })"
        />
        <span class="bd-sep" />
      </template>
      <template v-if="firstConnector && onlyType === 'connector'">
        <UidButton
          v-for="rt in (['straight', 'elbow', 'curve'] as const)"
          :key="rt"
          size="sm"
          :variant="firstConnector.route === rt ? 'secondary' : 'ghost'"
          @click="setSel({ route: rt })"
        >
          {{ L[rt] }}
        </UidButton>
        <UidButton
          size="sm"
          :variant="(firstConnector.startArrow ?? 'none') !== 'none' ? 'secondary' : 'ghost'"
          @click="setSel({ startArrow: (firstConnector.startArrow ?? 'none') !== 'none' ? null : 'arrow' })"
        >
          ←
        </UidButton>
        <UidButton
          size="sm"
          :variant="(firstConnector.endArrow ?? 'arrow') !== 'none' ? 'secondary' : 'ghost'"
          @click="setSel({ endArrow: (firstConnector.endArrow ?? 'arrow') !== 'none' ? 'none' : 'arrow' })"
        >
          →
        </UidButton>
        <UidButton
          size="sm"
          :variant="firstConnector.strokeStyle === 'dashed' ? 'secondary' : 'ghost'"
          @click="setSel({ strokeStyle: firstConnector.strokeStyle === 'dashed' ? null : 'dashed' })"
        >
          {{ L.dashed }}
        </UidButton>
        <button
          v-for="c in PALETTE.slice(0, 9)"
          :key="'c' + c"
          type="button"
          class="bd-color bd-color--sm"
          :style="{ background: c }"
          @click="setSel({ stroke: c })"
        />
        <span class="bd-sep" />
      </template>
      <template v-if="selectedObjects.length > 1">
        <UidTooltip
          v-for="a in ([['left', AlignStartVertical], ['centerX', AlignCenterVertical], ['right', AlignEndVertical], ['top', AlignStartHorizontal], ['centerY', AlignCenterHorizontal], ['bottom', AlignEndHorizontal]] as const)"
          :key="a[0]"
          :content="alignLabel(a[0])"
          placement="top"
        >
          <UidButton
            size="sm"
            variant="ghost"
            :icon="a[1]"
            @click="doAlign(a[0])"
          />
        </UidTooltip>
        <UidButton
          v-if="selectedObjects.length > 2"
          size="sm"
          variant="ghost"
          :title="L.distributeX"
          @click="doDistribute('x')"
        >
          ⇹
        </UidButton>
        <UidTooltip
          :content="L.wrap"
          placement="top"
        >
          <UidButton
            size="sm"
            variant="ghost"
            :icon="Frame"
            @click="wrap"
          />
        </UidTooltip>
        <span class="bd-sep" />
      </template>
      <UidTooltip
        :content="L.front"
        placement="top"
      >
        <UidButton
          size="sm"
          variant="ghost"
          :icon="ArrowUpToLine"
          @click="toFront"
        />
      </UidTooltip>
      <UidTooltip
        :content="L.back"
        placement="top"
      >
        <UidButton
          size="sm"
          variant="ghost"
          :icon="ArrowDownToLine"
          @click="toBack"
        />
      </UidTooltip>
      <UidTooltip
        :content="L.duplicate"
        placement="top"
      >
        <UidButton
          size="sm"
          variant="ghost"
          :icon="Copy"
          @click="dup"
        />
      </UidTooltip>
      <UidTooltip
        :content="anyLocked ? L.unlock : L.lock"
        placement="top"
      >
        <UidButton
          size="sm"
          :variant="anyLocked ? 'secondary' : 'ghost'"
          :icon="anyLocked ? Lock : LockOpen"
          @click="toggleLock"
        />
      </UidTooltip>
      <UidTooltip
        :content="L.delete"
        placement="top"
      >
        <UidButton
          size="sm"
          variant="ghost"
          :icon="Trash2"
          class="bd-delete"
          @click="del"
        />
      </UidTooltip>
    </div>

    <!-- zoom, minimap, export -->
    <div class="bd-corner">
      <div
        v-if="showMinimap"
        class="bd-panel bd-minimap"
        @pointerdown="onMiniPointer"
        @pointermove="onMiniPointer"
      >
        <svg
          :width="MINI.w"
          :height="MINI.h"
        >
          <rect
            v-for="m in mini.objects"
            :key="m.id"
            :x="m.x"
            :y="m.y"
            :width="m.w"
            :height="m.h"
            :fill="m.fill"
          />
          <rect
            :x="mini.view.x"
            :y="mini.view.y"
            :width="mini.view.w"
            :height="mini.view.h"
            class="bd-mini-view"
          />
        </svg>
      </div>
      <div class="bd-panel bd-zoom">
        <UidButton
          size="sm"
          variant="ghost"
          :icon="Minus"
          :aria-label="L.zoomOut"
          @click="vp.zoomBy(0.8, undefined, true)"
        />
        <UidButton
          size="sm"
          variant="ghost"
          class="bd-zoom-pct"
          @click="vp.zoomTo(1)"
        >
          {{ zoomPct }}%
        </UidButton>
        <UidButton
          size="sm"
          variant="ghost"
          :icon="Plus"
          :aria-label="L.zoomIn"
          @click="vp.zoomBy(1.25, undefined, true)"
        />
        <UidTooltip
          :content="L.fit"
          placement="top"
        >
          <UidButton
            size="sm"
            variant="ghost"
            :icon="LocateFixed"
            :aria-label="L.fit"
            @click="fitAll()"
          />
        </UidTooltip>
        <UidTooltip
          :content="L.minimap"
          placement="top"
        >
          <UidButton
            size="sm"
            :variant="showMinimap ? 'secondary' : 'ghost'"
            :icon="MapIcon"
            :aria-label="L.minimap"
            @click="showMinimap = !showMinimap"
          />
        </UidTooltip>
        <UidTooltip
          v-if="canLock && !locked"
          :content="L.lockBoard"
          placement="top"
        >
          <UidButton
            size="sm"
            variant="ghost"
            :icon="Lock"
            :aria-label="L.lockBoard"
            class="bd-lock-board"
            @click="toggleBoardLock"
          />
        </UidTooltip>
        <UidTooltip
          :content="L.export"
          placement="top"
        >
          <UidButton
            size="sm"
            variant="ghost"
            :icon="Download"
            :aria-label="L.export"
            @click="exportOpen = !exportOpen"
          />
        </UidTooltip>
      </div>
      <div
        v-if="exportOpen"
        class="bd-panel bd-export"
      >
        <button
          type="button"
          @click="exportPng"
        >
          {{ L.exportPng }}
        </button>
        <button
          type="button"
          @click="exportSvg"
        >
          {{ L.exportSvg }}
        </button>
        <button
          type="button"
          @click="exportJson"
        >
          {{ L.exportJson }}
        </button>
      </div>
    </div>
  </div>
</template>
