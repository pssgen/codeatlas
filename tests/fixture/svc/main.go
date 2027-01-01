package main

import (
	"net/http"

	"example.com/svc/v2/store"
)

func main() {
	s := store.New()
	http.HandleFunc("/", func(w http.ResponseWriter, s *http.Request) { s.Cookies() })
	s.Put("k")
	var k store.Keeper = s
	k.Put("z")
}
