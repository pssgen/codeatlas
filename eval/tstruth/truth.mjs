// Prints the in-repo target of every call, using the TypeScript compiler's own symbol resolution.
import ts from 'typescript'
import path from 'node:path'
import fs from 'node:fs'
const root = path.resolve(process.argv[2])
const files = []
const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) {
  if (e.name === 'node_modules' || e.name === '.git' || e.name === 'dist') continue
  const p = path.join(d, e.name)
  if (e.isDirectory()) walk(p); else if (/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(e.name) && !e.name.endsWith('.d.ts')) files.push(p)
} }
walk(root)
let options = { allowJs: true, checkJs: false, noEmit: true, jsx: ts.JsxEmit.Preserve, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, allowImportingTsExtensions: true, strict: true }
const prog = ts.createProgram(files, options), ck = prog.getTypeChecker()
const rel = p => { const r = path.relative(root, p).replaceAll('\\', '/'); return r.startsWith('..') || r.includes('node_modules') ? '' : r }
const at = (sf, pos) => sf.getLineAndCharacterOfPosition(pos).line + 1
const out = []
for (const sf of prog.getSourceFiles()) {
  if (sf.isDeclarationFile || !rel(sf.fileName)) continue
  const visit = n => {
    if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
      const id = ts.isPropertyAccessExpression(n.expression) ? n.expression.name : ts.isIdentifier(n.expression) ? n.expression : null
      let s = id && ck.getSymbolAtLocation(id)
      if (s && s.flags & ts.SymbolFlags.Alias) s = ck.getAliasedSymbol(s)
      for (const d of s?.declarations ?? []) {
        const v = d.initializer
        const fn = ts.isFunctionLike(d) || ts.isClassDeclaration(d) || (v && (ts.isArrowFunction(v) || ts.isFunctionExpression(v)))
        if (fn) out.push({ path: rel(sf.fileName), line: at(sf, id.getStart()), name: id.text, tpath: rel(d.getSourceFile().fileName), tline: at(d.getSourceFile(), d.getStart()) })
      }
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
}
process.stdout.write(JSON.stringify(out))
