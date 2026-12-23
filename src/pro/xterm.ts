/**
 * The terminal emulator, in a chunk of its own: BeanContainer imports this when
 * its window first opens, so a desktop that never opens it never loads it.
 */
import '@xterm/xterm/css/xterm.css'

export { Terminal } from '@xterm/xterm'
export { FitAddon } from '@xterm/addon-fit'
export { AttachAddon } from '@xterm/addon-attach'
