package main

// Symbol is one named definition (or a file's top-level glue code / a doc section).
type Symbol struct {
	ID         string   `json:"id"`
	Name       string   `json:"name"`
	QName      string   `json:"qname"`
	Kind       string   `json:"kind"`
	Path       string   `json:"path"`
	Lang       string   `json:"lang"`
	Start      int      `json:"start"`
	End        int      `json:"end"`
	Signature  string   `json:"signature"`
	Doc        string   `json:"doc"`
	Code       string   `json:"code"`
	Hash       string   `json:"hash"`
	Decorators []string `json:"decorators"`
	Exported   bool     `json:"exported"`
	Test       bool     `json:"test"`
	ParentID   string   `json:"parent"`

	// Resolution inputs; not persisted. Types and variables are stored as
	// expressions ("pkg.Foo()" = an instance of pkg.Foo) evaluated lazily by the resolver.
	parent *Symbol // structural parent
	up     *Symbol // lexical scope, possibly an anonymous "frame" (closure)
	owner  string  // detached methods (Go receivers, Rust impls): owning type
	bases  []string
	locals map[string]string
	fields map[string]string
	ret    string
	keyed  bool   // object-literal member: reachable as obj.name, never as a bare name
	shape  string // Go method signature, for structural interface matching
	file   *File
}

func (s *Symbol) isType() bool {
	switch s.Kind {
	case "class", "struct", "interface", "trait", "enum", "type", "record", "namespace":
		return true
	}
	return false
}
func (s *Symbol) isFunc() bool { return s.Kind == "function" || s.Kind == "method" }

// Use is an unresolved mention of a name from inside a symbol.
type Use struct {
	From       *Symbol // enclosing named symbol
	Scope      *Symbol // innermost lexical scope
	Recv, Name string
	Line       int
	Call       bool
}

// Import is one imported binding. Name=="" binds the module itself.
type Import struct {
	Module, Name, Alias string
	Star, Reexport      bool
	Line                int
}

type File struct {
	Path    string `json:"path"`
	Lang    string `json:"lang"`
	Lines   int    `json:"lines"`
	Hash    string `json:"hash"`
	Test    bool   `json:"test"`
	Partial bool   `json:"partial"` // tree-sitter reported syntax errors

	top      *Symbol
	syms     []*Symbol
	uses     []Use
	imports  []Import
	vars     map[string]string
	def      string // JS default export / module.exports
	pkg      string // Java package
	mod      string // module key used by the resolver
	bindings map[string]Binding
	stars    []string
	reStars  []string
}

// Binding is a resolved import: an in-repo module (optionally a name in it) or an external package.
type Binding struct{ Mod, Name, Ext string }

type Edge struct {
	From  string  `json:"from"`
	To    string  `json:"to"`
	Type  string  `json:"type"`
	Lines []int   `json:"lines"`
	Count int     `json:"count"`
	Conf  float64 `json:"conf"`
	Via   string  `json:"via"`
}

type Stats struct {
	Files        int            `json:"files"`
	Symbols      int            `json:"symbols"`
	Edges        map[string]int `json:"edges"`
	Langs        map[string]int `json:"langs"`
	Skipped      map[string]int `json:"skipped"`
	PartialFiles int            `json:"partial_files"`
	Calls        map[string]int `json:"calls"` // call sites by resolution outcome
}

type Index struct {
	Repo    string    `json:"repo"`
	Root    string    `json:"root"`
	Commit  string    `json:"commit"`
	Files   []*File   `json:"files"`
	Symbols []*Symbol `json:"symbols"`
	Edges   []Edge    `json:"edges"`
	Stats   Stats     `json:"stats"`
}
