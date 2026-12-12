import type PMPlugin from '../../main'
import type { Project, FilterState, StatusConfig, Task, BoardType } from '../../types'
import { formatDateLong } from '../../utils'
import { type FlatTask, flattenTasks } from '../../store/TaskTreeOps'
import { findTaskById } from '../../store/TaskIndex'
import { applyTaskFilterFlat, isFilterActive } from '../../store/TaskFilter'
import { confirmDialog, openTaskModal } from '../../ui/ModalFactory'
import { renderAddButton } from '../../ui/composites/addButton'
import { compareTask, lastUpdated } from './TableFilters'
import { renderTaskRow, updateSelectedRow, updateSelectAllCheckbox } from './TableRow'

// 'severity' replaced 'priority' when priority was retired from the UI. A saved view
// persisted with sortKey 'priority' falls through compareTask's default case (stable,
// unsorted) — graceful, never a crash.
type SortKey = 'title' | 'status' | 'severity' | 'due' | 'assignees' | 'progress' | 'sla' | 'updated'
type SortDir = 'asc' | 'desc'

export type { SortKey, SortDir }

export interface TableState {
  sortKey: SortKey
  sortDir: SortDir
  filter: FilterState
  selectedTaskId: string | null
  selectedTaskIds: Set<string>
  lastCheckedTaskId: string | null
  tableBody: HTMLElement | null
  /** Scroll container (.pm-table-wrapper). Set by renderTable. */
  wrapper: HTMLElement | null
  /** Display list after filter/sort/collapse. Source of truth for the virtual window and selection. */
  visibleRows: FlatTask[]
  /** Row height in px. Starts as an estimate; calibrated once from the first painted row. */
  rowHeight: number
  /** True once rowHeight has been measured from a real row. */
  heightCalibrated: boolean
  /** Bounds of the currently rendered window into visibleRows. -1 forces a repaint. */
  windowStart: number
  windowEnd: number
  /** Re-renders the current virtual window. Wired by fillTableBody. */
  renderWindow: (() => void) | null
}

export interface TableContext {
  container: HTMLElement
  project: Project
  plugin: PMPlugin
  /** Status definitions in effect for this project, computed once per render pass. */
  statuses: StatusConfig[]
  /** Applies the board's case-specific actions and SLA display. */
  boardType: BoardType
  state: TableState
  onRefresh: () => Promise<void>
  onSelectionChange: () => void
  onBulkDelete: () => void
}

export function renderTable(ctx: TableContext): void {
  const options = ctx.container.createDiv('pm-table-layout-controls')
  const columns = options.createEl('button', {
    cls: 'pm-table-columns-toggle',
    text: 'All columns',
    attr: { type: 'button', 'aria-pressed': 'false' }
  })
  const wrapper = ctx.container.createDiv('pm-table-wrapper')
  columns.addEventListener('click', () => {
    const expanded = columns.getAttribute('aria-pressed') !== 'true'
    columns.setAttribute('aria-pressed', String(expanded))
    wrapper.toggleClass('pm-table-wrapper--all-columns', expanded)
    if (!expanded) wrapper.scrollLeft = 0
    ctx.state.heightCalibrated = false
    ctx.state.renderWindow?.()
  })
  ctx.state.wrapper = wrapper
  let scrollScheduled = false
  wrapper.addEventListener('scroll', () => {
    if (scrollScheduled) return
    scrollScheduled = true
    window.requestAnimationFrame(() => {
      scrollScheduled = false
      // Repaint only when the visible window actually moved. Rebuilding the
      // tbody can itself nudge scrollTop (clamping near the edges), which
      // fires another scroll event — without this guard that feeds back into
      // an endless repaint loop.
      if (ctx.state.wrapper !== wrapper) return
      const { start, end } = computeWindow(ctx.state)
      if (start === ctx.state.windowStart && end === ctx.state.windowEnd) return
      ctx.state.renderWindow?.()
    })
  })
  const table = wrapper.createEl('table', { cls: 'pm-table' })

  // Header
  const thead = table.createEl('thead')
  const hrow = thead.createEl('tr')

  // Select-all checkbox
  const selectAllTh = hrow.createEl('th', { cls: 'pm-table-cell-select' })
  const selectAllCb = selectAllTh.createEl('input', {
    type: 'checkbox',
    cls: 'pm-select-all-checkbox',
    attr: { 'aria-label': 'Select all visible tickets' }
  })
  selectAllCb.addEventListener('change', () => {
    const ids = getVisibleTaskIds(ctx.state)
    if (selectAllCb.checked) {
      for (const id of ids) ctx.state.selectedTaskIds.add(id)
    } else {
      for (const id of ids) ctx.state.selectedTaskIds.delete(id)
    }
    updateSelectCheckboxes(ctx.state)
    ctx.onSelectionChange()
  })

  const cols: { key: SortKey | null; label: string; width: string; cls: string }[] = [
    { key: null, label: '', width: '32px', cls: 'pm-table-cell-expand' },
    { key: 'title', label: 'Ticket', width: 'auto', cls: 'pm-table-ticket' },
    { key: 'status', label: 'Status', width: '130px', cls: 'pm-table-status' },
    { key: 'severity', label: 'Severity', width: '110px', cls: 'pm-table-severity' },
    { key: 'assignees', label: 'Assignees', width: '140px', cls: 'pm-table-extra-column' },
    { key: 'due', label: 'Due', width: '110px', cls: 'pm-table-extra-column' },
    { key: 'progress', label: 'Progress', width: '120px', cls: 'pm-table-extra-column' },
    { key: null, label: 'Time', width: '90px', cls: 'pm-table-extra-column' }
  ]
  const applySort = (key: SortKey) => {
    if (ctx.state.sortKey === key) {
      ctx.state.sortDir = ctx.state.sortDir === 'asc' ? 'desc' : 'asc'
    } else {
      ctx.state.sortKey = key
      // Newest-first is the useful default for a recency column.
      ctx.state.sortDir = key === 'updated' ? 'desc' : 'asc'
    }
    syncHeaderSort()
    refreshTableBody(ctx)
  }
  const sortControls: { el: HTMLElement; th: HTMLElement; key: SortKey }[] = []
  const wireSortControl = (el: HTMLElement, th: HTMLElement, key: SortKey, label: string) => {
    el.addClass('pm-table-th-sortable')
    el.setAttribute('role', 'button')
    el.setAttribute('tabindex', '0')
    el.setAttribute('aria-label', `Sort by ${label}`)
    el.addEventListener('click', (e) => {
      e.stopPropagation()
      applySort(key)
    })
    el.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return
      e.preventDefault()
      e.stopPropagation()
      applySort(key)
    })
    sortControls.push({ el, th, key })
  }
  /** Repaint aria-sort + the arrow indicator to match state; sorting only refreshes the body. */
  const syncHeaderSort = () => {
    for (const c of sortControls) {
      c.el.querySelector('.pm-sort-indicator')?.remove()
      c.th.setAttribute('aria-sort', 'none')
    }
    const active = sortControls.find((c) => c.key === ctx.state.sortKey)
    if (!active) return
    active.th.setAttribute('aria-sort', ctx.state.sortDir === 'asc' ? 'ascending' : 'descending')
    active.el.createSpan({
      text: ctx.state.sortDir === 'asc' ? ' \u2191' : ' \u2193',
      cls: 'pm-sort-indicator'
    })
  }

  for (const col of cols) {
    const th = hrow.createEl('th', { cls: col.cls })
    th.setCssProps({ '--pm-table-column-width': col.width })
    if (col.key === 'severity') {
      // The severity cell also carries the SLA countdown chip, so this header
      // hosts two sort targets: severity rank and SLA time-to-breach.
      // "Breach", not "SLA": UI literals are sentence case (lint) and the
      // settings screen already avoids the acronym. A plain board runs no
      // clocks, so it gets the severity half only.
      wireSortControl(th.createSpan({ text: col.label }), th, col.key, col.label)
      if (ctx.boardType !== 'plain') {
        th.createSpan({ text: ' / ', cls: 'pm-table-sla-sort' })
        wireSortControl(th.createSpan({ text: 'Breach', cls: 'pm-table-sla-sort' }), th, 'sla', 'time to breach')
      }
    } else if (col.key) {
      th.createSpan({ text: col.label })
      wireSortControl(th, th, col.key, col.label)
    } else {
      th.setText(col.label)
    }
  }
  for (const cf of ctx.project.customFields) {
    const th = hrow.createEl('th', { text: cf.name, cls: 'pm-table-extra-column' })
    th.setCssProps({ '--pm-table-column-width': '120px' })
  }

  // Updated column: sits after custom fields, mirrored by the cell injected in
  // renderWindowRows. Registered before syncHeaderSort so a persisted 'updated'
  // sort paints its indicator on first render.
  const updatedTh = hrow.createEl('th', { cls: 'pm-table-extra-column' })
  updatedTh.setCssProps({ '--pm-table-column-width': '110px' })
  updatedTh.createSpan({ text: 'Updated' })
  wireSortControl(updatedTh, updatedTh, 'updated', 'Updated')
  syncHeaderSort()

  // Actions column header (must be last)
  const actionsTh = hrow.createEl('th', { cls: 'pm-table-cell-actions', attr: { 'aria-label': 'Ticket actions' } })
  actionsTh.setCssProps({ '--pm-table-column-width': '40px' })

  ctx.state.tableBody = table.createEl('tbody')
  fillTableBody(ctx)
}

/** Fill any rows newly exposed by a resize, and remeasure when columns reflow. */
export function refreshTableViewport(state: TableState, columnsReflowed: boolean): void {
  if (columnsReflowed) state.heightCalibrated = false
  const { start, end } = computeWindow(state)
  if (!state.heightCalibrated || start !== state.windowStart || end !== state.windowEnd) state.renderWindow?.()
}

export function refreshTableBody(ctx: TableContext): void {
  if (ctx.state.tableBody) {
    fillTableBody(ctx)
  }
}

function fillTableBody(ctx: TableContext): void {
  const tbody = ctx.state.tableBody
  if (!tbody) return

  let flat = flattenTasks(ctx.project.tasks)
  const hasActiveFilter = isFilterActive(ctx.state.filter)
  const cfg = ctx.plugin.store.configFor(ctx.project)
  flat = applyTaskFilterFlat(flat, ctx.state.filter, ctx.statuses, {
    priorities: cfg.priorities,
    severities: cfg.severities,
    currentUser: ctx.plugin.settings.currentUser
  })

  const filteredIds = new Set(flat.map((f) => f.task.id))
  // A task deleted from the row menu (or anywhere else) leaves the selection,
  // so the bar's count and its notices state live numbers. A task the filter
  // hides stays selected on purpose.
  for (const id of ctx.state.selectedTaskIds) {
    if (!ctx.project.taskIndex.has(id)) ctx.state.selectedTaskIds.delete(id)
  }

  // Pre-group by parentId once: O(N) tree walk instead of O(N^2).
  // Orphans whose parent got filtered out get promoted to root.
  const childrenByParent = new Map<string | null, FlatTask[]>()
  for (const f of flat) {
    let bucket: string | null
    if (f.parentId === null) {
      bucket = null
    } else if (hasActiveFilter && !filteredIds.has(f.parentId)) {
      bucket = null
    } else {
      bucket = f.parentId
    }
    let list = childrenByParent.get(bucket)
    if (!list) {
      list = []
      childrenByParent.set(bucket, list)
    }
    list.push(f)
  }
  // One timestamp per sort pass so the comparator is consistent across rows.
  const now = Date.now()
  for (const list of childrenByParent.values()) {
    list.sort((a, b) =>
      compareTask(a.task, b.task, ctx.state, ctx.statuses, cfg.severities, ctx.plugin.settings.slaPolicies, now)
    )
  }

  const sorted: FlatTask[] = []
  const addWithChildren = (parentId: string | null) => {
    const items = childrenByParent.get(parentId)
    if (!items) return
    for (const item of items) {
      sorted.push(item)
      addWithChildren(item.task.id)
    }
  }
  addWithChildren(null)

  // When filtering, show all matches regardless of collapsed parent.
  ctx.state.visibleRows = hasActiveFilter ? sorted : sorted.filter((f) => f.visible)
  ctx.state.renderWindow = () => renderWindowRows(ctx, cfg)
  // Data changed: always repaint, even if the window bounds happen to match.
  ctx.state.windowStart = -1
  ctx.state.windowEnd = -1
  ctx.state.renderWindow()
}

const ROW_OVERSCAN = 8
export const ROW_HEIGHT_ESTIMATE = 52

/** Compute the [start, end) slice of visibleRows that should be rendered for the current scroll position. */
function computeWindow(state: TableState): { start: number; end: number } {
  const wrapper = state.wrapper
  if (!wrapper) return { start: 0, end: state.visibleRows.length }
  const thead = wrapper.querySelector('thead')
  const headerHeight = thead instanceof HTMLElement ? thead.offsetHeight : 0
  const scrollTop = Math.max(0, wrapper.scrollTop - headerHeight)
  const viewHeight = wrapper.clientHeight || 600

  let start = Math.floor(scrollTop / state.rowHeight) - ROW_OVERSCAN
  if (start < 0) start = 0
  let end = Math.ceil((scrollTop + viewHeight) / state.rowHeight) + ROW_OVERSCAN
  if (end > state.visibleRows.length) end = state.visibleRows.length
  return { start, end }
}

/**
 * Render only the rows inside the scroll viewport (plus overscan), bracketed
 * by spacer rows sized to keep the scrollbar honest. Render cost is
 * O(viewport), independent of project size.
 */
function renderWindowRows(ctx: TableContext, cfg: ReturnType<PMPlugin['store']['configFor']>): void {
  const { state } = ctx
  const tbody = state.tableBody
  if (!tbody) return

  const rows = state.visibleRows
  // 11 fixed cells + custom fields + the Updated column.
  // Must track the column list above, or a long board's virtual scroll misaligns.
  const colCount = 11 + ctx.project.customFields.length
  const { start, end } = computeWindow(state)
  state.windowStart = start
  state.windowEnd = end

  tbody.empty()
  if (start > 0) spacerRow(tbody, colCount, start * state.rowHeight)
  for (let i = start; i < end; i++) {
    renderTaskRow(tbody, rows[i].task, rows[i].depth, ctx, cfg)
    injectUpdatedCell(tbody.lastElementChild, rows[i].task)
  }
  if (end < rows.length) spacerRow(tbody, colCount, (rows.length - end) * state.rowHeight)

  // "Add task" row
  const addRow = tbody.createEl('tr', { cls: 'pm-table-add-row' })
  const addCell = addRow.createEl('td', { attr: { colspan: String(colCount) } })
  const caseBoard = ctx.boardType !== 'plain'
  renderAddButton(addCell, caseBoard ? 'Add case' : 'Add task', () => {
    openTaskModal(ctx.plugin, ctx.project, {
      defaults: caseBoard && cfg.issueTypes.some(({ id }) => id === 'incident') ? { issueType: 'incident' } : undefined,
      onSave: () => ctx.onRefresh()
    })
  })

  // Calibrate the estimated row height against a real painted row, exactly
  // once. Re-calibrating on every pass feeds back into the window math (row
  // heights are not perfectly uniform) and can oscillate forever.
  if (!state.heightCalibrated) {
    const first = tbody.querySelector('tr[data-task-id]')
    if (first instanceof HTMLElement && first.offsetHeight > 0) {
      state.heightCalibrated = true
      if (Math.abs(first.offsetHeight - state.rowHeight) > 0.5) {
        state.rowHeight = first.offsetHeight
        renderWindowRows(ctx, cfg)
      }
    }
  }
}

/**
 * Insert the Updated cell into a freshly rendered task row, before the trailing
 * actions cell (i.e. after any custom-field cells, matching the header order).
 * ponytail: injected here rather than in TableRow's cell roster so the whole
 * Updated column lives in this file; fold into TableRow if it grows behavior.
 */
function injectUpdatedCell(row: Element | null, task: Task): void {
  if (!(row instanceof HTMLElement)) return
  const actions = row.lastElementChild
  const value = lastUpdated(task)
  const td = row.createEl('td', {
    cls: 'pm-table-cell pm-table-extra-column',
    text: value ? formatDateLong(value) : '—'
  })
  // Tooltip shows the stored timestamp verbatim — no invented precision.
  if (value) td.setAttr('title', value)
  if (actions) row.insertBefore(td, actions)
}

function spacerRow(tbody: HTMLElement, colCount: number, height: number): void {
  const tr = tbody.createEl('tr', { cls: 'pm-table-spacer' })
  const td = tr.createEl('td', { attr: { colspan: String(colCount) } })
  td.setCssStyles({ height: `${height}px` })
}

export function updateSelectCheckboxes(state: TableState): void {
  if (!state.tableBody) return
  const rows = state.tableBody.querySelectorAll('tr[data-task-id]')
  for (const row of Array.from(rows)) {
    const id = (row as HTMLElement).dataset.taskId
    if (id === undefined) continue
    const cb = row.querySelector('.pm-select-checkbox')
    if (cb) (cb as HTMLInputElement).checked = state.selectedTaskIds.has(id)
  }
  updateSelectAllCheckbox(state)
}

// ─── Keyboard handling ──────────────────────────────────────────────────────

export function handleTableKeyDown(e: KeyboardEvent, ctx: TableContext): void {
  if (e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return
  const active = activeDocument.activeElement
  const isInput =
    active instanceof HTMLInputElement ||
    active instanceof HTMLTextAreaElement ||
    (active instanceof HTMLElement && active.contentEditable === 'true')

  if (e.key === 'Escape') {
    if (isInput) {
      active.blur()
      return
    }
    if (ctx.state.selectedTaskIds.size > 0) {
      ctx.state.selectedTaskIds.clear()
      updateSelectCheckboxes(ctx.state)
      ctx.onSelectionChange()
      return
    }
    ctx.state.selectedTaskId = null
    updateSelectedRow(ctx.state)
    return
  }

  if (isInput) return
  // A focused button owns these keys: Enter is its own click, and Delete or
  // Backspace on it must not start deleting the highlighted row.
  if (
    (e.key === 'Enter' || e.key === 'Delete' || e.key === 'Backspace') &&
    active instanceof HTMLElement &&
    active.closest('button, [role="button"]')
  ) {
    return
  }

  const rows = getVisibleTaskIds(ctx.state)
  if (!rows.length) return

  switch (e.key) {
    case 'ArrowDown':
    case 'j': {
      e.preventDefault()
      const idx = ctx.state.selectedTaskId ? rows.indexOf(ctx.state.selectedTaskId) : -1
      const next = Math.min(idx + 1, rows.length - 1)
      ctx.state.selectedTaskId = rows[next]
      updateSelectedRow(ctx.state)
      break
    }
    case 'ArrowUp':
    case 'k': {
      e.preventDefault()
      const idx = ctx.state.selectedTaskId ? rows.indexOf(ctx.state.selectedTaskId) : rows.length
      const prev = Math.max(idx - 1, 0)
      ctx.state.selectedTaskId = rows[prev]
      updateSelectedRow(ctx.state)
      break
    }
    case 'Enter':
    case 'e': {
      if (!ctx.state.selectedTaskId) return
      e.preventDefault()
      const task = findTaskById(ctx.project, ctx.state.selectedTaskId)
      if (task) {
        openTaskModal(ctx.plugin, ctx.project, {
          task,
          onSave: async () => {
            await ctx.onRefresh()
          }
        })
      }
      break
    }
    case 'Delete':
    case 'Backspace': {
      e.preventDefault()
      if (ctx.state.selectedTaskIds.size > 0) {
        ctx.onBulkDelete()
        break
      }
      if (!ctx.state.selectedTaskId) return
      const id = ctx.state.selectedTaskId
      // Same guard as the bulk and modal delete paths: one keystroke must not
      // trash a case file (and its subtask files) without a confirm.
      void (async () => {
        const title = ctx.project.taskIndex.get(id)?.task.title ?? 'this task'
        if (!(await confirmDialog(ctx.plugin.app, `Delete "${title}"? This cannot be undone.`))) return
        const currentIdx = rows.indexOf(id)
        const nextIdx = currentIdx < rows.length - 1 ? currentIdx + 1 : currentIdx - 1
        ctx.state.selectedTaskId = nextIdx >= 0 ? rows[nextIdx] : null
        await deleteTask(id, ctx)
      })()
      break
    }
  }
}

export function getVisibleTaskIds(state: TableState): string[] {
  return state.visibleRows.map((f) => f.task.id)
}

async function deleteTask(id: string, ctx: TableContext): Promise<void> {
  await ctx.plugin.store.deleteTask(ctx.project, id)
  await ctx.onRefresh()
}
