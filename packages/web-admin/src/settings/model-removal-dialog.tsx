import { ConfirmDialog } from '@agnes/web-ui'

type Props = {
  models: readonly { id: string; name: string }[]
  disabled: boolean
  addedCount?: number
  onConfirm(): void
  onCancel(): void
}

export function ModelRemovalDialog({ models, disabled, addedCount = 0, onConfirm, onCancel }: Props) {
  const zh = document.documentElement.lang.toLowerCase().startsWith('zh')
  const count = models.length
  return (
    <ConfirmDialog
      open
      centered
      destructive
      title={
        count === 1
          ? zh
            ? '从此账号移除模型？'
            : 'Remove model from this account?'
          : zh
            ? `从此账号移除 ${count} 个模型？`
            : `Remove ${count} models from this account?`
      }
      confirmLabel={zh ? '确认移除' : 'Remove'}
      confirmDisabled={disabled || !count}
      onConfirm={onConfirm}
      onCancel={onCancel}
    >
      <ul className="account-model-removals">
        {models.map(({ id, name }) => (
          <li key={id}>
            {name.trim() || id || (zh ? '未命名模型' : 'Unnamed model')}
            {name.trim() && name !== id && <small> · {id}</small>}
          </li>
        ))}
      </ul>
      {addedCount > 0 && (
        <p>
          {zh
            ? `同时添加 ${addedCount} 个模型。`
            : `This will also add ${addedCount} ${addedCount === 1 ? 'model' : 'models'}.`}
        </p>
      )}
      {zh ? '保存账号后生效。' : 'Changes take effect when you save this account.'}
    </ConfirmDialog>
  )
}
