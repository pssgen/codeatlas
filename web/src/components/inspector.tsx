import { createContext, useContext, useState, type ReactNode } from "react"
import { ArrowLeft, Waypoints } from "lucide-react"
import { Link } from "react-router-dom"

import { Code, Problem } from "@/components/common"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { Skeleton } from "@/components/ui/skeleton"
import { type FileEntry, type Graph, type Rel, type Sym, at, get } from "@/lib/api"
import { shorten } from "@/lib/path"
import { useLoad } from "@/lib/state"

type View = { kind: "symbol"; id: string } | { kind: "lines"; path: string; start: number; end: number } | { kind: "component"; name: string; arch: Graph; enter?: (name: string) => void }
const Ctx = createContext<(v: View) => void>(null!)
/** Opens a symbol, a code reference or a component in the side panel. */
export const useInspect = () => useContext(Ctx)

export function Inspector({ repo, children }: { repo: string; children: ReactNode }) {
  const [stack, setStack] = useState<View[]>([])
  const [open, setOpen] = useState(false)
  const show = (v: View) => {
    setStack((s) => (open ? [...s, v] : [v]))
    setOpen(true)
  }
  const top = stack.at(-1)
  return (
    <Ctx.Provider value={show}>
      {children}
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent className="w-full gap-0 overflow-y-auto data-[side=right]:w-full data-[side=right]:sm:max-w-2xl">
          {stack.length > 1 && (
            <Button variant="ghost" size="sm" className="mt-3 ml-3 self-start" onClick={() => setStack((s) => s.slice(0, -1))}>
              <ArrowLeft /> Back
            </Button>
          )}
          {top?.kind === "symbol" && <SymbolView key={top.id} repo={repo} id={top.id} />}
          {top?.kind === "lines" && <LinesView key={top.path + top.start} repo={repo} {...top} />}
          {top?.kind === "component" && <ComponentView key={top.name} repo={repo} name={top.name} arch={top.arch} enter={top.enter && ((n) => { setOpen(false); top.enter!(n) })} />}
        </SheetContent>
      </Sheet>
    </Ctx.Provider>
  )
}

const Head = ({ title, children }: { title: string; children: ReactNode }) => (
  <SheetHeader className="pr-12">
    <SheetTitle className="break-all">{title}</SheetTitle>
    <SheetDescription className="break-all">{children}</SheetDescription>
  </SheetHeader>
)
const Loading = () => <div className="space-y-3 p-4"><Skeleton className="h-4 w-1/2" /><Skeleton className="h-64" /></div>
const Section = ({ title, children }: { title: string; children: ReactNode }) => (
  <section className="space-y-1">
    <h3 className="text-sm font-medium">{title}</h3>
    {children}
  </section>
)

export function SymbolLink({ id, name }: { id: string; name: string }) {
  const inspect = useInspect()
  return <Button variant="link" className="h-auto shrink justify-start p-0 text-left whitespace-normal [overflow-wrap:anywhere]" onClick={() => inspect({ kind: "symbol", id })}>{name}</Button>
}

export function Location({ at: loc }: { at: string }) {
  const inspect = useInspect()
  const i = loc.lastIndexOf(":")
  const line = Number(loc.slice(i + 1))
  return <button type="button" title={loc} aria-label={loc} className="inline-block max-w-full truncate text-left align-bottom font-mono text-xs text-muted-foreground hover:text-foreground hover:underline" onClick={() => inspect({ kind: "lines", path: loc.slice(0, i), start: line, end: line })}>{shorten(loc)}</button>
}

function Relations({ rows }: { rows: Rel[] }) {
  if (!rows.length) return <p className="text-sm text-muted-foreground">None found.</p>
  return (
    <ul className="space-y-1.5 text-sm">
      {rows.map((r, i) => (
        <li key={i} className="flex flex-wrap items-baseline gap-x-2">
          <SymbolLink id={r.id} name={r.name} />
          <Location at={`${r.path}:${r.start}`} />
          {r.test && <Badge variant="secondary">test</Badge>}
          {r.conf < 0.9 && <Badge variant="outline">possible match</Badge>}
        </li>
      ))}
    </ul>
  )
}

function SymbolView({ repo, id }: { repo: string; id: string }) {
  const { data: s, error, retry } = useLoad((signal) => get<Sym>(at(repo, "symbol", { id }), signal), [repo, id])
  if (error) return <><Head title="Symbol">{id}</Head><div className="p-4"><Problem title="Could not open this symbol" retry={retry}>{error.message}</Problem></div></>
  if (!s) return <><Head title="Loading">{id.split("#").pop()}</Head><Loading /></>
  return (
    <>
      <Head title={s.qname}>{s.kind} in {s.path}, lines {s.start} to {s.end}</Head>
      <div className="space-y-6 p-4 pt-0">
        {["function", "method", "class", "struct"].includes(s.kind) && <Button asChild variant="outline" size="sm"><Link to={`/c/${encodeURIComponent(repo)}/graph?at=${encodeURIComponent(`${s.path}:${s.start}`)}`}><Waypoints /> Show in graph</Link></Button>}
        {s.doc && <p className="text-sm">{s.doc.split(/\n\s*\n/)[0]}</p>}
        {s.code !== null ? <Code code={s.code} path={s.path} start={s.start} /> : <Problem title="Source unavailable">{s.problem}</Problem>}
        {s.members.length > 0 && <Section title="Members"><p className="flex flex-wrap gap-x-3 gap-y-1 text-sm">{s.members.map((m) => <SymbolLink key={m.id} id={m.id} name={m.name} />)}</p></Section>}
        <Section title="Uses"><Relations rows={s.out} /></Section>
        <Section title="Used by"><Relations rows={s.in} /></Section>
      </div>
    </>
  )
}

function LinesView({ repo, path, start, end }: { repo: string; path: string; start: number; end: number }) {
  const { data, error, retry } = useLoad((signal) => get<{ start: number; code: string }>(at(repo, "lines", { path, start, end }), signal), [repo, path, start, end])
  return (
    <>
      <Head title={path}>{start === end ? `Line ${start}` : `Lines ${start} to ${end}`}</Head>
      <div className="p-4 pt-0">
        {error ? <Problem title="Could not open this file" retry={retry}>{error.message}</Problem> : data ? <Code code={data.code} path={path} start={data.start} mark={[start, end]} /> : <Skeleton className="h-64" />}
      </div>
    </>
  )
}

function ComponentView({ repo, name, arch, enter }: { repo: string; name: string; arch: Graph; enter?: (name: string) => void }) {
  const inspect = useInspect()
  const c = arch.components.find((c) => c.name === name)!
  const { data: files, error, retry } = useLoad((signal) => (c.contents ? Promise.resolve(c.contents) : get<FileEntry[]>(at(repo, "component", { name }), signal)), [repo, name])
  const deps = (rows: Graph["links"], side: "from" | "to") =>
    rows.length ? (
      <ul className="space-y-2 text-sm">
        {rows.map((e) => (
          <li key={e[side]}>
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="link" className="h-auto p-0 whitespace-normal [overflow-wrap:anywhere]" onClick={() => inspect({ kind: "component", name: e[side], arch, enter })}>{e[side]}</Button>
              {e.back && <Badge variant="outline">against the layering</Badge>}
            </div>
            <div className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{e.evidence[0].from} {e.evidence[0].how} {e.evidence[0].to} at <Location at={e.evidence[0].at} /></div>
          </li>
        ))}
      </ul>
    ) : <p className="text-sm text-muted-foreground">Nothing in this codebase.</p>
  return (
    <>
      <Head title={name}>{c.files} {c.files === 1 ? "file" : "files"}, {c.lines.toLocaleString()} lines</Head>
      <div className="space-y-6 p-4 pt-0">
        {c.doc && <p className="text-sm">{c.doc}</p>}
        {enter && c.files > 1 && <Button onClick={() => enter(name)}><Waypoints /> Open its map</Button>}
        <Section title="Depends on">{deps(arch.links.filter((e) => e.from === name), "to")}</Section>
        <Section title="Used by">{deps(arch.links.filter((e) => e.to === name), "from")}</Section>
        <Section title="Files">
          {error ? <Problem title="Could not load files" retry={retry}>{error.message}</Problem> : !files ? <Skeleton className="h-24" /> : files.slice(0, 60).map((f) => (
            <div key={f.path} className="py-1 text-sm">
              <div className="font-mono text-xs break-all text-muted-foreground">{f.path}</div>
              <div className="flex flex-wrap gap-x-3">{f.symbols.filter((s) => s.id).map((s) => <SymbolLink key={s.id} id={s.id} name={s.name} />)}</div>
            </div>
          ))}
        </Section>
      </div>
    </>
  )
}
