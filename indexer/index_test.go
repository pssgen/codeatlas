package main

import (
	"strings"
	"testing"
)

func fixture(t *testing.T) (*Index, map[string]Edge) {
	t.Helper()
	ix, err := build("../tests/fixture", "fx")
	if err != nil {
		t.Fatal(err)
	}
	m := map[string]Edge{}
	for _, e := range ix.Edges {
		m[e.Type+" "+strings.TrimPrefix(e.From, "fx:")+" -> "+strings.TrimPrefix(e.To, "fx:")] = e
	}
	return ix, m
}

func TestResolution(t *testing.T) {
	_, m := fixture(t)
	for _, want := range []string{
		"CALLS app/service.py#Service.order -> app/util.py#price",           // aliased import
		"CALLS app/service.py#Service.order -> app/base.py#Base.save",       // inherited method
		"CALLS app/service.py#Service.order -> app/service.py#Repo.insert",  // field typed by a string annotation
		"CALLS app/service.py#fact -> app/service.py#fact",                  // recursion
		"CALLS app/main.py#main -> app/service.py#Service.order",            // re-export through __init__
		"CALLS app/main.py#main -> app/base.py#Base.validate",               // pkg.Class().inherited()
		"EXTENDS app/service.py#Service -> app/base.py#Base",                //
		"CALLS web/src/api.ts#Http.send -> web/src/api.ts#Logger.write",     // parameter property
		"CALLS web/src/index.ts#run.helper -> web/src/api.ts#Http.send",     // closure parameter r must not shadow the outer r
		"CALLS web/src/index.ts#run -> web/src/index.ts#run.helper",         // local function
		"CALLS web/src/index.ts#run -> web/src/api.ts#Http.send",            // default import through a tsconfig alias, return type
		"IMPLEMENTS web/src/api.ts#Http -> web/src/api.ts#Client",           //
		"CALLS svc/main.go#main -> svc/store/store.go#Mem.Put",              // closure parameter s must not shadow the outer s
		"CALLS svc/main.go#main -> svc/store/store.go#Keeper.Put",           // interface method
		"CALLS svc/store/store.go#Mem.Put -> svc/store/store.go#disk.flush", // struct field type
		"IMPLEMENTS svc/store/store.go#Mem -> svc/store/store.go#Keeper",    // structural
		"IMPORTS app/main.py# -> app/service.py#",                           // through the re-export
		"DEPENDS_ON svc/main.go# -> pkg:go:net/http (std)",                  //
	} {
		if e, ok := m[want]; !ok || e.Conf < 0.9 {
			t.Errorf("missing edge: %s", want)
		}
	}
	for _, no := range []string{
		"IMPLEMENTS svc/store/store.go#other -> svc/store/store.go#Keeper",    // same name, different signature
		"CALLS web/src/api.ts#handlers.open -> web/src/api.ts#handlers.write", // object members are not bare names
	} {
		if _, ok := m[no]; ok {
			t.Errorf("wrong edge: %s", no)
		}
	}
}

func TestSymbols(t *testing.T) {
	ix, _ := fixture(t)
	seen := map[string]bool{}
	for _, s := range ix.Symbols {
		if seen[s.ID] {
			t.Errorf("duplicate id %s", s.ID)
		}
		seen[s.ID] = true
		if strings.Contains(s.ID, "~") {
			t.Errorf("an overload signature was kept: %s", s.ID)
		}
		if s.Start < 1 || s.End < s.Start || s.End > s.file.Lines {
			t.Errorf("%s has bad range %d-%d", s.ID, s.Start, s.End)
		}
		switch s.ID {
		case "fx:svc/store/store.go#New":
			if s.Doc != "New returns an empty store." || s.Signature != "func New() *Mem" {
				t.Errorf("New: doc %q signature %q", s.Doc, s.Signature)
			}
		case "fx:app/base.py#Base.save":
			if s.Doc != "Persist the object." {
				t.Errorf("docstring %q", s.Doc)
			}
		case "fx:app/test_service.py#test_order":
			if !s.Test {
				t.Error("test file not recognised")
			}
		}
	}
}

func TestBrokenInput(t *testing.T) {
	for _, p := range []string{"a.py", "a.go", "a.ts", "a.tsx", "a.js", "a.java", "a.rs", "a.md"} {
		for _, src := range []string{"", "\n", "\xff\xfe\x00", "def f(:\n class {{{ func (", "import\nfrom . import\nuse ;\nexport", "const = => ;;; class extends {", "a.b = function"} {
			if _, err := extract("r", p, []byte(src)); err != nil {
				t.Errorf("%s %q: %v", p, src, err)
			}
		}
	}
}

func TestSplitIdent(t *testing.T) {
	for in, want := range map[string]string{"parseHTTPHeader": "parse http header", "a_b.C2D": "a b c2 d", "": ""} {
		if got := splitIdent(in); got != want {
			t.Errorf("%q -> %q, want %q", in, got, want)
		}
	}
}
