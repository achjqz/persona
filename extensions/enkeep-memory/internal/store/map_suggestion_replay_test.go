package store

import (
	"testing"

	"github.com/nwverse/persona-extensions/extensions/enkeep-memory/internal/entry"
)

func TestFastOverlayWithoutMapSuggestionClearsStaleCache(t *testing.T) {
	old := &entry.Entry{MapSuggestion: &entry.LedgerMapSuggestion{
		Action: "attach", RuleID: "rule-old", Day: "2026-12-29",
	}}
	e := &entry.Entry{}
	mergeOverlayEntry(old, e, "2026-12-30", false, nil, false, nil, 0, nil)
	if old.MapSuggestion != nil {
		t.Fatalf("replay without suggestion kept stale cache: %+v", old.MapSuggestion)
	}
}
