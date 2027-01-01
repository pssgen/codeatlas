package main

import "strings"

func (e *ex) visitJava(n *Node) bool {
	f := n.ChildByFieldName
	switch n.Kind() {
	case "line_comment", "block_comment":
		return true
	case "package_declaration":
		if k := kid(n, "scoped_identifier", "identifier"); k != nil {
			e.f.pkg = e.text(k)
		}
		return true
	case "import_declaration":
		p := e.text(kid(n, "scoped_identifier", "identifier"))
		if kid(n, "asterisk") != nil {
			e.imp(Import{Module: p, Star: true, Line: line(n)})
		} else if i := strings.LastIndex(p, "."); i > 0 {
			e.imp(Import{Module: p[:i], Name: p[i+1:], Alias: p[i+1:], Line: line(n)})
		}
		return true
	case "class_declaration", "interface_declaration", "enum_declaration", "record_declaration", "annotation_type_declaration":
		kind := strings.TrimSuffix(n.Kind(), "_declaration")
		if kind == "annotation_type" {
			kind = "interface"
		}
		s := e.add(kind, e.field(n, "name"), n, f("body"), "")
		e.javaMods(s, n)
		for _, c := range kids(n) {
			switch c.Kind() {
			case "superclass":
				s.bases = append(s.bases, e.typ(kids(c)[0]))
			case "super_interfaces", "extends_interfaces":
				for _, t := range kids(kid(c, "type_list")) {
					s.bases = append(s.bases, e.typ(t))
				}
			}
		}
		e.within(s, func() {
			for _, p := range kids(f("parameters")) { // record components
				s.fields[e.field(p, "name")] = inst(e.typ(p.ChildByFieldName("type")))
				e.typeRefs(p.ChildByFieldName("type"))
			}
			e.children(f("body"))
		})
		return true
	case "method_declaration", "constructor_declaration", "compact_constructor_declaration":
		s := e.add("method", e.field(n, "name"), n, f("body"), "")
		e.javaMods(s, n)
		s.ret = inst(e.typ(f("type")))
		e.within(s, func() {
			e.typeRefs(f("type"))
			for _, p := range kids(f("parameters")) {
				t := p.ChildByFieldName("type")
				e.typeRefs(t)
				if nm := p.ChildByFieldName("name"); nm != nil {
					e.bind(e.text(nm), inst(e.typ(t)))
				}
			}
			e.walk(f("body"))
		})
		return true
	case "field_declaration", "local_variable_declaration", "constant_declaration":
		t := f("type")
		e.typeRefs(t)
		for _, d := range kids(n) {
			if d.Kind() != "variable_declarator" {
				continue
			}
			x := inst(e.typ(t))
			if x == "" || x == "var()" {
				x = e.path(d.ChildByFieldName("value"))
			}
			if n.Kind() == "local_variable_declaration" {
				e.bind(e.field(d, "name"), x)
			} else {
				e.scope.fields[e.field(d, "name")] = x
			}
			e.walk(d.ChildByFieldName("value"))
		}
		return true
	case "enhanced_for_statement", "resource", "catch_formal_parameter", "instanceof_expression":
		if nm := f("name"); nm != nil {
			t := f("type")
			if t == nil {
				t = f("right")
			}
			e.typeRefs(t)
			x := inst(e.typ(t))
			if x == "var()" {
				x = e.path(f("value"))
			}
			e.bind(e.text(nm), x)
			for _, k := range []string{"value", "left", "body"} {
				e.walk(f(k))
			}
			return true
		}
	case "lambda_expression":
		e.closure(func() {
			ps := f("parameters")
			if ps.Kind() == "identifier" {
				e.bind(e.text(ps), "")
			}
			for _, p := range kids(ps) {
				if p.Kind() == "identifier" {
					e.bind(e.text(p), "")
				} else {
					e.bind(e.field(p, "name"), inst(e.typ(p.ChildByFieldName("type"))))
				}
			}
			e.walk(f("body"))
		})
		return true
	case "method_invocation":
		o := f("object")
		recv := ""
		if o != nil {
			if recv = e.path(o); recv == "" {
				recv = "?"
			}
			e.walk(o)
		}
		e.call(recv, e.field(n, "name"), n)
		e.walk(f("arguments"))
		return true
	case "object_creation_expression":
		if t := e.typ(f("type")); t != "" {
			i := strings.LastIndex(t, ".")
			if i < 0 {
				e.call("", t, n)
			} else {
				e.call(t[:i], t[i+1:], n)
			}
		}
		e.walk(f("arguments"))
		if b := kid(n, "class_body"); b != nil {
			e.children(b)
		}
		return true
	case "method_reference":
		if k := kids(n); len(k) == 2 {
			if p := e.path(k[0]); p != "" {
				e.ref(p, e.text(k[1]), n)
			}
		}
		e.children(n)
		return true
	case "field_access":
		return e.memberRef(n)
	case "modifiers":
		return true
	case "identifier", "type_identifier":
		e.ref("", e.text(n), n)
		return true
	}
	return false
}

func (e *ex) javaMods(s *Symbol, n *Node) {
	m := kid(n, "modifiers")
	s.Exported = m != nil && strings.Contains(e.text(m), "public")
	for _, a := range kids(m) {
		if strings.Contains(a.Kind(), "annotation") {
			s.Decorators = append(s.Decorators, strings.TrimPrefix(e.text(a), "@"))
			e.within(s, func() { e.ref("", e.field(a, "name"), a) })
		}
	}
}
