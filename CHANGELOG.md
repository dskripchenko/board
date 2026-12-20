# @dskripchenko/board

## 0.4.0

### Minor Changes

- 3198265: Quick connect, as in Miro: a selected (or hovered) sticky, shape, text or frame shows a dot beside each side. A click on a dot adds an empty copy of the object (same kind, size and colour) next to that side, in a free spot, connected by an arrow, selected and open for typing; dragging a dot shows the connector live and connects to the object it is dropped on (by the side facing the source), or drops the connected copy on empty space. Alt + arrow does the same from the keyboard. Each is one step of history and syncs like any change; read-only and locked boards show no dots. In the core: `createConnected`, `connectTo`, `connectSide`, `besideRect`, `isConnectable`, `sideNormal`, `SIDES`, `QUICK_GAP`; `BoardLabels.quickConnect`. The rotate handle moved off the top-right corner to make room for the top dot. The "Show everything" button no longer looks like full screen (a target icon, the tooltip names Shift+1), and the connector tool shows an arrow ("Стрелка (L)" in Russian).

## 0.3.1

### Patch Changes

- 526025f: Types for `require()` under `moduleResolution: node16` and `nodenext`: the build also writes `dist/index.d.cts` and `dist/vue.d.cts`, and `exports["."].require.types` and `exports["./vue"].require.types` point at them. Before, a CommonJS host read the `.d.ts` files as ESM ("Masquerading as ESM"). CI now also runs on Node 26 and checks the package with publint and arethetypeswrong.

## 0.3.0

### Minor Changes

- e29fd10: Workshop templates: event storming (legend and an example on a timeline), customer journey map, user story map and retrospective, in English and Russian. `listTemplates` and `insertTemplate` in the core; a Templates button in `BoardEditor` places one in view (beside the content when the view is taken), selected, as one step of history.

## 0.2.1

### Patch Changes

- 81c89c9: The minimap draws nothing while the editor has no size yet (a hidden or not yet laid out container) instead of `NaN` coordinates that browsers report as errors.

## 0.2.0

### Minor Changes

- 73f0193: Locking the board: a lock button (for those with `lockable`, on by default) locks the board for everyone — the editor turns to viewing with a banner naming who locked it, and only Unlock remains. The lock is a board setting (`meta.locked`, `lockOp()`, `isLocked()`), synced and undoable like any change; `BoardServer` drops object changes that arrive while the board is locked, so every client rolls them back alike.

## 0.1.2

### Patch Changes

- 14a3792: The Vue entry bundles its icons (with the Lucide license): it imports only `vue` and `@dskripchenko/ui` at run time, so it works from a CDN import map (as `@dskripchenko/embed` loads it).

## 0.1.1

### Patch Changes

- 00008d2: Real-time sync sends a drag as a few intermediate positions instead of every pointer move: local changes go out at most every 80 ms (`flushInterval`), and the changes of one object in that window merge into one operation (`compactOps`). The others no longer fall behind or lose frames while someone moves objects.

## 0.1.0

The first release.

- A zero-dependency TypeScript core: the board model (shapes, sticky notes,
  text and titles, frames, connectors, emoji, freehand strokes), strict
  parsing, fractional stacking order, operations with exact inverses,
  geometry and hit testing, editing commands, undo history, one SVG renderer
  for the screen and for export.
- `BoardEditor` and `BoardView` for Vue 3 on `@dskripchenko/ui`: tools,
  snapping guides, resize and rotate (one object or a group), in-place text,
  pen, marker and eraser, clipboard, keyboard shortcuts, a context bar,
  minimap, PNG / SVG / JSON export, light and dark themes, Russian and
  English.
- Real-time collaboration: server-ordered batches, a rebasing client,
  presence (cursors, selections, avatars), `MemoryHub` and `httpProvider`,
  and `BoardServer` as the reference server logic.
