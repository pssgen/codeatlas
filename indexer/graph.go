package main

import (
	"bufio"
	"encoding/json"
	"os"
	"regexp"
	"strings"
)

// The call graph file lets the app show the graph seconds after parsing, without waiting for the database.
// Rows are arrays because there can be hundreds of thousands of them; atlas/graph.py reads them.

type graphFile struct {
	Version  int      `json:"v"`
	Repo     string   `json:"repo"`
	Root     string   `json:"root"`
	Commit   string   `json:"commit"`
	Files    [][]any  `json:"files"`    // path, lang, lines, test, hash
	Nodes    [][]any  `json:"nodes"`    // key, name, kind, file, start, end, test, exported, doc, decorators
	Edges    [][]any  `json:"edges"`    // from, to, kind (c call, r function passed or named, t type named, e extends, i implements), confidence, lines
	Imports  [][]any  `json:"imports"`  // from file, to file, line
	Parents  [][2]int `json:"parents"`  // member node, owner node
	External [][]any  `json:"external"` // file, package
}

// graphVersion changes when the file means something new; atlas/graph.py then rebuilds older ones.
const graphVersion = 2

var firstPara = regexp.MustCompile(`\n\s*\n`)

// pathOf extracts the path from a file symbol id, "repo:path#".
func pathOf(id string) string {
	return strings.TrimSuffix(id[strings.Index(id, ":")+1:], "#")
}

func writeGraph(path string, ix *Index) error {
	g := graphFile{Version: graphVersion, Repo: ix.Repo, Root: ix.Root, Commit: ix.Commit}
	file, node := map[string]int{}, map[string]int{}
	for _, f := range ix.Files {
		if f.Lang == "markdown" {
			continue
		}
		file[f.Path] = len(g.Files)
		g.Files = append(g.Files, []any{f.Path, f.Lang, f.Lines, f.Test, f.Hash})
	}
	keep := map[string]bool{"function": true, "method": true, "class": true, "struct": true, "interface": true, "trait": true, "enum": true, "record": true, "type": true, "file": true, "macro": true}
	for _, s := range ix.Symbols {
		fi, ok := file[s.Path]
		if !ok || !keep[s.Kind] {
			continue
		}
		doc := strings.Join(strings.Fields(firstPara.Split(s.Doc, 2)[0]), " ")
		if r := []rune(doc); len(r) > 200 {
			doc = string(r[:200]) + "…"
		}
		var dec []string
		for i, d := range s.Decorators {
			if d = strings.Join(strings.Fields(d), " "); i < 4 {
				if r := []rune(d); len(r) > 100 {
					d = string(r[:100]) + "…"
				}
				dec = append(dec, d)
			}
		}
		if s.Kind == "file" && strings.Contains(s.Code, "__name__") && strings.Contains(s.Code, "__main__") {
			dec = append(dec, "__main__")
		}
		node[s.ID] = len(g.Nodes)
		g.Nodes = append(g.Nodes, []any{s.ID[strings.Index(s.ID, "#")+1:], s.Name, s.Kind, fi, s.Start, s.End, s.Test, s.Exported, doc, dec})
	}
	kinds := map[string]string{"CALLS": "c", "REFERENCES": "r", "EXTENDS": "e", "IMPLEMENTS": "i"}
	fn, test := map[string]bool{}, map[string]bool{}
	for _, s := range ix.Symbols {
		fn[s.ID], test[s.ID] = s.isFunc(), s.Test
		if p, ok := node[s.ParentID]; ok {
			if c, ok := node[s.ID]; ok {
				g.Parents = append(g.Parents, [2]int{c, p})
			}
		}
	}
	for _, e := range ix.Edges {
		k := kinds[e.Type]
		a, ok1 := node[e.From]
		if !ok1 { // `const app = create()` runs with the file's top-level code
			a, ok1 = node[e.From[:strings.Index(e.From, "#")+1]]
		}
		b, ok2 := node[e.To]
		if e.Type == "IMPORTS" || e.Type == "DEPENDS_ON" {
			a, ok := file[pathOf(e.From)]
			if !ok {
				continue
			}
			if e.Type == "DEPENDS_ON" {
				g.External = append(g.External, []any{a, strings.SplitN(e.To, ":", 3)[2]})
			} else if b, ok := file[pathOf(e.To)]; ok {
				line := 1
				if len(e.Lines) > 0 {
					line = e.Lines[0]
				}
				g.Imports = append(g.Imports, []any{a, b, line, e.Via == "use"})
			}
			continue
		}
		if k == "" || !ok1 || !ok2 {
			continue
		}
		if k == "r" && !fn[e.To] { // naming a type is not control flow; passing a function is
			if test[e.From] {
				continue
			}
			k = "t"
		}
		g.Edges = append(g.Edges, []any{a, b, k, e.Conf, e.Lines})
	}
	f, err := os.Create(path + ".tmp")
	if err != nil {
		return err
	}
	w := bufio.NewWriterSize(f, 1<<20)
	err = json.NewEncoder(w).Encode(g)
	if e := w.Flush(); err == nil {
		err = e
	}
	if e := f.Close(); err == nil {
		err = e
	}
	if err != nil {
		return err
	}
	return os.Rename(path+".tmp", path)
}
