import { ButtonComponent, Menu, setIcon } from 'obsidian'
import type { Project, FilterState, SavedView } from '../../../types'
import { ChipButton } from '../../primitives/ChipButton'
import { IconButton } from '../../primitives/IconButton'
import { Popover } from '../../primitives/Popover'
import { countActiveFilters } from '../../../store/TaskFilter'
import { FIELD_HELP, OPERATOR_HELP } from '../../../store/QueryParser'
import { safeAsync } from '../../../utils'

export interface PrimaryRowProps {
  project: Project
  filter: FilterState
  activeSavedViewId: string | null
  filterRowExpanded: boolean
  onSearchChange: () => void
  onSavedViewSelect: (id: string | null) => void
  onSavedViewSave: (name: string) => Promise<void>
  onSavedViewUpdate: (id: string) => Promise<void>
  onSavedViewDelete: (id: string) => Promise<void>
  onToggleFilterRow: () => void
}

export class PrimaryRow {
  el: HTMLElement
  private readonly volatileEl: HTMLElement
  private readonly filterToggle: ChipButton
  private readonly saveViewEl: HTMLElement

  constructor(
    parentEl: HTMLElement,
    private props: PrimaryRowProps
  ) {
    this.el = parentEl.createDiv('pm-project-header-primary')
    const search = this.el.createDiv('pm-project-header-query')
    const icon = search.createSpan({ cls: 'pm-search-icon', attr: { 'aria-hidden': 'true' } })
    setIcon(icon, 'search')
    this.renderSearchInput(search)
    search.createEl('kbd', { cls: 'pm-search-shortcut', text: '/', attr: { 'aria-hidden': 'true' } })
    this.renderQueryHelp(search)
    const actions = this.el.createDiv('pm-project-header-actions')
    this.volatileEl = actions.createDiv('pm-project-header-views')
    this.saveViewEl = actions.createDiv('pm-project-header-save-view')
    this.renderSaveViewAction(this.saveViewEl)
    this.filterToggle = new ChipButton(actions)
      .setAriaLabel('Toggle board filters')
      .onClick(() => this.props.onToggleFilterRow())
    this.filterToggle.el.addClass('pm-project-header-filter-toggle')
    this.setFilterRowExpanded(props.filterRowExpanded)
    this.renderVolatile()
  }

  setActiveSavedViewId(id: string | null): void {
    this.props.activeSavedViewId = id
    this.renderVolatile()
  }

  refreshVolatile(filterRowExpanded: boolean): void {
    this.setFilterRowExpanded(filterRowExpanded)
  }

  setFilterRowExpanded(expanded: boolean): void {
    const count = countActiveFilters(this.props.filter)
    this.saveViewEl.hidden = count === 0
    this.filterToggle.setLabel(count ? `Filters (${count})` : 'Filters').setActive(expanded)
    this.filterToggle.el.setAttribute('aria-expanded', String(expanded))
  }

  private renderVolatile(): void {
    this.volatileEl.empty()
    this.renderSavedViewPills(this.volatileEl)
  }

  private renderSearchInput(parent: HTMLElement): void {
    const input = parent.createEl('input', {
      type: 'search',
      placeholder: 'Search this board…',
      cls: 'pm-project-header-search',
      attr: { 'aria-label': 'Search this board', 'aria-keyshortcuts': '/' }
    })
    input.value = this.props.filter.text
    // Debounced (PS-03): each keystroke used to rebuild the whole board, run a
    // second filter pass for the match count and write data.json.
    let timer: number | null = null
    const applySearch = () => {
      if (timer !== null) window.clearTimeout(timer)
      timer = null
      this.props.filter.text = input.value
      if (input.isConnected) this.props.onSearchChange()
    }
    input.addEventListener('input', () => {
      this.props.filter.text = input.value
      if (timer !== null) window.clearTimeout(timer)
      timer = window.setTimeout(applySearch, 150)
    })
    input.addEventListener('keydown', (event) => {
      if (event.isComposing) return
      if (event.key === 'Enter' && timer !== null) {
        event.preventDefault()
        applySearch()
      }
      if (event.key === 'Escape' && input.value) {
        event.preventDefault()
        event.stopPropagation()
        input.value = ''
        applySearch()
      }
    })
  }

  /** '?' beside the search box: the query grammar, one row per field, examples selectable in one click. */
  private renderQueryHelp(parent: HTMLElement): void {
    let pop: Popover | null = null
    const btn = new IconButton(parent).setIcon('help-circle').setTooltip('Query syntax')
    btn.el.addClass('pm-query-help-btn')
    btn.onClick(() => {
      if (pop?.isOpen) {
        pop.close()
        return
      }
      pop = new Popover({ anchor: btn.el, width: 300, onClose: () => (pop = null) })
      const body = pop.contentEl.createDiv('pm-query-help')
      body.createDiv({ cls: 'pm-query-help-title', text: 'Query syntax' })
      for (const f of FIELD_HELP) {
        body.createEl('code', { cls: 'pm-query-help-code', text: f.example })
        body.createSpan({ cls: 'pm-query-help-hint', text: f.hint })
      }
      body.createDiv('pm-query-help-sep')
      for (const op of OPERATOR_HELP) {
        body.createEl('code', { cls: 'pm-query-help-code', text: op.example })
        body.createSpan({ cls: 'pm-query-help-hint', text: op.hint })
      }
      pop.open()
    })
  }

  private renderSavedViewPills(parent: HTMLElement): void {
    const wrap = parent.createDiv('pm-project-header-saved-views')

    new ChipButton(wrap)
      .setLabel('All')
      .setShape('pill')
      .setActive(!this.props.activeSavedViewId)
      .onClick(() => {
        this.props.onSavedViewSelect(null)
      })

    for (const sv of this.props.project.savedViews) {
      this.renderSavedViewPill(wrap, sv)
    }
  }

  private renderSavedViewPill(parent: HTMLElement, sv: SavedView): void {
    new ChipButton(parent)
      .setLabel(sv.name)
      .setShape('pill')
      .setActive(this.props.activeSavedViewId === sv.id)
      .onClick(() => {
        // Quick-filter toggle: clicking the active chip clears back to the default view.
        this.props.onSavedViewSelect(this.props.activeSavedViewId === sv.id ? null : sv.id)
      })
      .onContextMenu((e) => {
        e.preventDefault()
        const menu = new Menu()
        menu.addItem((item) =>
          item
            .setTitle('Update with current filters')
            .setIcon('refresh-cw')
            .onClick(safeAsync(() => this.props.onSavedViewUpdate(sv.id)))
        )
        menu.addItem((item) =>
          item
            .setTitle('Delete view')
            .setIcon('trash')
            .onClick(safeAsync(() => this.props.onSavedViewDelete(sv.id)))
        )
        menu.showAtMouseEvent(e)
      })
  }

  private renderSaveViewAction(parent: HTMLElement): void {
    const saveBtn = new ButtonComponent(parent).setButtonText('Save view')
    saveBtn.onClick(() => this.beginInlineSave(parent, saveBtn))
  }

  private beginInlineSave(parent: HTMLElement, saveBtn: ButtonComponent): void {
    saveBtn.buttonEl.addClass('pm-hidden')
    const wrapper = parent.createDiv('pm-project-header-save-input')
    const input = wrapper.createEl('input', {
      type: 'text',
      placeholder: 'View name…',
      cls: 'pm-project-header-save-input-field'
    })
    input.focus()

    let committed = false
    let busy = false
    const restore = () => {
      wrapper.remove()
      saveBtn.buttonEl.removeClass('pm-hidden')
    }
    const commit = safeAsync(async () => {
      if (committed || busy) return
      const name = input.value.trim()
      if (!name) {
        committed = true
        restore()
        return
      }
      busy = true
      input.readOnly = true
      try {
        await this.props.onSavedViewSave(name)
        committed = true
        restore()
      } finally {
        busy = false
        input.readOnly = false
      }
    })

    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        commit()
      } else if (e.key === 'Escape') {
        e.stopPropagation()
        if (busy) return
        committed = true
        restore()
        saveBtn.buttonEl.focus()
      }
    })
    input.addEventListener('blur', () => {
      if (input.value.trim()) commit()
      else restore()
    })
  }
}
