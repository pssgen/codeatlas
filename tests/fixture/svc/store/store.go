// Package store keeps keys.
package store

type Keeper interface{ Put(key string) error }

type Mem struct{ inner *disk }

type disk struct{}

func (d *disk) flush() {}

// New returns an empty store.
func New() *Mem { return &Mem{} }

func (m *Mem) Put(k string) error { m.inner.flush(); return nil }

type other struct{}

func (o other) Put(k int) error { return nil }
