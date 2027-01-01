package main

import "strings"

func isFn(n *Node) bool {
	if n == nil {
		return false
	}
	switch n.Kind() {
	case "arrow_function", "function_expression", "generator_function":
		return true
	}
	return false
}

func (e *ex) visitJS(n *Node) bool {
	f := n.ChildByFieldName
	switch n.Kind() {
	case "comment":
		return true
	case "import_statement":
		mod := strings.Trim(e.field(n, "source"), "'\"`")
		c := kid(n, "import_clause")
		if c == nil {
			if mod != "" {
				e.imp(Import{Module: mod, Line: line(n)})
			}
			return true
		}
		for _, k := range kids(c) {
			switch k.Kind() {
			case "identifier":
				e.imp(Import{Module: mod, Name: "default", Alias: e.text(k), Line: line(n)})
			case "namespace_import":
				e.imp(Import{Module: mod, Alias: e.text(kid(k, "identifier")), Line: line(n)})
			case "named_imports":
				for _, s := range kids(k) {
					name, alias := e.field(s, "name"), e.field(s, "alias")
					if alias == "" {
						alias = name
					}
					e.imp(Import{Module: mod, Name: name, Alias: alias, Line: line(n)})
				}
			}
		}
		return true
	case "export_statement":
		src := strings.Trim(e.field(n, "source"), "'\"`")
		if src != "" {
			c := kid(n, "export_clause")
			if c == nil {
				i := Import{Module: src, Star: true, Reexport: true, Line: line(n)}
				if ns := kid(n, "namespace_export"); ns != nil {
					i.Star, i.Alias = false, e.text(kid(ns, "identifier"))
				}
				e.imp(i)
			}
			for _, s := range kids(c) {
				name, alias := e.field(s, "name"), e.field(s, "alias")
				if alias == "" {
					alias = name
				}
				e.imp(Import{Module: src, Name: name, Alias: alias, Reexport: true, Line: line(n)})
			}
			return true
		}
		for _, s := range kids(kid(n, "export_clause")) {
			name, alias := e.field(s, "name"), e.field(s, "alias")
			if alias == "default" {
				e.f.def = name
			} else if alias != "" {
				e.f.vars[alias] = name
			}
			e.ref("", name, s)
		}
		if strings.HasPrefix(e.text(n), "export default") {
			if d := f("declaration"); d != nil {
				e.f.def = e.field(d, "name")
			} else if v := f("value"); v != nil {
				if e.f.def = e.path(v); isFn(v) || v.Kind() == "class" {
					e.f.def = e.field(v, "name")
					if e.f.def == "" {
						e.f.def = "default"
					}
					e.jsFunc("function", e.f.def, n, v).Exported = true
					return true
				}
			}
		}
		if d := f("declaration"); d != nil {
			before := len(e.f.syms)
			e.walk(d)
			for _, s := range e.f.syms[before:] {
				if s.parent == nil {
					s.Exported = true
				}
			}
			return true
		}
	case "function_declaration", "generator_function_declaration", "function_signature":
		if n.Kind() == "function_signature" && e.jsOverload(n) {
			return true
		}
		e.jsFunc("function", e.field(n, "name"), n, n)
		return true
	case "class_declaration", "abstract_class_declaration", "class", "interface_declaration":
		e.jsClass(e.field(n, "name"), n, n)
		return true
	case "enum_declaration", "type_alias_declaration":
		kind := "enum"
		if n.Kind() != "enum_declaration" {
			kind = "type"
		}
		s := e.add(kind, e.field(n, "name"), n, nil, "")
		if kind == "type" {
			s.bases = append(s.bases, e.typ(f("value")))
		}
		e.within(s, func() { e.typeRefs(f("value")) })
		return true
	case "internal_module", "module":
		if b := f("body"); b != nil {
			s := e.add("namespace", strings.Trim(e.field(n, "name"), "'\""), n, b, "")
			e.within(s, func() { e.children(b) })
			return true
		}
	case "method_definition", "method_signature", "abstract_method_signature":
		if n.Kind() == "method_signature" && e.jsOverload(n) {
			return true
		}
		if e.scope.isType() {
			s := e.jsFunc("method", e.field(n, "name"), n, n)
			s.Exported = !strings.HasPrefix(s.Signature, "private")
			if strings.HasPrefix(s.Signature, "get ") {
				s.parent.fields[s.Name] = s.ret
			}
		} else { // object-literal method
			e.jsFunc("function", e.field(n, "name"), n, n).keyed = true
		}
		return true
	case "public_field_definition", "field_definition", "property_signature":
		nm := f("name")
		if nm == nil {
			nm = f("property")
		}
		name, v, t := e.text(nm), f("value"), f("type")
		if isFn(v) && e.scope.isType() {
			e.jsFunc("method", name, n, v)
			return true
		}
		if ft := kid(t, "function_type"); ft != nil && e.scope.isType() { // run: (x: T) => U
			s := e.add("method", name, n, nil, "")
			s.ret = inst(e.typ(ft.ChildByFieldName("return_type")))
			e.within(s, func() { e.typeRefs(ft); e.walk(v) })
			return true
		}
		e.typeRefs(t)
		x := inst(e.typ(t))
		if x == "" {
			x = e.path(v)
		}
		e.scope.fields[name] = x
		e.walk(v)
		return true
	case "variable_declarator":
		nm, v, t := f("name"), f("value"), f("type")
		top := e.scope.Kind == "file" && n.Parent().Parent() != nil && (n.Parent().Parent().Kind() == "program" || n.Parent().Parent().Kind() == "export_statement")
		if e.require(nm, v) {
			return true
		}
		if nm.Kind() != "identifier" {
			e.jsPattern(nm)
			e.walk(v)
			return true
		}
		name := e.text(nm)
		if inner := e.wrappedFn(v); inner != nil {
			s := e.jsFunc("function", name, n, inner)
			if e.scope.Kind != "file" {
				e.bind(name, "")
			}
			if inner.Id() != v.Id() { // memo(() => …), forwardRef(…): keep the wrapper call too
				e.within(s, func() { e.callee(v.ChildByFieldName("function")) })
			}
			return true
		}
		x := inst(e.typ(t))
		if x == "" {
			x = e.path(v)
		}
		e.bind(name, x)
		if v != nil && v.Kind() == "class" {
			e.jsClass(name, n, v)
			return true
		}
		if top {
			s := e.add("constant", name, n, nil, "")
			if n.Parent().Kind() == "variable_declaration" || strings.HasPrefix(e.text(n.Parent()), "let") {
				s.Kind = "variable"
			}
			e.within(s, func() { e.typeRefs(t); e.walk(v) })
			return true
		}
		e.typeRefs(t)
		e.walk(v)
		return true
	case "assignment_expression":
		l, v := f("left"), f("right")
		p := e.path(l)
		if p == "module.exports" || p == "exports" {
			switch {
			case isFn(v) || (v.Kind() == "class"):
				e.f.def = e.field(v, "name")
				if e.f.def == "" {
					e.f.def = "exports"
				}
				if v.Kind() == "class" {
					e.jsClass(e.f.def, n, v).Exported = true
				} else {
					e.jsFunc("function", e.f.def, n, v).Exported = true
				}
				return true
			case v.Kind() == "assignment_expression":
				e.f.def = e.path(v.ChildByFieldName("left"))
			case v.Kind() != "object":
				e.f.def = e.path(v)
			default:
				for _, k := range kids(v) { // {a, b: c}
					if k.Kind() == "pair" {
						if x := e.path(k.ChildByFieldName("value")); x != "" {
							e.f.vars[e.field(k, "key")] = x
						}
					}
				}
			}
			e.walk(v)
			return true
		}
		if i := strings.LastIndex(p, "."); i > 0 && !strings.Contains(p, "()") {
			recv, name := p[:i], p[i+1:]
			recv = strings.TrimSuffix(recv, ".prototype")
			if recv == "this" {
				if c := enclosingType(e.scope); c != nil {
					x := e.path(v)
					if lx, ok := e.scope.locals[x]; ok {
						x = lx
					}
					if c.fields[name] == "" {
						c.fields[name] = x
					}
				}
			}
			if isFn(v) && recv != "this" {
				if recv == "exports" || recv == "module.exports" {
					e.jsFunc("function", name, n, v).Exported = true
				} else if e.scope.Kind == "file" { // app.use = function…, Foo.prototype.bar = function…
					s := e.jsFuncOwned("method", name, n, v, recv)
					s.Exported = true
				} else {
					e.jsFunc("function", name, n, v)
				}
				return true
			}
			if recv == "exports" || recv == "module.exports" {
				if x := e.path(v); x != "" && x != name {
					e.f.vars[name] = x
				}
			}
		}
		e.walk(l)
		e.walk(v)
		return true
	case "pair":
		k, v := f("key"), f("value")
		if isFn(v) && k.Kind() == "property_identifier" {
			e.jsFunc("function", e.text(k), n, v).keyed = true
			return true
		}
		e.walk(v)
		return true
	case "arrow_function", "function_expression", "generator_function":
		// anonymous callbacks share the enclosing symbol
		e.closure(func() {
			e.jsParams(n)
			e.walk(f("body"))
		})
		return true
	case "call_expression":
		fn := f("function")
		if k := fn.Kind(); k == "import" || (k == "identifier" && e.text(fn) == "require") {
			if a := kid(f("arguments"), "string"); a != nil {
				e.imp(Import{Module: strings.Trim(e.text(a), "'\"`"), Line: line(n)})
				return true
			}
		}
		e.callee(fn)
		e.typeRefs(f("type_arguments"))
		e.walk(f("arguments"))
		return true
	case "new_expression":
		e.callee(f("constructor"))
		e.walk(f("arguments"))
		return true
	case "jsx_opening_element", "jsx_self_closing_element":
		if nm := f("name"); nm != nil {
			if t := e.text(nm); upper(t) || strings.Contains(t, ".") {
				e.callee(nm)
			}
		}
		for _, k := range kids(n) {
			if k.Kind() == "jsx_attribute" || k.Kind() == "jsx_expression" {
				e.walk(k)
			}
		}
		return true
	case "jsx_closing_element":
		return true
	case "member_expression":
		return e.memberRef(n)
	case "identifier", "shorthand_property_identifier":
		e.ref("", e.text(n), n)
		return true
	case "type_annotation", "type_arguments":
		e.typeRefs(n)
		return true
	case "catch_clause":
		e.jsPattern(f("parameter"))
		e.walk(f("body"))
		return true
	case "for_in_statement":
		e.jsPattern(f("left"))
		e.walk(f("right"))
		e.walk(f("body"))
		return true
	}
	return false
}

// wrappedFn sees through HOCs such as memo(() => …) and forwardRef(function …).
func (e *ex) wrappedFn(v *Node) *Node {
	if isFn(v) {
		return v
	}
	if v != nil && v.Kind() == "call_expression" {
		if a := kids(v.ChildByFieldName("arguments")); len(a) > 0 && isFn(a[0]) {
			p := e.path(v.ChildByFieldName("function"))
			switch p[strings.LastIndex(p, ".")+1:] {
			case "memo", "forwardRef", "useCallback", "observer", "cache":
				return a[0]
			}
		}
	}
	return nil
}

func (e *ex) require(nm, v *Node) bool {
	prop := ""
	if v != nil && v.Kind() == "member_expression" { // require('x').y
		prop, v = e.field(v, "property"), v.ChildByFieldName("object")
	}
	if v == nil || v.Kind() != "call_expression" || e.field(v, "function") != "require" {
		return false
	}
	a := kid(v.ChildByFieldName("arguments"), "string")
	if a == nil {
		return false
	}
	mod := strings.Trim(e.text(a), "'\"`")
	if nm.Kind() == "identifier" {
		e.imp(Import{Module: mod, Name: prop, Alias: e.text(nm), Line: line(v)})
		return true
	}
	for _, k := range kids(nm) {
		if k.Kind() == "shorthand_property_identifier_pattern" {
			e.imp(Import{Module: mod, Name: e.text(k), Alias: e.text(k), Line: line(v)})
		} else if k.Kind() == "pair_pattern" {
			e.imp(Import{Module: mod, Name: e.field(k, "key"), Alias: e.field(k, "value"), Line: line(v)})
		}
	}
	return true
}

func (e *ex) jsPattern(n *Node) {
	if n == nil {
		return
	}
	switch n.Kind() {
	case "identifier", "shorthand_property_identifier_pattern":
		e.bind(e.text(n), "")
		return
	case "pair_pattern":
		e.jsPattern(n.ChildByFieldName("value"))
		return
	case "assignment_pattern", "object_assignment_pattern":
		e.jsPattern(n.ChildByFieldName("left"))
		e.walk(n.ChildByFieldName("right"))
		return
	}
	for _, k := range kids(n) {
		e.jsPattern(k)
	}
}

func (e *ex) jsParams(fn *Node) {
	if p := fn.ChildByFieldName("parameter"); p != nil {
		e.jsPattern(p)
	}
	for _, p := range kids(fn.ChildByFieldName("parameters")) {
		if p.Kind() != "required_parameter" && p.Kind() != "optional_parameter" {
			e.jsPattern(p)
			continue
		}
		pat, t := p.ChildByFieldName("pattern"), p.ChildByFieldName("type")
		e.typeRefs(t)
		x := inst(e.typ(t))
		if pat.Kind() == "identifier" {
			e.bind(e.text(pat), x)
			if kid(p, "accessibility_modifier") != nil { // constructor(private db: Db)
				if c := enclosingType(e.scope); c != nil {
					c.fields[e.text(pat)] = x
				}
			}
		} else {
			e.jsPattern(pat)
		}
		e.walk(p.ChildByFieldName("value"))
	}
	e.typeRefs(fn.ChildByFieldName("return_type"))
}

func (e *ex) jsFunc(kind, name string, n, fn *Node) *Symbol {
	return e.jsFuncOwned(kind, name, n, fn, "")
}

func (e *ex) jsFuncOwned(kind, name string, n, fn *Node, owner string) *Symbol {
	body := fn.ChildByFieldName("body")
	if name == "" {
		name = "anonymous"
	}
	s := e.add(kind, name, n, body, owner)
	if r := fn.ChildByFieldName("return_type"); r != nil {
		s.ret = inst(e.typ(r))
	}
	if fn.Kind() == "class" {
		s.Kind = "class"
	}
	e.within(s, func() {
		for _, c := range kids(n) {
			if c.Kind() == "decorator" {
				s.Decorators = append(s.Decorators, strings.TrimPrefix(e.text(c), "@"))
			}
		}
		e.jsParams(fn)
		e.walk(body)
	})
	return s
}

func (e *ex) jsClass(name string, n, c *Node) *Symbol {
	kind := "class"
	if c.Kind() == "interface_declaration" {
		kind = "interface"
	}
	if name == "" {
		name = "anonymous"
	}
	body := c.ChildByFieldName("body")
	s := e.add(kind, name, n, body, "")
	for _, h := range kids(c) {
		switch h.Kind() {
		case "class_heritage":
			for _, x := range kids(h) {
				if x.Kind() == "extends_clause" {
					s.bases = append(s.bases, e.path(x.ChildByFieldName("value")))
				} else if x.Kind() == "implements_clause" {
					for _, i := range kids(x) {
						s.bases = append(s.bases, e.typ(i))
					}
				} else {
					s.bases = append(s.bases, e.path(x))
				}
			}
		case "extends_type_clause":
			for _, i := range kids(h) {
				s.bases = append(s.bases, e.typ(i))
			}
		case "decorator":
			s.Decorators = append(s.Decorators, strings.TrimPrefix(e.text(h), "@"))
		}
	}
	e.within(s, func() { e.children(body) })
	return s
}

// jsOverload reports whether a signature is one of several for a function or method that follows it.
func (e *ex) jsOverload(n *Node) bool {
	name, at := e.field(n, "name"), n
	if p := n.Parent(); p != nil && p.Kind() == "export_statement" {
		at = p
	}
	s := at.NextNamedSibling()
	for s != nil && s.Kind() == "comment" {
		s = s.NextNamedSibling()
	}
	if s != nil && s.Kind() == "export_statement" {
		s = s.ChildByFieldName("declaration")
	}
	return s != nil && (s.Kind() == n.Kind() || s.Kind() == "function_declaration" || s.Kind() == "generator_function_declaration" || s.Kind() == "method_definition") && e.field(s, "name") == name
}
