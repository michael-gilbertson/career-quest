export function at<T>(values: ArrayLike<T>, index: number): T {
  const value = values[index]
  if (value === undefined) throw new Error(`No element at index ${index} of ${values.length}`)
  return value
}
