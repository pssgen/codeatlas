export type Codebase = { name: string; status: string; files: number; symbols: number; indexed_at: string; kind: "git" | "upload" | "folder"; origin: string; langs: Record<string, number> }
export type Job = { id: string; label: string; state: "queued" | "running" | "done" | "failed" | "cancelled"; stage: string; first: string; pct: number | null; error: string | null; repo: string | null; graph: boolean; search: number | null; seconds: number; shown: number | null }
export type GNode = { id: number; name: string; file: string; line: number; module: string; kind: string; calls: number; callers: number; test?: boolean; entry?: string }
export type GLink = { source: number; target: number; kind: "call" | "callback" | "implementation"; lines: number[]; guess?: boolean }
export type GraphPart = { nodes: GNode[]; links: GLink[] }
export type GraphStart = GraphPart & { total: { functions: number; links: number; entries: number } }
export type GraphPath = GraphPart & { path: number[]; reversed: boolean }
export type EntryGroup = { module: string; total: number; items: { id: number; name: string; why: string; reach: number }[] }
export type Call = { id: number; name: string; short: string; file: string; line: number; test: boolean; kind: GLink["kind"]; lines: number[]; guess?: boolean }
export type FnDetail = GNode & { end: number; doc: string; code: string | null; problem?: string; callees: Call[]; from: Call[] }
export type Provider = { id: string; name: string; kind: string; base_url: string; key_url: string | null; needs_key: boolean; editable_base: boolean; local: boolean; has_key: boolean }
export type Settings = { active: { provider: string; provider_name: string; model: string; local: boolean } | null; providers: Provider[] }
export type Ref = { id: string; name: string; kind?: string; at: string; doc?: string }
export type Component = { name: string; files: number; lines: number; layer: number; used_by: number; depends_on: number; doc: string; top: Ref[]; contents?: FileEntry[] }
export type FileEntry = { path: string; lines: number; symbols: { id: string; name: string; kind: string }[] }
export type Graph = { components: Component[]; links: Link[] }
export type Link = { from: string; to: string; weight: number; back: boolean; evidence: { from: string; to: string; how: string; at: string }[] }
export type Arch = {
  repo: string; components: Component[]; links: Link[]; languages: Record<string, number>
  key_symbols: (Ref & { used_by_files: number; used_by_symbols: number })[]
  entry_points: (Ref & { why: string })[]; surface: (Ref & { reaches: number })[]; declared: { what: string; target: string }[]
  cycles: string[][]; external: { name: string; files: number }[]
}
export type Hit = { id: string; qname: string; kind: string; path: string; start: number; end: number; signature: string; doc: string }
export type Rel = { id: string; name: string; path: string; start: number; test: boolean; type: string; conf: number; lines: number[] }
export type Sym = Hit & { code: string | null; problem?: string; out: Rel[]; in: Rel[]; members: { id: string; name: string }[] }
export type Citation = { cite: string; path: string; start: number; end: number; status: "supported" | "unconfirmed" | "unchecked" | "unseen" | "invalid"; why?: string }
export type Step = { name: string; args: Record<string, unknown> }
export type Relevant = { id: string; name: string; kind: string; at: string; doc: string; calls: { id: string; name: string }[] }
export type Answer = { answer: string; citations: Citation[]; steps: Step[]; relevant: Relevant[]; model: string; check: "model" | "words"; added?: number; likely?: { id: string; name: string; path: string; start: number; end: number } | null; seconds: number; cached: boolean }
export type AskEvent = { type: "tool"; name: string; args: Record<string, unknown> } | { type: "thinking" } | { type: "relevant"; items: Relevant[] } | { type: "repair" } | { type: "checking" } | { type: "text"; text: string } | ({ type: "result" } & Answer) | { type: "error"; error: string }

export class ApiError extends Error {
  code: string
  repo?: string
  constructor(message: string, code = "error", repo?: string) {
    super(message)
    this.code = code
    this.repo = repo
  }
}

async function send(path: string, init?: RequestInit): Promise<Response> {
  let r: Response
  try {
    r = await fetch("/api" + path, init)
  } catch (e) {
    if ((e as Error).name === "AbortError") throw e
    throw new ApiError("CodeAtlas is not running. Start it with: atlas serve", "offline")
  }
  if (!r.ok) {
    const j = await r.json().catch(() => ({}))
    throw new ApiError(j.error ?? `The server returned an error (${r.status}).`, j.code, j.repo)
  }
  return r
}
const json = (method: string, body?: unknown): RequestInit => ({ method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) })

export const get = async <T,>(path: string, signal?: AbortSignal): Promise<T> => (await send(path, { signal })).json()
export const post = async <T,>(path: string, body?: unknown): Promise<T> => (await send(path, json("POST", body))).json()
export const put = async <T,>(path: string, body?: unknown): Promise<T> => (await send(path, json("PUT", body))).json()
export const del = async <T,>(path: string): Promise<T> => (await send(path, json("DELETE"))).json()
export const at = (repo: string, path: string, query: Record<string, string | number> = {}) =>
  `/codebases/${encodeURIComponent(repo)}/${path}?${new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)]))}`

/** fetch cannot report upload progress, XMLHttpRequest can. */
export function upload(file: Blob, filename: string, progress: (pct: number) => void): Promise<Job> {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest()
    x.open("POST", "/api/codebases/upload?filename=" + encodeURIComponent(filename))
    x.upload.onprogress = (e) => e.lengthComputable && progress(Math.round((100 * e.loaded) / e.total))
    x.onerror = () => reject(new ApiError("The upload was interrupted. Check that CodeAtlas is still running."))
    x.onload = () => {
      let j: Record<string, string> = {}
      try { j = JSON.parse(x.responseText) } catch { /* handled below */ }
      if (x.status < 300) resolve(j as unknown as Job)
      else reject(new ApiError(j.error ?? "The upload failed.", j.code))
    }
    x.setRequestHeader("Content-Type", "application/zip")
    x.send(file)
  })
}

export async function ask(repo: string, body: unknown, signal: AbortSignal, on: (e: AskEvent) => void) {
  const r = await send(at(repo, "ask"), { ...json("POST", body), signal })
  const reader = r.body!.getReader()
  const dec = new TextDecoder()
  let buf = ""
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return
    buf += dec.decode(value, { stream: true })
    const lines = buf.split("\n")
    buf = lines.pop()!
    for (const l of lines) on(JSON.parse(l))
  }
}
