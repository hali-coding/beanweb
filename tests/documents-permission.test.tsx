import { describe, expect, it } from 'vitest'
import { act, fireEvent, render, waitFor } from '@testing-library/react'
import '@/apps'
import { permissionLines } from '@/lib/packages/install'
import { errorsIn, parseManifest, validateManifest } from '@/lib/packages/manifest'
import { SavePanel } from '@/shell/SavePanel'
import { Alerts } from '@/shell/Alerts'
import { useDesktop } from '@/store/desktop'
import { useFs } from '@/store/fs'

/** What a package may ask for, and the panel that holds it to that. */

const manifest = (over: object) =>
  parseManifest(
    JSON.stringify({
      format: 2, id: 'com.example.a', name: 'A', version: '1.0.0', kind: 'sandboxed', entry: 'main.js',
      window: { defaultW: 400, defaultH: 300 }, permissions: ['documents'], ...over,
    }),
  )
const errors = (over: object) => errorsIn(validateManifest(manifest(over))).map((p) => p.message)

describe('the documents permission', () => {
  it('names its types to the user', () => {
    const m = manifest({ documents: ['.BICON', '.svg'] })
    expect(errors({ documents: ['.BICON', '.svg'] })).toEqual([])
    expect(permissionLines(m)).toEqual(['• Open and save .bicon and .svg files that you choose'])
  })

  it('has no wildcard, and no way to leave the types out', () => {
    expect(errors({})).toHaveLength(1)
    for (const type of ['*', '.*', '', '.', 'svg', '.s vg', './x', '..svg', '.a.b', '.svg\n']) {
      expect(errors({ documents: [type] }), JSON.stringify(type)).toHaveLength(1)
    }
    expect(errors({ documents: 'abcdefghi'.split('').map((c) => `.${c}`) })).toHaveLength(1)
  })
})

describe('a file panel held to some types', () => {
  const $ = <T extends Element = HTMLElement>(s: string) => document.querySelector<T>(s)
  const button = (label: string) =>
    [...document.querySelectorAll<HTMLButtonElement>('.b-button')].filter((b) => b.textContent === label).at(-1)!
  const rows = () => [...document.querySelectorAll('.savepanel-row-name')].map((n) => n.textContent)
  const DIR = '/boot/home/documents'

  const open = (mode: 'open' | 'save', refuse?: (p: string) => string | null) => {
    useFs.getState().write(`${DIR}/a.svg`, '1')
    useFs.getState().write(`${DIR}/b.txt`, '2')
    render(<><SavePanel /><Alerts /></>)
    let answer: Promise<string | null>
    act(() => {
      const limits = { types: ['.svg'], refuse }
      const { showOpenPanel, showSavePanel } = useDesktop.getState()
      answer = mode === 'open' ? showOpenPanel('t', DIR, limits) : showSavePanel('t', DIR, '', limits)
    })
    return answer!
  }
  const type = (name: string) => fireEvent.change($('#savepanel-name-field')!, { target: { value: name } })

  it('lists only those, and refuses another typed by hand', async () => {
    const answer = open('open')
    expect(rows()).toContain('a.svg')
    expect(rows()).not.toContain('b.txt')
    type('b.txt')
    fireEvent.click(button('Open'))
    await waitFor(() => expect($('.b-alert-text')!.textContent).toBe('"b.txt" is not a .svg file.'))
    fireEvent.click(button('OK'))
    type('a.svg')
    fireEvent.click(button('Open'))
    expect(await answer).toBe(`${DIR}/a.svg`)
  })

  it('gives a new file the type it has to have, and still asks before replacing', async () => {
    const answer = open('save')
    type('a')
    fireEvent.click(button('Save'))
    await waitFor(() => expect($('.b-alert-text')!.textContent).toContain('"a.svg" already exists'))
    fireEvent.click(button('Replace'))
    expect(await answer).toBe(`${DIR}/a.svg`)
  })

  it('says why a file is refused, and stays open', async () => {
    void open('open', () => 'Not yours.')
    type('a.svg')
    fireEvent.click(button('Open'))
    await waitFor(() => expect($('.b-alert-text')!.textContent).toBe('Not yours.'))
    expect($('.savepanel')).toBeTruthy()
  })
})
