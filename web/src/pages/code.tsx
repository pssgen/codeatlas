import { useEffect, useState } from "react"
import { Search } from "lucide-react"

import { Problem } from "@/components/common"
import { Location, SymbolLink } from "@/components/inspector"
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group"
import { Skeleton } from "@/components/ui/skeleton"
import { type Hit, at, get } from "@/lib/api"
import { useLoad } from "@/lib/state"

export default function CodePage({ repo }: { repo: string }) {
  const [q, setQ] = useState("")
  const [query, setQuery] = useState("")
  useEffect(() => {
    const t = setTimeout(() => setQuery(q.trim()), 300)
    return () => clearTimeout(t)
  }, [q])
  const { data, error, loading, retry } = useLoad((s) => (query ? get<Hit[]>(at(repo, "search", { q: query, k: 25 }), s) : Promise.resolve(null)), [repo, query])
  return (
    <main className="flex-1 overflow-y-auto px-4">
      <div className="mx-auto max-w-3xl space-y-6 py-8">
        <InputGroup>
          <InputGroupAddon><Search /></InputGroupAddon>
          <InputGroupInput autoFocus type="search" aria-label="Search code" placeholder="Name, or what the code does" value={q} onChange={(e) => setQ(e.target.value)} />
        </InputGroup>
        {error ? <Problem title="Search failed" retry={retry}>{error.message}</Problem>
          : loading && query ? <div className="space-y-4">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-12" />)}</div>
          : !data ? <p className="text-center text-sm text-muted-foreground">Find functions, classes and docs by name or by meaning.</p>
          : !data.length ? <p className="text-center text-sm text-muted-foreground">Nothing matches “{query}”.</p>
          : <ul className="divide-y">{data.map((h) => (
              <li key={h.id} className="space-y-1 py-3">
                <div className="flex flex-wrap items-baseline gap-x-2"><SymbolLink id={h.id} name={h.qname} /><span className="text-xs text-muted-foreground">{h.kind}</span></div>
                {h.doc && <p className="line-clamp-2 text-sm text-muted-foreground">{h.doc.split("\n\n")[0]}</p>}
                <Location at={`${h.path}:${h.start}`} />
              </li>))}</ul>}
      </div>
    </main>
  )
}
