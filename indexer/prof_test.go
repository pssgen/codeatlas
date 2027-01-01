package main

import (
	"os"
	"testing"
)

func TestProfile(t *testing.T) {
	if p := os.Getenv("ATLAS_PROF"); p != "" {
		ix, err := build(p, "x")
		if err != nil {
			t.Fatal(err)
		}
		t.Log(ix.Stats.Symbols)
	}
}
