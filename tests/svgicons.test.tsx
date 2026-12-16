import { describe, expect, it } from 'vitest'
import { render } from '@testing-library/react'
import { packageIcon } from '@/apps/packageApp'

/**
 * A package's icon is a stranger's markup drawn into this page, and Coffee Shop
 * draws it before anything is installed. The XML parser that reads it and the
 * HTML parser that draws it disagree about where an XHTML `<style>` ends.
 */
describe('a package icon', () => {
  const payload = '</style><img src="x" onerror="alert(1)">'
  it.each([
    ['a comment', `<!--${payload}-->`],
    ['CDATA', `<![CDATA[${payload}]]>`],
    ['a processing instruction', `<?p ${payload}?>`],
  ])('lets no markup through in %s', (_, hidden) => {
    const Icon = packageIcon(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><foreignObject><style xmlns="http://www.w3.org/1999/xhtml">${hidden}</style></foreignObject></svg>`,
    )
    const { container } = render(<Icon />)
    expect(container.querySelector('svg')).not.toBeNull()
    expect(container.querySelector('img')).toBeNull()
  })
})
