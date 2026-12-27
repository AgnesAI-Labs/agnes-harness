import { createRegionRenderer } from '@agnes/web-ui'
import { Approval, type ApprovalHandle, type ApprovalView } from '@agnes/web-units/shell'
import { createRef } from 'react'
import { flushSync } from 'react-dom'

declare const __AGH_APPROVAL_CSS__: string

type Term = 'cancel' | 'session' | 'persistent' | 'once'
interface Card {
  id: string
  mode: 'app' | 'step'
  phase: 'pending' | 'verifying'
  reason:
    | 'app'
    | 'step'
    | 'paste'
    | 'newInstance'
    | 'closeWindow'
    | 'resume'
    | 'launch'
    | 'login'
    | 'verification'
    | 'user_action'
  app: { name: string; bundle: string; publisher?: string; strong: boolean }
  allowedTerms: Term[]
  verb?: string
}

const label = (value: string) => `\u2068${value.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '�')}\u2069`

function presentation(card: Card, zh: boolean) {
  const { reason, app } = card
  const name = label(app.name)
  const t = (cn: string, en: string) => (zh ? cn : en)
  const titles = {
    app: t(`允许 Agnes 使用“${name}”吗？`, `Allow Agnes to use ${name}?`),
    step: card.verb
      ? t(`允许在“${name}”中${label(card.verb)}吗？`, `Allow this action in ${name}? ${label(card.verb)}`)
      : t(`允许在“${name}”中执行此操作吗？`, `Allow this action in ${name}?`),
    paste: t(`允许临时使用剪贴板粘贴到“${name}”吗？`, `Use the clipboard to paste into ${name}?`),
    newInstance: t(`允许再打开一个“${name}”实例吗？`, `Start a new instance of ${name}?`),
    closeWindow: t(`允许关闭“${name}”的当前窗口吗？`, `Close the current window of ${name}?`),
    resume: t(`继续控制“${name}”吗？`, `Resume control of ${name}?`),
    launch: t(`打开“${name}”吗？`, `Open ${name}?`),
    login: t(`请在“${name}”完成登录`, `Sign in to ${name}`),
    verification: t(`请在“${name}”中完成验证`, `Complete verification in ${name}`),
    user_action: t(`请在“${name}”中完成操作`, `Finish the step in ${name}`),
  }
  const handoff = t(
    '请勿在对话中输入密码或验证码。完成后再交还控制。',
    'Keep secrets out of chat. Return control when finished.',
  )
  const launch = t('应用可能显示新窗口。', 'The app may show a new window.')
  const impacts = {
    app:
      t(
        '可按需打开并操作此应用。窗口内容和单窗截图可能发送给当前模型。截图不保存到对话，使用剪贴板将另行询问。浏览器许可适用于所有网站。',
        'Agnes can open and operate this app. Window content and single-window screenshots may go to the current model. Screenshots are temporary. Clipboard access requires separate consent. Browser access covers all sites.',
      ) +
      (card.mode === 'step'
        ? t('修改内容或操作窗口前会逐步询问。', ' Each change or window action requires approval.')
        : t(
            '发送、发布或删除仍受额外审核规则约束。',
            ' Additional review rules still apply to sending, publishing and deleting.',
          )),
    paste: t(
      '将临时替换剪贴板，其他应用可能读取正文。未被外部修改时将恢复。',
      'Other apps may read the temporary clipboard text. It will be restored unless changed elsewhere.',
    ),
    resume: t(
      '上次电脑控制已中断。继续前，Agnes 会重新检查目标，不会重复上次操作。',
      'Computer control was interrupted. Agnes will recheck the target and will not repeat the previous action.',
    ),
    closeWindow: t('未保存的修改可能丢失。', 'Unsaved changes may be lost.'),
    step: t('仅允许本次操作。', 'Only this action will be allowed.'),
    newInstance: launch,
    launch: t(
      '仅本次启动时，允许此应用自行切换到前台。',
      'Allow this app to bring itself to the foreground during this launch only.',
    ),
    login: handoff,
    verification: handoff,
    user_action: handoff,
  }
  const labels = {
    cancel: t('拒绝', 'Reject'),
    session: t('本次会话允许', 'Allow for this session'),
    persistent: t('始终允许', 'Always allow'),
    once:
      reason === 'resume'
        ? t('继续控制', 'Resume control')
        : ['login', 'verification', 'user_action'].includes(reason)
          ? t('已完成，交还控制', 'Done, return control')
          : t('仅本次允许', 'Allow once'),
  }
  const stores =
    reason !== 'app'
      ? undefined
      : !app.strong
        ? t(
            '弱身份许可仅限本次会话中的当前进程。',
            'Unverified identity. Access is limited to this session and running instance.',
          )
        : card.allowedTerms.includes('persistent')
          ? t(
              '始终允许将跨会话生效，可在插件设置中撤销。',
              'Always allow applies across sessions. Revoke it in Plugins.',
            )
          : t('此设备暂时无法保存长期许可。', 'This device cannot currently save permanent access.')
  return {
    title: titles[reason],
    impact: impacts[reason],
    labels,
    stores,
    summary:
      label(app.bundle) +
      ' · ' +
      (app.publisher ? label(app.publisher) : t('发布者未知', 'Unknown publisher')),
  }
}

// Imported exclusively by the isolated preload. No callback crosses the context bridge.
export function mountComputerApproval(
  root: ShadowRoot,
  card: Card,
  submit: (term: Term, event: MouseEvent | KeyboardEvent) => void,
) {
  const sheet = new CSSStyleSheet()
  sheet.replaceSync(__AGH_APPROVAL_CSS__)
  root.adoptedStyleSheets = [sheet]
  const renderer = createRegionRenderer(root)
  const ref = createRef<ApprovalHandle>()
  const zh = /^zh/i.test(document.documentElement.lang)
  const { title, impact, summary, labels, stores } = presentation(card, zh)
  const terms: Term[] = card.reason === 'app' ? ['cancel', 'session', 'persistent'] : ['cancel', 'once']
  const ids = { cancel: 'reject_once', session: 'session', persistent: 'persistent', once: 'allow_once' }
  const view = (disabled: boolean): ApprovalView => ({
    key: card.id,
    kind: 'computer-access',
    title,
    summary,
    disabled,
    impact: disabled ? (zh ? '正在验证…' : 'Verifying…') : impact,
    ...(stores ? { stores: { text: stores } } : {}),
    actions: terms
      .filter((term) => card.allowedTerms.includes(term) && (term !== 'persistent' || card.app.strong))
      .map((term) => ({
        id: ids[term],
        label: labels[term],
        onSelect(event) {
          if (event) submit(term, event)
        },
      })),
  })
  const focus = () => ref.current?.focus()
  flushSync(() =>
    renderer.render(
      <div id="approval">
        <Approval ref={ref} initialView={view(card.phase === 'verifying')} />
      </div>,
    ),
  )
  if (!ref.current) {
    renderer.unmount()
    throw Error('Approval unavailable')
  }
  const onEscape = (event: Event) => {
    if (
      !(event instanceof KeyboardEvent) ||
      event.key !== 'Escape' ||
      event.isComposing ||
      event.repeat ||
      !event.isTrusted
    )
      return
    event.stopPropagation()
    event.preventDefault()
    submit('cancel', event)
  }
  root.addEventListener('keydown', onEscape)
  root.host.addEventListener('agh-approval-focus', focus)
  return {
    verify: () => flushSync(() => ref.current?.render(view(true))),
    remove() {
      root.removeEventListener('keydown', onEscape)
      root.host.removeEventListener('agh-approval-focus', focus)
      renderer.unmount()
      root.replaceChildren()
    },
  }
}
