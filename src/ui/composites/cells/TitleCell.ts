import { DEFAULT_ISSUE_TYPES, type IssueTypeConfig, type Task } from '../../../types'
import { Chip } from '../../primitives/Chip'
import { IconButton } from '../../primitives/IconButton'
import { type AlertKindInput, renderIssueTypeIcon, renderKeyChip } from '../issueMeta'
import { renderTagChip } from '../tagChip'
import { makeInlineEdit } from './inlineEdit'

export interface TitleCellProps {
  task: Task
  depth: number
  showTagColors: boolean
  /** Resolved issue-type catalog (configFor(project).issueTypes). Defaults apply when absent. */
  issueTypes?: IssueTypeConfig[]
  /** The case's tags, title and the kinds list, so the glyph matches the board card's. */
  alert?: AlertKindInput
  onTitleClick: () => void
  onTitleSave: (newTitle: string) => Promise<void>
  onAddSubtask: () => void
}

export class TitleCell {
  el: HTMLTableCellElement
  readonly content: HTMLElement

  constructor(parentRow: HTMLElement, props: TitleCellProps) {
    const { task } = props
    this.el = parentRow.createEl('td', { cls: 'pm-table-cell-title pm-table-ticket' })
    this.el.setCssProps({ '--pm-ticket-depth': String(props.depth) })
    this.content = this.el.createDiv('pm-table-ticket-content')

    renderIssueTypeIcon(
      this.content,
      (props.issueTypes ?? DEFAULT_ISSUE_TYPES).find((t) => t.id === task.issueType),
      { alert: props.alert }
    )
    if (task.key) renderKeyChip(this.content, task.key)

    const title = this.content.createEl('button', {
      text: task.title,
      cls: 'pm-task-title-text',
      attr: { type: 'button', title: task.title, 'aria-keyshortcuts': 'Shift+Enter' }
    })
    title.addEventListener('click', () => props.onTitleClick())
    title.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return
      e.preventDefault()
      e.stopPropagation()
      if (!e.shiftKey) {
        props.onTitleClick()
        return
      }
      makeInlineEdit({
        container: this.content,
        display: title,
        inputType: 'text',
        value: task.title,
        onSave: props.onTitleSave
      })
    })

    const addSubtask = new IconButton(this.content)
      .setIcon('plus')
      .setTooltip('Add subtask')
      .setRevealOnHover(true)
      .onClick((e) => {
        e.stopPropagation()
        props.onAddSubtask()
      })
    addSubtask.el.addClass('pm-table-add-subtask')

    if (task.type === 'milestone') {
      new Chip(this.content)
        .setLabel('M')
        .setVariant('solid')
        .setSize('sm')
        .setColor('var(--color-purple)')
        .setTooltip('Milestone')
    }
    if (task.type === 'subtask') {
      new Chip(this.content)
        .setLabel('Sub')
        .setVariant('solid')
        .setSize('sm')
        .setColor('var(--color-green)')
        .setTooltip('Subtask')
    }
    if (task.recurrence) {
      new Chip(this.content)
        .setLabel('R')
        .setVariant('solid')
        .setSize('sm')
        .setColor('var(--color-blue)')
        .setTooltip('Recurring')
    }
    if (task.archived) {
      new Chip(this.content)
        .setLabel('Archived')
        .setVariant('solid')
        .setSize('sm')
        .setColor('var(--text-muted)')
        .setTooltip('Archived')
    }

    if (task.tags.length) {
      const tagRow = this.el.createDiv('pm-table-tags')
      for (const tag of task.tags) {
        renderTagChip(tagRow, tag, props.showTagColors)
      }
    }
  }
}
