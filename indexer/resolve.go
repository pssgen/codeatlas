package main

import (
	"sort"
	"strings"
)

type vkind int

const (
	vNone  vkind = iota // nothing known
	vExt                // defined outside the repository
	vMod                // an in-repo module
	vClass              // a type
	vInst               // an instance of a type
	vFunc
	vVar // variable/constant symbol whose value has not been evaluated
)

// Val is the resolver's abstract value for an expression.
type Val struct {
	k     vkind
	sym   *Symbol
	mod   string
	ext   string
	super bool // member lookup starts at the base classes
}

type Resolver struct {
	files    []*File
	byMod    map[string][]*File
	top      map[string]map[string]*Symbol // module -> top-level (or Owner.Name) -> symbol
	children map[*Symbol]map[string]*Symbol
	methods  map[string][]*Symbol // language family + name -> methods
	mods     *Modules
	impls    []Edge
}

func family(lang string) string {
	if lang == "tsx" || lang == "typescript" {
		return "javascript"
	}
	return lang
}

func newResolver(root string, files []*File) *Resolver {
	r := &Resolver{files: files, byMod: map[string][]*File{}, top: map[string]map[string]*Symbol{},
		children: map[*Symbol]map[string]*Symbol{}, methods: map[string][]*Symbol{}, mods: newModules(root, files)}
	for _, f := range files {
		r.byMod[f.mod] = append(r.byMod[f.mod], f)
		t := r.top[f.mod]
		if t == nil {
			t = map[string]*Symbol{}
			r.top[f.mod] = t
		}
		for _, s := range f.syms {
			if s.Kind == "file" || s.Kind == "doc" {
				continue
			}
			if s.parent == nil {
				k := s.Name
				if s.owner != "" {
					k = s.owner + "." + s.Name
				}
				// prefer non-test and implementation definitions when a module key covers several files
				// Python executes top to bottom, so the last definition wins (this also skips @overload stubs)
				if old := t[k]; old == nil || (old.keyed && !s.keyed) || (old.Test && !s.Test) || (f.Lang == "python" && old.file == f) {
					t[k] = s
				}
			}
		}
	}
	// Attach detached methods to their types, then index children.
	for _, f := range files {
		for _, s := range f.syms {
			if s.owner != "" && s.parent == nil {
				s.parent = r.top[f.mod][s.owner]
			} else if s.owner != "" && s.parent != nil { // impl inside an inline Rust module
				for _, c := range f.syms {
					if c.Name == s.owner && c.parent == s.parent && c.isType() {
						s.parent = c
					}
				}
			}
		}
	}
	for _, f := range files {
		for _, s := range f.syms {
			if s.Kind == "file" || s.Kind == "doc" {
				continue
			}
			if s.parent != nil {
				s.ParentID = s.parent.ID
				c := r.children[s.parent]
				if c == nil {
					c = map[string]*Symbol{}
					r.children[s.parent] = c
				}
				if c[s.Name] == nil || f.Lang == "python" {
					c[s.Name] = s
				}
			}
			if s.Kind == "method" {
				k := family(f.Lang) + "." + s.Name
				r.methods[k] = append(r.methods[k], s)
			}
		}
	}
	for _, f := range files {
		r.bindImports(f)
	}
	return r
}

func (r *Resolver) bindImports(f *File) {
	for _, i := range f.imports {
		if i.Module == "\x00impl" {
			continue
		}
		b := r.mods.resolve(f, i)
		if i.Star {
			if b.Mod != "" {
				if b.Name != "" {
					b.Mod = "" // `use Enum::*`: not a module
					continue
				}
				f.stars = append(f.stars, b.Mod)
				if i.Reexport {
					f.reStars = append(f.reStars, b.Mod)
				}
			}
			continue
		}
		alias := i.Alias
		if alias == "" {
			switch f.Lang {
			case "go":
				alias = goPkgName(i.Module)
			case "python":
				alias = strings.SplitN(i.Module, ".", 2)[0]
			default:
				continue // side-effect import
			}
		}
		if b == (Binding{}) {
			b.Ext = "?" + i.Module
		}
		f.bindings[alias] = b
	}
}

func goPkgName(p string) string {
	s := strings.Split(p, "/")
	n := s[len(s)-1]
	if len(n) > 1 && n[0] == 'v' && strings.Trim(n[1:], "0123456789") == "" && len(s) > 1 {
		n = s[len(s)-2]
	}
	n = strings.TrimPrefix(n, "go-")
	if i := strings.Index(n, ".v"); i > 0 {
		n = n[:i]
	}
	return strings.ReplaceAll(strings.TrimSuffix(n, "-go"), "-", "")
}

const maxDepth = 12
const maxLines = 200 // call sites kept per edge; Count is always exact

func (r *Resolver) symVal(s *Symbol) Val {
	switch {
	case s.isType():
		return Val{k: vClass, sym: s}
	case s.isFunc() || s.Kind == "macro":
		return Val{k: vFunc, sym: s}
	}
	return Val{k: vVar, sym: s}
}

func (r *Resolver) bindingVal(b Binding, d int) Val {
	if b.Mod == "" {
		return Val{k: vExt, ext: b.Ext}
	}
	v := Val{k: vMod, mod: b.Mod}
	if b.Name == "" {
		return v
	}
	for _, seg := range strings.Split(b.Name, ".") {
		v = r.member(v, seg, d-1)
	}
	return v
}

// modLookup finds an attribute of a module, following re-exports.
func (r *Resolver) modLookup(mod, name string, d int) Val {
	if d <= 0 {
		return Val{}
	}
	if s := r.top[mod][name]; s != nil {
		return r.symVal(s)
	}
	for _, f := range r.byMod[mod] {
		switch family(f.Lang) {
		case "javascript":
			if name == "default" {
				if f.def == "" {
					return Val{k: vMod, mod: mod}
				}
				return r.eval(f, nil, f.def, d-1)
			}
			if x, ok := f.vars[name]; ok && x != name && x != "" {
				return r.eval(f, nil, x, d-1)
			}
			if b, ok := f.bindings[name]; ok {
				return r.bindingVal(b, d-1)
			}
			if f.def != "" && f.def != name { // module.exports = obj; obj.name = …
				if s := r.top[mod][f.def+"."+name]; s != nil {
					return r.symVal(s)
				}
			}
		case "python", "rust":
			if b, ok := f.bindings[name]; ok {
				return r.bindingVal(b, d-1)
			}
		}
		stars := f.reStars
		if f.Lang == "python" {
			stars = f.stars
		}
		for _, s := range stars {
			if v := r.modLookup(s, name, d-1); v.k != vNone {
				return v
			}
		}
	}
	if dir, ok := strings.CutSuffix(mod, "__init__.py"); ok || strings.HasSuffix(mod, "/") {
		if !ok {
			dir = mod
		}
		if p := r.mods.pyPath(dir + name); p != "" {
			return Val{k: vMod, mod: p}
		}
	}
	if strings.HasSuffix(mod, ".rs") {
		if f := r.mods.files[mod]; f != nil {
			_, self := r.mods.rustDirs(f)
			if p, rest := r.mods.rustModule(self, []string{name}); p != "" && len(rest) == 0 {
				return Val{k: vMod, mod: p}
			}
		}
	}
	return Val{}
}

// lookup resolves a bare name as seen from scope sc of file f.
func (r *Resolver) lookup(f *File, sc *Symbol, name string, d int) Val {
	if d <= 0 {
		return Val{}
	}
	cls := enclosingType(sc)
	if sc != nil && f.Lang != "go" {
		switch name {
		case "self", "this":
			if cls != nil && !(f.Lang == "rust" && cls.Kind == "namespace") {
				return Val{k: vInst, sym: cls}
			}
		case "cls", "Self":
			if cls != nil {
				return Val{k: vClass, sym: cls}
			}
		case "super":
			if cls != nil && f.Lang != "rust" {
				return Val{k: vInst, sym: cls, super: true}
			}
		}
		if f.Lang == "rust" && (name == "crate" || name == "self" || name == "super") {
			return r.bindingVal(r.mods.resolve(f, Import{Module: name}), d-1)
		}
	}
	for s := sc; s != nil; s = lexUp(s) {
		if x, ok := s.locals[name]; ok {
			// a named function bound to this variable, e.g. `const helper = () => …`
			if c := r.children[named(s)][name]; c != nil && !c.keyed {
				return r.symVal(c)
			}
			if c := r.top[f.mod][name]; c != nil && named(s).Kind == "file" && c.isFunc() && c.file == f && !c.keyed {
				return r.symVal(c)
			}
			if x == "" || x == name || strings.HasPrefix(x, name+".") || strings.HasPrefix(x, name+"(") && r.top[f.mod][name] == nil && f.bindings[name] == (Binding{}) {
				return Val{k: vInst} // a local of unknown type
			}
			if strings.HasPrefix(x, name+"(") { // x := x(): the outer x
				return r.eval(f, nil, x, d-1)
			}
			return r.eval(f, s, x, d-1)
		}
		if !s.isType() || s.Kind == "namespace" {
			if c := r.children[s][name]; c != nil && !c.keyed {
				return r.symVal(c)
			}
		} else if f.Lang == "java" {
			if v := r.classMember(s, name, map[*Symbol]bool{}, d-1); v.k != vNone {
				return v
			}
		}
		if s.isType() && s.Name == name {
			return r.symVal(s)
		}
	}
	if s := r.top[f.mod][name]; s != nil && !s.keyed {
		return r.symVal(s)
	}
	if b, ok := f.bindings[name]; ok {
		return r.bindingVal(b, d-1)
	}
	if x, ok := f.vars[name]; ok && x != name {
		if x == "" {
			return Val{k: vInst}
		}
		return r.eval(f, nil, x, d-1)
	}
	for _, m := range f.stars {
		if v := r.modLookup(m, name, d-1); v.k != vNone {
			return v
		}
	}
	return Val{}
}

func (r *Resolver) classMember(c *Symbol, name string, seen map[*Symbol]bool, d int) Val {
	if seen[c] || d <= 0 {
		return Val{}
	}
	seen[c] = true
	if s := r.children[c][name]; s != nil {
		return r.symVal(s)
	}
	if x := c.fields[name]; x != "" {
		if v := r.eval(c.file, c, x, d-1); v.k != vNone {
			return v
		}
	} else if _, ok := c.fields[name]; ok {
		return Val{k: vInst}
	}
	return r.baseMember(c, name, seen, d)
}

func (r *Resolver) baseMember(c *Symbol, name string, seen map[*Symbol]bool, d int) Val {
	ext := Val{}
	for _, b := range c.bases {
		if b == "" {
			continue
		}
		bv := r.eval(c.file, c.parent, b, d-1)
		if bv.k == vClass || bv.k == vInst && bv.sym != nil {
			if v := r.classMember(bv.sym, name, seen, d-1); v.k == vExt {
				ext = v
			} else if v.k != vNone {
				return v
			}
		} else if bv.k == vExt || bv.k == vNone {
			ext = Val{k: vExt, ext: bv.ext} // possibly inherited from outside the repository
		}
	}
	return ext
}

func (r *Resolver) member(v Val, name string, d int) Val {
	if d <= 0 {
		return Val{}
	}
	if v.k == vVar {
		if c := r.children[v.sym][name]; c != nil {
			return r.symVal(c)
		}
		if s := r.top[v.sym.file.mod][v.sym.Name+"."+name]; s != nil {
			return r.symVal(s)
		}
		v = r.deref(v, d-1)
	}
	switch v.k {
	case vExt:
		return v
	case vMod:
		return r.modLookup(v.mod, name, d-1)
	case vClass, vInst:
		if v.sym == nil {
			return Val{k: vInst}
		}
		if v.super {
			return r.baseMember(v.sym, name, map[*Symbol]bool{v.sym: true}, d-1)
		}
		return r.classMember(v.sym, name, map[*Symbol]bool{}, d-1)
	case vFunc:
		if s := r.top[v.sym.file.mod][v.sym.Name+"."+name]; s != nil { // Foo.prototype.bar, fn.helper
			return r.symVal(s)
		}
	}
	return Val{}
}

func (r *Resolver) deref(v Val, d int) Val {
	if v.k != vVar || d <= 0 {
		return v
	}
	if x := v.sym.file.vars[v.sym.Name]; x != "" && x != v.sym.Name {
		return r.eval(v.sym.file, nil, x, d-1)
	}
	return Val{k: vInst}
}

// apply is the value of calling v.
func (r *Resolver) apply(v Val, d int) Val {
	v = r.deref(v, d-1)
	switch v.k {
	case vClass:
		return Val{k: vInst, sym: v.sym}
	case vExt:
		return v
	case vFunc:
		if v.sym.ret != "" {
			return r.eval(v.sym.file, v.sym.parent, v.sym.ret, d-1)
		}
		if v.sym.Kind == "method" && v.sym.parent != nil && v.sym.Name == "constructor" {
			return Val{k: vInst, sym: v.sym.parent}
		}
	case vMod:
		if f := r.mods.files[v.mod]; f != nil && f.def != "" { // CommonJS: require('x')()
			return r.apply(r.modLookup(v.mod, "default", d-1), d-1)
		}
	case vInst:
		if v.super { // Python super()
			return v
		}
	}
	return Val{k: vInst}
}

func (r *Resolver) eval(f *File, sc *Symbol, expr string, d int) Val {
	if d <= 0 || expr == "" {
		return Val{}
	}
	var v Val
	for i, seg := range strings.Split(expr, ".") {
		name, called := strings.CutSuffix(seg, "()")
		if i == 0 {
			v = r.lookup(f, sc, name, d)
		} else {
			v = r.member(v, name, d)
		}
		if called {
			v = r.apply(v, d)
		}
		if v.k == vNone {
			return v
		}
	}
	return v
}

// Method names too generic to guess from the name alone.
var commonNames = func() map[string]bool {
	m := map[string]bool{}
	for _, n := range strings.Fields(`get set add append pop push remove delete clear copy update items keys values join split strip replace
		format encode decode read write close open seek flush send recv start stop run wait then catch finally map filter reduce forEach
		find some every slice splice concat sort reverse indexOf includes has test exec match call apply bind toString valueOf equals
		hashCode size length isEmpty contains put iter into_iter collect unwrap expect clone as_ref as_str to_string into from len is_some
		is_none ok err next String Error Len Less Swap Read Write Close Lock Unlock Add Done Wait Set Get index count extend insert sum
		group search exists name type data value key log info debug warn error print save load create init reset emit on off once
		lower upper startswith endswith setdefault stream builder build`) {
		m[n] = true
	}
	return m
}()

type target struct {
	s    *Symbol
	conf float64
	via  string
}

// resolveUse returns the targets of a use and an outcome label for the statistics.
func (r *Resolver) resolveUse(f *File, u Use) ([]target, string) {
	sc := u.Scope
	if sc.Kind == "file" {
		sc = nil
	}
	var v Val
	via := "scope"
	if u.Recv == "" {
		v = r.lookup(f, sc, u.Name, maxDepth)
		if v.k == vNone {
			return nil, "external" // builtin or global
		}
		if _, ok := f.bindings[u.Name]; ok {
			via = "import"
		}
		if v.k == vMod && u.Call {
			if x := r.modLookup(v.mod, "default", maxDepth); x.sym != nil {
				v = x
			}
		}
	} else if u.Recv == "?" {
		v = Val{k: vInst}
	} else {
		rv := r.eval(f, sc, u.Recv, maxDepth)
		if rv.k == vVar {
			if x := r.member(rv, u.Name, maxDepth); x.sym != nil {
				return []target{{x.sym, 0.95, "type"}}, "resolved"
			}
			rv = r.deref(rv, maxDepth)
		}
		switch rv.k {
		case vMod:
			via = "import"
		case vClass, vInst:
			via = "type"
		case vNone:
			if !strings.Contains(u.Recv, ".") && f.Lang != "python" { // undeclared global such as console, JSON
				return nil, "external"
			}
		}
		v = r.member(rv, u.Name, maxDepth)
		if rv.sym != nil && v.k == vNone {
			return nil, "unresolved" // the type is known and has no such member
		}
	}
	if v.k == vExt {
		return nil, "external"
	}
	if v.sym != nil && (v.k != vInst || !u.Call) {
		conf := 1.0
		if via == "type" {
			conf = 0.95
		}
		return []target{{v.sym, conf, via}}, "resolved"
	}
	if !u.Call || u.Recv == "" || commonNames[u.Name] {
		return nil, "unresolved"
	}
	// Receiver type unknown: fall back to the method name, honestly labelled as a guess.
	var c []*Symbol
	for _, s := range r.methods[family(f.Lang)+"."+u.Name] {
		if f.Test || !s.Test {
			c = append(c, s)
		}
	}
	// Several candidates would be wrong far more often than right (see eval/calls.py), so only a unique one counts.
	if len(c) != 1 {
		return nil, "unresolved"
	}
	return []target{{c[0], 0.5, "name-unique"}}, "guessed"
}

func (r *Resolver) edges(stats *Stats) []Edge {
	type key struct{ a, b, t string }
	m := map[key]*Edge{}
	add := func(a, b, t string, ln int, conf float64, via string) {
		if a == b && t != "CALLS" { // recursion is worth keeping
			return
		}
		k := key{a, b, t}
		e := m[k]
		if e == nil {
			e = &Edge{From: a, To: b, Type: t, Conf: conf, Via: via, Lines: []int{}}
			m[k] = e
		}
		e.Count++
		if conf > e.Conf {
			e.Conf, e.Via = conf, via
		}
		if ln > 0 && len(e.Lines) < maxLines && (len(e.Lines) == 0 || e.Lines[len(e.Lines)-1] != ln) {
			e.Lines = append(e.Lines, ln)
		}
	}
	fid := func(f *File) string { return f.top.ID }
	for _, f := range r.files {
		used := map[string]bool{}
		for _, u := range f.uses {
			ts, outcome := r.resolveUse(f, u)
			if u.Call {
				stats.Calls[outcome]++
			}
			for _, t := range ts {
				typ := "CALLS"
				if !u.Call {
					typ = "REFERENCES"
					if t.s == u.From.parent { // a method naming its own type, e.g. a Go receiver
						continue
					}
				}
				add(u.From.ID, t.s.ID, typ, u.Line, t.conf, t.via)
				if t.s.Path != f.Path && t.conf >= 0.9 {
					used[t.s.Path] = true
					if f.Lang == "go" || f.Lang == "java" { // package-level languages: file dependency = actual use
						add(fid(f), fid(t.s.file), "IMPORTS", u.Line, 1, "use")
					}
				}
			}
		}
		for _, i := range f.imports {
			if i.Module == "\x00impl" {
				c, t := r.eval(f, nil, i.Name, maxDepth), r.eval(f, nil, i.Alias, maxDepth)
				if c.k == vClass && t.k == vClass {
					add(c.sym.ID, t.sym.ID, "IMPLEMENTS", i.Line, 1, "declared")
				}
				continue
			}
			b := r.mods.resolve(f, i)
			if b.Ext != "" {
				add(fid(f), "pkg:"+family(f.Lang)+":"+b.Ext, "DEPENDS_ON", i.Line, 1, "import")
				continue
			}
			if f.Lang == "go" || f.Lang == "java" {
				continue
			}
			mod := b.Mod
			if f.Lang == "python" && i.Name == "" {
				if p := r.mods.pyFind(i.Module, f.Path); p != "" {
					mod = p
				}
			}
			if t := r.mods.files[mod]; t != nil {
				add(fid(f), fid(t), "IMPORTS", i.Line, 1, "import")
				// `from pkg import name`: also depend on the file that really defines name
				if v := r.bindingVal(b, maxDepth); v.sym != nil && v.sym.file != t && v.sym.file != f {
					add(fid(f), fid(v.sym.file), "IMPORTS", i.Line, 1, "re-export")
				} else if v.k == vMod && v.mod != mod && r.mods.files[v.mod] != nil {
					add(fid(f), v.mod2id(r), "IMPORTS", i.Line, 1, "import")
				}
			}
		}
		for _, s := range f.syms {
			for _, b := range s.bases {
				v := r.eval(f, s.parent, b, maxDepth)
				if v.sym == nil || !v.sym.isType() || v.sym == s {
					continue
				}
				typ := "EXTENDS"
				if (v.sym.Kind == "interface" || v.sym.Kind == "trait") && s.Kind != v.sym.Kind {
					typ = "IMPLEMENTS"
				}
				add(s.ID, v.sym.ID, typ, s.Start, 1, "declared")
			}
		}
	}
	r.goInterfaces(add)
	out := make([]Edge, 0, len(m))
	for _, e := range m {
		out = append(out, *e)
	}
	sort.Slice(out, func(i, j int) bool {
		a, b := out[i], out[j]
		if a.From != b.From {
			return a.From < b.From
		}
		if a.To != b.To {
			return a.To < b.To
		}
		return a.Type < b.Type
	})
	return out
}

func (v Val) mod2id(r *Resolver) string { return r.mods.files[v.mod].top.ID }

// goInterfaces matches Go method sets structurally. When an interface embeds an external one (http.Handler) part of
// its method set is unknown; matching at least two known methods is then accepted and labelled as partial.
func (r *Resolver) goInterfaces(add func(a, b, t string, ln int, conf float64, via string)) {
	var methods func(s *Symbol, d int) (map[string]string, bool)
	methods = func(s *Symbol, d int) (map[string]string, bool) {
		out, ok := map[string]string{}, true
		if d == 0 {
			return out, false
		}
		for _, b := range s.bases {
			v := r.eval(s.file, nil, b, maxDepth)
			if v.sym == nil || !v.sym.isType() {
				ok = false
				continue
			}
			m, o := methods(v.sym, d-1)
			ok = ok && o
			for k, x := range m {
				out[k] = x
			}
		}
		for n, c := range r.children[s] {
			if c.Kind == "method" {
				out[n] = c.shape
			}
		}
		return out, ok
	}
	var ifaces, types []*Symbol
	partial := map[*Symbol]bool{}
	sets := map[*Symbol]map[string]string{}
	for _, f := range r.files {
		if f.Lang != "go" {
			continue
		}
		for _, s := range f.syms {
			if s.parent != nil || !s.isType() {
				continue
			}
			m, ok := methods(s, 6)
			if len(m) == 0 {
				continue
			}
			sets[s] = m
			if s.Kind == "interface" {
				if ok || len(m) > 1 {
					ifaces = append(ifaces, s)
					partial[s] = !ok
				}
			} else {
				types = append(types, s)
			}
		}
	}
	for _, i := range ifaces {
	next:
		for _, t := range types {
			for n, sh := range sets[i] {
				if sets[t][n] != sh {
					continue next
				}
			}
			via := "method-set"
			if partial[i] {
				via = "method-set-partial"
			}
			add(t.ID, i.ID, "IMPLEMENTS", t.Start, 0.9, via)
		}
	}
}
