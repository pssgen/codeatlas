package main

import (
	"strings"
	"unicode"
)

func upper(s string) bool { return s != "" && unicode.IsUpper([]rune(s)[0]) }

func (e *ex) visitGo(n *Node) bool {
	f := n.ChildByFieldName
	switch n.Kind() {
	case "package_clause", "comment":
		return true
	case "import_spec":
		i := Import{Module: strings.Trim(e.field(n, "path"), "\"`"), Alias: e.field(n, "name"), Line: line(n)}
		i.Star = i.Alias == "."
		e.imp(i)
		return true
	case "function_declaration", "method_declaration":
		name, kind, owner := e.field(n, "name"), "function", ""
		if r := f("receiver"); r != nil {
			kind, owner = "method", e.typ(kid(r, "parameter_declaration").ChildByFieldName("type"))
		}
		s := e.add(kind, name, n, f("body"), owner)
		s.Exported, s.ret, s.shape = upper(name), inst(e.typ(f("result"))), e.goShape(n)
		e.within(s, func() {
			if r := f("receiver"); r != nil {
				e.goParams(r)
			}
			e.goParams(f("parameters"))
			if r := f("result"); r != nil && r.Kind() == "parameter_list" {
				e.goParams(r)
			} else {
				e.typeRefs(r)
			}
			e.walk(f("body"))
		})
		return true
	case "func_literal":
		// closures are part of the enclosing symbol
		e.closure(func() {
			e.goParams(f("parameters"))
			e.walk(f("body"))
		})
		return true
	case "type_spec", "type_alias":
		t := f("type")
		kind := map[string]string{"struct_type": "struct", "interface_type": "interface"}[t.Kind()]
		if kind == "" {
			kind = "type"
		}
		s := e.add(kind, e.field(n, "name"), n, nil, "")
		s.Exported = upper(s.Name)
		if kind == "type" {
			s.Signature = clean("type " + e.text(n))
			if n.Kind() == "type_alias" {
				s.bases = append(s.bases, e.typ(t))
			}
		} else {
			s.Signature = "type " + s.Name + " " + kind
		}
		e.within(s, func() {
			if kind == "struct" {
				for _, d := range kids(kid(t, "field_declaration_list")) {
					if d.Kind() != "field_declaration" {
						continue
					}
					ft := d.ChildByFieldName("type")
					e.typeRefs(ft)
					tn, named := e.typ(ft), false
					for _, c := range kids(d) {
						if c.Kind() == "field_identifier" {
							s.fields[e.text(c)], named = inst(tn), true
						}
					}
					if !named && tn != "" {
						s.bases = append(s.bases, tn)
						s.fields[tn[strings.LastIndex(tn, ".")+1:]] = inst(tn)
					}
				}
			} else if kind == "interface" {
				for _, m := range kids(t) {
					switch m.Kind() {
					case "method_elem":
						ms := e.add("method", e.field(m, "name"), m, nil, "")
						ms.Exported, ms.ret, ms.shape = upper(ms.Name), inst(e.typ(m.ChildByFieldName("result"))), e.goShape(m)
						e.typeRefs(m.ChildByFieldName("parameters"))
						e.typeRefs(m.ChildByFieldName("result"))
					case "type_elem":
						if k := kids(m); len(k) == 1 {
							s.bases = append(s.bases, e.typ(k[0]))
							e.typeRefs(k[0])
						}
					}
				}
			} else {
				e.typeRefs(t)
			}
		})
		return true
	case "const_spec", "var_spec":
		t, v := f("type"), f("value")
		var names []string
		for _, c := range kids(n) {
			if c.Kind() == "identifier" {
				names = append(names, e.text(c))
			}
		}
		vals := kids(v)
		for i, name := range names {
			x := inst(e.typ(t))
			if x == "" && i < len(vals) {
				x = e.path(vals[i])
			} else if x == "" && len(vals) == 1 && i == 0 {
				x = e.path(vals[0])
			}
			e.bind(name, x)
			if e.scope.Kind == "file" && name != "_" {
				s := e.add(map[string]string{"const_spec": "constant", "var_spec": "variable"}[n.Kind()], name, n, nil, "")
				s.Exported = upper(name)
				if i == 0 {
					e.within(s, func() { e.typeRefs(t); e.walk(v) })
				}
			}
		}
		if e.scope.Kind != "file" {
			e.typeRefs(t)
			e.walk(v)
		}
		return true
	case "short_var_declaration":
		l, r := kids(f("left")), kids(f("right"))
		for i, c := range l {
			x := ""
			if i < len(r) && (len(l) == len(r) || i == 0) {
				x = e.path(r[i])
			}
			e.bind(e.text(c), x)
		}
		e.walk(f("right"))
		return true
	case "range_clause":
		if l := f("left"); l != nil {
			for _, c := range kids(l) {
				if c.Kind() == "identifier" {
					e.bind(e.text(c), "")
				}
			}
		}
		e.walk(f("right"))
		return true
	case "call_expression":
		e.callee(f("function"))
		e.typeRefs(f("type_arguments"))
		e.walk(f("arguments"))
		return true
	case "composite_literal":
		e.typeRefs(f("type"))
		e.walk(f("body"))
		return true
	case "keyed_element":
		k := kids(n)
		if len(k) == 2 { // the key is a field name, not a reference
			if kk := kids(k[0]); len(kk) == 1 && kk[0].Kind() != "identifier" {
				e.walk(k[0])
			}
			e.walk(k[1])
			return true
		}
	case "selector_expression":
		return e.memberRef(n)
	case "identifier":
		e.ref("", e.text(n), n)
		return true
	case "type_identifier", "qualified_type":
		e.typeRefs(n)
		return true
	}
	return false
}

// callee records the call target and walks whatever the callee expression itself evaluates.
func (e *ex) callee(fn *Node) {
	if fn == nil {
		return
	}
	switch fn.Kind() {
	case "parenthesized_expression", "generic_function", "type_instantiation_expression", "instantiation_expression":
		if k := kids(fn); len(k) > 0 {
			e.callee(k[0])
			for _, x := range k[1:] {
				e.typeRefs(x)
			}
		}
		return
	case "identifier", "super":
		e.call("", e.text(fn), fn)
		return
	case "selector_expression", "attribute", "member_expression", "field_expression", "scoped_identifier":
		var obj, name *Node
		for _, k := range []string{"operand", "object", "value", "path"} {
			if obj = fn.ChildByFieldName(k); obj != nil {
				break
			}
		}
		for _, k := range []string{"field", "attribute", "property", "name"} {
			if name = fn.ChildByFieldName(k); name != nil {
				break
			}
		}
		recv := e.path(obj)
		if recv == "" {
			recv = "?"
		}
		e.call(recv, e.text(name), name)
		if obj != nil {
			e.walk(obj)
		}
		return
	}
	e.walk(fn)
}

func (e *ex) goParams(l *Node) {
	for _, p := range kids(l) {
		t := p.ChildByFieldName("type")
		e.typeRefs(t)
		x := inst(e.typ(t))
		if p.Kind() == "variadic_parameter_declaration" {
			x = ""
		}
		for _, c := range kids(p) {
			if c.Kind() == "identifier" {
				e.bind(e.text(c), x)
			}
		}
	}
}

// goShape is a method's parameter and result types without names or package qualifiers.
func (e *ex) goShape(n *Node) string {
	list := func(l *Node) string {
		if l == nil {
			return ""
		}
		if l.Kind() != "parameter_list" {
			return goBare(e.text(l))
		}
		var out []string
		for _, p := range kids(l) {
			t, c := goBare(e.field(p, "type")), 0
			if p.Kind() == "variadic_parameter_declaration" {
				t = "..." + t
			}
			for _, k := range kids(p) {
				if k.Kind() == "identifier" {
					c++
				}
			}
			for i := 0; i < max(c, 1); i++ {
				out = append(out, t)
			}
		}
		return strings.Join(out, ",")
	}
	return "(" + list(n.ChildByFieldName("parameters")) + ")" + list(n.ChildByFieldName("result"))
}

func goBare(t string) string {
	t = ws.ReplaceAllString(t, "")
	t = strings.ReplaceAll(t, "interface{}", "any")
	var b strings.Builder
	word := ""
	for _, r := range t {
		if r == '_' || unicode.IsLetter(r) || unicode.IsDigit(r) {
			word += string(r)
			continue
		}
		if r == '.' && word != "" {
			word = ""
			continue
		}
		b.WriteString(word)
		word = ""
		b.WriteRune(r)
	}
	return b.String() + word
}
