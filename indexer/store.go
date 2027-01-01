package main

import (
	"context"
	"fmt"
	"strings"
	"time"
	"unicode"

	"github.com/neo4j/neo4j-go-driver/v5/neo4j"
)

// splitIdent breaks identifiers into words so "parseHTTPHeader" matches "parse http header".
func splitIdent(s string) string {
	var b strings.Builder
	rs := []rune(s)
	for i, r := range rs {
		if !unicode.IsLetter(r) && !unicode.IsDigit(r) {
			b.WriteByte(' ')
			continue
		}
		if i > 0 && unicode.IsUpper(r) && (unicode.IsLower(rs[i-1]) || unicode.IsDigit(rs[i-1]) || (unicode.IsUpper(rs[i-1]) && i+1 < len(rs) && unicode.IsLower(rs[i+1]))) {
			b.WriteByte(' ')
		}
		b.WriteRune(unicode.ToLower(r))
	}
	return strings.Join(strings.Fields(b.String()), " ")
}

// repoKey is a single search token for the repository, so full-text queries can filter by it inside the index.
func repoKey(repo string) string { return "r" + hash([]byte(repo)) }

var schema = []string{
	"CREATE CONSTRAINT entity_id IF NOT EXISTS FOR (n:Entity) REQUIRE n.id IS UNIQUE",
	"CREATE CONSTRAINT repo_name IF NOT EXISTS FOR (r:Repo) REQUIRE r.name IS UNIQUE",
	"CREATE INDEX sym_repo IF NOT EXISTS FOR (s:Symbol) ON (s.repo)",
	"CREATE INDEX sym_repo_name IF NOT EXISTS FOR (s:Symbol) ON (s.repo, s.name)",
	"CREATE INDEX sym_repo_path IF NOT EXISTS FOR (s:Symbol) ON (s.repo, s.path)",
	"CREATE INDEX file_repo IF NOT EXISTS FOR (f:File) ON (f.repo)",
	"CREATE INDEX entity_repo IF NOT EXISTS FOR (e:Entity) ON (e.repo)",
	"CREATE FULLTEXT INDEX code_text IF NOT EXISTS FOR (s:Symbol) ON EACH [s.name_words, s.doc, s.words, s.repo_key] OPTIONS {indexConfig: {`fulltext.analyzer`: 'english'}}",
}

func store(ctx context.Context, uri, user, pass string, ix *Index) error {
	drv, err := neo4j.NewDriverWithContext(uri, neo4j.BasicAuth(user, pass, ""))
	if err != nil {
		return err
	}
	defer drv.Close(ctx)
	run := func(q string, p map[string]any) error {
		_, err := neo4j.ExecuteQuery(ctx, drv, q, p, neo4j.EagerResultTransformer)
		if err != nil {
			return fmt.Errorf("%s: %w", strings.SplitN(q, "\n", 2)[0], err)
		}
		return nil
	}
	for _, q := range schema {
		if err := run(q, nil); err != nil {
			return err
		}
	}
	batch := func(q string, rows []map[string]any) error {
		for i := 0; i < len(rows); i += 500 {
			if err := run(q, map[string]any{"rows": rows[i:min(i+500, len(rows))], "repo": ix.Repo}); err != nil {
				return err
			}
		}
		return nil
	}
	// "ready" is only restored by the analysis step, so a crashed run is visible as incomplete.
	if err := run(`MERGE (r:Repo {name:$repo}) SET r.root=$root, r.commit=$commit, r.status='indexing', r.indexed_at=$now`,
		map[string]any{"repo": ix.Repo, "root": ix.Root, "commit": ix.Commit, "now": time.Now().UTC().Format(time.RFC3339)}); err != nil {
		return err
	}
	stamp := fmt.Sprint(time.Now().UnixNano())
	var files, syms []map[string]any
	for _, f := range ix.Files {
		files = append(files, map[string]any{"id": "file:" + ix.Repo + ":" + f.Path, "path": f.Path, "lang": f.Lang, "lines": f.Lines,
			"hash": f.Hash, "test": f.Test, "partial": f.Partial, "stamp": stamp})
	}
	for _, s := range ix.Symbols {
		syms = append(syms, map[string]any{"id": s.ID, "file": "file:" + ix.Repo + ":" + s.Path, "hash": s.Hash, "p": map[string]any{
			"name": s.Name, "qname": s.QName, "kind": s.Kind, "path": s.Path, "lang": s.Lang, "start": s.Start, "end": s.End,
			"signature": s.Signature, "doc": s.Doc, "code": s.Code, "decorators": s.Decorators, "exported": s.Exported, "test": s.Test,
			"repo_key": repoKey(ix.Repo), "stamp": stamp, "name_words": s.Name + " " + splitIdent(s.QName), "words": s.Doc + " " + splitIdent(s.Path+" "+s.Signature+" "+s.Code)}})
	}
	if err := batch(`UNWIND $rows AS x MERGE (f:Entity {id:x.id}) SET f:File, f += x, f.repo=$repo`, files); err != nil {
		return err
	}
	// Embeddings survive re-indexing unless the symbol's own text changed.
	if err := batch(`UNWIND $rows AS x MERGE (s:Entity {id:x.id})
		SET s:Symbol, s.embedding = CASE WHEN s.hash = x.hash THEN s.embedding ELSE null END, s += x.p, s.hash=x.hash, s.repo=$repo`, syms); err != nil {
		return err
	}
	for _, q := range []string{
		`MATCH (n:Entity {repo:$repo}) WHERE n.stamp <> $stamp OR n:Component CALL (n) { DETACH DELETE n } IN TRANSACTIONS OF 2000 ROWS`,
		`MATCH (:Entity {repo:$repo})-[e]->() CALL (e) { DELETE e } IN TRANSACTIONS OF 5000 ROWS`,
	} {
		s := drv.NewSession(ctx, neo4j.SessionConfig{})
		res, err := s.Run(ctx, q, map[string]any{"repo": ix.Repo, "stamp": stamp})
		if err == nil {
			_, err = res.Consume(ctx)
		}
		s.Close(ctx)
		if err != nil {
			return err
		}
	}
	if err := batch(`UNWIND $rows AS x MATCH (f:Entity {id:x.file}), (s:Entity {id:x.id}) CREATE (f)-[:CONTAINS]->(s)`, syms); err != nil {
		return err
	}
	var member []map[string]any
	for _, s := range ix.Symbols {
		if s.ParentID != "" {
			member = append(member, map[string]any{"a": s.ParentID, "b": s.ID})
		}
	}
	if err := batch(`UNWIND $rows AS x MATCH (a:Entity {id:x.a}), (b:Entity {id:x.b}) CREATE (a)-[:HAS_MEMBER]->(b)`, member); err != nil {
		return err
	}
	byType := map[string][]map[string]any{}
	for _, e := range ix.Edges {
		a, b := e.From, e.To
		if e.Type == "IMPORTS" || e.Type == "DEPENDS_ON" {
			a = "file:" + strings.TrimSuffix(a, "#")
			if e.Type == "IMPORTS" {
				b = "file:" + strings.TrimSuffix(b, "#")
			}
		}
		byType[e.Type] = append(byType[e.Type], map[string]any{"a": a, "b": b, "p": map[string]any{"lines": e.Lines, "count": e.Count, "conf": e.Conf, "via": e.Via}})
	}
	for t, rows := range byType { // t comes from a fixed set in resolve.go
		q := `UNWIND $rows AS x MATCH (a:Entity {id:x.a}), (b:Entity {id:x.b}) CREATE (a)-[e:` + t + `]->(b) SET e = x.p`
		if t == "DEPENDS_ON" {
			q = `UNWIND $rows AS x MATCH (a:Entity {id:x.a}) MERGE (b:Package {id:x.b}) ON CREATE SET b.name = split(x.b, ':')[2] CREATE (a)-[e:DEPENDS_ON]->(b) SET e = x.p`
		}
		if err := batch(q, rows); err != nil {
			return err
		}
	}
	return run(`MATCH (r:Repo {name:$repo}) SET r.status='indexed', r.files=$files, r.symbols=$symbols, r.stats=$stats`,
		map[string]any{"repo": ix.Repo, "files": ix.Stats.Files, "symbols": ix.Stats.Symbols, "stats": statsJSON(ix)})
}
