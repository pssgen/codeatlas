import { appendFileSync, readFileSync } from "node:fs"
import path from "node:path"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig, type Plugin } from "vite"

const here = import.meta.dirname
const notices = "THIRD_PARTY_LICENSES.md"

// Vite lists the licences of bundled scripts. Styles, the font, and packages
// published without their licence text have to be added.
function moreNotices(): Plugin {
  const files: [string, string][] = [
    ["Geist font (OFL-1.1)", "node_modules/@fontsource-variable/geist/LICENSE"],
    ["shadcn/ui, components and styles (MIT)", "node_modules/shadcn/LICENSE.md"],
    ["tailwindcss (MIT)", "node_modules/tailwindcss/LICENSE"],
    ["tw-animate-css (MIT)", "node_modules/tw-animate-css/LICENSE"],
    ["Prism, included in prism-react-renderer (MIT)", "licenses/prismjs.txt"],
    ["bezier-js (MIT)", "licenses/bezier-js.txt"],
    ["react-compiler-runtime (MIT)", "licenses/react-compiler-runtime.txt"],
  ]
  return {
    name: "more-notices",
    apply: "build",
    writeBundle(options) {
      const text = files.map(([name, file]) => `\n## ${name}\n\n${readFileSync(path.join(here, file), "utf8").trim()}\n`)
      appendFileSync(path.join(options.dir!, notices), text.join(""))
    },
  }
}

export default defineConfig({
  plugins: [react(), tailwindcss(), moreNotices()],
  resolve: { alias: { "@": path.resolve(here, "./src") } },
  build: { outDir: "../atlas/static", emptyOutDir: true, license: { fileName: notices }, chunkSizeWarningLimit: 1200 },
  server: { proxy: { "/api": "http://127.0.0.1:8200" } },
})
