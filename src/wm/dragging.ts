/**
 * Marks the page as being in the middle of a drag.
 *
 * A package runs in a frame, and a frame takes every pointer event over it: a
 * window dragged across one would stop dead at its edge. While this is on,
 * frames ignore the pointer (`sandboxhost.css`). Pointer capture looks like
 * the way to do it and is not enough -- Chrome can route the moves to a frame
 * that lives in another process all the same.
 */
export function setDragging(on: boolean) {
  document.body.classList.toggle('b-dragging', on)
}
