package main

/*
#include <stdlib.h>
#include <string.h>
#include <stdint.h>

// The Tree-sitter Go binding sends every C allocation through a Go callback, which dominates parsing time.
// This replaces it with a per-thread arena: no locks, no callbacks. A worker locks its thread, parses one file,
// closes the tree and resets its arena.

void ts_set_allocator(void *(*)(size_t), void *(*)(size_t, size_t), void *(*)(void *, size_t), void (*)(void *));

#define CLASSES 13           // 32 bytes .. 128 KiB in powers of two
#define CHUNK (4u << 20)
typedef struct Head { uint64_t size; uint64_t cls; } Head;   // 16 bytes, keeps alignment
typedef struct Chunk { struct Chunk *next; size_t used; } Chunk;
typedef struct Big { struct Big *next, *prev; } Big;

static _Thread_local Chunk *first, *cur;
static _Thread_local void *freed[CLASSES];
static _Thread_local Big *bigs;

static void *atlas_malloc(size_t n) {
	int c = 0;
	size_t cap = 32;
	while (cap < n && c < CLASSES) { cap <<= 1; c++; }
	if (c >= CLASSES) {
		Big *b = malloc(sizeof(Big) + sizeof(Head) + n);
		if (!b) abort();
		b->prev = NULL; b->next = bigs;
		if (bigs) bigs->prev = b;
		bigs = b;
		Head *h = (Head *)(b + 1);
		h->size = n; h->cls = CLASSES;
		return h + 1;
	}
	if (freed[c]) { void *p = freed[c]; freed[c] = *(void **)p; return p; }
	size_t need = cap + sizeof(Head);
	if (!cur || cur->used + need > CHUNK) {
		if (cur && cur->next) { cur = cur->next; cur->used = 0; }
		else {
			Chunk *k = malloc(sizeof(Chunk) + CHUNK);
			if (!k) abort();
			k->next = NULL; k->used = 0;
			if (cur) cur->next = k; else first = k;
			cur = k;
		}
	}
	Head *h = (Head *)((char *)(cur + 1) + cur->used);
	cur->used += need;
	h->size = cap; h->cls = c;
	return h + 1;
}
static void atlas_free(void *p) {
	if (!p) return;
	Head *h = (Head *)p - 1;
	if (h->cls == CLASSES) {
		Big *b = (Big *)h - 1;
		if (b->prev) b->prev->next = b->next; else bigs = b->next;
		if (b->next) b->next->prev = b->prev;
		free(b);
		return;
	}
	*(void **)p = freed[h->cls];
	freed[h->cls] = p;
}
static void *atlas_calloc(size_t a, size_t b) { void *p = atlas_malloc(a * b); memset(p, 0, a * b); return p; }
static void *atlas_realloc(void *p, size_t n) {
	if (!p) return atlas_malloc(n);
	Head *h = (Head *)p - 1;
	if (n <= h->size) return p;
	void *q = atlas_malloc(n);
	memcpy(q, p, h->size);
	atlas_free(p);
	return q;
}
static void atlas_install(void) { ts_set_allocator(atlas_malloc, atlas_calloc, atlas_realloc, atlas_free); }
static void atlas_reset(void) {
	while (bigs) { Big *b = bigs; bigs = b->next; free(b); }
	memset(freed, 0, sizeof freed);
	cur = first;
	if (cur) cur->used = 0;
}
*/
import "C"

func init() { C.atlas_install() }

// resetArena releases everything Tree-sitter allocated on this thread. The caller must hold runtime.LockOSThread
// and must not use any tree or parser created before the call.
func resetArena() { C.atlas_reset() }
