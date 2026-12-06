import { describe, expect, it } from 'vitest'
import { act, render, waitFor } from '@testing-library/react'
import '@/apps' // side-effect: registers every app
import { Desktop } from '@/shell/Desktop'
import { launchApp } from '@/apps/registry'
import { useSettings } from '@/store/settings'

const $ = <T extends Element = HTMLElement>(s: string) => document.querySelector<T>(s)

describe('About BeanWeb', () => {
  it('says when the bundle was built', async () => {
    render(<Desktop />)
    act(() => launchApp('about'))
    await waitFor(() => expect($('.about')).toBeTruthy())

    const stamp = $('.about-specs time')!
    // The machine-readable stamp is the ISO string `define` baked in.
    expect(stamp.getAttribute('dateTime')).toBe(__BUILD_TIME__)
    expect(Number.isNaN(Date.parse(__BUILD_TIME__))).toBe(false)
    expect(stamp.textContent).not.toBe('')
  })

  it('follows the clock setting', async () => {
    act(() => useSettings.getState().setClock('24h'))
    render(<Desktop />)
    act(() => launchApp('about'))
    await waitFor(() => expect($('.about')).toBeTruthy())
    expect($('.about-specs time')!.textContent).not.toMatch(/AM|PM/i)
  })
})
