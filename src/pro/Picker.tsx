import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import { Button, TextControl } from '@/widgets/controls'

/**
 * How something is added to something in the Organization window: by typing part
 * of its name. Never a tick for each there is, as a company has hundreds.
 *
 * `Adder` is the field alone, for a list of what is there already beside it;
 * `Picker` has what is chosen above it, for a choice that is saved later.
 */

export interface Option<Id extends string | number> {
  id: Id
  name: string
  /** Beside the name, and searched as well. */
  detail?: string
  /** What adding it brings with it, such as a role. Stays beside it once chosen. */
  gives?: string
}

interface AdderProps<Id extends string | number> {
  label: string
  /** Only what can still be added. */
  options: Option<Id>[]
  /** What there is one of: "group". */
  what: string
  /** Says the label above the field as well. */
  titled?: boolean
  disabled?: boolean
  /** Something not listed, from what was typed. */
  other?: (typed: string) => Option<Id> | null
  onAdd: (id: Id) => void
  /** Backspace in an empty field. */
  onBack?: () => void
}

/** Offered at a time. The rest are found by typing. */
const MOST = 50

/** The list opens in the flow and not over it, as what it is in scrolls and would clip it. */
export function Adder<Id extends string | number>({ label, options, what, titled, disabled, other, onAdd, onBack }: AdderProps<Id>) {
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState(false)
  /** What Enter takes. None until something is typed or an arrow pressed, so that Enter still submits. */
  const [at, setAt] = useState(-1)
  const id = useId()
  const list = useRef<HTMLDivElement>(null)

  const wanted = query.trim().toLowerCase()
  const matching = options.filter((o) => [o.name, o.detail, o.gives].some((t) => t?.toLowerCase().includes(wanted)))
  // Whose name begins with it comes first: a word in the details is a weaker reason.
  const begins = (o: Option<Id>) => o.name.toLowerCase().startsWith(wanted)
  const found = (wanted ? [...matching.filter(begins), ...matching.filter((o) => !begins(o))] : matching).slice(0, MOST)
  const extra = wanted ? other?.(query.trim()) : null
  if (extra) found.push(extra)

  useEffect(() => {
    // Not in jsdom, which has no layout to scroll.
    if (open) list.current?.scrollIntoView?.({ block: 'nearest' })
  }, [open])
  useEffect(() => {
    list.current?.children[at]?.scrollIntoView?.({ block: 'nearest' })
  }, [at])

  const search = (text: string) => {
    setQuery(text)
    setOpen(true)
    setAt(text.trim() ? 0 : -1)
  }
  const close = () => {
    setOpen(false)
    setAt(-1)
  }
  const add = (o: Option<Id>) => {
    onAdd(o.id)
    setQuery('')
    close()
  }
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      setOpen(true)
      if (found.length) setAt(e.key === 'ArrowDown' ? (at + 1) % found.length : (at <= 0 ? found.length : at) - 1)
    } else if (e.key === 'Enter' && open && (wanted || at >= 0)) {
      // Never the dialog's Enter while a name is half typed.
      e.preventDefault()
      if (found[at]) add(found[at])
    } else if (e.key === 'Escape' && open) {
      e.stopPropagation()
      close()
    } else if (e.key === 'Backspace' && !query) onBack?.()
  }

  return (
    <div className="b-field">
      {titled ? <span aria-hidden>{label}</span> : null}
      <TextControl
        role="combobox"
        aria-label={label}
        aria-expanded={open}
        aria-controls={`${id}-list`}
        aria-autocomplete="list"
        aria-activedescendant={open && found[at] ? `${id}-${found[at].id}` : undefined}
        autoComplete="off"
        spellCheck={false}
        placeholder={`Search for ${/^[aeio]/.test(what) ? 'an' : 'a'} ${what} to add`}
        disabled={disabled}
        value={query}
        onChange={(e) => search(e.target.value)}
        onFocus={() => setOpen(true)}
        onClick={() => setOpen(true)}
        onBlur={(e) => {
          // Closing moves the buttons below, and one being pressed would slip out from under the pointer.
          if (!(e.relatedTarget instanceof HTMLButtonElement)) close()
        }}
        onKeyDown={onKeyDown}
      />
      {open ? (
        // The press must not take the focus, or the blur closes the list before the click.
        <div ref={list} id={`${id}-list`} className="org-picks b-scroll" role="listbox" aria-label={label} onPointerDown={(e) => e.preventDefault()} onMouseDown={(e) => e.preventDefault()}>
          {found.map((o, i) => (
            <div key={o.id} id={`${id}-${o.id}`} role="option" className="org-pick" aria-selected={i === at} onClick={() => add(o)}>
              <span>{o.name}</span>
              <small>{[o.gives && `Gives the role ${o.gives}`, o.detail].filter(Boolean).join(' · ')}</small>
            </div>
          ))}
          {matching.length > MOST ? (
            <p className="org-empty">{`${(matching.length - MOST).toLocaleString()} more. Type to narrow it down.`}</p>
          ) : null}
          {found.length ? null : <p className="org-empty">{wanted ? `No ${what} matches.` : `There is no other ${what} to add.`}</p>}
        </div>
      ) : null}
    </div>
  )
}

interface PickerProps<Id extends string | number> extends Omit<AdderProps<Id>, 'onAdd' | 'onBack'> {
  /** In the order they were added. One that is not among `options` is shown by its id. */
  chosen: Id[]
  onChange: (ids: Id[]) => void
  /** Offers to add or remove all of them. */
  all?: boolean
}

export function Picker<Id extends string | number>({ chosen, onChange, options, all, ...adder }: PickerProps<Id>) {
  const left = options.filter((o) => !chosen.includes(o.id))
  return (
    <div className="org-picker">
      {chosen.length ? (
        <ul className="org-chosen" aria-label={`Chosen: ${adder.label}`}>
          {chosen.map((id) => {
            const { name, gives } = options.find((o) => o.id === id) ?? { name: String(id), gives: undefined }
            return (
              <li key={id}>
                <span>{name}</span>
                {gives ? <em>{gives}</em> : null}
                <button type="button" disabled={adder.disabled} aria-label={`Remove ${name}`} onClick={() => onChange(chosen.filter((x) => x !== id))}>
                  ×
                </button>
              </li>
            )
          })}
        </ul>
      ) : null}
      <Adder
        {...adder}
        options={left}
        other={(typed) => (chosen.some((id) => id === typed) ? null : (adder.other?.(typed) ?? null))}
        onAdd={(id) => onChange([...chosen, id])}
        onBack={() => onChange(chosen.slice(0, -1))}
      />
      {all ? (
        <div className="org-actions">
          <Button disabled={adder.disabled || !left.length} onClick={() => onChange([...chosen, ...left.map((o) => o.id)])}>Add All</Button>
          <Button disabled={adder.disabled || !chosen.length} onClick={() => onChange([])}>Remove All</Button>
        </div>
      ) : null}
    </div>
  )
}
