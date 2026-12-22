/** Whether a file name ends in one of `types`, which are like `.svg`. */
export function hasType(name: string, types: readonly string[]): boolean {
  const lower = name.toLowerCase()
  // Longer than the type itself: a file called ".svg" has no type.
  return types.some((type) => lower.length > type.length && lower.endsWith(type))
}

/** ".bicon", ".bicon or .svg", ".a, .b or .c" */
export function typeList(types: readonly string[], word: 'and' | 'or' = 'or'): string {
  return types.length < 2 ? types.join('') : `${types.slice(0, -1).join(', ')} ${word} ${types.at(-1)}`
}
