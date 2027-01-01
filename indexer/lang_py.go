package main

import (
	"regexp"
	"strings"
)

func (e *ex) docstring(block *Node) string {
	for _, c := range kids(block) {
		if c.Kind() == "comment" {
			continue
		}
		if c.Kind() == "expression_statement" {
			if s := kid(c, "string"); s != nil {
				return tidyDoc(e.text(kid(s, "string_content")))
			}
		}
		break
	}
	return ""
}

func (e *ex) visitPy(n *Node) bool {
	f := n.ChildByFieldName
	switch n.Kind() {
	case "comment":
		return true
	case "import_statement", "future_import_statement":
		for _, c := range kids(n) {
			if c.Kind() == "aliased_import" {
				e.imp(Import{Module: e.field(c, "name"), Alias: e.field(c, "alias"), Line: line(n)})
			} else if c.Kind() == "dotted_name" && n.Kind() == "import_statement" {
				e.imp(Import{Module: e.text(c), Line: line(n)})
			}
		}
		return true
	case "import_from_statement":
		mod, m := e.field(n, "module_name"), f("module_name")
		for _, c := range kids(n) {
			switch {
			case c.Id() == m.Id():
			case c.Kind() == "wildcard_import":
				e.imp(Import{Module: mod, Star: true, Line: line(n)})
			case c.Kind() == "aliased_import":
				e.imp(Import{Module: mod, Name: e.field(c, "name"), Alias: e.field(c, "alias"), Line: line(n)})
			case c.Kind() == "dotted_name":
				e.imp(Import{Module: mod, Name: e.text(c), Alias: e.text(c), Line: line(n)})
			}
		}
		return true
	case "decorated_definition":
		if !e.pyOverload(n) {
			e.pyDef(f("definition"), n)
		}
		return true
	case "class_definition", "function_definition":
		e.pyDef(n, n)
		return true
	case "lambda":
		e.closure(func() {
			e.pyParams(f("parameters"), nil)
			e.walk(f("body"))
		})
		return true
	case "assignment":
		l, t, v := f("left"), f("type"), f("right")
		x := inst(e.typ(t))
		if x == "" {
			x = e.path(v)
		}
		e.typeRefs(t)
		switch l.Kind() {
		case "identifier":
			name := e.text(l)
			if e.scope.isType() {
				e.scope.fields[name] = x
			} else {
				e.bind(name, x)
			}
			if p := n.Parent(); e.scope.Kind == "file" && p.Kind() == "expression_statement" && p.Parent().Kind() == "module" && e.dup[e.repo+":"+e.f.Path+"#"+name] == 0 {
				kind := "variable"
				if name == strings.ToUpper(name) {
					kind = "constant"
				}
				s := e.add(kind, name, n, nil, "")
				s.Exported = !strings.HasPrefix(name, "_")
				e.within(s, func() { e.walk(v) })
				return true
			}
		case "attribute":
			if o := e.field(l, "object"); o == "self" || o == "cls" {
				if c := enclosingType(e.scope); c != nil {
					name := e.field(l, "attribute")
					if x != "" && !strings.Contains(x, "()") { // self.x = param
						if px, ok := e.scope.locals[x]; ok {
							x = px
						}
					}
					if c.fields[name] == "" {
						c.fields[name] = x
					}
				}
			} else {
				e.walk(l)
			}
		default:
			e.pyTargets(l)
		}
		e.walk(v)
		return true
	case "for_statement", "for_in_clause":
		e.pyTargets(f("left"))
		for _, c := range kids(n) {
			if c.Id() != f("left").Id() {
				e.walk(c)
			}
		}
		return true
	case "as_pattern":
		if k := kids(n); len(k) == 2 {
			e.walk(k[0])
			if a := kids(k[1]); len(a) > 0 {
				x := e.path(k[0])
				if n.Parent().Kind() == "except_clause" {
					x = inst(x)
				}
				e.bind(e.text(a[0]), x)
			}
			return true
		}
	case "call":
		e.callee(f("function"))
		e.walk(f("arguments"))
		return true
	case "keyword_argument":
		e.walk(f("value"))
		return true
	case "attribute":
		return e.memberRef(n)
	case "identifier":
		e.ref("", e.text(n), n)
		return true
	}
	return false
}

// pyOverload reports whether n only declares one signature of a function that is defined further down. Such declarations
// are folded into the definition: they hold no code, and a graph that shows both shows one function twice.
func (e *ex) pyOverload(n *Node) bool {
	marked := false
	for _, c := range kids(n) {
		if c.Kind() == "decorator" && overloadRe.MatchString(e.text(c)) {
			marked = true
		}
	}
	if !marked {
		return false
	}
	name := e.field(n.ChildByFieldName("definition"), "name")
	for s := n.NextNamedSibling(); s != nil; s = s.NextNamedSibling() {
		d := s
		if s.Kind() == "decorated_definition" {
			d = s.ChildByFieldName("definition")
		}
		if d != nil && d.Kind() == "function_definition" && e.field(d, "name") == name {
			return true // another signature or the definition itself
		}
	}
	return false
}

var overloadRe = regexp.MustCompile(`^@\s*([\w.]+\.)?overload\b`)

func (e *ex) pyTargets(n *Node) {
	if n == nil {
		return
	}
	if n.Kind() == "identifier" {
		e.bind(e.text(n), "")
		return
	}
	if strings.HasSuffix(n.Kind(), "pattern") || strings.HasSuffix(n.Kind(), "_list") || n.Kind() == "tuple" {
		for _, k := range kids(n) {
			e.pyTargets(k)
		}
	}
}

// lexUp moves to the enclosing scope. Detached methods (Go, Rust) continue at their type.
func lexUp(s *Symbol) *Symbol {
	if s.Kind != "frame" && s.parent != nil && (s.up == nil || s.up.Kind != "frame") {
		return s.parent
	}
	return s.up
}

func enclosingType(s *Symbol) *Symbol {
	for ; s != nil; s = lexUp(s) {
		if s.isType() {
			return s
		}
	}
	return nil
}

func (e *ex) pyDef(d, outer *Node) {
	f := d.ChildByFieldName
	name, body := e.field(d, "name"), f("body")
	kind := "class"
	if d.Kind() == "function_definition" {
		if kind = "function"; e.scope.isType() {
			kind = "method"
		}
	}
	s := e.add(kind, name, outer, body, "")
	s.Exported = !strings.HasPrefix(name, "_") || strings.HasPrefix(name, "__")
	if doc := e.docstring(body); doc != "" {
		s.Doc = doc
	}
	e.within(s, func() {
		for _, c := range kids(outer) {
			if c.Kind() == "decorator" {
				s.Decorators = append(s.Decorators, strings.TrimPrefix(e.text(c), "@"))
				e.children(c)
			}
		}
		if kind == "class" {
			for _, b := range kids(f("superclasses")) {
				if b.Kind() == "keyword_argument" {
					e.walk(b)
				} else if p := e.typ(b); p != "" {
					s.bases = append(s.bases, p)
				}
			}
		} else {
			s.ret = inst(e.typ(f("return_type")))
			e.typeRefs(f("return_type"))
			e.pyParams(f("parameters"), s)
		}
		e.children(body)
	})
	if kind != "class" {
		for _, d := range s.Decorators {
			if s.parent != nil && s.parent.isType() && (d == "property" || strings.HasSuffix(d, "cached_property")) {
				s.parent.fields[name] = s.ret
			}
		}
	}
}

func (e *ex) pyParams(l *Node, s *Symbol) {
	for _, p := range kids(l) {
		switch p.Kind() {
		case "identifier":
			e.bind(e.text(p), "")
		case "typed_parameter":
			t := p.ChildByFieldName("type")
			e.typeRefs(t)
			if k := kids(p); k[0].Kind() == "identifier" {
				e.bind(e.text(k[0]), inst(e.typ(t)))
			} else if k := kids(k[0]); len(k) > 0 { // *args / **kwargs
				e.bind(e.text(k[0]), "")
			}
		case "default_parameter", "typed_default_parameter":
			t := p.ChildByFieldName("type")
			e.typeRefs(t)
			e.walk(p.ChildByFieldName("value"))
			e.bind(e.field(p, "name"), inst(e.typ(t)))
		default:
			if k := kids(p); len(k) > 0 {
				e.bind(e.text(k[0]), "")
			}
		}
	}
}
