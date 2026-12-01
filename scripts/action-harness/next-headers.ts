/** Outside Next there is no request: no cookies, no headers. */
export async function cookies() {
  return { get: () => undefined, set: () => {}, delete: () => {} }
}
export async function headers() {
  return new Headers()
}
