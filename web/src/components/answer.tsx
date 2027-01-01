import { useMemo } from "react"
import { ChevronDown, RefreshCw, Square, TriangleAlert } from "lucide-react"
import Markdown from "react-markdown"
import { Link } from "react-router-dom"
import remarkGfm from "remark-gfm"

import { Problem } from "@/components/common"
import { Others, Panel } from "@/components/fn-panel"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import type { Answer, Citation, Direct, Missing, QRef, Relevant, Step } from "@/lib/api"
import { shorten } from "@/lib/path"
import { cn } from "@/lib/utils"

/** One question and what came of it: read from the graph, or written by a model. */
export type Entry = { q: string; direct?: Direct | Missing; status?: "working" | "done" | "failed" | "stopped"; note?: string; text?: string; relevant?: Relevant[]; answer?: Answer; error?: string; code?: string; seconds?: number }

const VERB: Record<string, string> = { architecture: "Reading the architecture", search_code: "Searching for", read_symbol: "Reading", read_lines: "Reading", file_outline: "Outlining", trace: "Tracing calls of", find_path: "Connecting", impact: "Finding what depends on", grep: "Searching text" }
export function describe(s: Step) {
  const a = s.args
  const what = String(a.name ?? a.path ?? a.query ?? a.text ?? (a.source ? `${a.source} and ${a.target}` : ""))
  return `${VERB[s.name] ?? s.name} ${what.split("#").pop() || what}${a.start ? `, lines ${a.start} to ${a.end}` : ""}`.trim()
}

type Props = { e: Entry; close: () => void; ask: (q: string, model?: boolean) => void; go: (id: number, line?: number) => void; lines: (path: string, start: number, end: number) => void; stop: () => void }

export function AnswerPanel(p: Props) {
  const { e, close } = p
  return e.direct ? <DirectView {...p} d={e.direct} /> : <Panel label="answer" title={e.q} close={close}><Written {...p} /></Panel>
}

function DirectView({ d, close, ask, go }: Props & { d: Direct | Missing }) {
  const next = d.next ?? []
  if (d.type === "none")
    return (
      <Panel label="answer" title={d.title} close={close}>
        <p className="text-sm">{d.text}</p>
        <div className="flex flex-wrap gap-2">
          {d.near.map((n) => <Button key={n} size="sm" variant="outline" className="h-auto min-h-7 whitespace-normal [overflow-wrap:anywhere]" onClick={() => ask(n)}>{n}</Button>)}
          {next.map((n) => <Button key={n.label} size="sm" variant="outline" onClick={() => ask(n.ask ?? n.q!, !!n.ask)}>{n.label}</Button>)}
        </div>
      </Panel>
    )
  const code = d.refs.filter((r) => !r.test), tests = d.refs.filter((r) => r.test)
  return (
    <Panel label="answer" title={d.title} close={close}>
      <div className="flex items-start gap-4">
        {d.figure !== null && d.figure !== undefined && <span data-figure className="text-4xl leading-none font-semibold tabular-nums">{d.figure.toLocaleString()}</span>}
        <div className="min-w-0 flex-1"><Prose text={d.text} /></div>
      </div>
      {!!d.also?.length && <Others also={d.also} ask={ask} />}
      {!!next.length && <div className="flex flex-wrap gap-2">{next.map((n) => <Button key={n.label} size="sm" variant="outline" onClick={() => ask(n.q!)}>{n.label}</Button>)}</div>}
      {!!code.length && <Refs rows={code} go={go} />}
      {d.more > 0 && !tests.length && <p className="text-xs text-muted-foreground">{d.more} more not listed.</p>}
      {!!tests.length && (
        <details open={!code.length}>
          <summary className="flex cursor-pointer items-center gap-1 text-sm font-medium"><ChevronDown className="size-4" /> In tests <span className="text-muted-foreground">{tests.length + d.more}</span></summary>
          <div className="mt-2"><Refs rows={tests} go={go} />{d.more > 0 && <p className="mt-2 text-xs text-muted-foreground">{d.more} more not listed.</p>}</div>
        </details>
      )}
      <p className="text-xs text-muted-foreground">Read directly from the code, without an AI model. Calls that are only decided while the program runs cannot be seen.</p>
    </Panel>
  )
}

/** Places in the code. Clicking one flies to the function and opens its source there. */
function Refs({ rows, go }: { rows: QRef[]; go: Props["go"] }) {
  return (
    <ul className="space-y-1" data-refs>
      {rows.map((r, i) => (
        <li key={r.id + ":" + i}>
          <button type="button" data-ref={r.id} className="-mx-2 block w-[calc(100%+1rem)] rounded-md px-2 py-1.5 text-left hover:bg-accent" onClick={() => go(r.id, r.from ? undefined : r.line)}>
            <span className="flex flex-wrap items-baseline gap-x-2 text-sm"><span className="[overflow-wrap:anywhere]">{r.name}</span>{r.kind === "callback" && <span className="text-xs text-muted-foreground">handed over</span>}{r.kind === "implementation" && <span className="text-xs text-muted-foreground">through an interface</span>}{r.guess && <Badge variant="outline">possible</Badge>}{r.note && <span className="text-xs text-muted-foreground">{r.note}</span>}</span>
            <span className="block truncate text-xs text-muted-foreground" title={r.from?.file ?? r.file}>{shorten(r.from?.file ?? r.file, 46)}:{r.from?.line ?? r.line}</span>
            {r.code.slice(0, 2).map(([n, t]) => t && <code key={n} className="block truncate font-mono text-xs text-muted-foreground">{n}&ensp;<span className="text-foreground">{t}</span></code>)}
          </button>
        </li>
      ))}
    </ul>
  )
}

function Written({ e, ask, go, lines, stop }: Props) {
  const a = e.answer, bad = a?.citations.filter((c) => c.status !== "supported") ?? []
  const open = (c: Citation) => (c.node !== null && c.node !== undefined ? go(c.node, c.start) : lines(c.path, c.start, c.end))
  const again = () => ask(e.q, true)
  return (
    <>
      {e.status === "working" && <div role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><Spinner /> <span className="min-w-0 flex-1 truncate">{e.note}</span><Button size="sm" variant="outline" onClick={stop}><Square /> Stop</Button></div>}
      {(a || e.text) && <Prose text={a?.answer ?? e.text!} cites={a?.citations} open={open} />}
      {a?.likely && <button type="button" className="block w-full rounded-lg border p-3 text-left text-sm hover:bg-accent" onClick={() => lines(a.likely!.path, a.likely!.start, a.likely!.end)}><span className="font-medium">Likely place: {a.likely.name}</span><span className="block text-xs text-muted-foreground">Found by search, not by the model. {shorten(a.likely.path)}:{a.likely.start}</span></button>}
      {e.status === "stopped" && <p className="flex items-center gap-3 text-sm text-muted-foreground">Stopped. <Button size="sm" variant="outline" onClick={again}><RefreshCw /> Ask again</Button></p>}
      {e.status === "failed" && (e.code === "no_model" ? <p className="text-sm">{e.error} <Link className="underline underline-offset-4" to="/settings">Choose a model</Link></p> : <Problem title="No answer" retry={again}>{e.error}</Problem>)}
      {bad.length > 0 && (
        <div className="flex gap-2 text-xs text-muted-foreground">
          <TriangleAlert className="size-4 shrink-0" />
          <div className="min-w-0 space-y-1">
            <p>{bad.length === a!.citations.length ? "The code cited does not clearly back up this answer." : "Part of this answer is not clearly backed up by the code cited."}</p>
            <ul className="space-y-1">{bad.map((c) => <li key={c.cite} className="[overflow-wrap:anywhere]"><span className="font-mono">{c.cite}</span>: {c.why}</li>)}</ul>
          </div>
        </div>
      )}
      {a && !a.citations.length && !a.likely && <p className="flex gap-2 text-xs text-muted-foreground"><TriangleAlert className="size-4 shrink-0" /> The model pointed to no code, so compare its answer with the code below.</p>}
      {!a && !!e.relevant?.length && (
        <section className="space-y-1">
          <h3 className="text-sm font-medium">Matching code</h3>
          <ul className="space-y-1" data-refs>{e.relevant.map((r) => <li key={r.id}><button type="button" className="-mx-2 block w-[calc(100%+1rem)] rounded-md px-2 py-1.5 text-left hover:bg-accent" onClick={() => { const i = r.at.lastIndexOf(":"); if (r.node !== null) go(r.node); else lines(r.at.slice(0, i), Number(r.at.slice(i + 1)), Number(r.at.slice(i + 1))) }}><span className="block text-sm [overflow-wrap:anywhere]">{r.name}</span><span className="block truncate text-xs text-muted-foreground">{shorten(r.at, 46)}</span>{r.doc && <span className="line-clamp-2 text-xs text-muted-foreground">{r.doc}</span>}</button></li>)}</ul>
        </section>
      )}
      {!!a?.sources?.length && (
        <section className="space-y-2">
          <h3 className="text-sm font-medium">The code this came from</h3>
          {a.sources.map((s) => (
            <button key={s.id} type="button" data-ref={s.id} className="block w-full rounded-lg border p-2 text-left hover:bg-accent" onClick={() => go(s.id, s.line)}>
              <span className="flex flex-wrap items-baseline gap-x-2 text-sm"><span className="[overflow-wrap:anywhere]">{s.name}</span><span className="text-xs text-muted-foreground">{shorten(s.file, 34)}:{s.line}{!s.cited && ", read but not cited"}</span></span>
              <span className="mt-1 block overflow-hidden font-mono text-xs leading-5">{s.code.slice(0, s.cited ? 8 : 3).map(([n, t]) => <code key={n} className="block truncate whitespace-pre"><span className="inline-block w-10 pr-2 text-right text-muted-foreground">{n}</span>{t}</code>)}</span>
            </button>
          ))}
        </section>
      )}
      {a && (
        <details className="text-xs text-muted-foreground">
          <summary className="flex cursor-pointer items-center gap-1"><ChevronDown className="size-3 shrink-0" /> {a.citations.length > 0 && `${a.citations.length - bad.length} of ${a.citations.length} references ${a.check === "model" ? "back up the answer" : "match the wording of the answer"}. `}{a.model}, {a.seconds.toFixed(0)} s{a.cached && ", saved answer"}</summary>
          <p className="mt-2">{a.check === "model" ? "Each statement was compared with the code it cites in a separate pass by the same model." : `${a.added ? `${a.added} of the references were added by matching words, not by the model. ` : ""}References were compared with the code by their words. That is not proof, so open one to judge it yourself.`}</p>
          <ol className="mt-2 list-decimal space-y-1 pl-5">{a.steps.map((s, i) => <li key={i} className="[overflow-wrap:anywhere]">{describe(s)}</li>)}</ol>
          <Button variant="link" className="h-auto p-0 text-xs" onClick={again}>Ask again</Button>
        </details>
      )}
    </>
  )
}

function Prose({ text, cites = [], open }: { text: string; cites?: Citation[]; open?: (c: Citation) => void }) {
  // Longest first, so "a.go:12-20" is not cut short by "a.go:12".
  const body = useMemo(() => {
    const order = cites.map((c, i) => [c, i] as const).sort((a, b) => b[0].cite.length - a[0].cite.length)
    if (!order.length) return text
    const q = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    const re = new RegExp(order.map(([c]) => `[\`[(]*${q(c.cite)}[\`\\])]*`).join("|"), "g")
    return text.split(/(```[\s\S]*?```)/).map((part, k) => (k % 2 ? part : part.replace(re, (m) => {
      const hit = order.find(([c]) => m.includes(c.cite))!
      return ` [${hit[0].cite.replace(/([[\]_*])/g, "\\$1")}](#cite-${hit[1]})`
    }))).join("")
  }, [text, cites])
  return (
    <div className="space-y-3 text-sm leading-6 [overflow-wrap:anywhere] [&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_code]:font-mono [&_code]:text-[0.85em] [&_h1]:text-base [&_h1]:font-semibold [&_h2]:text-base [&_h2]:font-semibold [&_h3]:font-semibold [&_li]:my-1 [&_ol]:list-decimal [&_ol]:pl-5 [&_pre]:overflow-x-auto [&_pre]:rounded-md [&_pre]:border [&_pre]:bg-muted/40 [&_pre]:p-3 [&_pre_code]:bg-transparent [&_pre_code]:p-0 [&_table]:block [&_table]:overflow-x-auto [&_td]:border [&_td]:px-2 [&_td]:py-1 [&_th]:border [&_th]:px-2 [&_th]:py-1 [&_ul]:list-disc [&_ul]:pl-5">
      <Markdown
        remarkPlugins={[remarkGfm]}
        components={{
          // Model output is shaped by repository text, so it may not load images or link out.
          img: () => null,
          a: ({ href, children }) => {
            const c = href?.startsWith("#cite-") ? cites[Number(href.slice(6))] : undefined
            if (!c) return <span>{children}</span>
            if (c.status === "invalid") return <span className="font-mono text-xs line-through" title={c.why}>{children}</span>
            return <button type="button" data-cite={c.status} title={`${c.cite}${c.why ? `: ${c.why}` : ""}`} className={cn("rounded border bg-background px-1 font-mono text-xs hover:bg-muted", c.status !== "supported" && "border-dashed text-muted-foreground")} onClick={() => open?.(c)}>{c.cite.split("/").pop()}</button>
          },
        }}
      >{body}</Markdown>
    </div>
  )
}
