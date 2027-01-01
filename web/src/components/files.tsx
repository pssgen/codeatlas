import { useEffect, useMemo, useState } from "react"
import { ChevronRight, FileCode, Folder, Search } from "lucide-react"

import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group"
import { Skeleton } from "@/components/ui/skeleton"
import { type TreeFile, at, get } from "@/lib/api"
import { cn } from "@/lib/utils"

type Dir = { path: string; name: string; functions: number; test: boolean; dirs: Dir[]; files: TreeFile[] }

function build(files: TreeFile[]): Dir {
  const root: Dir = { path: "", name: "", functions: 0, test: true, dirs: [], files: [] }, by = new Map([["", root]])
  const dir = (p: string): Dir => {
    const had = by.get(p)
    if (had) return had
    const k = p.lastIndexOf("/"), d: Dir = { path: p, name: p.slice(k + 1), functions: 0, test: true, dirs: [], files: [] }
    by.set(p, d); dir(k < 0 ? "" : p.slice(0, k)).dirs.push(d)
    return d
  }
  for (const f of files) {
    const k = f.path.lastIndexOf("/")
    dir(k < 0 ? "" : f.path.slice(0, k)).files.push(f)
    for (let p = k < 0 ? "" : f.path.slice(0, k); ; p = p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "") { const d = dir(p); d.functions += f.functions; d.test &&= !!f.test; if (!p) break }
  }
  for (const d of by.values()) { d.dirs.sort((a, b) => Number(a.test) - Number(b.test) || b.functions - a.functions); d.files.sort((a, b) => b.functions - a.functions) }
  return root
}

/** Folders and files with their number of functions. Choosing one opens it on the graph. */
export function Files({ repo, here, open }: { repo: string; here?: string; open: (place: string) => void }) {
  const [files, setFiles] = useState<TreeFile[] | null>(null)
  const [q, setQ] = useState("")
  const [shown, setShown] = useState<Set<string>>(new Set())
  useEffect(() => {
    get<TreeFile[]>(at(repo, "graph/tree")).then((t) => {
      setFiles(t)
      const on = new Set<string>()
      let d = build(t)
      for (let i = 0; i < 4 && d.dirs.length; i++) { d = d.dirs[0]; on.add(d.path); if (d.files.length > 2) break } // opens where most of the code is
      if (here) here.split("/").forEach((_, i, p) => on.add(p.slice(0, i + 1).join("/")))
      setShown(on)
    }, () => setFiles([]))
  }, [repo, here])
  const root = useMemo(() => build(files ?? []), [files])
  const words = q.trim().toLowerCase()
  const found = words ? (files ?? []).filter((f) => f.path.toLowerCase().includes(words)).sort((a, b) => Number(!!a.test) - Number(!!b.test) || b.functions - a.functions).slice(0, 80) : []
  const row = "flex min-w-0 flex-1 items-center gap-2 rounded-md px-1.5 py-1 text-left text-sm hover:bg-accent [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-muted-foreground"
  const File = ({ f, name }: { f: TreeFile; name: string }) => <button type="button" data-file={f.path} title={f.path} className={cn(row, "w-full", f.path === here && "bg-accent")} onClick={() => open(f.path)}><FileCode /><span className="truncate">{name}</span><span className="ml-auto text-xs text-muted-foreground tabular-nums">{f.functions}</span></button>
  const Tree = ({ d }: { d: Dir }) => (
    <ul className={cn(d.path && "ml-3 border-l pl-1")}>
      {d.dirs.map((x) => (
        <li key={x.path}>
          <div className="flex items-center">
            <button type="button" aria-label={`${shown.has(x.path) ? "Close" : "Open"} folder ${x.path}`} aria-expanded={shown.has(x.path)} className="rounded p-1 hover:bg-accent" onClick={() => setShown((s) => { const n = new Set(s); if (!n.delete(x.path)) n.add(x.path); return n })}><ChevronRight className={cn("size-3.5 text-muted-foreground transition-transform", shown.has(x.path) && "rotate-90")} /></button>
            <button type="button" data-file={x.path} title={x.path} className={cn(row, x.path === here && "bg-accent")} onClick={() => open(x.path)}><Folder /><span className="truncate">{x.name}</span><span className="ml-auto text-xs text-muted-foreground tabular-nums">{x.functions.toLocaleString()}</span></button>
          </div>
          {shown.has(x.path) && <Tree d={x} />}
        </li>
      ))}
      {d.files.slice(0, 200).map((f) => <li key={f.path} className="pl-5"><File f={f} name={f.path.split("/").pop()!} /></li>)}
    </ul>
  )
  return (
    <>
      <div className="border-b p-2"><InputGroup><InputGroupAddon><Search /></InputGroupAddon><InputGroupInput type="search" aria-label="Filter files" placeholder="Filter files" value={q} onChange={(e) => setQ(e.target.value)} /></InputGroup></div>
      <div className="max-h-[min(28rem,60svh)] overflow-y-auto p-1.5">
        {!files ? <div className="space-y-2 p-2"><Skeleton className="h-6" /><Skeleton className="h-6" /></div> : words ? (found.length ? found.map((f) => <File key={f.path} f={f} name={f.path} />) : <p className="p-2 text-sm text-muted-foreground">No file matches.</p>) : Tree({ d: root })}
      </div>
      <p className="border-t px-3 py-2 text-xs text-muted-foreground">Numbers are functions. Choose a file or folder to see it on the graph.</p>
    </>
  )
}
