// Command atlas-index parses a repository with Tree-sitter, resolves its symbols into a dependency
// graph, and writes that graph to Neo4j and/or JSON. It only reads the repository; it never runs its code.
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

func statsJSON(ix *Index) string { b, _ := json.Marshal(ix.Stats); return string(b) }

func build(root, repo string) (*Index, error) {
	ix := &Index{Repo: repo, Root: filepath.ToSlash(root), Stats: Stats{Edges: map[string]int{}, Langs: map[string]int{}, Skipped: map[string]int{}, Calls: map[string]int{}}}
	if b, err := git(root, "rev-parse", "HEAD"); err == nil {
		ix.Commit = strings.TrimSpace(string(b))
	}
	paths, err := discover(root, ix.Stats.Skipped)
	if err != nil {
		return nil, err
	}
	out := make([]*File, len(paths))
	why := make([]string, len(paths))
	var wg sync.WaitGroup
	work := make(chan int)
	for w := 0; w < runtime.NumCPU(); w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			runtime.LockOSThread() // the parser's memory arena belongs to this thread
			for i := range work {
				src, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(paths[i])))
				if err != nil {
					why[i] = "unreadable"
				} else if minified(src) {
					why[i] = "minified"
				} else if out[i], err = extract(repo, paths[i], src); err != nil {
					fmt.Fprintln(os.Stderr, "warning: skipped", err)
					out[i], why[i] = nil, "parse failure"
				}
			}
		}()
	}
	for i := range paths {
		work <- i
	}
	close(work)
	wg.Wait()
	for i, f := range out {
		if f == nil {
			ix.Stats.Skipped[why[i]]++
			continue
		}
		ix.Files = append(ix.Files, f)
		ix.Symbols = append(ix.Symbols, f.syms...)
		ix.Stats.Langs[f.Lang]++
		if f.Partial {
			ix.Stats.PartialFiles++
		}
	}
	ix.Edges = newResolver(root, ix.Files).edges(&ix.Stats)
	for _, e := range ix.Edges {
		ix.Stats.Edges[e.Type]++
	}
	ix.Stats.Files, ix.Stats.Symbols = len(ix.Files), len(ix.Symbols)
	return ix, nil
}

func main() {
	repo := flag.String("repo", "", "repository name in the graph (default: directory name)")
	jsonOut := flag.String("json", "", "write the index to this file")
	graphOut := flag.String("graph", "", "write the call graph to this file as soon as parsing is done")
	uri := flag.String("neo4j", "", "Neo4j bolt URI; credentials come from NEO4J_USER / NEO4J_PASSWORD")
	flag.Parse()
	fail := func(err error) { fmt.Fprintln(os.Stderr, "error:", err); os.Exit(1) }
	if flag.NArg() != 1 {
		fail(fmt.Errorf("usage: atlas-index [-repo name] [-json out.json] [-neo4j bolt://host:port] <path>"))
	}
	root, err := filepath.Abs(flag.Arg(0))
	if err != nil {
		fail(err)
	}
	if st, err := os.Stat(root); err != nil || !st.IsDir() {
		fail(fmt.Errorf("%s is not a directory", root))
	}
	if *repo == "" {
		*repo = filepath.Base(root)
	}
	t0 := time.Now()
	ix, err := build(root, *repo)
	if err != nil {
		fail(err)
	}
	if ix.Stats.Files == 0 {
		fail(fmt.Errorf("no supported source files in %s (Go, Python, JavaScript, TypeScript, Java, Rust, Markdown)", root))
	}
	parsed := time.Since(t0)
	if *graphOut != "" {
		if err := writeGraph(*graphOut, ix); err != nil {
			fail(err)
		}
		fmt.Printf(`{"stage":"graph","ms":%d,"stats":%s}`+"\n", time.Since(t0).Milliseconds(), statsJSON(ix))
	}
	if *jsonOut != "" {
		b, err := json.Marshal(ix)
		if err == nil {
			err = os.WriteFile(*jsonOut, b, 0o644)
		}
		if err != nil {
			fail(err)
		}
	}
	if *uri != "" {
		user := os.Getenv("NEO4J_USER")
		if user == "" {
			user = "neo4j"
		}
		if err := store(context.Background(), *uri, user, os.Getenv("NEO4J_PASSWORD"), ix); err != nil {
			fail(err)
		}
	}
	fmt.Printf(`{"repo":%q,"parse_ms":%d,"total_ms":%d,"stats":%s}`+"\n", ix.Repo, parsed.Milliseconds(), time.Since(t0).Milliseconds(), statsJSON(ix))
}
