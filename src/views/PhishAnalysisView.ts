import { ButtonComponent, ItemView, Notice, SuggestModal, type TFile, type WorkspaceLeaf, setTooltip } from 'obsidian'
import type PMPlugin from '../main'
import { formatDelay } from '../soc/emailHeaders'
import { IMAGE_CAP, hexDump, imageDataUrl, previewKind, previewText } from '../soc/preview'
import type { PdfPage } from '../soc/pdf'
import {
  type EmbeddedImage,
  type PdfParsedReport,
  PAGE_TEXT_SHOWN,
  type PhishReport,
  REPORT_TEXT_CAP,
  SCRIPT_QUOTED,
  STRUCTURE_LIST_CAP,
  analysePhishing,
  caseIocs,
  charCount,
  decodable,
  embeddedNameNotes,
  encryptionWords,
  firstChars,
  entriesRead,
  flaggedEntries,
  flaggedOleEntries,
  formatPhishReport,
  hiddenCounts,
  hiddenTextLabel,
  innerFileFacts,
  isPicture,
  linksSection,
  noFieldValue,
  noName,
  pagePictures,
  pageTextSummary,
  relationshipType,
  showGaps,
  showsDerivedDomain,
  undecodedOnly,
  visibleText
} from '../soc/phish'
import { defangCopyMenu } from '../ui/defangMenu'
import { defangIoc, visibleName } from '../soc/ioc'
import { openProjectPicker, openTaskModal } from '../ui/ModalFactory'
import { safeAsync } from '../utils'

/**
 * A phishing email, read offline.
 *
 * Everything on screen is a quotation, a comparison of quotations, or a hash
 * this machine computed from bytes it was given. There is no score, no
 * colour-coded verdict and no word like "suspicious": SPF failed or it did
 * not, the link unwraps to a different host or it does not, the attachment is
 * a type that can carry macros or it is not. The analyst reaches the verdict
 * and their name goes on it — which is the whole reason the verdict lives on
 * the case and not in here.
 *
 * The HTML body is shown as SOURCE and is never handed to a renderer, so
 * opening a phishing mail to analyse it is not the thing that tells the sender
 * you opened it. No remote image is fetched, no link is resolved, nothing
 * leaves the vault.
 */
/** How much body is painted on screen. The full text always reaches the report. */
const BODY_PREVIEW = 4000
const MAX_FILE_BYTES = 32 * 1024 * 1024
const FILE_SUGGESTION_LIMIT = 50

/** PDF pages drawn up front; the rest wait behind a disclosure, as long lists do. */
const PAGE_TEXT_EAGER = 3

/**
 * One formatter for every count on screen. `toLocaleString()` builds a new one
 * per call in Chromium, and a ZIP directory listing makes tens of thousands of
 * those calls: 81,920 of them took about 450 ms. The output is the same.
 */
const NUMBER = new Intl.NumberFormat()

type TabId = 'triage' | 'message' | 'links' | 'attachments' | 'body' | 'indicators'

export const PHISH_VIEW_TYPE = 'casefile-phish-analysis'

/**
 * A tab, not a dialog. It began as a modal, and a modal is the wrong shape for
 * the work: it covers the board, it caps the report at a fraction of the
 * screen, and it has to close before the case it produced can be looked at.
 * As a workspace view it takes the whole pane, sits beside the case it feeds,
 * and two of them can be open at once to compare one message with another.
 */
export class PhishAnalysisView extends ItemView {
  private report: PhishReport | null = null
  private raw = ''
  /**
   * A message read from a file or from an attachment, analysed from here and
   * not put in the paste box. The box lays out every line it holds, so a 10 MB
   * .eml cost over a second there before the analysis began, and again on each
   * keystroke. Typing or Reset drops it and the box is the message again.
   */
  private loaded: string | null = null
  /** Monotonic: a slow run must never overwrite the result of a newer one. */
  private runId = 0
  private debounce: number | null = null
  private tab: TabId = 'triage'
  private tabStrip: HTMLElement | null = null
  private input: HTMLTextAreaElement | null = null
  /** Says which file is being analysed while the paste box is empty. */
  private loadNote: HTMLElement | null = null
  private refresh: (() => void) | null = null

  constructor(
    leaf: WorkspaceLeaf,
    private plugin: PMPlugin
  ) {
    super(leaf)
  }

  getViewType(): string {
    return PHISH_VIEW_TYPE
  }

  /**
   * Titled from the subject once there is one: every analyser tab used to be
   * "Phishing analysis", so two open side by side could not be told apart.
   */
  getDisplayText(): string {
    const subject = this.report ? subjectOf(this.report) : ''
    return subject ? `Phish: ${tabTitle(subject)}` : 'Phishing analysis'
  }

  getIcon(): string {
    return 'fish'
  }

  async onOpen(): Promise<void> {
    const { contentEl } = this
    contentEl.empty()
    // pm-root carries the design tokens. As a modal the analyser got them from
    // `.pm-modal`; as a view without this, every colour in it is undefined and
    // the bands, the observations and the auth results all render flat.
    contentEl.addClass('pm-root', 'pm-headers', 'pm-phish-view')
    contentEl.createEl('h2', { cls: 'pm-phish-view-title', text: 'Analyse a phishing email' })
    contentEl.createEl('p', {
      cls: 'pm-headers-meta',
      text: 'Paste a message or drop an .eml file to analyse it offline.'
    })

    const input = contentEl.createEl('textarea', {
      cls: 'pm-headers-input',
      attr: { placeholder: 'Received: from …', rows: '5', spellcheck: 'false', 'aria-label': 'Email source' }
    })
    const loadNote = contentEl.createDiv('pm-headers-note pm-phish-loaded')
    const status = contentEl.createDiv({
      cls: 'pm-headers-note pm-phish-read-status',
      attr: { role: 'status' }
    })
    // Outside the scroll box: the strip that switches panes must stay put, or
    // it scrolls off the top of a long pane and the only way back is to scroll
    // up through the thing you were trying to leave.
    const tabs = contentEl.createDiv('pm-headers-tabs pm-hidden')
    this.tabStrip = tabs
    const out = contentEl.createDiv('pm-headers-out pm-hidden')
    defangCopyMenu(out)
    const row = contentEl.createDiv('pm-modal-btn-row')

    const resetBtn = new ButtonComponent(row).setButtonText('Reset').setDisabled(true)
    setTooltip(resetBtn.buttonEl, 'Clear the message and its analysis to start another')
    const fileInput = row.createEl('input', {
      cls: 'pm-hidden',
      attr: { type: 'file', accept: '.eml,message/rfc822' }
    })
    new ButtonComponent(row).setButtonText('Open local .eml').onClick(() => fileInput.click())
    const loadBtn = new ButtonComponent(row).setButtonText('Load .eml from vault')
    setTooltip(loadBtn.buttonEl, 'Read a .eml file already in this vault')
    const copyBtn = new ButtonComponent(row).setButtonText('Copy report').setDisabled(true)
    const iocBtn = new ButtonComponent(row).setButtonText('Copy indicators').setDisabled(true)
    const caseBtn = new ButtonComponent(row).setButtonText('Draft case').setCta().setDisabled(true)
    const showResults = (report: PhishReport | null): void => {
      tabs.toggleClass('pm-hidden', !report)
      out.toggleClass('pm-hidden', !report)
      copyBtn.setDisabled(!report)
      iocBtn.setDisabled(!report?.indicators.length)
      caseBtn.setDisabled(!report)
    }

    const refresh = safeAsync(async () => {
      this.debounce = null
      const run = ++this.runId
      showResults(null)
      const raw = this.loaded ?? input.value
      resetBtn.setDisabled(!raw)
      status.setText(raw.trim() ? 'Analysing message…' : '')
      let report: PhishReport | null = null
      try {
        if (raw.trim()) {
          report = await analysePhishing(raw, this.plugin.settings.ownedAssets, this.plugin.settings.phishBrands)
        }
      } catch {
        if (run !== this.runId) return
        this.report = null
        this.render(out)
        status.setText('Could not analyse this message.')
        return
      }
      // A newer keystroke already started: drop this result on the floor
      // rather than painting a stale message over the current one.
      if (run !== this.runId) return
      this.raw = raw
      this.report = report
      status.setText('')
      resetBtn.setDisabled(!raw)
      this.render(out)
      showResults(report)
      // Re-reads getDisplayText, so the tab takes the new subject — or goes
      // back to "Phishing analysis" after Reset. obsidian.d.ts does not declare
      // updateHeader, so it is looked for rather than assumed: on a build
      // without it the tab keeps the title it had instead of the call throwing.
      ;(this.leaf as WorkspaceLeaf & { updateHeader?: () => void }).updateHeader?.()
      // updateHeader renames only the tab. The title inside the pane is set
      // once, when the view loads, so it is set again here; on a phone it is
      // the only title shown. Looked for, as above, because the typings do not
      // declare it on a view.
      ;(this as unknown as { titleEl?: HTMLElement }).titleEl?.setText(this.getDisplayText())
    })
    this.input = input
    this.loadNote = loadNote
    this.refresh = refresh

    // Debounced: the full parse hashes every attachment, and running it on
    // each keystroke of a pasted 4MB message locks the UI thread.
    input.addEventListener('input', () => {
      this.runId++
      showResults(null)
      resetBtn.setDisabled(!input.value)
      status.setText(input.value.trim() ? 'Analysing message…' : '')
      // Typing replaces a loaded message: the box is the message again.
      this.loaded = null
      input.toggleClass('pm-phish-input--file-loaded', false)
      loadNote.setText('')
      if (this.debounce !== null) window.clearTimeout(this.debounce)
      this.debounce = window.setTimeout(refresh, 300)
    })
    // Nothing here was ever saved — the source .eml, if there was one, is
    // untouched in the vault — so there is nothing to confirm.
    resetBtn.onClick(() => {
      if (this.debounce !== null) window.clearTimeout(this.debounce)
      this.debounce = null
      this.tab = 'triage'
      this.loaded = null
      input.toggleClass('pm-phish-input--file-loaded', false)
      loadNote.setText('')
      input.value = ''
      refresh()
      input.focus()
    })
    const readMessage = async (name: string, size: number, read: () => Promise<string>): Promise<void> => {
      if (!/\.eml$/i.test(name) || size > MAX_FILE_BYTES) {
        new Notice('Choose an .eml file up to 32 MiB.')
        return
      }
      if (this.debounce !== null) window.clearTimeout(this.debounce)
      this.debounce = null
      const readId = ++this.runId
      showResults(null)
      resetBtn.setDisabled(false)
      status.setText('Reading email…')
      let text: string | null = null
      try {
        text = await read()
      } catch {
        // A failed read and an empty file both leave the current message intact.
      }
      if (readId !== this.runId) return
      if (text?.trim()) {
        this.analyse(text, `${visibleName(name)} (${NUMBER.format(size)} bytes)`)
        return
      }

      const problem = text === null ? 'Could not read this email file.' : 'This email file is empty.'
      const previous = this.loaded ?? input.value
      if (this.raw === previous) {
        showResults(this.report)
        resetBtn.setDisabled(!previous)
        status.setText(problem)
      } else {
        new Notice(problem)
        refresh()
      }
    }
    const readLocal = (file: File): void => {
      void readMessage(file.name, file.size, () => file.text())
    }
    fileInput.addEventListener('change', () => {
      const [file] = Array.from(fileInput.files ?? [])
      fileInput.value = ''
      if (file) readLocal(file)
    })
    contentEl.addEventListener('dragover', (event) => {
      if (Array.from(event.dataTransfer?.types ?? []).includes('Files')) event.preventDefault()
    })
    contentEl.addEventListener('drop', (event) => {
      const files = event.dataTransfer?.files
      if (!files?.length) return
      event.preventDefault()
      event.stopPropagation()
      if (files.length === 1) readLocal(files[0])
      else new Notice('Drop one .eml file at a time.')
    })
    loadBtn.onClick(
      safeAsync(async () => {
        const files = this.app.vault.getFiles().filter((f) => f.extension.toLowerCase() === 'eml')
        if (!files.length) {
          new Notice('No .eml files in this vault.')
          return
        }
        openEmlPicker(
          this.plugin,
          files,
          (file) => void readMessage(file.name, file.stat.size, () => this.app.vault.cachedRead(file))
        )
      })
    )
    const copyToClipboard = async (text: string, label: string, confirmation: string): Promise<void> => {
      try {
        await navigator.clipboard.writeText(text)
      } catch {
        new Notice(`Could not copy ${label}. Check clipboard access and try again.`)
        return
      }
      new Notice(confirmation)
    }
    copyBtn.onClick(
      safeAsync(async () => {
        if (!this.report) return
        await copyToClipboard(formatPhishReport(this.report), 'the report', 'Analysis copied')
      })
    )
    iocBtn.onClick(
      safeAsync(async () => {
        // Escaped as the tab draws them: a soft hyphen in a host is invisible,
        // and a block list pasted from the clipboard then never matches.
        const lines = (this.report?.indicators ?? []).map(visibleName)
        if (!lines.length) return
        await copyToClipboard(
          lines.join('\n'),
          'the indicators',
          `Copied ${lines.length} indicator${lines.length === 1 ? '' : 's'}`
        )
      })
    )
    caseBtn.onClick(safeAsync(async () => this.createCase()))
    input.focus()
  }

  /**
   * Analyse a whole message read from elsewhere — a .eml in the vault, or a
   * message attached to another — named by `source` in the line under the
   * paste box. The box is left empty (see `loaded`), and the text is never cut
   * to fit it: an excerpt the tool cut itself would hash a truncated
   * attachment as if it were the file.
   */
  analyse(text: string, source: string): void {
    if (!this.input || !this.loadNote || !this.refresh) return
    if (this.debounce !== null) window.clearTimeout(this.debounce)
    this.debounce = null
    this.tab = 'triage'
    this.loaded = text
    this.input.value = ''
    this.input.toggleClass('pm-phish-input--file-loaded', true)
    this.loadNote.setText(`Loaded ${source}.`)
    this.refresh()
  }

  /** Let the analyst review the title and evidence before creating the case note. */
  private async createCase(): Promise<void> {
    const report = this.report
    const raw = this.raw
    const input = this.input
    if (!report || !input) return
    const boards = await this.plugin.store.loadAllProjects(this.plugin.settings.projectsFolder)
    if (input !== this.input) return
    const projects = boards.filter((project) => this.plugin.store.configFor(project).boardType !== 'plain')
    if (!projects.length) {
      new Notice('Create a case board before drafting an incident.')
      return
    }

    const title = visibleName(subjectOf(report)) || 'Reported phishing email'
    const defaults = {
      title: title.slice(0, 120).replace(/[\uD800-\uDBFF]$/, ''),
      issueType: 'incident',
      tags: ['phishing'],
      description: formatPhishReport(report),
      iocs: caseIocs(report, raw)
    }
    openProjectPicker(this.plugin, projects, (project) => {
      if (input !== this.input) return
      openTaskModal(this.plugin, project, { defaults, onSave: () => this.plugin.refreshProjectViews() })
    })
  }

  /**
   * One pane at a time, because a phishing analysis is five different
   * questions and answering them in one scroll means the analyst reads the
   * first and scrolls past the rest.
   */
  private render(out: HTMLElement): void {
    out.empty()
    const report = this.report
    if (!report) {
      // The strip lives outside `out`, so emptying `out` alone left the last
      // message's tab counts sitting over an empty pane.
      this.tabStrip?.empty()
      return
    }

    const tabs: { id: TabId; label: string }[] = [
      { id: 'triage', label: 'Triage' },
      { id: 'message', label: 'Message' },
      { id: 'links', label: `Links (${report.links.length})` },
      {
        id: 'attachments',
        label: `Attachments (${report.attachments.length}${report.inlineImages.length ? `, ${report.inlineImages.length} inline` : ''})`
      },
      { id: 'body', label: 'Body' },
      { id: 'indicators', label: `Indicators (${report.indicators.length})` }
    ]
    const strip = this.tabStrip ?? out.createDiv('pm-headers-tabs')
    strip.empty()
    const panel = out.createDiv('pm-headers-panel')
    const selectTab = (id: TabId): void => {
      this.tab = id
      this.render(out)
      out.scrollTop = 0
      strip.querySelector<HTMLElement>('.pm-headers-tab.is-on')?.focus()
    }
    for (const tab of tabs) {
      const on = this.tab === tab.id
      // aria-pressed says which pane is showing; the underline alone said it
      // only to someone who can see it.
      const button = strip.createEl('button', {
        cls: 'pm-headers-tab',
        text: tab.label,
        attr: { 'aria-pressed': String(on) }
      })
      button.toggleClass('is-on', on)
      button.addEventListener('click', () => selectTab(tab.id))
    }
    if (this.tab === 'triage') this.renderTriage(panel, report, selectTab)
    else this.renderPanel(panel, report)
  }

  private renderTriage(panel: HTMLElement, report: PhishReport, selectTab: (id: TabId) => void): void {
    const headers = report.headers
    const lead = panel.createDiv('pm-phish-triage-heading')
    lead.createEl('h3', { text: visibleName(subjectOf(report)) || 'No subject recorded' })
    lead.createDiv({
      cls: 'pm-headers-note',
      text: headers.fromAddress ? `From ${visibleName(headers.fromAddress)}` : 'No sender address recorded'
    })

    const links = panel.createDiv('pm-phish-triage-links')
    const jump = (tab: TabId, count: number, label: string, extra = ''): void => {
      const button = links.createEl('button', { cls: 'pm-phish-triage-link', attr: { type: 'button' } })
      button.createSpan({ cls: 'pm-phish-triage-count', text: NUMBER.format(count) })
      button.createSpan({ text: label })
      if (extra) button.createSpan({ cls: 'pm-phish-triage-extra', text: extra })
      button.addEventListener('click', () => selectTab(tab))
    }
    jump('message', headers.hops.length, 'Delivery hops')
    jump(
      'links',
      report.links.length,
      'Links',
      report.droppedLinks ? `+${NUMBER.format(report.droppedLinks)} omitted` : ''
    )
    jump(
      'attachments',
      report.attachments.length,
      'Attachments',
      report.inlineImages.length ? `${NUMBER.format(report.inlineImages.length)} inline images` : ''
    )
    jump('indicators', report.indicators.length, 'Indicators')
    if ([report, ...report.forwarded].some((body) => /\S/.test(body.text) || /\S/.test(body.htmlSource))) {
      const body = panel.createEl('button', {
        cls: 'pm-phish-read-body',
        text: 'Read message body',
        attr: { type: 'button' }
      })
      body.addEventListener('click', () => selectTab('body'))
    }

    const claims = panel.createDiv('pm-phish-triage-section')
    claims.createEl('h4', { text: 'Authentication claims' })
    claims.createDiv({
      cls: 'pm-headers-note',
      text: headers.auth.length
        ? 'Check the asserting server before relying on these header results.'
        : 'No authentication claims were recorded in the supplied headers.'
    })
    for (const claim of headers.auth.slice(0, 9)) {
      const row = claims.createDiv('pm-phish-triage-claim')
      row.createSpan({ cls: 'pm-headers-label', text: claim.mechanism.toUpperCase() })
      row.createSpan({ cls: `pm-headers-result ${resultClass(claim.result)}`, text: visibleName(claim.result) })
      row.createSpan({ cls: 'pm-headers-by', text: visibleName(claim.assertedBy) })
    }
    if (headers.auth.length > 9) {
      claims.createDiv({ cls: 'pm-headers-note', text: `${headers.auth.length - 9} more claims in Message.` })
    }

    const findings = [
      ...headers.observations.filter((observation) => !observation.aligned).map((observation) => observation.text),
      ...report.senderFacts
    ]
    if (findings.length) {
      const section = panel.createDiv('pm-phish-triage-section')
      section.createEl('h4', { text: 'Header and sender observations' })
      const list = section.createEl('ul')
      for (const finding of findings.slice(0, 6)) list.createEl('li', { text: visibleName(finding) })
      if (findings.length > 6) {
        section.createDiv({ cls: 'pm-headers-note', text: `${findings.length - 6} more observations in Message.` })
      }
    }
    if (report.notes.length) {
      const section = panel.createDiv('pm-phish-triage-section')
      section.createEl('h4', { text: 'Parser notes' })
      const list = section.createEl('ul')
      for (const note of report.notes.slice(0, 3)) list.createEl('li', { text: visibleName(note) })
      if (report.notes.length > 3) {
        const more = section.createEl('button', { text: 'View all parser notes', attr: { type: 'button' } })
        more.addEventListener('click', () => selectTab('indicators'))
      }
    }
  }

  private renderPanel(panel: HTMLElement, report: PhishReport): void {
    const section = (title: string): HTMLElement => {
      panel.createEl('h4', { cls: 'pm-headers-h', text: title })
      return panel.createDiv('pm-headers-body')
    }
    const a = report.headers
    // Everything on this tab quotes the sender's headers, so it is shown
    // through visibleName, as attachment names are: a right-to-left override in
    // the From domain reversed the tool's own sentence around it, and made
    // "moc.lapyap" read as paypal.com. The parsed values stay raw; only what
    // is drawn is escaped.
    if (this.tab === 'message') {
      const ids = section('Identities')
      for (const id of a.identities) {
        const line = ids.createDiv('pm-headers-row')
        line.createSpan({ cls: 'pm-headers-label', text: id.label })
        // "not recorded" is an absence, and it should not read like a value.
        line.createSpan({
          cls: id.value === 'not recorded' ? 'pm-headers-value pm-headers-absent' : 'pm-headers-value',
          text: visibleName(id.value)
        })
      }

      const auth = section('Authentication')
      if (a.auth.length) {
        for (const r of a.auth) {
          const line = auth.createDiv('pm-headers-row')
          line.createSpan({ cls: 'pm-headers-label', text: r.mechanism.toUpperCase() })
          // The word the header states, coloured as what it states. A faithful
          // rendering of a stated result, not a judgement on the mail.
          line.createSpan({ cls: `pm-headers-result ${resultClass(r.result)}`, text: r.result })
          line.createSpan({ cls: 'pm-headers-detail', text: visibleName(r.detail) })
          // The parser's own words for a missing host read as a host after
          // "asserted by". A host a header names is one token and cannot hold
          // this phrase, so matching it never swallows a real one.
          const by = r.assertedBy.includes('no asserting host stated') ? '' : 'asserted by '
          line.createSpan({ cls: 'pm-headers-by', text: `${by}${visibleName(r.assertedBy)}` })
        }
      } else {
        auth.createDiv({ cls: 'pm-headers-empty', text: 'Not recorded.' })
      }

      const path = section('Path')
      if (a.hops.length) {
        for (const hop of a.hops) {
          const line = path.createDiv('pm-headers-row')
          line.createSpan({ cls: 'pm-headers-label pm-headers-hop', text: String(hop.n) })
          line.createSpan({
            cls: 'pm-headers-value',
            text: visibleName(`from ${hop.from} by ${hop.by} with ${hop.via}`)
          })
          if (!hop.at) {
            line.createSpan({ cls: 'pm-headers-absent', text: 'no time recorded' })
          } else if (hop.delaySec !== null && hop.delaySec < 0) {
            // The stamp keeps its own unbreakable span; the sentence after it
            // wraps. As one unbreakable span the sentence was 650px wide and
            // squeezed the hop beside it to a column of single letters — on
            // the one hop this tab marks as possibly forged.
            line.createSpan({ cls: 'pm-headers-result pm-headers-warn', text: hop.at })
            line.createSpan({ cls: 'pm-hop-delay', text: formatDelay(hop.delaySec).trim() })
          } else {
            line.createSpan({
              cls: 'pm-headers-result',
              text: hop.delaySec === null ? hop.at : `${hop.at} (+${hop.delaySec}s)`
            })
          }
        }
      } else {
        path.createDiv({ cls: 'pm-headers-empty', text: 'Not recorded.' })
      }

      const obs = section('Observations')
      if (a.observations.length) {
        for (const o of a.observations) {
          // Coloured from the comparison's own outcome, not from its wording.
          obs.createDiv({ cls: `pm-obs ${o.aligned ? 'pm-obs--match' : 'pm-obs--differ'}`, text: visibleName(o.text) })
        }
      } else {
        obs.createDiv({ cls: 'pm-headers-empty', text: 'Nothing to compare.' })
      }

      if (report.senderFacts.length) {
        const sender = section('Sender domain')
        for (const fact of report.senderFacts) sender.createDiv({ cls: 'pm-headers-flag', text: visibleName(fact) })
      }
      return
    }

    if (this.tab === 'links') {
      // The heading, the empty text and the notes are the report's own, from
      // one helper, so the tab and the copied report cannot drift apart.
      const words = linksSection(report)
      const links = section(words.heading)
      if (!report.links.length) links.createDiv({ cls: 'pm-headers-empty', text: words.none })
      for (const link of report.links) {
        const line = links.createDiv('pm-headers-link')
        // Defanged and inert: this is a phishing link and it is never clickable.
        // The same defang as the report and the Indicators tab — bracketing only
        // the dots left `http` live and the colon on any other scheme, so a
        // link copied off this pane was not the inert string the report gives.
        line.createDiv({ cls: 'pm-headers-ioc', text: visibleName(defangIoc(link.target, 'url')) })
        // A link in an attached message says so, or the phisher's link reads
        // as one the reporter sent.
        if (link.origin) line.createDiv({ cls: 'pm-headers-note', text: `in the body of ${visibleName(link.origin)}` })
        if (showsDerivedDomain(link)) {
          line.createDiv({
            cls: 'pm-headers-note',
            text: `derived domain ${visibleName(defangIoc(link.apexDomain, 'domain'))}`
          })
        }
        if (link.wrappedBy) line.createDiv({ cls: 'pm-headers-note', text: `unwrapped from ${link.wrappedBy}` })
        // A flag can quote the host as written, before the URL parser cleaned it.
        for (const flag of link.flags) line.createDiv({ cls: 'pm-headers-flag', text: visibleName(flag) })
      }
      if (report.droppedLinks > 0) {
        links.createDiv({
          cls: 'pm-headers-note',
          text: `${report.droppedLinks} further links are in this message and are not listed.`
        })
      }
      for (const note of words.notes) links.createDiv({ cls: 'pm-headers-note', text: note })
      return
    }

    if (this.tab === 'attachments') {
      this.renderAttachments(section('Attachments'), report.attachments)
      // Apart from the real attachments: a signature logo among four files
      // makes the mail read as heavier than it is. Only drawable pictures land
      // here; a PDF sent inline is an attachment, so "inline" in the tab label
      // always means an image. Nothing checks that the body uses them, so the
      // heading says only what their own headers say.
      if (report.inlineImages.length) {
        this.renderAttachments(
          section('Inline images — marked inline or given a Content-ID by their own headers'),
          report.inlineImages
        )
      }
      return
    }

    if (this.tab === 'body') {
      const showText = (host: HTMLElement, text: string): void => {
        const pre = host.createEl('pre', { cls: 'pm-headers-pre pm-phish-body-text' })
        if (text.length <= BODY_PREVIEW) {
          pre.setText(text)
          return
        }
        const controls = host.createDiv('pm-phish-body-controls')
        const previous = new ButtonComponent(controls).setButtonText('Previous excerpt')
        const next = new ButtonComponent(controls).setButtonText('Next excerpt')
        const status = controls.createSpan({ cls: 'pm-headers-note', attr: { role: 'status' } })
        let start = 0
        let end = 0
        const previousStarts: number[] = []
        const showExcerpt = (): void => {
          end = Math.min(text.length, start + BODY_PREVIEW)
          if (/[\uDC00-\uDFFF]/.test(text.charAt(end))) end--
          pre.setText(text.slice(start, end))
          pre.scrollTop = 0
          status.setText(`Showing ${NUMBER.format(start + 1)}–${NUMBER.format(end)} of ${NUMBER.format(text.length)}`)
          previous.setDisabled(start === 0)
          next.setDisabled(end === text.length)
        }
        previous.onClick(() => {
          start = previousStarts.pop() ?? 0
          showExcerpt()
        })
        next.onClick(() => {
          if (end === text.length) return
          previousStarts.push(start)
          start = end
          showExcerpt()
        })
        showExcerpt()
      }
      const showBody = (
        body: { text: string; htmlText: string; htmlSource: string },
        addSection: (title: string) => HTMLElement
      ): void => {
        if (/\S/.test(body.text)) showText(addSection('Plain text'), body.text)
        if (/\S/.test(body.htmlText)) showText(addSection('Text extracted from the HTML — not rendered'), body.htmlText)
        if (/\S/.test(body.htmlSource)) {
          const disclosure = addSection('HTML').createEl('details', { cls: 'pm-phish-source' })
          disclosure.createEl('summary', { text: 'View HTML source' })
          disclosure.addEventListener('toggle', () => showText(disclosure, body.htmlSource), { once: true })
        }
        if (![body.text, body.htmlText, body.htmlSource].some((text) => /\S/.test(text))) {
          addSection('Message body').createDiv({ cls: 'pm-headers-empty', text: 'No body text was available.' })
        }
      }
      showBody(report, section)
      for (const f of report.forwarded) {
        const heading = panel.createEl('h4', {
          cls: 'pm-headers-h pm-headers-h--named',
          text: 'Text of the attached message '
        })
        heading.createSpan({ cls: 'pm-headers-h-name', text: visibleName(f.origin) })
        const body = panel.createDiv('pm-headers-body')
        showBody(f, (title) => {
          body.createDiv({ cls: 'pm-headers-sub', text: title })
          return body.createDiv()
        })
      }
      return
    }

    // Escaped as the Links tab escapes the same values: a soft hyphen in a host
    // is invisible, and a block list copied off this pane then never matches.
    const iocs = section('Indicators')
    if (report.indicators.length) {
      for (const i of report.indicators) iocs.createDiv({ cls: 'pm-headers-ioc', text: visibleName(i) })
    } else {
      iocs.createDiv({ cls: 'pm-headers-empty', text: 'None found.' })
    }
    // Two headings, as the copied report has. The header notes say what the
    // paste lacks; the parser notes describe parts that ARE in it — a part
    // that would not decode, a charset that may be mangled — and under "Not in
    // this paste" they said the opposite. Parser notes can quote a part's name.
    const notes = (title: string, list: string[]): void => {
      if (!list.length) return
      const el = section(title)
      for (const n of list) el.createDiv({ cls: 'pm-headers-note', text: visibleName(n) })
    }
    notes('Not in this paste', a.notes)
    notes('Parser notes', report.notes)
  }

  /**
   * Each attachment, with what it is and — where it is safe — what it looks like.
   *
   * The card reads top down in the order the questions come: what it is (its
   * declared type beside what its bytes begin as), what is odd about it, the
   * hashes to look it up by, what was found inside it, and last whatever the
   * readers drew or listed — which can run to screens.
   *
   * A raster image is drawn from its own bytes as a data URL, which reaches
   * nothing and runs nothing. Everything else is read: SVG and HTML are shown
   * as source because they are documents a browser would execute, and anything
   * else falls back to its header bytes, which is where the answer usually is.
   */
  private renderAttachments(host: HTMLElement, list: PhishReport['attachments']): void {
    if (!list.length) {
      host.createDiv({ cls: 'pm-headers-empty', text: 'None.' })
      return
    }
    // Capped as the rows inside a card are: a mail of 20,000 tiny parts drew
    // 20,000 cards on every click of this tab.
    capped(host, list, (at, attachment) => {
      const card = at.createDiv('pm-att-card')
      card.createDiv({ cls: 'pm-att-name', text: visibleName(attachment.filename) })
      // Found inside an attached message: said first, or the phisher's payload
      // reads as something the reporter sent.
      if (attachment.origin) {
        card.createDiv({ cls: 'pm-headers-note', text: `inside ${visibleName(attachment.origin)}` })
      }
      // An undecoded part has no size and no first bytes, and its own fact says
      // why, so the line shows neither rather than a "0 bytes" it never had.
      const begins = attachment.sniffed ? ` · bytes begin as ${attachment.sniffed}` : ''
      const size = attachment.sha256 ? `${NUMBER.format(attachment.size)} bytes` : 'size not recorded'
      card.createDiv({ cls: 'pm-headers-note', text: `${visibleName(attachment.contentType)}${begins} · ${size}` })
      if (isMessage(attachment)) {
        // The forwarded message's own headers — its Received chain, its
        // authentication results — are only analysed as headers in a tab of
        // their own. Nothing is fetched: the bytes are already in memory.
        const open = new ButtonComponent(card)
          .setButtonText('Analyse this message in a new tab')
          .setClass('pm-att-open')
          .onClick(() =>
            openPhishAnalysis(this.plugin, {
              text: new TextDecoder().decode(attachment.bytes),
              source: `${visibleName(attachment.filename) || 'an attached message'} (${NUMBER.format(attachment.bytes.length)} bytes)`
            })
          )
        setTooltip(
          open.buttonEl,
          'Open the attached message in its own analyser tab: its own headers, path, links and attachments. Nothing is fetched.'
        )
      }
      // Facts can quote the sender's own words (a declared type), so they are
      // escaped as names are.
      for (const fact of attachment.facts) card.createDiv({ cls: 'pm-headers-flag', text: visibleName(fact) })
      const { contentType, filename, sniffed, bytes } = attachment
      const kind = previewKind(contentType, filename, sniffed, bytes)
      const hasTextPreview =
        bytes.length > 0 && kind === 'text' && !attachment.pdf && !attachment.office && !attachment.ole
      if (hasTextPreview) this.renderPreview(card, attachment, kind)
      if (attachment.sha256) {
        hashRow(card, 'SHA-256', attachment.sha256)
        hashRow(card, 'SHA-1', attachment.sha1)
        hashRow(card, 'MD5', attachment.md5)
        // Not "from the bytes in the file": a 7bit, 8bit or hard-broken
        // quoted-printable part's bytes were rebuilt here from its text, and
        // its facts above say so.
        card.createDiv({ cls: 'pm-headers-note', text: 'hashes computed here' })
      }
      // After the hashes: this list can hold a hundred lines, and it must never
      // push the hashes off the screen.
      cappedRows(
        card,
        attachment.inside.map((found) => ({
          cls: 'pm-headers-flag',
          text: `found inside the file: ${visibleName(found)}`
        }))
      )
      if (!hasTextPreview && !this.renderStructure(card, attachment)) this.renderPreview(card, attachment, kind)
    })
  }

  /**
   * What the PDF, ZIP or compound-file reader found, in the order the copied
   * report prints it: what the reader found — names, links, flagged entries,
   * external targets, the files inside — then the pictures the document shows
   * the victim, then the reader's own notes. The pictures used to come first,
   * and at up to 60vh each they pushed /OpenAction and the remote template
   * below the fold. False when no reader ran, so the caller falls back to the
   * plain preview.
   *
   * Every name here was written by the sender and is shown through
   * visibleName, so a right-to-left override cannot reverse the sentence
   * around it and a newline cannot draw a row for an entry that does not exist.
   */
  private renderStructure(card: HTMLElement, attachment: PhishReport['attachments'][number]): boolean {
    const { pdf, office, ole } = attachment
    if (!pdf && !office && !ole) return false
    const box = card.createDiv('pm-att-structure')
    if (pdf) {
      // The report's words: encrypted when the trailer the object read
      // followed says so, and otherwise only that the scan matched the name in
      // the bytes. The reader's note below says what that means for the rest.
      box.createDiv({
        cls: 'pm-headers-note',
        text: `PDF ${pdf.version || 'version not recorded'}${encryptionWords(pdf, ' · ')}`
      })
      if (pdf.markers.length) {
        box.createDiv({
          cls: 'pm-headers-flag',
          text: `Names found: ${pdf.markers.map((m) => `${m.name} ×${m.count}`).join(', ')}`
        })
      }
      // Read from ciphertext in a file whose strings are encrypted: a note, not an indicator row.
      const encrypted = pdf.parsed?.stringsEncrypted
      cappedRows(
        box,
        pdf.uris.map((uri) =>
          encrypted
            ? {
                cls: 'pm-headers-note',
                text: `/URI string, stored encrypted — not what a reader shows: ${visibleName(showGaps(defangIoc(uri, 'url')))}`
              }
            : { cls: 'pm-headers-ioc', text: `link (/URI) ${visibleName(showGaps(defangIoc(uri, 'url')))}` }
        )
      )
      if (pdf.parsed) parsedPdfRows(box, pdf.parsed, pdf.images)
    }
    if (office) {
      entryList(
        box,
        entriesRead(office.entries.length),
        office.entries.length,
        // Encryption sits with the method, before the name: the sender's text
        // always ends the row, so nothing it writes can pass for a column.
        () =>
          office.entries.map(
            (e) => `${sizeText(e.size)}\t${e.method}${e.encrypted ? ', encrypted' : ''}\t${visibleName(e.name)}`
          )
      )
      cappedRows(
        box,
        flaggedEntries(office).map((f) => ({
          cls: 'pm-headers-flag',
          text: `${visibleName(f.name)} — ${f.why.join('; ')}`
        }))
      )
      cappedRows(
        box,
        office.externalTargets.map((t) => ({
          cls: 'pm-headers-flag',
          text: `External target ${visibleName(defangIoc(t.target, 'url'))} — ${visibleName(relationshipType(t.type))}, declared in ${visibleName(t.from)}`
        }))
      )
      // Flagged only where the bytes disagree with the name; a plain hash is a note.
      cappedRows(
        box,
        office.files.map((f) => ({
          cls: f.mismatch ? 'pm-headers-flag' : 'pm-headers-note',
          text: `${visibleName(f.name)} — ${innerFileFacts(f)}`
        }))
      )
    }
    if (ole) {
      entryList(box, entriesRead(ole.entries.length, 'the compound-file directory'), ole.entries.length, () =>
        ole.entries.map((e) => `${sizeText(e.size)}\t${e.type}\t${visibleName(e.name)}`)
      )
      cappedRows(
        box,
        flaggedOleEntries(ole).map((f) => ({
          cls: 'pm-headers-flag',
          text: `${visibleName(f.name)} (${f.type}) — ${f.why.join('; ')}`
        }))
      )
    }
    // Never for the compound-file reader: it lists names and opens no stream,
    // so it has no pictures to draw — and no line saying it found none.
    for (const image of pdf?.images ?? office?.images ?? []) this.renderEmbedded(box, image)
    // A reader's note can name an entry, so it is escaped as a name is.
    for (const note of [...(pdf?.notes ?? []), ...(office?.notes ?? []), ...(ole?.notes ?? [])]) {
      box.createDiv({ cls: 'pm-headers-note', text: visibleName(note) })
    }
    return true
  }

  /**
   * One picture from inside a document — drawn only when its own bytes say it
   * is a raster image. A /DCTDecode stream whose bytes are a program is called
   * a stream, by the rule the report uses, so the two cannot disagree.
   */
  private renderEmbedded(host: HTMLElement, image: EmbeddedImage): void {
    const where = visibleName(image.where)
    host.createDiv({
      cls: 'pm-headers-note',
      text: `${isPicture(image.sniffed) ? 'Picture' : 'Stream'} at ${where} · ${NUMBER.format(image.bytes.length)} bytes`
    })
    hashRow(host, 'SHA-256', image.sha256)
    const url =
      previewKind('', '', image.sniffed, image.bytes) === 'image' ? imageDataUrl(image.bytes, image.sniffed) : null
    if (url) {
      host.createEl('img', { cls: 'pm-att-image', attr: { src: url, alt: `Picture at ${where}` } })
      return
    }
    host.createDiv({
      cls: 'pm-headers-note',
      text: `Not drawn: its bytes begin as ${image.sniffed || 'nothing this recognises'}${image.bytes.length > IMAGE_CAP ? ', and it is over the size limit' : ''}.`
    })
  }

  private renderPreview(
    card: HTMLElement,
    attachment: PhishReport['attachments'][number],
    kind: ReturnType<typeof previewKind>
  ): void {
    if (!attachment.bytes.length) return
    if (kind === 'image') {
      const url = imageDataUrl(attachment.bytes, attachment.sniffed)
      if (!url) {
        card.createDiv({
          cls: 'pm-headers-note',
          text: `Image is larger than ${(IMAGE_CAP / 1_000_000).toFixed(0)}MB, so it is not drawn here.`
        })
        return
      }
      card.createEl('img', {
        cls: 'pm-att-image',
        attr: { src: url, alt: `Attachment ${visibleName(attachment.filename)}` }
      })
      // Said out loud, because "nothing is rendered" is this screen's promise
      // and an image on it looks like an exception to that promise.
      card.createDiv({
        cls: 'pm-headers-note',
        text: 'Drawn from the bytes in the file. Its own bytes say it is a raster image, so there is nothing in it to fetch or run.'
      })
      return
    }
    if (kind === 'text') {
      const { text, truncated, unsupportedCharset } = previewText(attachment.bytes, undefined, attachment.charset)
      const preview = card.createDiv('pm-phish-attachment-preview')
      preview.createDiv({ cls: 'pm-headers-sub', text: 'Text preview' })
      preview.createEl('pre', { cls: 'pm-headers-pre', text })
      if (truncated) preview.createDiv({ cls: 'pm-headers-note', text: 'Showing the first 20,000 bytes as text.' })
      if (unsupportedCharset) {
        preview.createDiv({
          cls: 'pm-headers-note',
          text: `Preview fell back to UTF-8. Unsupported charset: ${visibleName(attachment.charset ?? '')}.`
        })
      }
      return
    }
    card.createEl('pre', { cls: 'pm-headers-pre pm-att-hex', text: hexDump(attachment.bytes) })
    card.createDiv({
      cls: 'pm-headers-note',
      text: `First ${Math.min(attachment.bytes.length, 512)} bytes. Nothing here is executed or opened.`
    })
  }

  async onClose(): Promise<void> {
    // Cancel the pending parse and retire the run token: a debounce that fires
    // after close would analyse into a DOM that no longer exists, and a run
    // already in flight must not paint its result on the way out.
    if (this.debounce !== null) window.clearTimeout(this.debounce)
    this.debounce = null
    this.runId++
    this.tabStrip = null
    this.input = null
    this.loadNote = null
    this.refresh = null
    this.contentEl.empty()
  }
}

/** Pick a .eml already in the vault. Read-only: the file is never modified. */
class EmlPickerModal extends SuggestModal<TFile> {
  constructor(
    plugin: PMPlugin,
    private files: TFile[],
    private onChoose: (file: TFile) => void
  ) {
    super(plugin.app)
    this.setPlaceholder('Pick a .eml file…')
  }

  getSuggestions(query: string): TFile[] {
    const q = query.toLowerCase().trim()
    const matches: TFile[] = []
    for (const file of this.files) {
      if (!file.path.toLowerCase().includes(q)) continue
      matches.push(file)
      if (matches.length === FILE_SUGGESTION_LIMIT) break
    }
    return matches
  }

  renderSuggestion(file: TFile, el: HTMLElement): void {
    el.addClass('mod-complex')
    const content = el.createDiv({ cls: 'suggestion-content' })
    // Escaped as the load note escapes it: a mail client saves a message under
    // its Subject, so the sender can write this name. Filtering keeps the raw path.
    content.createDiv({ cls: 'suggestion-title', text: visibleName(file.name) })
    content.createDiv({ cls: 'suggestion-note', text: visibleName(file.parent?.path ?? '') })
  }

  onChooseSuggestion(file: TFile): void {
    this.onChoose(file)
  }
}

function openEmlPicker(plugin: PMPlugin, files: TFile[], onChoose: (file: TFile) => void): void {
  new EmlPickerModal(plugin, files, onChoose).open()
}

/** The stated result word, mapped to how it reads. Nothing is inferred. */
function resultClass(result: string): string {
  if (result === 'pass') return 'pm-headers-ok'
  if (['fail', 'softfail', 'permerror', 'temperror', 'reject', 'quarantine'].includes(result)) {
    return 'pm-headers-warn'
  }
  return 'pm-headers-neutral'
}

/**
 * Open the analyser in a NEW tab every time. Reusing one tab would throw away
 * the message already in it, and comparing a reported mail with the one that
 * arrived an hour earlier is ordinary work, not an edge case.
 */
export function openPhishAnalysis(plugin: PMPlugin, message?: { text: string; source: string }): void {
  const leaf = plugin.app.workspace.getLeaf('tab')
  void (async () => {
    await leaf.setViewState({ type: PHISH_VIEW_TYPE, active: true })
    if (message && leaf.view instanceof PhishAnalysisView) leaf.view.analyse(message.text, message.source)
  })()
}

/** A forwarded message, by its declared type or its name — the button only re-analyses bytes already here. */
function isMessage(a: PhishReport['attachments'][number]): boolean {
  return a.bytes.length > 0 && (/^message\/rfc822$/i.test(a.contentType) || /\.eml$/i.test(a.filename))
}

/** The message's own Subject, or '' when it has none. */
function subjectOf(report: PhishReport): string {
  const subject = report.headers.identities.find((i) => i.label === 'Subject')?.value ?? ''
  return subject === 'not recorded' ? '' : subject
}

/**
 * A subject short enough for a tab: escaped, because the sender wrote it, and
 * cut by code point, because a phishing subject often opens with an emoji and
 * cutting by UTF-16 unit leaves half of one. Only the first 80 units are
 * looked at: they hold at least 40 code points, and a subject can be megabytes.
 */
function tabTitle(subject: string): string {
  const chars = Array.from(visibleName(subject.slice(0, 80)))
  return chars.length > 40 ? `${chars.slice(0, 39).join('')}…` : chars.join('')
}

/**
 * One hash per row, its label in a span that cannot be selected, so copying
 * the row — or double-clicking the value — takes the hash and not the word
 * in front of it.
 */
function hashRow(host: HTMLElement, label: string, value: string): void {
  const row = host.createDiv('pm-headers-ioc')
  row.createSpan({ cls: 'pm-att-hash-label', text: label })
  row.createSpan({ text: value })
}

/**
 * The first STRUCTURE_LIST_CAP items, and the rest behind a native disclosure.
 * Uncapped, a ZIP of two hundred encrypted programs was four hundred flagged
 * lines and put the next attachment twenty-six screens down. Nothing is
 * dropped: the rest is one click away, and is drawn on that click — built up
 * front, twenty ZIPs of 4,096 entries were 80,000 rows nobody had opened,
 * rebuilt on every click of a tab.
 */
function capped<T>(
  host: HTMLElement,
  items: T[],
  draw: (host: HTMLElement, item: T) => void,
  limit = STRUCTURE_LIST_CAP
): void {
  for (const item of items.slice(0, limit)) draw(host, item)
  if (items.length <= limit) return
  const more = host.createEl('details', { cls: 'pm-att-entries' })
  more.createEl('summary', { text: `${NUMBER.format(items.length - limit)} more` })
  more.addEventListener('toggle', () => items.slice(limit).forEach((item) => draw(more, item)), {
    once: true
  })
}

function cappedRows(host: HTMLElement, rows: { cls: string; text: string }[]): void {
  capped(host, rows, (at, row) => at.createDiv(row))
}

/**
 * A directory's listing behind a native disclosure, headed by how many entries
 * were READ from it — which is not how many it declares, when the listing
 * stopped early; the reader's own note says why. A .docx holds twenty ordinary
 * parts and they should not push the findings off screen. Nothing is drawn
 * when nothing was read, rather than an empty list that looks like an empty
 * archive. The listing is built when first opened, as capped's rows are.
 */
function entryList(host: HTMLElement, summary: string, count: number, rows: () => string[]): void {
  if (!count) return
  const all = host.createEl('details', { cls: 'pm-att-entries' })
  all.createEl('summary', { text: summary })
  all.addEventListener('toggle', () => all.createEl('pre', { cls: 'pm-headers-pre', text: rows().join('\n') }), {
    once: true
  })
}

/** A declared size, or the words for its absence — never a made-up number. */
function sizeText(size: number | null): string {
  return size === null ? 'size not recorded' : `${NUMBER.format(size)} bytes`
}

/**
 * What the PDF object read found, in the copied report's order: what acts —
 * names, links, actions, scripts, embedded files, fields — then what the file
 * says about itself, then the page text. Scripts and field lists are built
 * when opened; pages past the first few wait behind a disclosure.
 */
function parsedPdfRows(box: HTMLElement, p: PdfParsedReport, images: EmbeddedImage[]): void {
  const fmt = (ms: { name: string; count: number }[]): string => ms.map((m) => `${m.name} ×${m.count}`).join(', ')
  if (p.hiddenMarkers.length) {
    box.createDiv({ cls: 'pm-headers-flag', text: `Names inside compressed object streams: ${fmt(p.hiddenMarkers)}` })
  }
  if (p.escapedMarkers.length) {
    box.createDiv({
      cls: 'pm-headers-flag',
      text: `Names written with #-escapes, decoded here: ${fmt(p.escapedMarkers)}`
    })
  }
  cappedRows(
    box,
    p.links.map((l) => ({
      cls: 'pm-headers-ioc',
      text: `link (/URI) ${visibleName(showGaps(defangIoc(l.uri, 'url')))} — ${l.where}${l.page ? `, page ${l.page}` : ''}`
    }))
  )
  cappedRows(
    box,
    p.actions.map((x) => ({
      cls: 'pm-headers-flag',
      text: `${visibleName(x.type)} ${x.trigger}${x.target ? ` → ${visibleName(showGaps(defangIoc(x.target, 'url')))}` : ''} — ${x.where}`
    }))
  )
  for (const s of p.scripts) {
    entryList(
      box,
      `JavaScript at ${s.where} — ${NUMBER.format(charCount(s.source))} characters${charCount(s.source) > SCRIPT_QUOTED ? `, showing the first ${NUMBER.format(SCRIPT_QUOTED)}` : ''}${s.whole ? '' : ', not all of it read'}, quoted as text and never run; bare domain names in it are not listed as indicators`,
      // Never zero: an empty script is still a script, and says so.
      1,
      () => [visibleText(firstChars(s.source, SCRIPT_QUOTED))]
    )
  }
  cappedRows(
    box,
    p.embeddedFiles.map((f) => {
      const also = f.names.length > 1 ? ` (also named ${f.names.slice(1).map(visibleName).join(', ')})` : ''
      const named = embeddedNameNotes(f.names)
      const size = f.size !== null ? ` · ${NUMBER.format(f.size)} bytes declared` : ''
      return {
        cls: 'pm-headers-flag',
        text: `Embedded file ${f.name ? visibleName(f.name) : noName(p.stringsEncrypted, '(unnamed)')}${also}${size} — ${f.where}; ${named ? `${named}; ` : ''}${innerFileFacts(f)}; not opened here`
      }
    })
  )
  // The sender's text ends each row, so nothing it writes can pass for a column.
  entryList(box, `${p.fields.length} form field(s) read`, p.fields.length, () =>
    p.fields.map(
      (f) =>
        `${f.name ? visibleName(f.name) : noName(p.stringsEncrypted, '(no name set, /T)')}\t${visibleName(f.type) || '—'}${f.password ? ' (password)' : ''}\t${f.value ? visibleName(showGaps(f.value)) : noFieldValue(p.stringsEncrypted, f.unread)}`
    )
  )
  if (p.xfa) {
    box.createDiv({
      cls: 'pm-headers-flag',
      text: 'An /XFA form is present; its XML is not read here, so any script or link in it is unread, not absent.'
    })
  }
  entryList(box, 'Information the file declares about itself', p.info.length, () =>
    p.info.map((i) => `${i.key}\t${visibleName(i.value)}`)
  )
  if (!p.pages.length) return
  box.createDiv({
    cls: 'pm-headers-note',
    text: `Page text, decoded here from the file's own fonts and never rendered: ${pageTextSummary(p)}.`
  })
  capped(
    box,
    p.pages.filter((page) => page.text || page.hidden || page.undecoded || page.pictures.length),
    (at, page) => drawPdfPage(at, page, images),
    PAGE_TEXT_EAGER
  )
}

/**
 * One page's text as its fonts decode it, its invisible text apart under its
 * own label, and the pictures it draws. Text of nothing but U+FFFD, visible or
 * not, gets its count and no box: a box of them would look like text that was
 * read. Each count is of its own buffer, never the two added together.
 */
function drawPdfPage(host: HTMLElement, page: PdfPage, images: EmbeddedImage[]): void {
  const label = page.number !== null ? `Page ${page.number}` : `Page object outside the page tree (${page.where})`
  host.createDiv({
    cls: 'pm-headers-note',
    text: `${label} · ${NUMBER.format(charCount(page.text))} characters${page.undecoded ? ` · ${NUMBER.format(page.undecoded)} not decoded (shown as �)` : ''}${page.assumed ? ' · partly read through an assumed encoding' : ''}`
  })
  // "Unless": the report copies attachment text only up to its cap, and past
  // it says how much it left out, so "all of it" was not always true.
  const preview = (text: string): void => {
    host.createEl('pre', { cls: 'pm-headers-pre', text: visibleText(firstChars(text, PAGE_TEXT_SHOWN)) })
    if (charCount(text) > PAGE_TEXT_SHOWN) {
      host.createDiv({
        cls: 'pm-headers-note',
        text: `Showing the first ${NUMBER.format(PAGE_TEXT_SHOWN)} of ${NUMBER.format(charCount(text))} characters here. The copied report and the case carry the rest, unless this message's attachment text passes ${NUMBER.format(REPORT_TEXT_CAP)} characters: past that, the report says how much it left out.`
      })
    }
  }
  if (decodable(page.text)) preview(page.text)
  else if (page.text) {
    host.createDiv({
      cls: 'pm-headers-note',
      text: `${label}: ${undecodedOnly(page.text, page.undecoded)}, so none is shown.`
    })
  }
  if (decodable(page.hidden)) {
    host.createDiv({ cls: 'pm-headers-note', text: `${label}, ${hiddenTextLabel(page)}${hiddenCounts(page)}:` })
    preview(page.hidden)
  } else if (page.hidden) {
    host.createDiv({
      cls: 'pm-headers-note',
      text: `${label}, ${hiddenTextLabel(page)}: ${undecodedOnly(page.hidden, page.hiddenUndecoded)}, so none is shown.`
    })
  }
  if (page.pictures.length) {
    host.createDiv({
      cls: 'pm-headers-note',
      text: `Draws ${page.pictures.length} picture(s): ${pagePictures(page, images, visibleName)}`
    })
  }
}
