/** Keeps both telling ends of a path: src/…/utils/aws_helper.py:36 */
export function shorten(path: string, max = 38) {
  const p = path.split("/")
  if (path.length <= max || p.length < 3) return path
  let end = p.pop()!
  const first = p.shift()!
  while (p.length && `${first}/…/${p.at(-1)}/${end}`.length <= max) end = `${p.pop()}/${end}`
  if (!p.length) return `${first}/${end}`
  return `${first}/…/${end}`.length <= max ? `${first}/…/${end}` : `…/${end}`
}

/** A short name that still tells the parts apart: the last path segment, or the one segment that is unique. */
export function labels(names: string[]) {
  const seg = names.map((n) => n.split("/"))
  const count = new Map<string, number>()
  for (const s of seg) for (const x of new Set(s)) count.set(x, (count.get(x) ?? 0) + 1)
  return new Map(names.map((n, i) => {
    const s = seg[i]
    if (count.get(s.at(-1)!) === 1) return [n, s.at(-1)!]
    const one = [...s].reverse().find((x) => count.get(x) === 1)
    if (one && count.get(s.at(-1)!)! * 3 > names.length) return [n, one]
    let k = 1
    while (k < s.length && seg.some((o, j) => j !== i && o.slice(-k).join("/") === s.slice(-k).join("/"))) k++
    return [n, s.slice(-k).join("/")]
  }))
}
