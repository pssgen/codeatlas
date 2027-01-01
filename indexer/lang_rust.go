package main

import "strings"

func (e *ex) visitRust(n *Node) bool {
	f := n.ChildByFieldName
	switch n.Kind() {
	case "line_comment", "block_comment", "attribute_item", "inner_attribute_item":
		return true
	case "use_declaration":
		e.rustUse(f("argument"), "", line(n), strings.HasPrefix(e.text(n), "pub"))
		return true
	case "mod_item":
		b := f("body")
		if b == nil {
			e.imp(Import{Module: "self." + e.field(n, "name"), Alias: e.field(n, "name"), Line: line(n)})
			return true
		}
		s := e.add("namespace", e.field(n, "name"), n, b, "")
		s.Test = s.Test || s.Name == "tests" || s.Name == "test"
		before := len(e.f.syms)
		e.within(s, func() { e.children(b) })
		for _, c := range e.f.syms[before:] {
			c.Test = c.Test || s.Test
		}
		return true
	case "struct_item", "enum_item", "union_item", "trait_item", "type_item":
		kind := strings.TrimSuffix(n.Kind(), "_item")
		if kind == "union" {
			kind = "struct"
		}
		s := e.add(kind, e.field(n, "name"), n, f("body"), "")
		s.Exported = kid(n, "visibility_modifier") != nil
		if kind == "type" {
			s.bases = append(s.bases, e.typ(f("type")))
		}
		for _, b := range kids(f("bounds")) {
			s.bases = append(s.bases, e.typ(b))
		}
		e.within(s, func() {
			e.typeRefs(f("type"))
			if kind == "trait" {
				e.children(f("body"))
				return
			}
			for _, d := range kids(f("body")) {
				if d.Kind() == "field_declaration" {
					s.fields[e.field(d, "name")] = inst(e.typ(d.ChildByFieldName("type")))
				}
				if d.Kind() != "attribute_item" && !strings.Contains(d.Kind(), "comment") {
					for _, t := range kids(d) {
						if !strings.Contains(t.Kind(), "identifier") || t.Kind() == "type_identifier" {
							e.typeRefs(t)
						}
					}
				}
			}
		})
		return true
	case "impl_item":
		t := e.typ(f("type"))
		if t == "" {
			return false
		}
		tr := e.typ(f("trait"))
		e.rustImpl(t, tr, f("body"))
		return true
	case "function_item", "function_signature_item":
		kind := "function"
		if e.scope.isType() && e.scope.Kind != "namespace" {
			kind = "method"
		}
		e.rustFn(kind, n, "")
		return true
	case "const_item", "static_item":
		x := inst(e.typ(f("type")))
		e.bind(e.field(n, "name"), x)
		if e.scope.Kind == "file" {
			s := e.add("constant", e.field(n, "name"), n, nil, "")
			s.Exported = kid(n, "visibility_modifier") != nil
			e.within(s, func() { e.typeRefs(f("type")); e.walk(f("value")) })
			return true
		}
		e.walk(f("value"))
		return true
	case "macro_definition":
		e.add("macro", e.field(n, "name"), n, nil, "")
		return true
	case "macro_invocation":
		if m := f("macro"); m != nil && m.Kind() == "identifier" {
			e.call("", e.text(m), n)
		}
		return true
	case "let_declaration":
		p, t, v := f("pattern"), f("type"), f("value")
		x := inst(e.typ(t))
		if x == "" {
			x = e.path(v)
		}
		e.typeRefs(t)
		e.walk(v)
		if p.Kind() == "mut_pattern" || p.Kind() == "identifier" {
			if p.Kind() != "identifier" {
				p = kid(p, "identifier")
			}
			if p != nil {
				e.bind(e.text(p), x)
			}
		} else {
			e.rustPattern(p)
		}
		e.walk(f("alternative"))
		return true
	case "closure_expression":
		e.closure(func() {
			for _, p := range kids(f("parameters")) {
				if p.Kind() == "parameter" {
					e.bind(e.text(p.ChildByFieldName("pattern")), inst(e.typ(p.ChildByFieldName("type"))))
				} else {
					e.rustPattern(p)
				}
			}
			e.walk(f("body"))
		})
		return true
	case "for_expression":
		e.rustPattern(f("pattern"))
		e.walk(f("value"))
		e.walk(f("body"))
		return true
	case "let_condition", "match_arm":
		e.rustPattern(f("pattern"))
		e.walk(f("value"))
		return true
	case "call_expression":
		e.callee(f("function"))
		e.walk(f("arguments"))
		return true
	case "struct_expression":
		e.typeRefs(f("name"))
		e.walk(f("body"))
		return true
	case "field_expression", "scoped_identifier":
		return e.memberRef(n)
	case "identifier", "type_identifier", "scoped_type_identifier", "shorthand_field_identifier":
		if n.Kind() == "scoped_type_identifier" {
			e.typeRefs(n)
		} else {
			e.ref("", e.text(n), n)
		}
		return true
	}
	return false
}

// rustPattern binds lowercase names as locals and treats the rest as type/variant references.
func (e *ex) rustPattern(n *Node) {
	if n == nil {
		return
	}
	switch n.Kind() {
	case "identifier", "shorthand_field_identifier":
		if t := e.text(n); !upper(t) {
			e.bind(t, "")
		}
		return
	case "scoped_identifier":
		e.memberRef(n)
		return
	}
	for _, k := range kids(n) {
		e.rustPattern(k)
	}
}

func (e *ex) rustImpl(t, tr string, body *Node) {
	for _, c := range kids(body) {
		if c.Kind() != "function_item" {
			if c.Kind() == "macro_invocation" {
				e.walk(c)
			}
			continue
		}
		s := e.rustFn("method", c, t)
		if tr != "" {
			s.Decorators = append(s.Decorators, "impl "+tr)
		}
	}
	if tr != "" {
		e.f.imports = append(e.f.imports, Import{Module: "\x00impl", Name: t, Alias: tr, Line: line(body)})
	}
}

func (e *ex) rustFn(kind string, n *Node, owner string) *Symbol {
	f := n.ChildByFieldName
	s := e.add(kind, e.field(n, "name"), n, f("body"), owner)
	if owner != "" && e.scope.Kind != "file" {
		s.QName = e.scope.QName + "." + owner + "." + s.Name
	}
	s.Exported = kid(n, "visibility_modifier") != nil
	s.ret = inst(e.typ(f("return_type")))
	for p := n.PrevNamedSibling(); p != nil && p.Kind() == "attribute_item"; p = p.PrevNamedSibling() {
		a := strings.Trim(e.text(p), "#[]")
		s.Decorators = append(s.Decorators, a)
		if a == "test" || strings.HasSuffix(a, "::test") {
			s.Test = true
		}
	}
	e.within(s, func() {
		e.typeRefs(f("return_type"))
		for _, p := range kids(f("parameters")) {
			if p.Kind() == "parameter" {
				t := p.ChildByFieldName("type")
				e.typeRefs(t)
				if pat := p.ChildByFieldName("pattern"); pat.Kind() == "identifier" {
					e.bind(e.text(pat), inst(e.typ(t)))
				} else {
					e.rustPattern(pat)
				}
			}
		}
		e.walk(f("body"))
	})
	return s
}

func (e *ex) rustUse(n *Node, prefix string, ln int, pub bool) {
	if n == nil {
		return
	}
	join := func(p string) string {
		if prefix == "" {
			return p
		}
		return prefix + "." + p
	}
	full := func(p, alias string) {
		p = join(p)
		p = strings.TrimSuffix(p, ".self")
		i := strings.LastIndex(p, ".")
		if alias == "" {
			alias = p[i+1:]
		}
		im := Import{Name: p[i+1:], Alias: alias, Reexport: pub, Line: ln}
		if i >= 0 {
			im.Module = p[:i]
		} else {
			im.Module, im.Name = p, ""
		}
		e.imp(im)
	}
	switch n.Kind() {
	case "identifier", "scoped_identifier", "self", "crate", "super":
		full(e.path(n), "")
	case "use_as_clause":
		full(e.path(n.ChildByFieldName("path")), e.field(n, "alias"))
	case "use_wildcard":
		if k := kids(n); len(k) > 0 {
			e.imp(Import{Module: join(e.path(k[0])), Star: true, Reexport: pub, Line: ln})
		}
	case "scoped_use_list":
		p := e.path(n.ChildByFieldName("path"))
		if p != "" {
			p = join(p)
		}
		for _, k := range kids(n.ChildByFieldName("list")) {
			e.rustUse(k, p, ln, pub)
		}
	case "use_list":
		for _, k := range kids(n) {
			e.rustUse(k, prefix, ln, pub)
		}
	}
}
