package memsrc

import (
	"testing"

	"github.com/nwverse/persona-extensions/extensions/enkeep-memory/internal/entry"
	"github.com/nwverse/persona-extensions/extensions/enkeep-memory/internal/store"
)

func TestExpiredPendingMarkerDoesNotTurnFreshOrdinaryQuoteIntoCorrectionBonus(t *testing.T) {
	e := &entry.Entry{
		ID: "calm-expired", Facet: entry.Interaction, Grain: entry.Action, Type: "rule",
		Text: "End after the result", Status: entry.Candidate, Origin: entry.Behavior,
		Flags: []string{"fast_hot:2026-12-01", "durable"},
		Evidence: []entry.Evidence{{
			Source: entry.SrcChat, Ref: "chats/calm", Day: "2026-12-29",
			Who: entry.WhoSelf, Role: "user", Authority: entry.AuthDirectSelfStatement,
			Quote: "End after the result",
		}},
	}
	st := &store.State{Entries: map[string]*entry.Entry{e.ID: e}}
	if bonus, ok := recentExplicitCorrectionRecallResolved(st, e, "2026-12-30", true); ok || bonus != 0 {
		t.Fatalf("expired marker plus ordinary quote earned correction bonus: bonus=%d ok=%t", bonus, ok)
	}
}
