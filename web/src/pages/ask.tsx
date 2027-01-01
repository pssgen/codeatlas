import { useEffect, useMemo, useRef, useState } from "react"
import { ArrowUp, ChevronDown, Square, Sparkles, TriangleAlert } from "lucide-react"
import Markdown from "react-markdown"
import { Link } from "react-router-dom"
import remarkGfm from "remark-gfm"

import { Problem } from "@/components/common"
import { Location, SymbolLink, useInspect } from "@/components/inspector"
import { Button } from "@/components/ui/button"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupTextarea } from "@/components/ui/input-group"
import { Spinner } from "@/components/ui/spinner"
import { type Answer, type Arch, type Citation, type Relevant, type Step, ApiError, ask, at, get, post } from "@/lib/api"
import { useLoad, useStore } from "@/lib/state"
import { cn } from "@/lib/utils"

type Entry = { question: string; status: "working" | "done" | "failed" | "stopped"; note: string; text: string; relevant?: Relevant[]; answer?: Answer; error?: string }
const saved = (repo: string): Entry[] => {
  try { return (JSON.parse(sessionStorage.getItem("chat:" + repo) ?? "[]") as Entry[]).map((e) => (e.status === "working" ? { ...e, status: "stopped" } : e)) } catch { return [] }
}

const VERB: Record<string, string> = { architecture: "Reading the architecture", search_code: "Searching for", read_symbol: "Reading", read_lines: "Reading", file_outline: "Outlining", trace: "Tracing calls of", find_path: "Connecting", impact: "Finding what depends on", grep: "Searching text" }
function describe(s: Step) {
  const a = s.args
  const what = String(a.name ?? a.path ?? a.query ?? a.text ?? (a.source ? `${a.source} and ${a.target}` : ""))
  return `${VERB[s.name] ?? s.name} ${what.split("#").pop() || what}${a.start ? `, lines ${a.start} to ${a.end}` : ""}`.trim()
}

export default function AskPage({ repo }: { repo: string }) {
  const { settings } = useStore()
  const [chat, setChat] = useState<Entry[]>(() => saved(repo))
  const [q, setQ] = useState("")
  const stop = useRef<AbortController | null>(null)
  const end = useRef<HTMLDivElement>(null)
  const { data: arch } = useLoad((s) => get<Arch>(at(repo, "architecture"), s), [repo])
  const busy = chat.at(-1)?.status === "working"

  useEffect(() => { try { sessionStorage.setItem("chat:" + repo, JSON.stringify(chat.slice(-20))) } catch { /* storage full: history is a convenience */ } }, [chat, repo])
  useEffect(() => () => stop.current?.abort(), [])
  useEffect(() => { if (chat.length) end.current?.scrollIntoView({ block: "end" }) }, [chat.length])

  // Built from this codebase's own analysis.
  const ideas = useMemo(() => {
    if (!arch) return []
    const names = arch.key_symbols.map((k) => k.name)
    const big = [...arch.links].sort((a, b) => b.weight - a.weight)[0]
    return ["What does this project do, and how is it organised?", names[0] && `How does \`${names[0]}\` work?`, names[1] && `What could break if I change \`${names[1]}\`?`, big && `Why does ${big.from} depend on ${big.to}?`].filter(Boolean) as string[]
  }, [arch])

  // Load a local model as soon as a question is likely, so that the answer starts sooner.
  const local = settings?.active?.local
  useEffect(() => { if (local) post("/settings/warm").catch(() => {}) }, [local])

  async function submit(question: string, fresh = false) {
    question = question.trim()
    if (question.length < 2 || busy) return
    setQ("")
    const history = chat.filter((e) => e.answer).slice(-4).map((e) => ({ question: e.question, answer: e.answer!.answer.slice(0, 20000) }))
    setChat((c) => [...c, { question, status: "working", note: "Starting", text: "" }])
    const edit = (f: (e: Entry) => Partial<Entry>) => setChat((c) => c.map((e, i) => (i === c.length - 1 ? { ...e, ...f(e) } : e)))
    const ctl = (stop.current = new AbortController())
    try {
      let ended = false
      await ask(repo, { question, history, fresh }, ctl.signal, (ev) => {
        if (ev.type === "tool") edit(() => ({ note: describe(ev), text: "" }))
        else if (ev.type === "relevant") edit(() => ({ relevant: ev.items }))
        else if (ev.type === "thinking") edit(() => ({ note: "Thinking", text: "" }))
        else if (ev.type === "checking") edit(() => ({ note: "Checking the answer against the code" }))
        else if (ev.type === "repair") edit(() => ({ note: "Correcting the answer", text: "" }))
        else if (ev.type === "text") edit((e) => ({ text: e.text + ev.text }))
        else if (ev.type === "error") { ended = true; edit(() => ({ status: "failed", error: ev.error })) }
        else { ended = true; edit(() => ({ status: "done", answer: ev, text: "" })) }
      })
      if (!ended) edit(() => ({ status: "failed", error: "The connection closed before the answer was complete." }))
    } catch (e) {
      if ((e as Error).name === "AbortError") edit(() => ({ status: "stopped" }))
      else edit(() => ({ status: "failed", error: e instanceof ApiError ? e.message : "The connection was lost. Try again." }))
    }
  }

  if (settings && !settings.active)
    return (
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon"><Sparkles /></EmptyMedia>
          <EmptyTitle>Set up a model to ask questions</EmptyTitle>
          <EmptyDescription>Answers are written by an AI model you choose: a provider you have a key for, or one running on this computer. The map and code search work without one.</EmptyDescription>
        </EmptyHeader>
        <EmptyContent><Button asChild><Link to="/settings">Set up a model</Link></Button></EmptyContent>
      </Empty>
    )
  return (
    <main className="flex min-h-0 flex-1 flex-col">
      <div className="flex-1 overflow-y-auto px-4">
        <div className="mx-auto max-w-3xl space-y-10 py-8">
          {!chat.length && (
            <div className="space-y-4 pt-[8vh]">
              <h1 className="text-2xl font-semibold tracking-tight">Ask about {repo}</h1>
              <div className="flex flex-col items-start gap-2">{ideas.map((i) => <Button key={i} variant="outline" className="h-auto max-w-full py-2 text-left whitespace-normal [overflow-wrap:anywhere]" onClick={() => void submit(i)}>{i.replaceAll("`", "")}</Button>)}</div>
            </div>
          )}
          {chat.map((e, i) => <EntryView key={i} e={e} retry={i === chat.length - 1 ? () => { setChat((c) => c.slice(0, -1)); setTimeout(() => void submit(e.question, true)) } : undefined} />)}
          <div ref={end} />
        </div>
      </div>
      <form className="mx-auto w-full max-w-3xl px-4 pb-4" onSubmit={(e) => { e.preventDefault(); void submit(q) }}>
        <InputGroup>
          <InputGroupTextarea aria-label="Question" placeholder="Ask how something works" rows={2} maxLength={4000} value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void submit(q) } }} />
          <InputGroupAddon align="block-end">
            <span className="truncate text-xs font-normal">{settings?.active?.model}</span>
            {busy ? <InputGroupButton className="ml-auto" variant="outline" size="icon-sm" aria-label="Stop" onClick={() => stop.current?.abort()}><Square /></InputGroupButton>
              : <InputGroupButton type="submit" className="ml-auto" variant="default" size="icon-sm" aria-label="Ask" disabled={q.trim().length < 2}><ArrowUp /></InputGroupButton>}
          </InputGroupAddon>
        </InputGroup>
      </form>
    </main>
  )
}

function EntryView({ e, retry }: { e: Entry; retry?: () => void }) {
  const bad = e.answer?.citations.filter((c) => c.status !== "supported") ?? []
  return (
    <article className="space-y-4">
      <h2 className="ml-auto w-fit max-w-[85%] rounded-lg bg-muted px-4 py-2 text-sm [overflow-wrap:anywhere]">{e.question}</h2>
      {e.status === "working" && <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><Spinner /> <span className="truncate">{e.note}</span></p>}
      {e.status !== "done" && !!e.relevant?.length && <Found items={e.relevant} />}
      {(e.answer || e.text) && <Prose text={e.answer?.answer ?? e.text} cites={e.answer?.citations ?? []} />}
      {e.answer?.likely && <LikelyPlace p={e.answer.likely} />}
      {e.status === "stopped" && <p className="text-sm text-muted-foreground">Stopped. {retry && <Button variant="link" className="h-auto p-0" onClick={retry}>Ask again</Button>}</p>}
      {e.status === "failed" && <Problem title="No answer" retry={retry}>{e.error}</Problem>}
      {e.answer && (
        <div className="space-y-2 text-xs text-muted-foreground">
          {bad.length > 0 && (
            <div className="flex gap-2">
              <TriangleAlert className="size-4 shrink-0" />
              <div className="min-w-0 space-y-1">
                <p>{bad.length === e.answer.citations.length ? "The code cited does not clearly back up this answer." : "Part of this answer is not clearly backed up by the code cited."}</p>
                <ul className="space-y-1">{bad.map((c) => <li key={c.cite} className="[overflow-wrap:anywhere]"><span className="font-mono">{c.cite}</span>: {c.why}</li>)}</ul>
              </div>
            </div>
          )}
          {!e.answer.citations.length && !e.answer.likely && <p className="flex gap-2"><TriangleAlert className="size-4 shrink-0" /> This answer points to no code, so treat it with care.</p>}
          <details>
            <summary className="flex cursor-pointer items-center gap-1"><ChevronDown className="size-3 shrink-0" /> {e.answer.citations.length > 0 && `${e.answer.citations.length - bad.length} of ${e.answer.citations.length} references ${e.answer.check === "model" ? "back up the answer" : "match the wording of the answer"}. `}{e.answer.model}, {e.answer.seconds.toFixed(0)} s{e.answer.cached && ", saved answer"}</summary>
            <p className="mt-2">{e.answer.check === "model" ? "Each statement was compared with the code it cites in a separate pass by the same model." : `${e.answer.added ? `${e.answer.added} of the references were added by matching words, not by the model. ` : ""}References were compared with the code by their words. That is not proof, so open one to judge it yourself.`}</p>
            {e.answer.relevant.length > 0 && <div className="mt-2 flex flex-wrap gap-x-3">Relevant code: {e.answer.relevant.map((r) => <SymbolLink key={r.id} id={r.id} name={r.name} />)}</div>}
            {retry && <Button variant="link" className="h-auto p-0 text-xs" onClick={retry}>Ask again</Button>}
            <ol className="mt-2 list-decimal space-y-1 pl-5">{e.answer.steps.map((s, i) => <li key={i} className="[overflow-wrap:anywhere]">{describe(s)}</li>)}</ol>
          </details>
        </div>
      )}
    </article>
  )
}

/** Shown when the model came up empty but search has a strong match. */
function LikelyPlace({ p }: { p: NonNullable<Answer["likely"]> }) {
  const inspect = useInspect()
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border p-4 text-sm">
      <div className="min-w-0">
        <p className="font-medium [overflow-wrap:anywhere]">Likely place: {p.name}</p>
        <p className="text-muted-foreground">Found by search, not by the model. <Location at={`${p.path}:${p.start}`} /></p>
      </div>
      <Button size="sm" variant="outline" onClick={() => inspect({ kind: "lines", path: p.path, start: p.start, end: p.end })}>Show the code</Button>
    </div>
  )
}

/** Code found for the question: shown at once, while the answer is still being written. */
function Found({ items }: { items: Relevant[] }) {
  return (
    <section className="space-y-2 rounded-lg border p-4 text-sm">
      <h3 className="font-medium">Relevant code</h3>
      <ul className="space-y-2">
        {items.map((r) => (
          <li key={r.id}>
            <div className="flex flex-wrap items-baseline gap-x-2"><SymbolLink id={r.id} name={r.name} /><Location at={r.at} /></div>
            {r.doc && <p className="text-muted-foreground">{r.doc}</p>}
            {r.calls.length > 0 && <p className="text-xs text-muted-foreground">Calls {r.calls.map((c, i) => <span key={c.id}>{i > 0 && ", "}{c.name}</span>)}</p>}
          </li>
        ))}
      </ul>
    </section>
  )
}

function Prose({ text, cites }: { text: string; cites: Citation[] }) {
  const inspect = useInspect()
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
            return <button type="button" data-cite={c.status} title={c.why ?? "Show this code"} className={cn("rounded border bg-background px-1 font-mono text-xs hover:bg-muted", c.status !== "supported" && "border-dashed text-muted-foreground")} onClick={() => inspect({ kind: "lines", path: c.path, start: c.start, end: c.end })}>{children}</button>
          },
        }}
      >{body}</Markdown>
    </div>
  )
}
