import { useEffect, useRef, useState } from "react"
import { Check, Circle, Folder, FolderUp, FileArchive, GitBranch, ChevronUp, HardDrive, Upload } from "lucide-react"
import { Link, useNavigate, useSearchParams } from "react-router-dom"

import { PageTitle, Problem } from "@/components/common"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Progress } from "@/components/ui/progress"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { ApiError, type Job, del, get, post, upload } from "@/lib/api"
import { useLoad, useStore } from "@/lib/state"
import { cn } from "@/lib/utils"

const SKIP = new Set(["node_modules", ".git", ".venv", "venv", "__pycache__", "vendor", "third_party", "dist", "build", "target", ".next", "site-packages"])
const KEEP = /\.(go|pyi?|[cm]?[jt]s|[jt]sx|java|rs|md)$|(^|\/)(go\.mod|Cargo\.toml|package\.json|pyproject\.toml|[tj]sconfig(\.base)?\.json)$/

export default function AddPage() {
  const [params, setParams] = useSearchParams()
  const id = params.get("job")
  return (
    <div className="mx-auto w-full max-w-xl space-y-6 py-6 md:py-16">
      {id ? <Indexing key={id} id={id} again={() => setParams({})} /> : <AddForm started={(j) => setParams({ job: j.id })} />}
    </div>
  )
}

function AddForm({ started }: { started: (j: Job) => void }) {
  const { reload, codebases } = useStore()
  const [url, setUrl] = useState("")
  const [path, setPath] = useState("")
  const [picking, setPicking] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [pct, setPct] = useState<number | null>(null)
  const [error, setError] = useState<ApiError | null>(null)
  const [drag, setDrag] = useState(false)
  const zip = useRef<HTMLInputElement>(null)
  const dir = useRef<HTMLInputElement>(null)

  async function run(label: string, start: () => Promise<Job>) {
    setBusy(label)
    setError(null)
    try {
      const j = await start()
      void reload()
      started(j)
    } catch (e) {
      setError(e instanceof ApiError ? e : new ApiError((e as Error).message))
    } finally {
      setBusy(null)
      setPct(null)
    }
  }
  const sendZip = (f: File) => run("Uploading", () => {
    if (!/\.zip$/i.test(f.name)) throw new ApiError("Choose a .zip file. For anything else, use a folder.")
    return upload(f, f.name, setPct)
  })
  const sendFolder = (list: FileList) => run("Preparing files", async () => {
    const all = [...list]
    const files = all.filter((f) => KEEP.test(f.webkitRelativePath) && f.size <= 1 << 20 && !f.webkitRelativePath.split("/").slice(0, -1).some((p) => SKIP.has(p)))
    if (!files.length) throw new ApiError("No supported source code was found in that folder. Supported: Go, Python, JavaScript, TypeScript, Java and Rust.")
    const { zip } = await import("fflate")
    const data: Record<string, Uint8Array> = {}
    for (const f of files) data[f.webkitRelativePath] = new Uint8Array(await f.arrayBuffer())
    const out = await new Promise<Uint8Array>((ok, no) => zip(data, { level: 1 }, (e, d) => (e ? no(e) : ok(d))))
    setBusy("Uploading")
    return upload(new Blob([out as BlobPart]), files[0].webkitRelativePath.split("/")[0] + ".zip", setPct)
  })

  return (
    <>
      <PageTitle title="Add a codebase">{codebases?.length ? "Map another project and ask questions about it." : "See how a project fits together, then ask questions about it."}</PageTitle>
      <Card>
        <CardContent>
          <Tabs defaultValue="git" onValueChange={() => setError(null)}>
            <TabsList className="w-full">
              <TabsTrigger value="git"><GitBranch /> Git URL</TabsTrigger>
              <TabsTrigger value="upload"><Upload /> Upload</TabsTrigger>
              <TabsTrigger value="folder"><HardDrive /> Local folder</TabsTrigger>
            </TabsList>
            <TabsContent value="git" className="pt-4">
              <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); void run("Adding", () => post<Job>("/codebases/git", { url })) }}>
                <Field>
                  <FieldLabel htmlFor="url">Repository URL</FieldLabel>
                  <Input id="url" autoFocus autoComplete="off" spellCheck={false} placeholder="https://github.com/owner/repo" value={url} onChange={(e) => setUrl(e.target.value)} />
                </Field>
                <Button type="submit" className="w-full" disabled={!url.trim() || !!busy}>{busy && <Spinner />} Add codebase</Button>
              </form>
            </TabsContent>
            <TabsContent value="upload" className="pt-4">
              <div
                onDragOver={(e) => { e.preventDefault(); setDrag(true) }}
                onDragLeave={() => setDrag(false)}
                onDrop={(e) => { e.preventDefault(); setDrag(false); const f = e.dataTransfer.files[0]; if (f && !busy) void sendZip(f) }}
                className={cn("flex flex-col items-center gap-4 rounded-lg border border-dashed p-8 text-center", drag && "border-primary bg-muted")}
              >
                {busy ? (
                  <div className="w-full space-y-3" role="status"><p className="text-sm">{busy}{pct !== null && ` ${pct}%`}</p><Progress value={pct ?? 0} /></div>
                ) : (
                  <>
                    <p className="text-sm text-muted-foreground">Drop a ZIP here, up to 500 MB</p>
                    <div className="flex flex-wrap justify-center gap-2">
                      <Button onClick={() => zip.current!.click()}><FileArchive /> Choose ZIP</Button>
                      <Button variant="outline" onClick={() => dir.current!.click()}><FolderUp /> Choose folder</Button>
                    </div>
                  </>
                )}
                <input ref={zip} id="zip" type="file" accept=".zip" hidden onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void sendZip(f) }} />
                <input ref={dir} id="dir" type="file" hidden {...{ webkitdirectory: "" }} onChange={(e) => { const l = e.target.files; if (l?.length) void sendFolder(l).finally(() => { if (dir.current) dir.current.value = "" }) }} />
              </div>
            </TabsContent>
            <TabsContent value="folder" className="pt-4">
              <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); void run("Adding", () => post<Job>("/codebases/folder", { path })) }}>
                <Field>
                  <FieldLabel htmlFor="path">Folder on this computer</FieldLabel>
                  <div className="flex gap-2">
                    <Input id="path" autoComplete="off" spellCheck={false} placeholder="Full path to the project" value={path} onChange={(e) => setPath(e.target.value)} />
                    <Button type="button" variant="outline" onClick={() => setPicking(true)}>Browse</Button>
                  </div>
                  <FieldDescription>Read in place. Your files are never changed.</FieldDescription>
                </Field>
                <Button type="submit" className="w-full" disabled={!path.trim() || !!busy}>{busy && <Spinner />} Add codebase</Button>
              </form>
            </TabsContent>
          </Tabs>
        </CardContent>
      </Card>
      {error && (
        <Problem title="Could not add this codebase">
          {error.message}
          {error.repo && <Button asChild size="sm" variant="outline" className="mt-2"><Link to={`/c/${encodeURIComponent(error.repo)}`}>Open {error.repo}</Link></Button>}
        </Problem>
      )}
      <p className="text-center text-sm text-muted-foreground">Go, Python, JavaScript, TypeScript, Java and Rust. Code is read, never run.</p>
      <FolderPicker open={picking} close={() => setPicking(false)} pick={(p) => { setPath(p); setPicking(false) }} />
    </>
  )
}

type Listing = { path: string; parent: string | null; folders: { name: string; path: string }[]; git?: boolean }

function FolderPicker({ open, close, pick }: { open: boolean; close: () => void; pick: (p: string) => void }) {
  return (
    <Dialog open={open} onOpenChange={(o) => !o && close()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Choose a folder</DialogTitle>
          <DialogDescription>Open the project's top folder, then choose it.</DialogDescription>
        </DialogHeader>
        {open && <FolderList pick={pick} />}
      </DialogContent>
    </Dialog>
  )
}

function FolderList({ pick }: { pick: (p: string) => void }) {
  const [path, setPath] = useState("")
  const { data, error, loading } = useLoad((s) => get<Listing>("/folders?path=" + encodeURIComponent(path), s), [path])
  return (
    <>
      <p className="truncate font-mono text-xs text-muted-foreground" title={data?.path}>{data?.path || "This computer"}</p>
      <div className="h-72 overflow-y-auto rounded-md border p-1">
        {data && data.parent !== null && <Button variant="ghost" className="w-full justify-start" onClick={() => setPath(data.parent!)}><ChevronUp /> Up one level</Button>}
        {loading && <div className="space-y-2 p-2"><Skeleton className="h-6" /><Skeleton className="h-6" /><Skeleton className="h-6" /></div>}
        {error && <div className="p-2"><Problem title="Could not open this folder" retry={() => setPath("")}>{error.message}</Problem></div>}
        {data?.folders.map((f) => <Button key={f.path} variant="ghost" className="w-full justify-start font-normal" onClick={() => setPath(f.path)}><Folder /> <span className="truncate">{f.name}</span></Button>)}
        {data && !data.folders.length && <p className="p-3 text-sm text-muted-foreground">No folders inside.</p>}
      </div>
      <DialogFooter><Button disabled={!data?.path} onClick={() => pick(data!.path)}>Choose this folder</Button></DialogFooter>
    </>
  )
}

const STAGES: Record<string, string> = { fetching: "Download the code", unpacking: "Unpack the files", parsing: "Read code and trace dependencies", mapping: "Build the architecture map" }

function Indexing({ id, again }: { id: string; again: () => void }) {
  const [job, setJob] = useState<Job | null>(null)
  const [error, setError] = useState<ApiError | null>(null)
  const { reload } = useStore()
  const go = useNavigate()
  useEffect(() => {
    let live = true
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      try {
        const j = await get<Job>("/jobs/" + id)
        if (!live) return
        setJob(j)
        setError(null)
        if (j.state === "done") {
          await reload()
          if (live) go(`/c/${encodeURIComponent(j.repo!)}`, { replace: true })
          return
        }
        if (j.state === "failed" || j.state === "cancelled") return void reload()
      } catch (e) {
        if (!live) return
        setError(e as ApiError)
        if ((e as ApiError).code !== "offline") return
      }
      timer = setTimeout(poll, 500)
    }
    void poll()
    return () => { live = false; clearTimeout(timer) }
  }, [id, go, reload])

  if (error && error.code !== "offline") return <><PageTitle title="Add a codebase" /><Problem title="This import is no longer running">It may have finished already. Check the list of codebases.</Problem><Button onClick={again}>Add a codebase</Button></>
  if (!job) return error ? <Problem title="Connection lost">{error.message}</Problem> : <Skeleton className="h-64" />
  if (job.state === "failed" || job.state === "cancelled")
    return (
      <>
        <PageTitle title={job.state === "failed" ? "Could not add this codebase" : "Cancelled"}><span className="break-all">{job.label}</span></PageTitle>
        {job.error && <Problem title="What went wrong">{job.error}</Problem>}
        <Button onClick={() => { void del("/jobs/" + id).then(reload); again() }}>{job.state === "failed" ? "Try again" : "Add a codebase"}</Button>
      </>
    )
  const stages = [...new Set([job.first, "parsing", "mapping"])]
  const now = stages.indexOf(job.stage)
  return (
    <>
      <PageTitle title="Adding codebase"><span className="break-all">{job.label}</span></PageTitle>
      <Card>
        <CardContent className="space-y-4" role="status">
          {job.state === "queued" && <p className="text-sm text-muted-foreground">Waiting for another codebase to finish.</p>}
          {stages.map((s, i) => {
            const on = job.state === "running" && i === now
            const done = job.state === "done" || (job.state === "running" && i < now)
            return (
              <div key={s} className="space-y-2">
                <div className={cn("flex items-center gap-3 text-sm", !on && !done && "text-muted-foreground")}>
                  {done ? <Check className="size-4" /> : on ? <Spinner /> : <Circle className="size-4 opacity-40" />}
                  <span className="flex-1">{STAGES[s]}</span>
                  {on && <span className="text-muted-foreground tabular-nums">{job.pct !== null ? `${job.pct}%` : `${job.seconds}s`}</span>}
                </div>
                {on && job.pct !== null && <Progress value={job.pct} />}
              </div>
            )
          })}
        </CardContent>
      </Card>
      <div className="flex items-center justify-between gap-4">
        <p className="text-sm text-muted-foreground">You can leave this page. It keeps running.</p>
        <Button variant="outline" onClick={() => void del("/jobs/" + id)}>Cancel</Button>
      </div>
    </>
  )
}
