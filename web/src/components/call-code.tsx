import { useEffect, useRef } from "react"
import { Highlight, themes } from "prism-react-renderer"
import { useTheme } from "next-themes"

import { LANG } from "@/components/common"
import type { Call } from "@/lib/api"
import { cn } from "@/lib/utils"

/** Source in which every resolved call is a link to the function it runs. */
export function CallCode({ code, path, start, calls, mark, onCall }: { code: string; path: string; start: number; calls: Call[]; mark?: number; onCall: (id: number) => void }) {
  const { resolvedTheme } = useTheme()
  const box = useRef<HTMLPreElement>(null)
  const at = new Map<number, Call[]>()
  for (const c of calls) if (c.kind !== "implementation") for (const l of c.lines) at.set(l, [...(at.get(l) ?? []), c])
  useEffect(() => {
    const line = mark && box.current?.querySelector<HTMLElement>(`[data-line="${mark}"]`)
    if (box.current) box.current.scrollTop = line ? line.offsetTop - box.current.clientHeight / 2 : 0
  }, [mark, code])
  return (
    <Highlight code={code.replaceAll("\t", "    ")} language={LANG[path.split(".").pop() ?? ""] ?? "text"} theme={resolvedTheme === "dark" ? themes.vsDark : themes.github}>
      {({ tokens, getTokenProps }) => (
        <pre ref={box} tabIndex={0} aria-label={`Source of ${path}`} className="relative max-h-[46svh] overflow-auto rounded-md border bg-muted/40 py-2 font-mono text-xs leading-5">
          <code className="block w-max min-w-full">
            {tokens.map((line, i) => {
              const n = start + i
              let left = [...(at.get(n) ?? [])]
              return (
                <div key={i} data-line={n} className={cn("pr-4", n === mark && "bg-amber-500/20")}>
                  <span className="inline-block w-12 pr-4 text-right text-muted-foreground select-none">{n}</span>
                  {line.map((token, k) => {
                    const props = getTokenProps({ token })
                    const hit = left.find((c) => new RegExp(`(^|[^\\w$])${c.short.replace(/[$]/g, "\\$&")}($|[^\\w$])`).test(token.content))
                    if (!hit) return <span key={k} {...props} />
                    left = left.filter((c) => c !== hit)
                    const p = token.content.search(new RegExp(`(?<![\\w$])${hit.short.replace(/[$]/g, "\\$&")}(?![\\w$])`))
                    return (
                      <span key={k} className={props.className} style={props.style}>
                        {token.content.slice(0, p)}
                        <button type="button" data-call={hit.id} title={`${hit.name}${hit.guess ? " (possible match)" : ""}`} className={cn("cursor-pointer underline decoration-current/50 underline-offset-2 hover:bg-primary/15 hover:decoration-current", hit.guess && "decoration-dashed")} onClick={() => onCall(hit.id)}>{hit.short}</button>
                        {token.content.slice(p + hit.short.length)}
                      </span>
                    )
                  })}
                </div>
              )
            })}
          </code>
        </pre>
      )}
    </Highlight>
  )
}
