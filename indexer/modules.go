package main

import (
	"encoding/json"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

// Modules maps import strings to in-repo modules, per language ecosystem.
type Modules struct {
	root    string
	files   map[string]*File
	dirs    map[string]bool
	goMods  [][2]string         // module path, directory (longest path first)
	goDirs  map[string]bool     // directories holding Go files
	py      map[string][]string // dotted name -> files or "dir/" namespace packages
	java    map[string]bool
	crates  map[string]string // crate name -> src dir
	ts      []tsConfig
	jsPkgs  map[string]string // workspace package name -> dir
	jsEntry map[string]string
}

type tsConfig struct {
	dir, base string
	paths     map[string][]string
}

func readRepoFile(root, rel string) []byte {
	p := filepath.Join(root, filepath.FromSlash(rel))
	if st, err := os.Lstat(p); err != nil || !st.Mode().IsRegular() || st.Size() > maxFileBytes {
		return nil
	}
	b, _ := os.ReadFile(p)
	return b
}

func newModules(root string, files []*File) *Modules {
	m := &Modules{root: root, files: map[string]*File{}, dirs: map[string]bool{}, goDirs: map[string]bool{}, py: map[string][]string{},
		java: map[string]bool{}, crates: map[string]string{}, jsPkgs: map[string]string{}, jsEntry: map[string]string{}}
	initPy := map[string]bool{}
	for _, f := range files {
		m.files[f.Path] = f
		for d := path.Dir(f.Path); !m.dirs[d]; d = path.Dir(d) {
			m.dirs[d] = true
			if d == "." {
				break
			}
		}
		switch f.Lang {
		case "go":
			f.mod = "go:" + path.Dir(f.Path)
			if strings.HasSuffix(f.Path, "_test.go") {
				// same directory, still one lookup scope
			}
			m.goDirs[path.Dir(f.Path)] = true
		case "java":
			f.mod = "java:" + f.pkg
			m.java[f.pkg] = true
		default:
			f.mod = f.Path
			if path.Base(f.Path) == "__init__.py" {
				initPy[path.Dir(f.Path)] = true
			}
		}
	}
	for _, f := range files {
		if f.Lang == "python" {
			m.addPy(f.Path, initPy)
		}
	}
	dirs := make([]string, 0, len(m.dirs))
	for d := range m.dirs {
		dirs = append(dirs, d)
	}
	sort.Strings(dirs)
	goModRe := regexp.MustCompile(`(?m)^module\s+"?([^\s"]+)`)
	crateRe := regexp.MustCompile(`(?ms)^\[package\].*?^name\s*=\s*"([^"]+)"`)
	for _, d := range dirs {
		if b := readRepoFile(root, path.Join(d, "go.mod")); b != nil {
			if x := goModRe.FindSubmatch(b); x != nil {
				m.goMods = append(m.goMods, [2]string{string(x[1]), d})
			}
		}
		if b := readRepoFile(root, path.Join(d, "Cargo.toml")); b != nil {
			if x := crateRe.FindSubmatch(b); x != nil {
				m.crates[strings.ReplaceAll(string(x[1]), "-", "_")] = path.Join(d, "src")
			}
		}
		if b := readRepoFile(root, path.Join(d, "package.json")); b != nil {
			var p struct{ Name, Main, Module, Types, Source string }
			if json.Unmarshal(b, &p) == nil {
				if p.Name != "" {
					m.jsPkgs[p.Name] = d
				}
				for _, c := range []string{p.Source, p.Types, p.Module, p.Main, "src/index", "index", "lib/index"} {
					if c != "" {
						if r := m.jsFile(path.Join(d, c)); r != "" {
							m.jsEntry[d] = r
							break
						}
					}
				}
			}
		}
		for _, name := range []string{"tsconfig.json", "jsconfig.json", "tsconfig.base.json"} {
			if b := readRepoFile(root, path.Join(d, name)); b != nil {
				var c struct {
					CompilerOptions struct {
						BaseURL string              `json:"baseUrl"`
						Paths   map[string][]string `json:"paths"`
					} `json:"compilerOptions"`
				}
				if json.Unmarshal(stripJSONC(b), &c) == nil && (c.CompilerOptions.BaseURL != "" || c.CompilerOptions.Paths != nil) {
					m.ts = append(m.ts, tsConfig{d, path.Join(d, c.CompilerOptions.BaseURL), c.CompilerOptions.Paths})
				}
			}
		}
	}
	sort.SliceStable(m.goMods, func(i, j int) bool { return len(m.goMods[i][0]) > len(m.goMods[j][0]) })
	sort.SliceStable(m.ts, func(i, j int) bool { return len(m.ts[i].dir) > len(m.ts[j].dir) })
	return m
}

// stripJSONC removes comments and trailing commas outside strings.
func stripJSONC(b []byte) []byte {
	var out []byte
	for i, in := 0, false; i < len(b); i++ {
		c := b[i]
		switch {
		case in && c == '\\' && i+1 < len(b):
			out = append(out, c, b[i+1])
			i++
			continue
		case c == '"':
			in = !in
		case !in && c == '/' && i+1 < len(b) && b[i+1] == '/':
			for i < len(b) && b[i] != '\n' {
				i++
			}
			continue
		case !in && c == '/' && i+1 < len(b) && b[i+1] == '*':
			for i += 2; i+1 < len(b) && !(b[i] == '*' && b[i+1] == '/'); i++ {
			}
			i++
			continue
		case !in && (c == '}' || c == ']'):
			for j := len(out) - 1; j >= 0; j-- {
				if out[j] == ',' {
					out = append(out[:j], out[j+1:]...)
				} else if strings.IndexByte(" \t\r\n", out[j]) >= 0 {
					continue
				}
				break
			}
		}
		out = append(out, c)
	}
	return out
}

// addPy registers a file under its dotted name from its package root and from every enclosing directory
// that could be on sys.path (repo root, src/, a script's own directory).
func (m *Modules) addPy(p string, hasInit map[string]bool) {
	mod := strings.TrimSuffix(strings.TrimSuffix(p, ".pyi"), ".py")
	pkg := strings.HasSuffix(mod, "/__init__")
	mod = strings.TrimSuffix(mod, "/__init__")
	segs := strings.Split(mod, "/")
	root := len(segs) - 1 // index of the first segment of the dotted name
	if pkg {
		root = len(segs)
	}
	for root > 0 && hasInit[strings.Join(segs[:root], "/")] {
		root--
	}
	for i := root; i >= 0; i-- {
		if i < len(segs) {
			name := strings.Join(segs[i:], ".")
			m.py[name] = append(m.py[name], p)
		}
	}
}

func shared(a, b string) (n int) {
	x, y := strings.Split(a, "/"), strings.Split(b, "/")
	for n < len(x) && n < len(y) && x[n] == y[n] {
		n++
	}
	return
}

func (m *Modules) pyFind(dotted, from string) string {
	best, score := "", -1
	for _, c := range m.py[dotted] {
		s := shared(c, from) * 2
		if strings.HasSuffix(c, ".py") {
			s++
		}
		if s > score && c != from {
			best, score = c, s
		}
	}
	return best
}

func (m *Modules) pyPath(base string) string {
	for _, c := range []string{base + ".py", base + "/__init__.py", base + ".pyi"} {
		if m.files[c] != nil {
			return c
		}
	}
	if m.dirs[base] {
		return base + "/"
	}
	return ""
}

var jsExts = []string{"", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".d.ts", "/index.ts", "/index.tsx", "/index.js", "/index.jsx", "/index.mjs"}

func (m *Modules) jsFile(p string) string {
	for _, e := range jsExts {
		if f := m.files[p+e]; f != nil {
			return p + e
		}
	}
	for _, x := range [][2]string{{".js", ".ts"}, {".js", ".tsx"}, {".jsx", ".tsx"}, {".mjs", ".mts"}, {".cjs", ".cts"}} {
		if q := strings.TrimSuffix(p, x[0]); q != p && m.files[q+x[1]] != nil {
			return q + x[1]
		}
	}
	return ""
}

func (m *Modules) jsResolve(f *File, s string) (string, string) {
	if strings.HasPrefix(s, ".") {
		p := path.Join(path.Dir(f.Path), s)
		if r := m.jsFile(p); r != "" {
			return r, ""
		}
		return m.jsEntry[p], ""
	}
	for _, c := range m.ts {
		if c.dir != "." && !strings.HasPrefix(f.Path, c.dir+"/") {
			continue
		}
		keys := make([]string, 0, len(c.paths))
		for k := range c.paths {
			keys = append(keys, k)
		}
		sort.Slice(keys, func(i, j int) bool { return len(keys[i]) > len(keys[j]) })
		for _, k := range keys {
			pre, star := strings.CutSuffix(k, "*")
			if (star && strings.HasPrefix(s, pre)) || s == k {
				for _, t := range c.paths[k] {
					if r := m.jsFile(path.Join(c.base, strings.Replace(t, "*", strings.TrimPrefix(s, pre), 1))); r != "" {
						return r, ""
					}
				}
			}
		}
		if r := m.jsFile(path.Join(c.base, s)); r != "" {
			return r, ""
		}
	}
	segs := strings.SplitN(s, "/", 3)
	pkg, rest := segs[0], strings.Join(segs[1:], "/")
	if strings.HasPrefix(s, "@") && len(segs) > 1 {
		pkg, rest = segs[0]+"/"+segs[1], strings.Join(segs[2:], "/")
	}
	if d, ok := m.jsPkgs[pkg]; ok {
		if rest == "" {
			return m.jsEntry[d], pkg
		}
		for _, c := range []string{rest, "src/" + rest} {
			if r := m.jsFile(path.Join(d, c)); r != "" {
				return r, ""
			}
		}
	}
	return "", pkg
}

// rustModule finds the longest prefix of segs that names a module file below dir.
func (m *Modules) rustModule(dir string, segs []string) (string, []string) {
	for n := len(segs); n >= 0; n-- {
		base := path.Join(append([]string{dir}, segs[:n]...)...)
		cands := []string{base + ".rs", base + "/mod.rs"}
		if n == 0 {
			cands = []string{dir + "/lib.rs", dir + "/main.rs", dir + "/mod.rs"}
		}
		for _, c := range cands {
			if m.files[c] != nil {
				return c, segs[n:]
			}
		}
	}
	return "", segs
}

func (m *Modules) rustDirs(f *File) (crate, self string) {
	crate = path.Dir(f.Path)
	for _, d := range m.crates {
		if strings.HasPrefix(f.Path, d+"/") && (crate == path.Dir(f.Path) || len(d) > len(crate)) {
			crate = d
		}
	}
	self = strings.TrimSuffix(f.Path, ".rs")
	switch path.Base(f.Path) {
	case "mod.rs", "lib.rs", "main.rs":
		self = path.Dir(f.Path)
	}
	return
}

// resolve turns an import into a binding. An empty Binding means the module could not be identified.
func (m *Modules) resolve(f *File, i Import) Binding {
	switch f.Lang {
	case "go":
		for _, g := range m.goMods {
			if i.Module == g[0] || strings.HasPrefix(i.Module, g[0]+"/") {
				if d := path.Join(g[1], strings.TrimPrefix(i.Module, g[0])); m.goDirs[d] {
					return Binding{Mod: "go:" + d}
				}
			}
		}
		segs := strings.Split(i.Module, "/")
		if !strings.Contains(segs[0], ".") {
			return Binding{Ext: i.Module + " (std)"}
		}
		return Binding{Ext: strings.Join(segs[:min(len(segs), 3)], "/")}
	case "python":
		mod := i.Module
		if strings.HasPrefix(mod, ".") {
			t := strings.TrimLeft(mod, ".")
			d := path.Dir(f.Path)
			for n := len(mod) - len(t); n > 1; n-- {
				d = path.Dir(d)
			}
			if t == "" {
				if i.Name != "" {
					if p := m.pyPath(d); p == "" || strings.HasSuffix(p, "/") {
						if s := m.pyPath(path.Join(d, i.Name)); s != "" {
							return Binding{Mod: s}
						}
					}
				}
				return Binding{Mod: m.pyPath(d), Name: i.Name}
			}
			return Binding{Mod: m.pyPath(path.Join(d, strings.ReplaceAll(t, ".", "/"))), Name: i.Name}
		}
		if i.Name == "" && i.Alias == "" { // import a.b.c binds "a"
			if p := m.pyFind(strings.SplitN(mod, ".", 2)[0], f.Path); p != "" {
				return Binding{Mod: p}
			}
		}
		if p := m.pyFind(mod, f.Path); p != "" {
			return Binding{Mod: p, Name: i.Name}
		}
		if i.Name != "" {
			if p := m.pyFind(mod+"."+i.Name, f.Path); p != "" { // namespace package
				return Binding{Mod: p}
			}
		}
		return Binding{Ext: strings.SplitN(mod, ".", 2)[0]}
	case "java":
		if m.java[i.Module] {
			return Binding{Mod: "java:" + i.Module, Name: i.Name}
		}
		// static or nested import: the module path ends in a class name
		if j := strings.LastIndex(i.Module, "."); j > 0 && m.java[i.Module[:j]] {
			return Binding{Mod: "java:" + i.Module[:j], Name: i.Module[j+1:] + "." + i.Name}
		}
		s := strings.Split(i.Module, ".")
		return Binding{Ext: strings.Join(s[:min(len(s), 2)], ".")}
	case "rust":
		full := strings.Split(i.Module, ".")
		if i.Name != "" && i.Name != "self" {
			full = append(full, i.Name)
		}
		crate, self := m.rustDirs(f)
		dir, segs := "", full[1:]
		switch full[0] {
		case "crate":
			dir = crate
		case "self":
			dir = self
		case "super":
			dir = path.Dir(self)
			if b := path.Base(f.Path); b == "mod.rs" {
				dir = path.Dir(path.Dir(f.Path))
			}
			for len(segs) > 0 && segs[0] == "super" {
				dir, segs = path.Dir(dir), segs[1:]
			}
		default:
			if d, ok := m.crates[full[0]]; ok {
				dir = d
			} else if r, rest := m.rustModule(self, full); r != "" && len(rest) < len(full) {
				return Binding{Mod: r, Name: strings.Join(rest, ".")}
			} else {
				return Binding{Ext: full[0]}
			}
		}
		r, rest := m.rustModule(dir, segs)
		if r == "" && m.files[dir+".rs"] != nil {
			r, rest = dir+".rs", segs
		}
		return Binding{Mod: r, Name: strings.Join(rest, ".")}
	}
	p, ext := m.jsResolve(f, i.Module)
	if p != "" {
		return Binding{Mod: p, Name: i.Name}
	}
	return Binding{Ext: ext}
}
