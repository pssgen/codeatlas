import type { ReactNode } from "react"
import { CircleAlert, RotateCw } from "lucide-react"
import { Highlight, themes } from "prism-react-renderer"
import { useTheme } from "next-themes"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"

export function Problem({ title, children, retry }: { title: string; children?: ReactNode; retry?: () => void }) {
  return (
    <Alert variant="destructive">
      <CircleAlert />
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription className="break-words">
        {children}
        {retry && (
          <Button size="sm" variant="outline" className="mt-2" onClick={retry}>
            <RotateCw /> Try again
          </Button>
        )}
      </AlertDescription>
    </Alert>
  )
}

export const LANG: Record<string, string> = { py: "python", pyi: "python", go: "go", rs: "rust", ts: "typescript", mts: "typescript", cts: "typescript", tsx: "tsx", js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "jsx", java: "javascript", md: "markdown" }

export function Code({ code, path, start, mark }: { code: string; path: string; start: number; mark?: [number, number] }) {
  const { resolvedTheme } = useTheme()
  return (
    <Highlight code={code.replaceAll("\t", "    ")} language={LANG[path.split(".").pop() ?? ""] ?? "text"} theme={resolvedTheme === "dark" ? themes.vsDark : themes.github}>
      {({ tokens, getLineProps, getTokenProps }) => (
        <pre tabIndex={0} aria-label={`Source of ${path}`} className="max-h-[60vh] overflow-auto rounded-md border bg-muted/40 py-2 font-mono text-xs leading-5">
          <code className="block w-max min-w-full">
            {tokens.map((line, i) => {
              const n = start + i
              const on = mark && n >= mark[0] && n <= mark[1]
              return (
                <div key={i} {...getLineProps({ line })} style={undefined} data-marked={on || undefined} ref={on && n === mark[0] ? (el) => el?.scrollIntoView({ block: "center" }) : undefined} className={cn("pr-4", on && "bg-primary/10")}>
                  <span className="inline-block w-12 pr-4 text-right text-muted-foreground select-none">{n}</span>
                  {line.map((token, k) => <span key={k} {...getTokenProps({ token })} />)}
                </div>
              )
            })}
          </code>
        </pre>
      )}
    </Highlight>
  )
}

export function PageTitle({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="space-y-1">
      <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
      {children && <p className="text-muted-foreground">{children}</p>}
    </div>
  )
}
