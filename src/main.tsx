/*
 * The desktop edition's entry. The CSS order is load-bearing: tokens first,
 * and shell/wm override widgets. `pro/main.tsx` repeats it; keep them alike.
 */
import './styles/tokens.css'
import './styles/reset.css'
import './styles/widgets.css'
import './styles/wm.css'
import './styles/shell.css'

import './boot'
