// Command gotruth prints the statically resolved in-module callee of every call, using Go's own type checker.
// It is the ground truth eval/calls.py scores the Tree-sitter resolver against.
package main

import (
	"encoding/json"
	"go/ast"
	"go/types"
	"os"
	"path/filepath"

	"golang.org/x/tools/go/packages"
)

type call struct {
	Path  string `json:"path"`
	Line  int    `json:"line"`
	Name  string `json:"name"`
	TPath string `json:"tpath"`
	TLine int    `json:"tline"`
}

func main() {
	root, _ := filepath.Abs(os.Args[1])
	ps, err := packages.Load(&packages.Config{Dir: root, Tests: true, Mode: packages.NeedName | packages.NeedFiles | packages.NeedSyntax |
		packages.NeedTypes | packages.NeedTypesInfo | packages.NeedImports | packages.NeedDeps}, "./...")
	if err != nil {
		panic(err)
	}
	seen := map[call]bool{}
	out := []call{}
	rel := func(p string) string {
		r, err := filepath.Rel(root, p)
		if err != nil || len(r) > 1 && r[:2] == ".." {
			return ""
		}
		return filepath.ToSlash(r)
	}
	for _, p := range ps {
		for _, f := range p.Syntax {
			ast.Inspect(f, func(n ast.Node) bool {
				c, ok := n.(*ast.CallExpr)
				if !ok {
					return true
				}
				fn := ast.Unparen(c.Fun)
				switch x := fn.(type) {
				case *ast.IndexExpr:
					fn = x.X
				case *ast.IndexListExpr:
					fn = x.X
				}
				var id *ast.Ident
				switch x := fn.(type) {
				case *ast.Ident:
					id = x
				case *ast.SelectorExpr:
					id = x.Sel
				default:
					return true
				}
				o, ok := p.TypesInfo.Uses[id].(*types.Func)
				if !ok {
					return true
				}
				a, b := p.Fset.Position(id.Pos()), p.Fset.Position(o.Origin().Pos())
				k := call{rel(a.Filename), a.Line, id.Name, rel(b.Filename), b.Line}
				if k.Path != "" && !seen[k] {
					seen[k] = true
					out = append(out, k)
				}
				return true
			})
		}
	}
	json.NewEncoder(os.Stdout).Encode(out)
}
