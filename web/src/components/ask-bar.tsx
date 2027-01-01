import { type RefObject, useEffect, useState } from "react"
import { ArrowUp, Braces, FileCode, MessageCircleQuestion, Search, X } from "lucide-react"

import { Button } from "@/components/ui/button"
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@/components/ui/input-group"
import { Spinner } from "@/components/ui/spinner"
import { type Suggestion, at, get } from "@/lib/api"
import { shorten } from "@/lib/path"
import { cn } from "@/lib/utils"

/** The one place to type: a name, a command or a question. */
export function AskBar({ repo, input, busy, picking, cancel, ask, go }: { repo: string; input: RefObject<HTMLInputElement | null>; busy: boolean; picking: string | null; cancel: () => void; ask: (q: string) => void; go: (s: Suggestion) => void }) {
  const [q, setQ] = useState("")
  const [open, setOpen] = useState(false)
  const [hits, setHits] = useState<Suggestion[]>([])
  const [ideas, setIdeas] = useState<string[]>([])
  const [on, setOn] = useState(-1) // −1: what was typed
  const [hint, setHint] = useState(() => !localStorage.getItem("graph-hint"))
  useEffect(() => { get<string[]>(at(repo, "graph/suggest")).then(setIdeas, () => {}) }, [repo])
  useEffect(() => {
    setOn(-1)
    if (q.trim().length < 2) return setHits([])
    const c = new AbortController()
    const t = setTimeout(() => get<Suggestion[]>(at(repo, "graph/suggest", { q }), c.signal).then(setHits, () => {}), 90)
    return () => { clearTimeout(t); c.abort() }
  }, [q, repo])
  const learned = () => { localStorage.setItem("graph-hint", "1"); setHint(false) }
  const send = (text: string) => { if (!text.trim()) return; learned(); setQ(""); setHits([]); setOpen(false); input.current?.blur(); ask(text.trim()) }
  const take = (s: Suggestion) => { if (s.q) return send(s.q); learned(); setQ(""); setHits([]); setOpen(false); input.current?.blur(); go(s) }
  const empty = !q.trim(), rows = empty ? (picking ? [] : ideas.length) : hits.length
  const count = typeof rows === "number" ? rows : 0
  const pick = (i: number) => (empty ? send(ideas[i]) : take(hits[i]))
  return (
    <div className="relative" data-bar onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false) }}>
      {hint && !open && !picking && (
        <div data-hint className="absolute inset-x-0 bottom-full mb-2 rounded-lg border bg-popover p-3 text-sm shadow-md">
          <div className="flex items-start justify-between gap-2"><p><span className="font-medium">Start here.</span> Click a part to open it, or type below. For example:</p><Button size="icon-xs" variant="ghost" aria-label="Hide this hint" onClick={learned}><X /></Button></div>
          <div className="mt-2 flex flex-wrap gap-1.5">{ideas.slice(0, 3).map((i) => <Button key={i} size="sm" variant="secondary" className="h-auto min-h-7 max-w-full text-left whitespace-normal [overflow-wrap:anywhere]" onClick={() => send(i)}>{i}</Button>)}</div>
        </div>
      )}
      {open && count > 0 && (
        <div className="absolute inset-x-0 bottom-full z-30 mb-2 max-h-[min(24rem,45svh)] overflow-y-auto rounded-lg border bg-popover p-1 shadow-md">
          {empty && <p className="px-2 pt-1.5 pb-1 text-xs text-muted-foreground">Try one of these</p>}
          <ul id="suggestions" role="listbox">
            {empty ? ideas.map((s, i) => <Row key={s} on={i === on} hover={() => setOn(i)} take={() => pick(i)} icon={<MessageCircleQuestion />} name={s} />)
              : hits.map((h, i) => <Row key={h.kind + (h.id ?? h.file)} on={i === on} hover={() => setOn(i)} take={() => pick(i)} icon={h.kind === "file" ? <FileCode /> : <Braces />} name={h.q && h.kind === "function" ? h.q : h.name} sub={h.q && h.kind === "function" ? undefined : `${shorten(h.file)}${h.line ? ":" + h.line : ""}`} />)}
          </ul>
          {!empty && <button type="button" tabIndex={-1} className={cn("mt-1 flex w-full items-center gap-2 border-t px-2 py-2 text-left text-sm text-muted-foreground", on === -1 && "text-foreground")} onMouseDown={(e) => e.preventDefault()} onClick={() => send(q)}><ArrowUp className="size-4 shrink-0" /><span className="truncate">{q}</span><span className="ml-auto text-xs">Enter</span></button>}
        </div>
      )}
      <form onSubmit={(e) => { e.preventDefault(); if (on >= 0) pick(on); else if (picking && hits[0]?.id !== undefined) take(hits[0]); else send(q) }}>
        <InputGroup className="h-11 bg-background shadow-md dark:bg-background">
          <InputGroupAddon>{busy ? <Spinner /> : <Search />}</InputGroupAddon>
          <InputGroupInput ref={input} id="bar" autoComplete="off" role="combobox" aria-expanded={open && count > 0} aria-controls="suggestions" aria-label="Find a function or ask a question" placeholder={picking ? `Path from ${picking} to …` : "Find a function or ask a question"} maxLength={2000} value={q}
            onFocus={() => setOpen(true)} onClick={() => setOpen(true)} onChange={(e) => { setQ(e.target.value); setOpen(true) }}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); setOpen(true); if (count) setOn(((on + 1 + (e.key === "ArrowDown" ? 1 : count)) % (count + 1)) - 1) }
              else if (e.key === "Escape") { e.stopPropagation(); if (picking) cancel(); setOpen(false); input.current?.blur() }
            }} />
          <InputGroupAddon align="inline-end">{picking ? <InputGroupButton size="icon-sm" aria-label="Cancel" onClick={cancel}><X /></InputGroupButton> : <InputGroupButton type="submit" size="icon-sm" variant={empty ? "ghost" : "default"} aria-label="Ask" disabled={empty}><ArrowUp /></InputGroupButton>}</InputGroupAddon>
        </InputGroup>
      </form>
    </div>
  )
}

const Row = ({ on, hover, take, icon, name, sub }: { on: boolean; hover: () => void; take: () => void; icon: React.ReactNode; name: string; sub?: string }) => (
  <li role="option" aria-selected={on}>
    <button type="button" tabIndex={-1} className={cn("flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-muted-foreground", on && "bg-accent")} onMouseEnter={hover} onMouseDown={(e) => e.preventDefault()} onClick={take}>
      {icon}<span className="min-w-0"><span className="block [overflow-wrap:anywhere]">{name}</span>{sub && <span className="block truncate text-xs text-muted-foreground">{sub}</span>}</span>
    </button>
  </li>
)
