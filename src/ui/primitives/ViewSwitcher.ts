import { setIcon } from 'obsidian'

export interface ViewSwitcherOption<T extends string> {
  id: T
  icon: string
  label: string
}

export interface ViewSwitcherProps<T extends string> {
  options: ViewSwitcherOption<T>[]
  active: T
  onChange: (id: T) => void
}

export class ViewSwitcher<T extends string> {
  el: HTMLElement

  constructor(parentEl: HTMLElement, props: ViewSwitcherProps<T>) {
    this.el = parentEl.createDiv({ cls: 'pm-view-switcher', attr: { role: 'group', 'aria-label': 'Board view' } })
    let active = props.active
    const buttons = new Map<T, HTMLButtonElement>()
    const paint = (button: HTMLButtonElement, selected: boolean): void => {
      button.toggleClass('pm-view-btn--active', selected)
      button.setAttribute('aria-pressed', String(selected))
    }
    for (const opt of props.options) {
      const btn = this.el.createEl('button', { cls: 'pm-view-btn', attr: { type: 'button', 'aria-label': opt.label } })
      setIcon(btn.createSpan({ cls: 'pm-view-btn-icon', attr: { 'aria-hidden': 'true' } }), opt.icon)
      btn.createSpan({ cls: 'pm-view-btn-label', text: opt.label })
      paint(btn, opt.id === active)
      buttons.set(opt.id, btn)
      btn.addEventListener('click', () => {
        if (opt.id === active) return
        const previous = buttons.get(active)
        if (previous) paint(previous, false)
        active = opt.id
        paint(btn, true)
        props.onChange(opt.id)
      })
    }
  }
}
