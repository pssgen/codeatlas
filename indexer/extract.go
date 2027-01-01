package main

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"regexp"
	"runtime"
	"strings"
	"unsafe"

	ts "github.com/tree-sitter/go-tree-sitter"
	tsgo "github.com/tree-sitter/tree-sitter-go/bindings/go"
	tsjava "github.com/tree-sitter/tree-sitter-java/bindings/go"
	tsjs "github.com/tree-sitter/tree-sitter-javascript/bindings/go"
	tspy "github.com/tree-sitter/tree-sitter-python/bindings/go"
	tsrust "github.com/tree-sitter/tree-sitter-rust/bindings/go"
	tsts "github.com/tree-sitter/tree-sitter-typescript/bindings/go"
)

type Node = ts.Node

var grammars = map[string]func() unsafe.Pointer{
	"go": tsgo.Language, "python": tspy.Language, "javascript": tsjs.Language,
	"typescript": tsts.LanguageTypescript, "tsx": tsts.LanguageTSX, "java": tsjava.Language, "rust": tsrust.Language,
}

// ex walks one syntax tree, recording definitions, imports, uses and local type facts.
type ex struct {
	repo  string
	src   []byte
	f     *File
	scope *Symbol
	dup   map[string]int
	visit func(*Node) bool // returns true when it handled the node and its children
	cover [][2]uint        // byte ranges owned by top-level symbols
}

func hash(b []byte) string { h := sha256.Sum256(b); return hex.EncodeToString(h[:8]) }

func extract(repo, path string, src []byte) (f *File, err error) {
	lang := langByExt[strings.ToLower(path[strings.LastIndex(path, "."):])]
	f = &File{Path: path, Lang: lang, Hash: hash(src), Lines: strings.Count(string(src), "\n") + 1, Test: isTest(path),
		vars: map[string]string{}, bindings: map[string]Binding{}}
	if strings.HasSuffix(string(src), "\n") {
		f.Lines--
	}
	f.Lines = max(f.Lines, 1)
	e := &ex{repo: repo, src: src, f: f, dup: map[string]int{}}
	base := path[strings.LastIndex(path, "/")+1:]
	f.top = &Symbol{ID: repo + ":" + path + "#", Name: base, QName: path, Kind: "file", Path: path, Lang: lang, Start: 1,
		End: f.Lines, Test: f.Test, file: f, locals: map[string]string{}, fields: map[string]string{}}
	e.scope = f.top
	f.syms = append(f.syms, f.top)
	if lang == "markdown" {
		e.markdown()
		return f, nil
	}
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("%s: %v", path, r)
		}
	}()
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	defer resetArena() // runs after the tree and the parser are closed
	p := ts.NewParser()
	defer p.Close()
	if err := p.SetLanguage(ts.NewLanguage(grammars[lang]())); err != nil {
		return nil, err
	}
	tree := p.Parse(src, nil)
	if tree == nil {
		return nil, fmt.Errorf("%s: parser returned no tree", path)
	}
	defer tree.Close()
	root := tree.RootNode()
	f.Partial = root.HasError()
	switch lang {
	case "go":
		e.visit = e.visitGo
	case "python":
		e.visit = e.visitPy
		if c := root.NamedChild(0); c != nil {
			f.top.Doc = e.docstring(root)
		}
	case "java":
		e.visit = e.visitJava
	case "rust":
		e.visit = e.visitRust
	default:
		e.visit = e.visitJS
	}
	if f.top.Doc == "" {
		f.top.Doc = e.headComment(root)
	}
	e.children(root)
	e.glue()
	return f, nil
}

// glue stores the code that no top-level symbol owns, so scripts and wiring code stay searchable.
func (e *ex) glue() {
	var b strings.Builder
	pos := uint(0)
	for _, r := range e.cover {
		if r[0] > pos {
			b.Write(e.src[pos:r[0]])
		}
		pos = max(pos, r[1])
	}
	if pos < uint(len(e.src)) {
		b.Write(e.src[pos:])
	}
	e.f.top.Code = clean(regexp.MustCompile(`\n\s*\n+`).ReplaceAllString(b.String(), "\n"))
	e.f.top.Hash = hash([]byte(e.f.top.Code + e.f.top.Doc))
}

func clean(s string) string { return strings.ReplaceAll(strings.ToValidUTF8(s, "?"), "\x00", "") }

func (e *ex) walk(n *Node) {
	if n != nil && !e.visit(n) {
		e.children(n)
	}
}
func (e *ex) children(n *Node) {
	for i := uint(0); i < n.NamedChildCount(); i++ {
		e.walk(n.NamedChild(i))
	}
}
func (e *ex) text(n *Node) string {
	if n == nil {
		return ""
	}
	return clean(string(e.src[n.StartByte():n.EndByte()]))
}
func (e *ex) field(n *Node, name string) string { return e.text(n.ChildByFieldName(name)) }

func line(n *Node) int { return int(n.StartPosition().Row) + 1 }

// kid returns the first named child of one of the given kinds.
func kid(n *Node, kinds ...string) *Node {
	if n == nil {
		return nil
	}
	for i := uint(0); i < n.NamedChildCount(); i++ {
		c := n.NamedChild(i)
		for _, k := range kinds {
			if c.Kind() == k {
				return c
			}
		}
	}
	return nil
}
func kids(n *Node) (out []*Node) {
	if n == nil {
		return
	}
	for i := uint(0); i < n.NamedChildCount(); i++ {
		out = append(out, n.NamedChild(i))
	}
	return
}

var ws = regexp.MustCompile(`\s+`)

// add records a definition spanning node n whose body is body (may be nil).
func (e *ex) add(kind, name string, n, body *Node, owner string) *Symbol {
	parent := named(e.scope)
	q := name
	if parent.Kind != "file" {
		q = parent.QName + "." + name
	} else {
		parent = nil
		if owner != "" {
			q = owner + "." + name
		}
	}
	end := n.EndByte()
	if body != nil {
		end = body.StartByte()
	}
	sig := strings.TrimSpace(ws.ReplaceAllString(clean(string(e.src[n.StartByte():max(end, n.StartByte())])), " "))
	if r := []rune(sig); len(r) > 300 {
		sig = string(r[:300]) + "…"
	}
	code := e.text(n)
	id := e.repo + ":" + e.f.Path + "#" + q
	if e.dup[id]++; e.dup[id] > 1 {
		id = fmt.Sprintf("%s~%d", id, e.dup[id])
	}
	endLine := int(n.EndPosition().Row) + 1
	if n.EndPosition().Column == 0 && endLine > line(n) {
		endLine--
	}
	s := &Symbol{ID: id, Name: name, QName: q, Kind: kind, Path: e.f.Path, Lang: e.f.Lang, Start: line(n), End: endLine,
		Signature: sig, Code: code, Test: e.f.Test, parent: parent, up: e.scope, owner: owner, file: e.f,
		locals: map[string]string{}, fields: map[string]string{}}
	s.Doc = e.leadingComment(n)
	s.Hash = hash([]byte(s.Doc + code))
	e.f.syms = append(e.f.syms, s)
	if parent == nil {
		e.cover = append(e.cover, [2]uint{n.StartByte(), n.EndByte()})
	}
	return s
}

// named skips closure frames to reach the enclosing named symbol.
func named(s *Symbol) *Symbol {
	for s.Kind == "frame" {
		s = s.up
	}
	return s
}

// closure gives an anonymous function its own variable scope; its uses still belong to the enclosing symbol.
func (e *ex) closure(fn func()) {
	e.within(&Symbol{Kind: "frame", up: e.scope, file: e.f, locals: map[string]string{}, fields: map[string]string{}}, fn)
}

func (e *ex) within(s *Symbol, fn func()) {
	old := e.scope
	e.scope = s
	fn()
	e.scope = old
}

var commentMark = regexp.MustCompile(`(?m)^\s*(///?!?|/\*\*?|\*/|\*|#)\s?|\s*\*/\s*$`)

// leadingComment returns the comment block that ends on the line directly above n.
func (e *ex) leadingComment(n *Node) string {
	var parts []string
	for p := n.Parent(); p != nil && (p.Kind() == "export_statement" || p.Kind() == "lexical_declaration" || p.Kind() == "type_declaration"); p = n.Parent() {
		n = p
	}
	row := n.StartPosition().Row
	for c := n.PrevSibling(); c != nil; c = c.PrevSibling() {
		if c.Kind() == "attribute_item" { // Rust #[derive]
			row = c.StartPosition().Row
			continue
		}
		end := c.EndPosition()
		gap := end.Row + 1
		if end.Column == 0 { // Rust doc comments include their newline
			gap = end.Row
		}
		if !strings.Contains(c.Kind(), "comment") || gap != row || (c.PrevSibling() != nil && c.PrevSibling().EndPosition().Row == c.StartPosition().Row && c.PrevSibling().EndPosition().Column != 0) {
			break
		}
		parts = append([]string{e.text(c)}, parts...)
		row = c.StartPosition().Row
	}
	return tidyDoc(strings.Join(parts, "\n"))
}

func (e *ex) headComment(root *Node) string {
	c := root.Child(0)
	var parts []string
	for c != nil && strings.Contains(c.Kind(), "comment") {
		if t := e.text(c); !strings.HasPrefix(t, "//go:build") && !strings.HasPrefix(t, "// +build") && !strings.HasPrefix(t, "#!") {
			parts = append(parts, t)
		}
		c = c.NextSibling()
	}
	d := tidyDoc(strings.Join(parts, "\n"))
	if l := strings.ToLower(d); strings.Contains(l, "copyright") || strings.Contains(l, "license") {
		return ""
	}
	return d
}

func tidyDoc(s string) string {
	s = strings.TrimSpace(commentMark.ReplaceAllString(s, ""))
	if r := []rune(s); len(r) > 1500 {
		s = string(r[:1500]) + "…"
	}
	return s
}

func (e *ex) call(recv, name string, n *Node) {
	if name != "" {
		e.f.uses = append(e.f.uses, Use{named(e.scope), e.scope, recv, name, line(n), true})
	}
}
func (e *ex) ref(recv, name string, n *Node) {
	if len(name) > 1 {
		e.f.uses = append(e.f.uses, Use{named(e.scope), e.scope, recv, name, line(n), false})
	}
}

// bind records what is known about a variable; "" means "a local of unknown type" and still shadows globals.
func (e *ex) bind(name, expr string) {
	if name == "" || name == "_" {
		return
	}
	m := e.scope.locals
	if e.scope.Kind == "file" {
		m = e.f.vars
	}
	if old, ok := m[name]; ok && old != "" && expr == "" {
		return
	}
	m[name] = expr
}

func (e *ex) imp(i Import) { e.f.imports = append(e.f.imports, i) }

func inst(t string) string {
	if t == "" {
		return ""
	}
	return t + "()"
}

func dot(a, b string) string {
	if a == "" || b == "" {
		return ""
	}
	return a + "." + b
}

// path renders an expression as a dotted access path ("a.b().c"), or "" when it is not one.
func (e *ex) path(n *Node) string {
	if n == nil {
		return ""
	}
	f := n.ChildByFieldName
	switch n.Kind() {
	case "identifier", "type_identifier", "field_identifier", "property_identifier", "package_identifier", "this", "self",
		"super", "crate", "shorthand_property_identifier", "private_property_identifier":
		return e.text(n)
	case "selector_expression":
		return dot(e.path(f("operand")), e.path(f("field")))
	case "attribute":
		return dot(e.path(f("object")), e.path(f("attribute")))
	case "member_expression":
		return dot(e.path(f("object")), e.path(f("property")))
	case "field_expression":
		return dot(e.path(f("value")), e.path(f("field")))
	case "field_access":
		return dot(e.path(f("object")), e.path(f("field")))
	case "scoped_identifier", "scoped_type_identifier":
		if p := f("path"); p != nil {
			return dot(e.path(p), e.path(f("name")))
		}
		if p := f("scope"); p != nil {
			return dot(e.path(p), e.path(f("name")))
		}
		if k := kids(n); len(k) == 2 { // Java scoped_type_identifier has no fields
			return dot(e.path(k[0]), e.path(k[1]))
		}
		return e.path(f("name"))
	case "qualified_type":
		return dot(e.field(n, "package"), e.field(n, "name"))
	case "nested_type_identifier":
		return dot(e.path(f("module")), e.field(n, "name"))
	case "call_expression", "call":
		return inst(e.path(f("function")))
	case "method_invocation":
		if f("object") != nil {
			return inst(dot(e.path(f("object")), e.field(n, "name")))
		}
		return inst(e.field(n, "name"))
	case "new_expression":
		return inst(e.path(f("constructor")))
	case "object_creation_expression", "composite_literal":
		return inst(e.typ(f("type")))
	case "struct_expression":
		return inst(e.typ(f("name")))
	case "unary_expression":
		if strings.HasPrefix(e.text(n), "&") {
			return e.path(f("operand"))
		}
	case "generic_function":
		return e.path(f("function"))
	case "as_expression", "satisfies_expression":
		if k := kids(n); len(k) == 2 {
			return inst(e.typ(k[1]))
		}
	case "type_assertion_expression", "cast_expression":
		return inst(e.typ(f("type")))
	case "parenthesized_expression", "await", "await_expression", "non_null_expression", "try_expression", "reference_expression":
		if k := kids(n); len(k) > 0 {
			return e.path(k[len(k)-1])
		}
	case "generic_type":
		return e.typ(n)
	}
	return ""
}

// wrappers are generic types whose methods are, in practice, reached through to the wrapped type.
var wrappers = map[string]bool{"Optional": true, "Promise": true, "Awaitable": true, "Coroutine": true, "Box": true, "Arc": true,
	"Rc": true, "Option": true, "Result": true, "Annotated": true, "ClassVar": true, "Final": true, "Readonly": true, "Partial": true, "Self": false}

// typ renders a type node as a dotted name, seeing through pointers, nullability and common wrappers.
func (e *ex) typ(n *Node) string {
	if n == nil {
		return ""
	}
	switch n.Kind() {
	case "type_identifier", "identifier", "qualified_type", "attribute", "scoped_type_identifier", "nested_type_identifier", "member_expression", "scoped_identifier":
		return e.path(n)
	case "pointer_type", "parenthesized_type", "type", "type_annotation":
		for _, k := range kids(n) {
			if t := e.typ(k); t != "" {
				return t
			}
		}
	case "reference_type":
		return e.typ(n.ChildByFieldName("type"))
	case "parameter_list": // Go multi-value result: the first value is the interesting one
		if k := kids(n); len(k) > 0 {
			return e.typ(k[0].ChildByFieldName("type"))
		}
	case "string":
		if s := strings.Trim(e.text(n), `"'`); regexp.MustCompile(`^[\w.]+$`).MatchString(s) {
			return s
		}
	case "generic_type", "subscript":
		k := kids(n)
		if len(k) == 0 {
			return ""
		}
		name := e.typ(k[0])
		if wrappers[name[strings.LastIndex(name, ".")+1:]] && len(k) > 1 {
			arg := k[1]
			if a := kids(arg); len(a) > 0 && strings.HasPrefix(arg.Kind(), "type_") && arg.Kind() != "type_identifier" {
				arg = a[0]
			}
			return e.typ(arg)
		}
		return name
	case "union_type", "binary_operator":
		for _, k := range kids(n) {
			if t := e.typ(k); t != "" && t != "None" && t != "null" && t != "undefined" {
				return t
			}
		}
	}
	return ""
}

// typeRefs records every named type mentioned under n as a reference.
func (e *ex) typeRefs(n *Node) {
	if n == nil {
		return
	}
	switch n.Kind() {
	case "type_identifier", "identifier":
		e.ref("", e.text(n), n)
		return
	case "qualified_type", "attribute", "nested_type_identifier", "scoped_type_identifier":
		if p := e.path(n); p != "" {
			if i := strings.LastIndex(p, "."); i > 0 {
				e.ref(p[:i], p[i+1:], n)
			}
			return
		}
	case "string":
		if t := e.typ(n); t != "" && !strings.Contains(t, ".") {
			e.ref("", t, n)
		}
		return
	}
	for _, k := range kids(n) {
		e.typeRefs(k)
	}
}

// memberRef records a non-call mention such as `handlers.index` and reports whether it was one.
func (e *ex) memberRef(n *Node) bool {
	p := e.path(n)
	if p == "" || strings.Contains(p, "()") {
		return false
	}
	i := strings.LastIndex(p, ".")
	if i < 0 {
		return false
	}
	e.ref(p[:i], p[i+1:], n)
	if j := strings.Index(p, "."); j > 0 {
		e.ref("", p[:j], n)
	}
	return true
}

var headingRe = regexp.MustCompile(`^#{1,6}\s+(.+?)\s*#*$`)

// markdown turns each heading section into a searchable "doc" symbol.
func (e *ex) markdown() {
	lines := strings.Split(strings.ReplaceAll(clean(string(e.src)), "\r\n", "\n"), "\n")
	start, title, fence := 0, e.f.top.Name, false
	flush := func(end int) {
		code := strings.TrimSpace(strings.Join(lines[start:end], "\n"))
		if code == "" {
			return
		}
		id := e.repo + ":" + e.f.Path + "#" + title
		if e.dup[id]++; e.dup[id] > 1 {
			id = fmt.Sprintf("%s~%d", id, e.dup[id])
		}
		last := end
		for last > start+1 && strings.TrimSpace(lines[last-1]) == "" {
			last--
		}
		e.f.syms = append(e.f.syms, &Symbol{ID: id, Name: title, QName: title, Kind: "doc", Path: e.f.Path, Lang: "markdown",
			Start: start + 1, End: last, Code: code, Hash: hash([]byte(code)), Test: e.f.Test, file: e.f})
	}
	for i, l := range lines {
		if strings.HasPrefix(strings.TrimSpace(l), "```") {
			fence = !fence
		}
		if m := headingRe.FindStringSubmatch(l); m != nil && !fence {
			flush(i)
			start, title = i, m[1]
		}
	}
	flush(len(lines))
	e.f.top.Hash = e.f.Hash
}
