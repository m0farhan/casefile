import { parsePlainDate, Temporal, today } from '../dates'
import { refangIoc } from '../soc/ioc'
import type { DueDateFilter, FilterState, StatusConfig, Task } from '../types'
import { isTerminalStatus } from '../utils'
import { evaluateQuery, parseQuery, type QueryCtx } from './QueryParser'
import type { FlatTask } from './TaskTreeOps'

export function isFilterActive(filter: FilterState): boolean {
  return !!(
    filter.text ||
    filter.statuses.length ||
    filter.priorities.length ||
    filter.severities.length ||
    filter.verdicts.length ||
    filter.assignees.length ||
    filter.tags.length ||
    filter.dueDateFilter !== 'any'
  )
}

export function countActiveFilters(filter: FilterState): number {
  let count = 0
  if (filter.text) count++
  if (filter.statuses.length) count++
  if (filter.priorities.length) count++
  if (filter.severities.length) count++
  if (filter.verdicts.length) count++
  if (filter.assignees.length) count++
  if (filter.tags.length) count++
  if (filter.dueDateFilter !== 'any') count++
  if (filter.showArchived) count++
  return count
}

export function matchesFilter(
  task: Task,
  filter: FilterState,
  statuses: StatusConfig[] = [],
  queryCtx?: Partial<QueryCtx>
): boolean {
  return createTaskMatcher(filter, statuses, queryCtx)(task)
}

/** Reuse the parsed query, normalized search words, and clock for one result set. */
export function createTaskMatcher(
  filter: FilterState,
  statuses: StatusConfig[] = [],
  queryCtx?: Partial<QueryCtx>
): (task: Task) => boolean {
  const compiled = parseQuery(filter.text)
  const words = compiled.freeWords.map((word) => {
    const q = word.toLowerCase()
    return { q, iocQ: refangIoc(q) }
  })
  const now = compiled.terms.length || filter.dueDateFilter !== 'any' ? today() : undefined
  const ctx: QueryCtx | null =
    compiled.terms.length && now
      ? { statuses, priorities: [], severities: [], currentUser: '', today: now, now: Date.now(), ...queryCtx }
      : null

  return (task) => {
    // Archived cases are outside this result set until the archive filter is enabled.
    if (task.archived && !filter.showArchived) return false
    if (ctx && !evaluateQuery(compiled, task, ctx)) return false
    // Free-text words (non-field terms) are AND-ed like the terms: every word
    // must hit some field on its own, so 'triage beacon' finds a case titled
    // "Beacon triage". A quoted phrase arrives as one word and matches as one.
    for (const { q, iocQ } of words) {
      if (
        !(
          task.id.toLowerCase() === q ||
          (task.key !== '' && task.key.toLowerCase().includes(q)) ||
          task.title.toLowerCase().includes(q) ||
          // priority is deliberately NOT free-text-matched: the field is invisible since the
          // severity takeover, and 'medium' (the schema default) would match every task.
          task.status.includes(q) ||
          task.assignees.some((a) => a.toLowerCase().includes(q)) ||
          task.tags.some((t) => t.toLowerCase().includes(q)) ||
          task.iocs.some((i) => refangIoc(i.value).toLowerCase().includes(iocQ)) ||
          // 'anita.garcia' or 'corp-wks-102' finds every case that names them.
          (task.details ?? []).some((d) => d.value.toLowerCase().includes(q))
        )
      ) {
        return false
      }
    }
    if (filter.statuses.length && !filter.statuses.includes(task.status)) return false
    if (filter.priorities.length && !filter.priorities.includes(task.priority)) return false
    if (filter.severities.length && !filter.severities.includes(task.severity)) return false
    if (filter.verdicts.length && !filter.verdicts.includes(task.verdict)) return false
    if (filter.assignees.length && !task.assignees.some((a) => filter.assignees.includes(a))) return false
    if (filter.tags.length && !task.tags.some((t) => filter.tags.includes(t))) return false
    if (filter.dueDateFilter !== 'any' && now && !matchDueDateFilter(task, filter.dueDateFilter, statuses, now)) {
      return false
    }
    return true
  }
}

export function applyTaskFilter(
  tasks: Task[],
  filter: FilterState,
  statuses: StatusConfig[] = [],
  queryCtx?: Partial<QueryCtx>
): Task[] {
  const matches = createTaskMatcher(filter, statuses, queryCtx)
  const walk = (list: Task[]): Task[] =>
    list.filter(matches).map((task) => (task.subtasks.length ? { ...task, subtasks: walk(task.subtasks) } : task))
  return walk(tasks)
}

/**
 * Tree-shaped filter that lifts orphaned matching descendants to the slot of
 * their dropped ancestor. Used by the gantt view so a matching subtask doesn't
 * disappear when its parent doesn't match.
 */
export function applyTaskFilterPromote(
  tasks: Task[],
  filter: FilterState,
  statuses: StatusConfig[] = [],
  queryCtx?: Partial<QueryCtx>
): Task[] {
  const matches = createTaskMatcher(filter, statuses, queryCtx)
  const walk = (list: Task[]): Task[] => {
    const result: Task[] = []
    for (const task of list) {
      const subtasks = task.subtasks.length ? walk(task.subtasks) : []
      if (matches(task)) result.push({ ...task, subtasks })
      else result.push(...subtasks)
    }
    return result
  }
  return walk(tasks)
}

export function applyTaskFilterFlat(
  flat: FlatTask[],
  filter: FilterState,
  statuses: StatusConfig[] = [],
  queryCtx?: Partial<QueryCtx>
): FlatTask[] {
  const matches = createTaskMatcher(filter, statuses, queryCtx)
  return flat.filter(({ task }) => matches(task))
}

function matchDueDateFilter(
  task: Task,
  filter: DueDateFilter,
  statuses: StatusConfig[],
  now: Temporal.PlainDate
): boolean {
  if (filter === 'no-date') return !task.due
  const due = parsePlainDate(task.due)
  if (!due) return false

  switch (filter) {
    case 'overdue':
      return Temporal.PlainDate.compare(due, now) < 0 && !isTerminalStatus(task.status, statuses)
    case 'this-week': {
      // dayOfWeek is 1 (Mon) … 7 (Sun), so on a Sunday the window is today alone.
      const endOfWeek = now.add({ days: 7 - now.dayOfWeek })
      return Temporal.PlainDate.compare(due, now) >= 0 && Temporal.PlainDate.compare(due, endOfWeek) <= 0
    }
    case 'this-month':
      return due.year === now.year && due.month === now.month && Temporal.PlainDate.compare(due, now) >= 0
    default:
      return true
  }
}
