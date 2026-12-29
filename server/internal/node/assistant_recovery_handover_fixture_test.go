//go:build !node_shard || node_assistant

package node

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	nodeassistant "github.com/nwverse/persona/server/internal/node/assistant"
	"github.com/nwverse/persona/server/internal/proto"
)

// Handover tests exercise ownership and retry budgets, not the installed shell or Agent CLI.
// Join each recovery before restoring its hooks: receiving a send is not the worker's completion.
func stubHandoverRecovery(t *testing.T, nodes ...*Node) {
	t.Helper()
	models, send := assistantRecoveryModels, assistantRecoverySend
	assistantRecoveryModels = func(context.Context, *Node, string) (proto.LauncherModels, error) {
		return proto.LauncherModels{Models: []proto.AgentModel{{ID: "primary-model"}, {ID: "fallback-model"}}}, nil
	}
	t.Cleanup(func() {
		for _, n := range nodes {
			waitHandoverRecovery(t, n)
		}
		assistantRecoveryModels, assistantRecoverySend = models, send
	})
}

func waitHandoverRecovery(t *testing.T, n *Node) {
	t.Helper()
	n.mu.Lock()
	recoveries := n.recoveries()
	n.mu.Unlock()
	late := time.After(2 * time.Second)
	for id := range recoveries.Standing() {
		for done, _ := recoveries.Sending(id); done != nil; done, _ = recoveries.Sending(id) {
			select {
			case <-done:
			case <-late:
				t.Fatal("handover recovery worker did not finish before fixture teardown")
			}
		}
	}
}

func TestAssistantCarriedFailureWithoutFallbackEndsTurn(t *testing.T) {
	for _, name := range []string{"catalog unavailable", "catalog empty"} {
		t.Run(name, func(t *testing.T) {
			k := newAssistantKeeper()
			a, b := assistantNode(t), assistantNode(t)
			a.keeperState, b.keeperState = k, k
			const id = "11111111-2222-3333-4444-555555555555"
			p := keptProc(t, a, id, "claude", func(s *procNow) { s.Launcher = "claude" }, func(v *procNow) {
				v.Model, v.Busy, v.ReplyModel = modelExecution{Model: "primary-model"}, true, "primary-model"
			})
			stubHandoverRecovery(t, a, b)
			p.MessageStarted(0, "primary-model", true)
			a.retried(p)
			assistantRecoveryModels = func(context.Context, *Node, string) (proto.LauncherModels, error) {
				if name == "catalog unavailable" {
					return proto.LauncherModels{}, errors.New("synthetic catalog unavailable")
				}
				return proto.LauncherModels{}, nil
			}
			assistantRecoverySend = func(context.Context, *Node, *nodeassistant.Process, string, string, modelExecution) error {
				t.Error("a carried failure without a fallback attempted a recovery send")
				return nil
			}
			a.handOverAssistants()
			if !a.recoverAssistantResult(p, true, "There is an issue with the selected model (primary-model). It may not exist or you may not have access to it.") {
				t.Fatal("the first failure in the handover gap was not carried")
			}
			if adopted := k.adopt(b); len(adopted) != 1 || adopted[0] != p {
				t.Fatalf("the live conversation was not adopted: %+v", adopted)
			}
			b.resumeAdoptedFailures(true)
			waitHandoverRecovery(t, b)
			b.mu.Lock()
			recovery, current := b.recoveries().Of(id), b.processes.Session(id)
			b.mu.Unlock()
			busy := nowOf(p).Busy
			if recovery != nil || busy {
				t.Fatal("an undeliverable carried failure left the conversation recovering")
			}
			if current != p || !p.Alive() {
				t.Fatal("fallback discovery failure replaced or stopped the handed-over process")
			}
		})
	}
}

// TestAssistantRecoveryCrossGenerationRace verifies the shared registry's n->k->reg lock order through a real gap handover (#33387).
func TestAssistantRecoveryCrossGenerationRace(t *testing.T) {
	k := newAssistantKeeper()
	a, b := assistantNode(t), assistantNode(t)
	a.keeperState, b.keeperState = k, k
	id := "11111111-2222-3333-4444-555555555555"
	p := keptProc(t, a, id, "claude", func(v *procNow) {
		v.Launcher = "claude"
		v.Model, v.Busy = modelExecution{Model: "primary-model"}, true
	})
	failure := recoveryChoiceFailure(p)
	release := make(chan struct{})
	stubHandoverRecovery(t, a, b)
	assistantRecoverySend = func(context.Context, *Node, *nodeassistant.Process, string, string, modelExecution) error {
		<-release
		return nil
	}
	a.handOverAssistants()
	var wg sync.WaitGroup
	burst := func(n int, fn func()) {
		for range n {
			wg.Add(1)
			go func() { defer wg.Done(); fn() }()
		}
	}
	burst(12, func() { _ = a.recoverAssistantResult(p, true, failure) })
	burst(1, func() { _ = k.adopt(b) })
	burst(8, func() {
		for range 200 {
			_ = b.recoveries().Of(id)
		}
	})
	done := make(chan struct{})
	go func() { wg.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("concurrent gap claim/adopt/readopt deadlocked on the recovery locks")
	}
	if b.recoveries().Of(id) == nil {
		t.Fatal("the cross-generation recovery chain was lost during the concurrent handover")
	}
	close(release)
	waitHandoverRecovery(t, b)
}

// P1 (#33387 W5-5b): adopt binds the new owner in the owner-read/adoption-lock gap; the locked recheck forwards the gap
// failure to that owner instead of parking one adopt's snapshot passed.
func TestAssistantRecoveryForwardsGapFailureAfterAdoptionOwnerChange(t *testing.T) {
	k := newAssistantKeeper()
	a, b := assistantNode(t), assistantNode(t)
	a.keeperState, b.keeperState = k, k
	const id = "11111111-2222-3333-4444-555555555555"
	p := keptProc(t, a, id, "claude", func(v *procNow) {
		v.Launcher = "claude"
		v.Model, v.Busy = modelExecution{Model: "primary-model"}, true
	})
	stubHandoverRecovery(t, a, b)
	owner := make(chan *Node, 1)
	assistantRecoverySend = func(_ context.Context, n *Node, _ *nodeassistant.Process, _, _ string, _ modelExecution) error {
		owner <- n
		return errors.New("synthetic") // exhausts the chain: finish clears busy and the row
	}
	a.handOverAssistants()
	assistantRecoveryGapGate = func() { _ = k.adopt(b) }
	t.Cleanup(func() { assistantRecoveryGapGate = nil })
	_ = a.recoverAssistantResult(p, true, recoveryChoiceFailure(p))
	select {
	case got := <-owner:
		if got != b {
			t.Fatalf("gap failure ran on %p, want new owner %p", got, b)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the gap failure was not forwarded to the new owner")
	}
	waitFor(t, "recovery clears its row and busy", func() bool {
		b.mu.Lock()
		gone := b.recoveries().Of(id) == nil
		b.mu.Unlock()
		return gone && !p.Turning()
	})
}

// P2 (#33387 W5-5b): discarding a kept process takes its recovery row too, else the next generation falsely reports the
// session recovering and rejects restore/rewind; a replacement's newer row survives a late forget.
func TestAssistantKeepDiscardsRecoveryWithTheProcess(t *testing.T) {
	const id = "22222222-3333-4444-5555-666666666666"
	env := func(pid int) (*assistantKeeper, *Node, *Node, *nodeassistant.Process) {
		k := newAssistantKeeper()
		a, b := assistantNode(t), assistantNode(t)
		a.keeperState, b.keeperState = k, k
		p := fakeAssistantProc(id, pid, "", false, false)
		p.HoldTurn()
		a.processes.Register(id, "", p)
		a.retried(p)
		a.handOverAssistants()
		return k, a, b, p
	}
	t.Run("forget before adoption", func(t *testing.T) {
		_, a, b, p := env(5101)
		p.WaitedFor() // the exit the moment Wait returns
		a.detachReaped(p)
		if b.recoveries().Of(id) != nil {
			t.Fatal("forget left the dead process's recovery row for the next generation")
		}
	})
	t.Run("adopt cannot install an exited process", func(t *testing.T) {
		k, _, b, _ := env(5102)
		assistantAdoptBeforeInstallGate = func(q *nodeassistant.Process) { q.WaitedFor(); alreadyEnded(q) }
		t.Cleanup(func() { assistantAdoptBeforeInstallGate = nil })
		if kept := k.adopt(b); len(kept) != 0 {
			t.Fatalf("an exited process was adopted: %d", len(kept))
		}
		if b.recoveries().Of(id) != nil || b.processes.Session(id) != nil || k.sessions.Present(id) {
			t.Fatal("the !installed discard left the recovery row or the process in a table")
		}
	})
	t.Run("adopt skips a process reaped before the loop", func(t *testing.T) {
		k, _, b, p := env(5105)
		p.WaitedFor()
		if kept := k.adopt(b); len(kept) != 0 {
			t.Fatalf("a reaped process was adopted: %d", len(kept))
		}
		if b.recoveries().Of(id) != nil || k.sessions.Present(id) {
			t.Fatal("the pre-install discard left the recovery row or keeper entry")
		}
	})
	t.Run("replacement chain survives a late old-process forget", func(t *testing.T) {
		k := newAssistantKeeper()
		old, next := fakeAssistantProc(id, 5103, "", false, false), fakeAssistantProc(id, 5104, "", false, false)
		k.sessions.Set(id, old)
		n := assistantNode(t)
		n.keeperState = k
		row := n.retried(next)
		k.forget(old, false)
		if k.recoveries.Of(id) != row {
			t.Fatal("forget removed the replacement's recovery row")
		}
	})
}
