import { type ComponentPropsWithoutRef, useId, useLayoutEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { fallbackT } from '../locales/index.js'
import { Button } from '../ui/button.js'
import { SettingsSelect } from '../ui/settings-select.js'
import { ModelSelect } from './model-select.js'

type Choice = { value: string; label: string; disabled?: boolean; modelId?: string }
type FieldProps = ComponentPropsWithoutRef<typeof SettingsSelect> & {
  label: string
  options?: readonly Choice[]
}

/** Keep the native field for form events, validation, reset and existing account controllers. */
export function ModelFieldSelect({ label, options, id, children, ...props }: FieldProps) {
  const generated = useId()
  const [field, setField] = useState<HTMLSelectElement | null>(null)
  return (
    <>
      <SettingsSelect {...props} id={id ?? generated} ref={setField} hidden>
        {options?.map((option) => (
          <option
            key={option.value}
            value={option.value}
            disabled={option.disabled}
            data-model-id={option.modelId}
          >
            {option.label}
          </option>
        )) ?? children}
      </SettingsSelect>
      {field && <ModelTrigger field={field} label={label} />}
    </>
  )
}

export function ModelTrigger({ field, label }: { field: HTMLSelectElement; label: string }) {
  const ref = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const openingKey = useRef<string>()
  const [text, setText] = useState('')
  const [disabled, setDisabled] = useState(false)
  const [invalid, setInvalid] = useState(false)
  const [description, setDescription] = useState<string>()
  const [, refresh] = useState(0)
  useLayoutEffect(() => {
    const parent = field.closest('label')
    const previous = parent?.htmlFor
    if (parent) parent.htmlFor = `${field.id}-trigger`
    const dismiss = () => setOpen(false)
    const sync = () => refresh((n) => n + 1)
    const form = field.form
    const reset = () =>
      queueMicrotask(() => {
        dismiss()
        sync()
      })
    form?.addEventListener('reset', reset)
    field.addEventListener('change', sync)
    accountFields.set(field, { sync, close: dismiss })
    const dialog = field.closest('dialog')
    dialog?.addEventListener('close', dismiss)
    return () => {
      form?.removeEventListener('reset', reset)
      field.removeEventListener('change', sync)
      accountFields.delete(field)
      if (parent) parent.htmlFor = previous ?? ''
      dialog?.removeEventListener('close', dismiss)
    }
  }, [field])
  // A late account read can replace the options after React rendered an already open list.
  useLayoutEffect(() => {
    if (!open || typeof MutationObserver === 'undefined') return
    const observer = new MutationObserver(() => refresh((n) => n + 1))
    observer.observe(field, { subtree: true, childList: true, characterData: true, attributes: true })
    return () => observer.disconnect()
  }, [field, open])
  // React writes select.value during commit, after rendering the trigger.
  useLayoutEffect(() => {
    const selected = field.options[field.selectedIndex]
    setText(selected?.textContent || fallbackT('settings.selectPicker.fallback', { label }))
    const locked =
      field.disabled ||
      field.getAttribute('aria-readonly') === 'true' ||
      !Array.from(field.options).some(
        (o) => !o.disabled && !o.hidden && !o.closest('optgroup')?.disabled && !o.closest('optgroup')?.hidden,
      )
    setDisabled(locked)
    setInvalid(field.getAttribute('aria-invalid') === 'true' || (!!field.value && !!selected?.disabled))
    setDescription(field.getAttribute('aria-describedby') ?? undefined)
    if (locked) setOpen(false)
  })
  function close(restore: boolean) {
    setOpen(false)
    if (restore) ref.current?.focus({ preventScroll: true })
  }
  const id = `${field.id}-trigger`
  return (
    <>
      <Button
        ref={ref}
        id={id}
        className="select-picker-trigger model-field-trigger"
        appearance="ghost"
        htmlType="button"
        role="combobox"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? `${id}-popup` : undefined}
        aria-label={fallbackT('settings.selectPicker.ariaJoin', { label, value: text })}
        aria-describedby={description}
        aria-invalid={invalid}
        disabled={disabled}
        title={text}
        onClick={() => {
          openingKey.current = undefined
          setOpen(!open)
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.ctrlKey || event.metaKey || event.altKey) return
          const navigation = ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)
          if (!navigation && (event.key.length !== 1 || event.key === ' ')) return
          event.preventDefault()
          openingKey.current = event.key
          setOpen(true)
        }}
      >
        <span className="select-picker-value">{text}</span>
        <span className="select-picker-chevron" aria-hidden="true" />
      </Button>
      {open && ref.current && (
        <ModelSelect
          anchor={ref.current}
          openingKey={openingKey.current}
          label={label}
          close={close}
          options={Array.from(field.options).flatMap((option) => {
            const group = option.closest('optgroup')
            if (option.hidden || group?.hidden) return []
            return [
              {
                id: option.dataset.modelId ?? option.value,
                value: option.value,
                route: group?.label ?? '',
                label: group?.label ?? '',
                name: option.textContent ?? option.value,
                disabled: option.disabled || !!group?.disabled,
              },
            ]
          })}
          isSelected={(option) => option.value === field.value}
          onSelect={(option) => {
            close(true)
            if (field.disabled || field.value === option.value) return
            field.value = option.value
            const EventClass = field.ownerDocument.defaultView?.Event ?? Event
            field.dispatchEvent(new EventClass('change', { bubbles: true }))
          }}
        />
      )}
    </>
  )
}

// The legacy account controller sets value and disabled after the React options commit.
// Keep the trigger in its original React tree, including when onboarding moves the form.
type FieldBinding = { sync(): void; close(): void }
const accountFields = new WeakMap<HTMLSelectElement, FieldBinding>()
export function bindAccountModel(field: HTMLSelectElement): FieldBinding {
  return {
    sync: () => flushSync(() => accountFields.get(field)?.sync()),
    close: () => accountFields.get(field)?.close(),
  }
}
