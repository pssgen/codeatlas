package main

import (
	"bytes"
	"io/fs"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

var langByExt = map[string]string{
	".go": "go", ".py": "python", ".pyi": "python", ".js": "javascript", ".jsx": "javascript", ".mjs": "javascript",
	".cjs": "javascript", ".ts": "typescript", ".mts": "typescript", ".cts": "typescript", ".tsx": "tsx",
	".java": "java", ".rs": "rust", ".md": "markdown",
}

var skipDirs = map[string]bool{
	"node_modules": true, "vendor": true, ".git": true, ".venv": true, "venv": true, "__pycache__": true, "dist": true,
	"build": true, "target": true, ".tox": true, ".mypy_cache": true, "site-packages": true, ".next": true, "third_party": true,
}

const maxFileBytes = 1 << 20

// git runs a read-only git command. fsmonitor is forced off because a repository's own
// config may name a program for git to execute, and the repository is untrusted input.
func git(root string, args ...string) ([]byte, error) {
	cmd := exec.Command("git", append([]string{"-c", "core.fsmonitor=false", "-C", root}, args...)...)
	return cmd.Output()
}

// discover lists indexable files, honouring .gitignore when root is a git work tree.
func discover(root string, skipped map[string]int) ([]string, error) {
	var all []string
	if top, err := git(root, "rev-parse", "--is-inside-work-tree"); err == nil && strings.TrimSpace(string(top)) == "true" {
		out, err := git(root, "ls-files", "-z", "-co", "--exclude-standard")
		if err == nil {
			for _, p := range bytes.Split(out, []byte{0}) {
				if len(p) > 0 {
					all = append(all, string(p))
				}
			}
		}
	}
	if all == nil {
		err := filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
			if err != nil {
				skipped["unreadable"]++
				return nil
			}
			if d.IsDir() {
				if p != root && skipDirs[d.Name()] {
					return filepath.SkipDir
				}
				return nil
			}
			rel, _ := filepath.Rel(root, p)
			all = append(all, filepath.ToSlash(rel))
			return nil
		})
		if err != nil {
			return nil, err
		}
	}
	sort.Strings(all)
	var keep []string
	prev := ""
next:
	for _, p := range all {
		if p == prev {
			continue
		}
		prev = p
		if langByExt[strings.ToLower(path.Ext(p))] == "" {
			skipped["unsupported type"]++
			continue
		}
		segs := strings.Split(p, "/")
		for _, d := range segs[:len(segs)-1] {
			// dist/build/target can be real source directories when they are committed
			if d == "node_modules" || d == "vendor" || d == "third_party" {
				skipped["vendored"]++
				continue next
			}
		}
		// Lstat: never follow a symlink out of the repository.
		st, err := os.Lstat(filepath.Join(root, filepath.FromSlash(p)))
		if err != nil || !st.Mode().IsRegular() {
			skipped["not a regular file"]++
			continue
		}
		if st.Size() > maxFileBytes {
			skipped["over 1 MiB"]++
			continue
		}
		keep = append(keep, p)
	}
	// A stub file only repeats the signatures of the module next to it.
	have := map[string]bool{}
	for _, p := range keep {
		have[p] = true
	}
	real := keep[:0]
	for _, p := range keep {
		if (strings.HasSuffix(p, ".pyi") && have[p[:len(p)-1]]) || (strings.HasSuffix(p, ".d.ts") && have[p[:len(p)-5]+".js"]) {
			skipped["stub of a module here"]++
			continue
		}
		real = append(real, p)
	}
	return real, nil
}

func minified(src []byte) bool {
	return len(src) > 5000 && len(src)/(bytes.Count(src, []byte{'\n'})+1) > 400
}

var testRe = regexp.MustCompile(`(^|/)(tests?|__tests__|testing|testdata|spec|e2e|fixtures)/|(^|/)(test_[^/]*|conftest)\.py$|_test\.(go|py|rs)$|\.(test|spec)\.[cm]?[jt]sx?$|(Test|Tests|IT)\.java$`)

func isTest(p string) bool { return testRe.MatchString(p) }
