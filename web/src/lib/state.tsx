import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react"
import { type ApiError, type Codebase, type Job, type Settings, get } from "./api"

type Store = { codebases: Codebase[] | null; jobs: Job[]; settings: Settings | null; error: ApiError | null; reload: () => Promise<void>; setSettings: (s: Settings) => void }
const Ctx = createContext<Store>(null!)
export const useStore = () => useContext(Ctx)

export function StoreProvider({ children }: { children: ReactNode }) {
  const [codebases, setCodebases] = useState<Codebase[] | null>(null)
  const [jobs, setJobs] = useState<Job[]>([])
  const [settings, setSettings] = useState<Settings | null>(null)
  const [error, setError] = useState<ApiError | null>(null)
  const reload = useCallback(async () => {
    try {
      const [c, s] = await Promise.all([get<{ codebases: Codebase[]; jobs: Job[] }>("/codebases"), get<Settings>("/settings")])
      setCodebases(c.codebases)
      setJobs(c.jobs)
      setSettings(s)
      setError(null)
    } catch (e) {
      setError(e as ApiError)
    }
  }, [])
  useEffect(() => void reload(), [reload])
  const busy = jobs.some((j) => j.state === "queued" || j.state === "running" || j.search !== null)
  useEffect(() => {
    if (!busy && !error) return
    const t = setInterval(reload, error ? 4000 : 2000)
    return () => clearInterval(t)
  }, [busy, error, reload])
  return <Ctx.Provider value={{ codebases, jobs, settings, error, reload, setSettings }}>{children}</Ctx.Provider>
}

/** Load data for the current inputs; stale responses are dropped. */
export function useLoad<T>(load: (signal: AbortSignal) => Promise<T>, deps: unknown[]) {
  const [state, set] = useState<{ data?: T; error?: ApiError; loading: boolean }>({ loading: true })
  const [n, retry] = useState(0)
  useEffect(() => {
    const c = new AbortController()
    set({ loading: true })
    load(c.signal).then(
      (data) => !c.signal.aborted && set({ data, loading: false }),
      (error) => !c.signal.aborted && set({ error, loading: false }),
    )
    return () => c.abort()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, n])
  return { ...state, retry: () => retry((x) => x + 1) }
}
