import { MessageSquareText, Route, Waypoints, X } from "lucide-react"

import { CallCode } from "@/components/call-code"
import { Code, Problem } from "@/components/common"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { type Also, type Call, type FnDetail, at, get } from "@/lib/api"
import { shorten } from "@/lib/path"
import { useLoad } from "@/lib/state"

export type FnPanel = { kind: "function"; id: number; line?: number; note?: string; also?: Also[] }

export const Panel = ({ label, title, sub, close, children }: { label: string; title: React.ReactNode; sub?: React.ReactNode; close: () => void; children: React.ReactNode }) => (
  <>
    <header className="flex items-start gap-2 p-4 pb-2">
      <div className="min-w-0 flex-1">
        <h2 className="font-semibold [overflow-wrap:anywhere]">{title}</h2>
        {sub}
      </div>
      <Button size="icon-sm" variant="ghost" aria-label={`Close ${label}`} title="Close (Esc)" onClick={close}><X /></Button>
    </header>
    <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-4 pt-1">{children}</div>
  </>
)

export function FunctionPanel({ repo, panel, close, go, ask, show, startPath, line, back }: { repo: string; panel: FnPanel; close: () => void; go: (id: number) => void; ask: (q: string) => void; show: (way: "out" | "in") => void; startPath: () => void; line: (l: number) => void; back?: () => void }) {
  const { data: d, error, retry } = useLoad((s) => get<FnDetail>(at(repo, `graph/node/${panel.id}`), s), [repo, panel.id])
  return (
    <Panel label="function" title={d?.name ?? <Skeleton className="h-5 w-40" />} sub={d && <p className="truncate font-mono text-xs text-muted-foreground" title={`${d.file}:${d.line}`}>{shorten(d.file, 52)}:{d.line}</p>} close={close}>
      {back && <Button size="sm" variant="outline" onClick={back}><MessageSquareText /> Back to the answer</Button>}
      {error ? <Problem title="Could not open this function" retry={retry}>{error.message}</Problem> : !d ? <Skeleton className="h-64" /> : (
        <>
          {(d.doc || d.entry) && <p className="text-sm">{d.entry && <Badge variant="secondary" className="mr-2">{d.entry}</Badge>}{d.doc}</p>}
          {!!panel.also?.length && <Others also={panel.also} ask={ask} />}
          <div className="flex flex-wrap gap-2">
            {d.callers > 0 && <Button size="sm" variant="outline" onClick={() => show("in")}>Called by {d.callers}</Button>}
            {d.calls > 0 && <Button size="sm" variant="outline" onClick={() => show("out")}>Calls {d.calls}</Button>}
            {d.calls > 0 && <Button size="sm" variant="outline" onClick={() => ask(`trace ${d.file}:${d.line}`)}><Waypoints /> Everything it starts</Button>}
            {d.calls + d.callers > 0 && <Button size="sm" variant="outline" onClick={startPath}><Route /> Path to</Button>}
          </div>
          {panel.note && <p className="text-sm [overflow-wrap:anywhere]">{panel.note}{panel.line ? `, line ${panel.line}` : ""}.</p>}
          {d.code !== null ? <CallCode code={d.code} path={d.file} start={d.line} calls={d.callees} mark={panel.line} onCall={go} /> : <Problem title="Source unavailable">{d.problem}</Problem>}
          <Calls title="Calls" rows={d.callees} go={go} at={line} />
          <Calls title="Called by" rows={d.from} go={go} />
        </>
      )}
    </Panel>
  )
}

export const Others = ({ also, ask }: { also: Also[]; ask: (q: string) => void }) => (
  <div className="space-y-1 text-xs text-muted-foreground">
    <p>Also with this name:</p>
    <ul className="space-y-1">{also.map((a) => <li key={a.q}><button type="button" className="text-left text-foreground underline-offset-4 [overflow-wrap:anywhere] hover:underline" onClick={() => ask(a.q)}>{a.name}</button> {shorten(a.file)}</li>)}</ul>
  </div>
)

/** Code that belongs to no function, such as a README or a constant. */
export function LinesPanel({ repo, path, start, end, close, back }: { repo: string; path: string; start: number; end: number; close: () => void; back?: () => void }) {
  const { data, error, retry } = useLoad((s) => get<{ start: number; code: string }>(at(repo, "lines", { path, start, end }), s), [repo, path, start, end])
  return (
    <Panel label="code" title={path} sub={<p className="text-xs text-muted-foreground">{start === end ? `Line ${start}` : `Lines ${start} to ${end}`}</p>} close={close}>
      {back && <Button size="sm" variant="outline" onClick={back}><MessageSquareText /> Back to the answer</Button>}
      {error ? <Problem title="Could not open this file" retry={retry}>{error.message}</Problem> : data ? <Code code={data.code} path={path} start={data.start} mark={[start, end]} /> : <Skeleton className="h-64" />}
    </Panel>
  )
}

function Calls({ title, rows, go, at: show }: { title: string; rows: Call[]; go: (id: number) => void; at?: (line: number) => void }) {
  return (
    <section className="space-y-1.5">
      <h3 className="text-sm font-medium">{title} <span className="text-muted-foreground">{rows.length}</span></h3>
      {!rows.length && <p className="text-sm text-muted-foreground">{title === "Calls" ? "Nothing in this codebase." : "Nothing found in this codebase."}</p>}
      <ul className="space-y-1.5">
        {rows.map((r) => (
          <li key={r.id} className="text-sm">
            <span className="flex flex-wrap items-baseline gap-x-2">
              <button type="button" className="text-left underline-offset-4 [overflow-wrap:anywhere] hover:underline" onClick={() => go(r.id)}>{r.name}</button>
              {r.kind === "callback" && <span className="text-xs text-muted-foreground">handed over</span>}
              {r.kind === "implementation" && <span className="text-xs text-muted-foreground">implementation</span>}
              {r.guess && <Badge variant="outline">possible match</Badge>}
              {r.test && <Badge variant="secondary">test</Badge>}
            </span>
            <span className="text-xs text-muted-foreground">{show && r.kind !== "implementation" ? r.lines.slice(0, 6).map((l, i) => <button key={l} type="button" className="hover:text-foreground hover:underline" onClick={() => show(l)}>{i ? `, ${l}` : `line ${l}`}</button>) : <span title={r.file}>{shorten(r.file)}:{r.lines[0] ?? r.line}</span>}</span>
          </li>
        ))}
      </ul>
    </section>
  )
}
