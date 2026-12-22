export function flagValue(argv: string[], index: number): string {
  const value = argv[index]
  if (value === undefined || value === '' || value.startsWith('--')) {
    throw new Error(`${argv[index - 1]} needs a value`)
  }
  return value
}
