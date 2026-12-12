export interface SelectCellProps {
  checked: boolean
  title: string
  onClick: (e: MouseEvent) => void
}

export class SelectCell {
  el: HTMLTableCellElement

  constructor(parentRow: HTMLElement, props: SelectCellProps) {
    this.el = parentRow.createEl('td', { cls: 'pm-table-cell-select' })
    const cb = this.el.createEl('input', {
      type: 'checkbox',
      cls: 'pm-select-checkbox',
      attr: { 'aria-label': `Select ${props.title}` }
    })
    cb.checked = props.checked
    cb.addEventListener('click', (e) => {
      e.stopPropagation()
      props.onClick(e)
    })
  }
}
