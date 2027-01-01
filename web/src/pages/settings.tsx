import { useEffect, useRef, useState } from "react"
import { Check, ChevronsUpDown, CircleCheck, ExternalLink } from "lucide-react"
import { toast } from "sonner"

import { PageTitle, Problem } from "@/components/common"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardFooter } from "@/components/ui/card"
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command"
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { type Settings, del, post, put } from "@/lib/api"
import { useStore } from "@/lib/state"
import { cn } from "@/lib/utils"

export default function SettingsPage() {
  const { settings } = useStore()
  return (
    <div className="mx-auto w-full max-w-xl space-y-6 py-6 md:py-12">
      <PageTitle title="Model">Choose the AI model that answers your questions.</PageTitle>
      {settings ? <Form s={settings} /> : <Skeleton className="h-80" />}
    </div>
  )
}

function Form({ s }: { s: Settings }) {
  const { setSettings } = useStore()
  const [provider, setProvider] = useState(s.active?.provider ?? "openai")
  const p = s.providers.find((x) => x.id === provider)!
  const [model, setModel] = useState(s.active?.model ?? "")
  const [url, setUrl] = useState(p.base_url)
  const [key, setKey] = useState("")
  const [models, setModels] = useState<string[] | null>(null)
  const [listing, setListing] = useState(false)
  const [listError, setListError] = useState("")
  const [busy, setBusy] = useState<"test" | "save" | null>(null)
  const [error, setError] = useState("")
  const [ok, setOk] = useState<{ ms: number; tools: boolean } | null>(null)
  const [advanced, setAdvanced] = useState(false)
  const seq = useRef(0)
  const form = () => ({ provider, model, base_url: p.editable_base ? url : null, api_key: key || null })
  const ready = !!model && (!p.needs_key || !!key || p.has_key) && !!url

  async function list() {
    if ((p.needs_key && !key && !p.has_key) || !url) return
    const n = ++seq.current
    setListing(true)
    setListError("")
    try {
      const r = await post<{ models: string[] }>("/settings/models", form())
      if (n === seq.current) setModels(r.models)
    } catch (e) {
      if (n === seq.current) { setModels(null); setListError((e as Error).message) }
    }
    if (n === seq.current) setListing(false)
  }
  useEffect(() => void list(), [provider]) // eslint-disable-line react-hooks/exhaustive-deps

  function change(id: string) {
    seq.current++
    setProvider(id)
    setUrl(s.providers.find((x) => x.id === id)!.base_url)
    setModel(s.active?.provider === id ? s.active.model : "")
    setKey(""); setModels(null); setListing(false); setListError(""); setError(""); setOk(null)
  }
  async function run(kind: "test" | "save") {
    setBusy(kind); setError(""); setOk(null)
    try {
      if (kind === "test") setOk(await post("/settings/test", form()))
      else { setSettings(await put<Settings>("/settings", form())); setKey(""); toast.success("Model saved") }
    } catch (e) { setError((e as Error).message) }
    setBusy(null)
  }
  return (
    <form onSubmit={(e) => { e.preventDefault(); void run("save") }} className="space-y-4">
      <Card>
        <CardContent>
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="provider">Provider</FieldLabel>
              <Select value={provider} onValueChange={change}>
                <SelectTrigger id="provider" className="w-full"><SelectValue /></SelectTrigger>
                <SelectContent>{s.providers.map((x) => <SelectItem key={x.id} value={x.id}>{x.name}</SelectItem>)}</SelectContent>
              </Select>
              <FieldDescription>{p.local ? "Your code stays on this computer." : `Questions and the code excerpts they need are sent to ${p.id === "custom" ? "this server" : p.name}.`}</FieldDescription>
            </Field>
            {p.editable_base && (p.id === "custom" || advanced) && (
              <Field>
                <FieldLabel htmlFor="base">Base URL</FieldLabel>
                <Input id="base" inputMode="url" spellCheck={false} placeholder="https://host/v1" value={url} onChange={(e) => { setUrl(e.target.value); setOk(null) }} onBlur={() => void list()} />
              </Field>
            )}
            {(p.needs_key || p.id === "custom") && (
              <Field>
                <FieldLabel htmlFor="key">API key{p.needs_key ? "" : " (if the server needs one)"}</FieldLabel>
                <Input id="key" type="password" autoComplete="off" spellCheck={false} placeholder={p.has_key ? "Saved. Paste a new key to replace it." : "Paste your key"} value={key} onChange={(e) => { setKey(e.target.value); setOk(null) }} onBlur={() => { if (key) void list() }} />
                <FieldDescription className="flex flex-wrap gap-x-4">
                  <span>Kept in this computer's credential store.</span>
                  {p.key_url && <a href={p.key_url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1">Get a key <ExternalLink className="size-3" /></a>}
                  {p.has_key && <button type="button" className="underline" onClick={async () => { try { setSettings(await del<Settings>("/settings/keys/" + p.id)); setModels(null); toast.success("Key removed") } catch (e) { setError((e as Error).message) } }}>Remove saved key</button>}
                </FieldDescription>
              </Field>
            )}
            <Field>
              <FieldLabel htmlFor="model">Model</FieldLabel>
              <ModelPicker value={model} set={(m) => { setModel(m); setOk(null) }} options={models} loading={listing} />
              {listError && <FieldDescription className="text-destructive">{listError}</FieldDescription>}
            </Field>
            {p.editable_base && p.id !== "custom" && !advanced && <Button type="button" variant="link" size="sm" className="self-start px-0" onClick={() => setAdvanced(true)}>Use a different address</Button>}
          </FieldGroup>
        </CardContent>
        <CardFooter className="justify-end gap-2">
          <Button type="button" variant="outline" disabled={!ready || !!busy} onClick={() => void run("test")}>{busy === "test" && <Spinner />} Test connection</Button>
          <Button type="submit" disabled={!ready || !!busy}>{busy === "save" && <Spinner />} Save</Button>
        </CardFooter>
      </Card>
      {busy === "test" && p.local && <p role="status" className="text-sm text-muted-foreground">A local model can take a minute to load.</p>}
      {error && <Problem title={`Could not ${p.local ? "reach" : "use"} ${p.name}`}>{error}</Problem>}
      {ok && <Alert><CircleCheck /><AlertTitle>Connected</AlertTitle><AlertDescription>{model} answered in {(ok.ms / 1000).toFixed(1)} s. {ok.tools ? "It can look things up in the code by itself." : "It did not use the lookup tools, so answers will rely on the code found up front."}</AlertDescription></Alert>}
    </form>
  )
}

function ModelPicker({ value, set, options, loading }: { value: string; set: (m: string) => void; options: string[] | null; loading: boolean }) {
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState("")
  const pick = (m: string) => { set(m); setOpen(false); setQ("") }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button id="model" type="button" variant="outline" role="combobox" aria-expanded={open} className="w-full justify-between font-normal">
          <span className={cn("truncate", !value && "text-muted-foreground")}>{value || (loading ? "Loading models" : "Choose a model")}</span>
          {loading ? <Spinner /> : <ChevronsUpDown className="opacity-50" />}
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-(--radix-popover-trigger-width) p-0" align="start">
        <Command>
          <CommandInput placeholder="Search, or type a model name" value={q} onValueChange={setQ} />
          <CommandList>
            <CommandEmpty>{loading ? "Loading models" : "Type a model name."}</CommandEmpty>
            <CommandGroup>{options?.map((m) => <CommandItem key={m} value={m} onSelect={() => pick(m)}><span className="truncate">{m}</span>{m === value && <Check className="ml-auto" />}</CommandItem>)}</CommandGroup>
            {q.trim() && !options?.includes(q.trim()) && <CommandGroup forceMount><CommandItem forceMount value={"use " + q} onSelect={() => pick(q.trim())}>Use “{q.trim()}”</CommandItem></CommandGroup>}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}
