import { lazy, Suspense, useState } from "react"
import { Database, EllipsisVertical, FolderCode, Plus, RefreshCw, Settings as Cog, Trash2, Waypoints } from "lucide-react"
import { Link, Navigate, Route, Routes, useLocation, useNavigate, useParams } from "react-router-dom"
import { toast } from "sonner"

import { Inspector } from "@/components/inspector"
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { Sidebar, SidebarContent, SidebarFooter, SidebarGroup, SidebarGroupContent, SidebarGroupLabel, SidebarHeader, SidebarInset, SidebarMenu, SidebarMenuAction, SidebarMenuButton, SidebarMenuItem, SidebarProvider, SidebarTrigger, useSidebar } from "@/components/ui/sidebar"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { type Codebase, type Job, del, post } from "@/lib/api"
import { StoreProvider, useStore } from "@/lib/state"
import AddPage from "@/pages/add"

const AskPage = lazy(() => import("@/pages/ask"))
const CodePage = lazy(() => import("@/pages/code"))
const GraphPage = lazy(() => import("@/pages/graph"))
const MapPage = lazy(() => import("@/pages/map"))
const SettingsPage = lazy(() => import("@/pages/settings"))

export default function App() {
  return (
    <StoreProvider>
      <SidebarProvider>
        <Nav />
        <SidebarInset className="h-svh min-w-0 overflow-hidden">
          <Main />
        </SidebarInset>
      </SidebarProvider>
    </StoreProvider>
  )
}

function Main() {
  const { codebases, error, reload } = useStore()
  if (error && !codebases)
    return (
      <>
        <Bar title="CodeAtlas" />
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon"><Database /></EmptyMedia>
            <EmptyTitle>{error.code === "database" ? "The database is not running" : "CodeAtlas is not responding"}</EmptyTitle>
            <EmptyDescription>{error.message} This page reconnects by itself.</EmptyDescription>
          </EmptyHeader>
          <EmptyContent><Button onClick={() => void reload()}>Try again</Button></EmptyContent>
        </Empty>
      </>
    )
  if (!codebases) return <><Bar title="" /><div className="mx-auto w-full max-w-xl space-y-4 p-4 py-16"><Skeleton className="h-8 w-1/2" /><Skeleton className="h-48" /></div></>
  return (
    <Routes>
      <Route path="/" element={codebases.length ? <Navigate to={`/c/${encodeURIComponent([...codebases].sort((a, b) => (b.indexed_at ?? "").localeCompare(a.indexed_at ?? ""))[0].name)}`} replace /> : <Page title="Add a codebase"><AddPage /></Page>} />
      <Route path="/add" element={<Page title="Add a codebase"><AddPage /></Page>} />
      <Route path="/settings" element={<Page title="Settings"><SettingsPage /></Page>} />
      <Route path="/c/:name/:tab?" element={<CodebasePage />} />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  )
}

const Bar = ({ title, children }: { title: string; children?: React.ReactNode }) => (
  <header className="flex h-14 shrink-0 items-center gap-3 border-b px-3">
    <SidebarTrigger />
    <span className="min-w-0 truncate text-sm font-medium">{title}</span>
    {children}
  </header>
)
const Page = ({ title, children }: { title: string; children: React.ReactNode }) => <><Bar title={title} /><main className="flex-1 overflow-y-auto px-4"><Suspense fallback={null}>{children}</Suspense></main></>

const TABS = { graph: "Graph", ask: "Ask", code: "Search", parts: "Parts" }

function CodebasePage() {
  const { name = "", tab = "graph" } = useParams()
  const { codebases, jobs, reload } = useStore()
  const go = useNavigate()
  const c = codebases!.find((c) => c.name === name)
  if (!c || !(tab in TABS)) return <Navigate to="/" replace />
  const preparing = c.status === "preparing"
  const job = jobs.find((j) => j.repo === name && (preparing || j.search !== null))
  if (c.status !== "ready" && !preparing)
    return (
      <>
        <Bar title={name} />
        <Empty>
          <EmptyHeader>
            <EmptyTitle>{jobs.some((j) => j.state === "running") ? "Still being indexed" : "Indexing did not finish"}</EmptyTitle>
            <EmptyDescription>{jobs.some((j) => j.state === "running") ? "It opens here when it is ready." : "Index it again to open it."}</EmptyDescription>
          </EmptyHeader>
          {!jobs.some((j) => j.state === "running") && <EmptyContent><Button onClick={() => void refresh(c, go, reload)}>Index again</Button></EmptyContent>}
        </Empty>
      </>
    )
  return (
    <Inspector key={name} repo={name}>
      <Bar title={name}>
        <Tabs value={preparing ? "graph" : tab} onValueChange={(t) => go(`/c/${encodeURIComponent(name)}/${t}`)} className="ml-auto">
          <TabsList>{Object.entries(TABS).map(([k, v]) => <TabsTrigger key={k} value={k} disabled={preparing && k !== "graph"}>{v}</TabsTrigger>)}</TabsList>
        </Tabs>
      </Bar>
      {job && <p role="status" className="border-b px-4 py-1.5 text-xs text-muted-foreground">{preparing ? `Preparing questions and search: ${job.pct ?? 0}%. The graph is ready.` : `Improving search in the background: ${job.search}%. Everything already works.`}</p>}
      <Suspense fallback={<div className="flex-1 p-4"><Skeleton className="h-full min-h-64" /></div>}>
        {tab === "graph" || preparing ? <GraphPage key={name} repo={name} /> : tab === "ask" ? <AskPage repo={name} /> : tab === "parts" ? <MapPage repo={name} /> : <CodePage repo={name} />}
      </Suspense>
    </Inspector>
  )
}

async function refresh(c: Codebase, go: (to: string) => void, reload: () => Promise<void>) {
  try {
    const j = await post<Job>(`/codebases/${encodeURIComponent(c.name)}/refresh`)
    void reload()
    go(`/add?job=${j.id}`)
  } catch (e) {
    toast.error((e as Error).message)
  }
}

function Nav() {
  const { codebases, jobs, settings, reload } = useStore()
  const { setOpenMobile } = useSidebar()
  const { pathname } = useLocation()
  const go = useNavigate()
  const [removing, setRemoving] = useState<Codebase | null>(null)
  const [busy, setBusy] = useState(false)
  const close = () => setOpenMobile(false)
  const running = jobs.filter((j) => (j.state === "running" && !j.graph) || j.state === "queued")
  async function remove() {
    setBusy(true)
    try {
      await del("/codebases/" + encodeURIComponent(removing!.name))
      toast.success(`Removed ${removing!.name}`)
      if (pathname.startsWith("/c/" + encodeURIComponent(removing!.name))) go("/")
      await reload()
    } catch (e) {
      toast.error((e as Error).message)
    }
    setBusy(false)
    setRemoving(null)
  }
  return (
    <Sidebar>
      <SidebarHeader>
        <Link to="/" onClick={close} className="flex items-center gap-2 px-2 py-1.5 font-semibold"><Waypoints className="size-5" /> CodeAtlas</Link>
        <Button asChild variant="outline" className="justify-start"><Link to="/add" onClick={close}><Plus /> Add codebase</Link></Button>
      </SidebarHeader>
      <SidebarContent>
        <SidebarGroup>
          <SidebarGroupLabel>Codebases</SidebarGroupLabel>
          <SidebarGroupContent>
            <SidebarMenu>
              {!codebases && <><Skeleton className="h-8" /><Skeleton className="h-8" /></>}
              {codebases && !codebases.length && !running.length && <p className="px-2 text-sm text-muted-foreground">None yet</p>}
              {running.map((j) => <SidebarMenuItem key={j.id}><SidebarMenuButton asChild><Link to={`/add?job=${j.id}`} onClick={close}><Spinner /> <span className="truncate">{j.label}</span></Link></SidebarMenuButton></SidebarMenuItem>)}
              {codebases?.filter((c) => c.status === "ready" || c.status === "preparing" || !running.length).map((c) => (
                <SidebarMenuItem key={c.name}>
                  <SidebarMenuButton asChild isActive={pathname.split("/")[2] === encodeURIComponent(c.name)}>
                    <Link to={`/c/${encodeURIComponent(c.name)}`} onClick={close} title={c.origin}><FolderCode /> <span>{c.name}</span></Link>
                  </SidebarMenuButton>
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild><SidebarMenuAction aria-label={`Options for ${c.name}`}><EllipsisVertical /></SidebarMenuAction></DropdownMenuTrigger>
                    <DropdownMenuContent align="start">
                      {c.kind !== "upload" && <DropdownMenuItem onSelect={() => { close(); void refresh(c, go, reload) }}><RefreshCw /> {c.kind === "git" ? "Get latest version" : "Index again"}</DropdownMenuItem>}
                      <DropdownMenuItem variant="destructive" onSelect={() => setRemoving(c)}><Trash2 /> Remove</DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </SidebarMenuItem>
              ))}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
      </SidebarContent>
      <SidebarFooter>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton asChild size="lg" isActive={pathname === "/settings"}>
              <Link to="/settings" onClick={close}>
                <Cog />
                <span className="grid leading-tight"><span>Settings</span><span className="truncate text-xs text-muted-foreground">{settings ? settings.active?.provider_name ?? "No model set up" : " "}</span></span>
              </Link>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
      <AlertDialog open={!!removing} onOpenChange={(o) => !o && !busy && setRemoving(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {removing?.name}?</AlertDialogTitle>
            <AlertDialogDescription>{removing?.kind === "folder" ? "Its map and index are deleted. The folder on your computer is not touched." : "Its map, index and the copy CodeAtlas made are deleted. The original is not touched."}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" disabled={busy} onClick={(e) => { e.preventDefault(); void remove() }}>{busy && <Spinner />} Remove</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Sidebar>
  )
}
