// Unit tests for the S1 FSM transitions
// Design §4.3, §10.1

import { describe, it, expect } from "vitest";
import { transition, type FsmContext, type FsmEffect } from "../../src/core/fsm.js";

const IDLE_CTX: FsmContext = { state: "IDLE", pending: null };

describe("FSM: IDLE state", () => {
  it("IDLE + transcription_ready → GATE with Speak, ShowButtons, PersistState effects", () => {
    const result = transition(IDLE_CTX, {
      kind: "transcription_ready",
      jobId: "job-1",
      transcript: "Haz un commit con los cambios",
    });

    expect(result.next.state).toBe("GATE");
    expect(result.next.pending).not.toBeNull();
    expect(result.next.pending?.type).toBe("gate");
    expect(result.next.pending?.jobId).toBe("job-1");
    expect(result.next.pending?.prompt).toBe("Haz un commit con los cambios");

    const effectTypes = result.effects.map((e) => e.effect);
    expect(effectTypes).toContain("Speak");
    expect(effectTypes).toContain("ShowButtons");
    expect(effectTypes).toContain("PersistState");
  });

  it("IDLE + recovery_needed → RECOVERY with Announce, PersistState effects", () => {
    const result = transition(IDLE_CTX, {
      kind: "recovery_needed",
      queuedCount: 2,
      pendingPrompt: null,
    });

    expect(result.next.state).toBe("RECOVERY");
    expect(result.next.pending?.type).toBe("recovery");

    const effectTypes = result.effects.map((e) => e.effect);
    expect(effectTypes).toContain("Announce");
    expect(effectTypes).toContain("PersistState");
  });

  it("IDLE + recovery_needed with pendingPrompt → Announce includes task text", () => {
    const result = transition(IDLE_CTX, {
      kind: "recovery_needed",
      queuedCount: 1,
      pendingPrompt: "Hace un commit con los cambios",
    });

    expect(result.next.state).toBe("RECOVERY");
    const announce = result.effects.find((e) => e.effect === "Announce") as Extract<
      import("../../src/core/fsm.js").FsmEffect,
      { effect: "Announce" }
    >;
    expect(announce).toBeDefined();
    expect(announce.text).toContain("Hace un commit con los cambios");
    expect(announce.text).toContain("1 tarea pendiente");
  });

  it("IDLE + recovery_needed with 0 queued and null pendingPrompt → uses fallback announcement", () => {
    const result = transition(IDLE_CTX, {
      kind: "recovery_needed",
      queuedCount: 0,
      pendingPrompt: null,
    });

    const announce = result.effects.find((e) => e.effect === "Announce") as Extract<
      import("../../src/core/fsm.js").FsmEffect,
      { effect: "Announce" }
    >;
    expect(announce).toBeDefined();
    expect(announce.text.length).toBeGreaterThan(10);
  });

  it("IDLE + recovery_needed with pendingPrompt and 0 queued → does NOT mention '0 tareas', shows only pending-task sentence", () => {
    // Fix 3: when pendingPrompt != null and queuedCount === 0, announcement must NOT say "0 tareas pendientes"
    const result = transition(IDLE_CTX, {
      kind: "recovery_needed",
      queuedCount: 0,
      pendingPrompt: "Hace un commit con los cambios",
    });

    expect(result.next.state).toBe("RECOVERY");
    const announce = result.effects.find((e) => e.effect === "Announce") as Extract<
      import("../../src/core/fsm.js").FsmEffect,
      { effect: "Announce" }
    >;
    expect(announce).toBeDefined();
    // Must contain the pending prompt text
    expect(announce.text).toContain("Hace un commit con los cambios");
    // Must NOT say "0 tareas" or "0 tarea"
    expect(announce.text).not.toMatch(/0 tarea/);
  });

  it("IDLE + recovery_needed → effects include ShowButtons (Fix 1a)", () => {
    const result = transition(IDLE_CTX, {
      kind: "recovery_needed",
      queuedCount: 2,
      pendingPrompt: null,
    });

    expect(result.next.state).toBe("RECOVERY");
    const effectTypes = result.effects.map((e) => e.effect);
    expect(effectTypes).toContain("ShowButtons");
    expect(effectTypes).toContain("Announce");
    expect(effectTypes).toContain("PersistState");
  });

  it("IDLE + unknown event → stays IDLE with no effects", () => {
    const result = transition(IDLE_CTX, { kind: "resolved" });

    expect(result.next.state).toBe("IDLE");
    expect(result.effects).toHaveLength(0);
  });
});

describe("FSM: GATE state", () => {
  const gatePending = {
    type: "gate" as const,
    jobId: "job-1",
    repo: "myrepo",
    sessionName: "default",
    prompt: "¿Ejecuto?",
    createdAt: "2026-07-06T00:00:00Z",
  };

  const GATE_CTX: FsmContext = {
    state: "GATE",
    pending: gatePending,
  };

  it("GATE + answer{affirm} → IDLE with SpawnJob, PersistState effects", () => {
    const result = transition(GATE_CTX, { kind: "answer", classified: "affirm" });

    expect(result.next.state).toBe("IDLE");
    expect(result.next.pending).toBeNull();

    const effectTypes = result.effects.map((e) => e.effect);
    expect(effectTypes).toContain("SpawnJob");
    expect(effectTypes).toContain("PersistState");

    const spawnEffect = result.effects.find((e) => e.effect === "SpawnJob") as Extract<FsmEffect, { effect: "SpawnJob" }>;
    expect(spawnEffect?.jobId).toBe("job-1");
  });

  it("GATE + answer{negate} → IDLE with DropJob, Notice, PersistState effects", () => {
    const result = transition(GATE_CTX, { kind: "answer", classified: "negate" });

    expect(result.next.state).toBe("IDLE");
    expect(result.next.pending).toBeNull();

    const effectTypes = result.effects.map((e) => e.effect);
    expect(effectTypes).toContain("DropJob");
    expect(effectTypes).toContain("Notice");
    expect(effectTypes).toContain("PersistState");
  });

  it("GATE + answer{ambiguous} → IDLE with DropJob, Notice, EnqueueAsTask, PersistState (dictation re-enters as task)", () => {
    const result = transition(GATE_CTX, { kind: "answer", classified: "ambiguous" });

    expect(result.next.state).toBe("IDLE");
    expect(result.next.pending).toBeNull();

    const effectTypes = result.effects.map((e) => e.effect);
    expect(effectTypes).toContain("DropJob");
    expect(effectTypes).toContain("Notice");
    expect(effectTypes).toContain("EnqueueAsTask");
    expect(effectTypes).toContain("PersistState");
  });

  it("GATE + answer{keyword} → stays GATE with EnqueueAsTask (no gate answer)", () => {
    const result = transition(GATE_CTX, { kind: "answer", classified: "keyword" });

    // Stays in GATE (pending unchanged)
    expect(result.next.state).toBe("GATE");

    const effectTypes = result.effects.map((e) => e.effect);
    expect(effectTypes).toContain("EnqueueAsTask");
    // No PersistState — gate stays open
    expect(effectTypes).not.toContain("PersistState");
  });

  it("GATE + unknown event → stays GATE with no effects", () => {
    const result = transition(GATE_CTX, { kind: "resolved" });

    expect(result.next.state).toBe("GATE");
    expect(result.effects).toHaveLength(0);
  });
});

describe("FSM: RECOVERY state", () => {
  const recoveryPending = {
    type: "recovery" as const,
    jobId: null,
    repo: "",
    sessionName: "default",
    prompt: "¿Retomamos las tareas pendientes?",
    createdAt: "2026-07-06T00:00:00Z",
  };

  const RECOVERY_CTX: FsmContext = {
    state: "RECOVERY",
    pending: recoveryPending,
  };

  it("RECOVERY + answer{affirm} → IDLE with RequeueJobs, PersistState effects", () => {
    const result = transition(RECOVERY_CTX, { kind: "answer", classified: "affirm" });

    expect(result.next.state).toBe("IDLE");
    expect(result.next.pending).toBeNull();

    const effectTypes = result.effects.map((e) => e.effect);
    expect(effectTypes).toContain("RequeueJobs");
    expect(effectTypes).toContain("PersistState");
  });

  it("RECOVERY + answer{negate} → IDLE with ClearQueue, PersistState effects", () => {
    const result = transition(RECOVERY_CTX, { kind: "answer", classified: "negate" });

    expect(result.next.state).toBe("IDLE");
    expect(result.next.pending).toBeNull();

    const effectTypes = result.effects.map((e) => e.effect);
    expect(effectTypes).toContain("ClearQueue");
    expect(effectTypes).toContain("PersistState");
  });

  it("RECOVERY + answer{ambiguous} → IDLE with ClearQueue, PersistState (treated as negate)", () => {
    const result = transition(RECOVERY_CTX, { kind: "answer", classified: "ambiguous" });

    expect(result.next.state).toBe("IDLE");
    expect(result.next.pending).toBeNull();

    const effectTypes = result.effects.map((e) => e.effect);
    expect(effectTypes).toContain("ClearQueue");
    expect(effectTypes).toContain("PersistState");
  });

  it("RECOVERY + unknown event → stays RECOVERY with no effects (defensive)", () => {
    const result = transition(RECOVERY_CTX, { kind: "resolved" });

    expect(result.next.state).toBe("RECOVERY");
    expect(result.effects).toHaveLength(0);
  });
});

// S2-T6: CONFIRM, INPUT, DIRTY_REPO state transitions
describe("FSM: CONFIRM state (S2)", () => {
  const confirmPending = {
    type: "confirm" as const,
    jobId: "job-1",
    repo: "myrepo",
    sessionName: "default",
    prompt: "¿Confirmás git push origin dev?",
    confirmedAction: "git push origin dev",
    resumeSessionId: "session-uuid-1",
    allowlist: ["Bash(git push origin dev*)"],
    createdAt: "2026-07-06T00:00:00Z",
  };

  const CONFIRM_CTX: import("../../src/core/fsm.js").FsmContext = {
    state: "CONFIRM",
    pending: confirmPending,
  };

  it("CONFIRM + answer{affirm} → IDLE with ResumeConfirmed, PersistState effects", () => {
    const result = transition(CONFIRM_CTX, { kind: "answer", classified: "affirm" });
    expect(result.next.state).toBe("IDLE");
    expect(result.next.pending).toBeNull();
    const effectTypes = result.effects.map((e) => e.effect);
    expect(effectTypes).toContain("ResumeConfirmed");
    expect(effectTypes).toContain("PersistState");
  });

  it("CONFIRM + answer{negate} → IDLE with AbortAction, Notice, PersistState", () => {
    const result = transition(CONFIRM_CTX, { kind: "answer", classified: "negate" });
    expect(result.next.state).toBe("IDLE");
    expect(result.next.pending).toBeNull();
    const effectTypes = result.effects.map((e) => e.effect);
    expect(effectTypes).toContain("AbortAction");
    expect(effectTypes).toContain("PersistState");
  });

  it("CONFIRM + answer{ambiguous} → IDLE with DropJob, Notice, EnqueueAsTask, PersistState (decision 20)", () => {
    const result = transition(CONFIRM_CTX, { kind: "answer", classified: "ambiguous" });
    expect(result.next.state).toBe("IDLE");
    const effectTypes = result.effects.map((e) => e.effect);
    expect(effectTypes).toContain("DropJob");
    expect(effectTypes).toContain("EnqueueAsTask");
    expect(effectTypes).toContain("PersistState");
  });

  it("CONFIRM + answer{keyword} → stays CONFIRM with EnqueueAsTask (escape hatch)", () => {
    const result = transition(CONFIRM_CTX, { kind: "answer", classified: "keyword" });
    expect(result.next.state).toBe("CONFIRM");
    const effectTypes = result.effects.map((e) => e.effect);
    expect(effectTypes).toContain("EnqueueAsTask");
  });

  it("IDLE + needs_confirmation → CONFIRM with SpawnConfirmVoice, PersistState effects", () => {
    const IDLE_CTX: import("../../src/core/fsm.js").FsmContext = { state: "IDLE", pending: null };
    const result = transition(IDLE_CTX, {
      kind: "needs_confirmation",
      jobId: "job-1",
      action: "git push origin dev",
      resumeSessionId: "sess-123",
    });
    expect(result.next.state).toBe("CONFIRM");
    expect(result.next.pending?.type).toBe("confirm");
    expect(result.next.pending?.confirmedAction).toBe("git push origin dev");
    const effectTypes = result.effects.map((e) => e.effect);
    expect(effectTypes).toContain("SpawnConfirmVoice");
    expect(effectTypes).toContain("PersistState");
  });
});

describe("FSM: INPUT state (S2)", () => {
  const inputPending = {
    type: "input" as const,
    jobId: "job-2",
    repo: "myrepo",
    sessionName: "default",
    prompt: "¿Cuál es la estrategia de entrega?",
    claudeQuestion: "¿Cuál es la estrategia de entrega?",
    resumeSessionId: "session-uuid-2",
    createdAt: "2026-07-06T00:00:00Z",
  };

  const INPUT_CTX: import("../../src/core/fsm.js").FsmContext = {
    state: "INPUT",
    pending: inputPending,
  };

  it("INPUT + answer{affirm} (free-text sentinel) → IDLE with ResumeWithAnswer, PersistState", () => {
    const result = transition(INPUT_CTX, { kind: "answer", classified: "affirm" });
    expect(result.next.state).toBe("IDLE");
    expect(result.next.pending).toBeNull();
    const effectTypes = result.effects.map((e) => e.effect);
    expect(effectTypes).toContain("ResumeWithAnswer");
    expect(effectTypes).toContain("PersistState");
  });

  it("INPUT + answer{keyword} → stays INPUT with EnqueueAsTask (/text escape-hatch)", () => {
    const result = transition(INPUT_CTX, { kind: "answer", classified: "keyword" });
    expect(result.next.state).toBe("INPUT");
    const effectTypes = result.effects.map((e) => e.effect);
    expect(effectTypes).toContain("EnqueueAsTask");
    expect(effectTypes).not.toContain("PersistState");
  });

  it("IDLE + needs_input → INPUT with RelayQuestion, PersistState effects", () => {
    const IDLE_CTX: import("../../src/core/fsm.js").FsmContext = { state: "IDLE", pending: null };
    const result = transition(IDLE_CTX, {
      kind: "needs_input",
      jobId: "job-2",
      question: "¿Qué estrategia de entrega usamos?",
      resumeSessionId: "sess-456",
    });
    expect(result.next.state).toBe("INPUT");
    expect(result.next.pending?.type).toBe("input");
    expect(result.next.pending?.claudeQuestion).toBe("¿Qué estrategia de entrega usamos?");
    const effectTypes = result.effects.map((e) => e.effect);
    expect(effectTypes).toContain("RelayQuestion");
    expect(effectTypes).toContain("PersistState");
  });
});

describe("FSM: DIRTY_REPO state (S2)", () => {
  const dirtyPending = {
    type: "dirty_repo" as const,
    jobId: "job-3",
    repo: "myrepo",
    sessionName: "default",
    prompt: "El repositorio tiene cambios sin confirmar. ¿Continuamos?",
    createdAt: "2026-07-06T00:00:00Z",
  };

  const DIRTY_CTX: import("../../src/core/fsm.js").FsmContext = {
    state: "DIRTY_REPO",
    pending: dirtyPending,
  };

  it("DIRTY_REPO + answer{affirm} → IDLE with SpawnJob, PersistState effects", () => {
    const result = transition(DIRTY_CTX, { kind: "answer", classified: "affirm" });
    expect(result.next.state).toBe("IDLE");
    expect(result.next.pending).toBeNull();
    const effectTypes = result.effects.map((e) => e.effect);
    expect(effectTypes).toContain("SpawnJob");
    expect(effectTypes).toContain("PersistState");
    const spawnEffect = result.effects.find(
      (e) => e.effect === "SpawnJob"
    ) as Extract<FsmEffect, { effect: "SpawnJob" }>;
    expect(spawnEffect?.jobId).toBe("job-3");
  });

  it("DIRTY_REPO + answer{negate} → IDLE with DropJob, Notice, PersistState", () => {
    const result = transition(DIRTY_CTX, { kind: "answer", classified: "negate" });
    expect(result.next.state).toBe("IDLE");
    expect(result.next.pending).toBeNull();
    const effectTypes = result.effects.map((e) => e.effect);
    expect(effectTypes).toContain("DropJob");
    expect(effectTypes).toContain("PersistState");
  });

  it("DIRTY_REPO + answer{ambiguous} → IDLE with DropJob, Notice, PersistState (treated as negate)", () => {
    const result = transition(DIRTY_CTX, { kind: "answer", classified: "ambiguous" });
    expect(result.next.state).toBe("IDLE");
    const effectTypes = result.effects.map((e) => e.effect);
    expect(effectTypes).toContain("DropJob");
    expect(effectTypes).toContain("PersistState");
  });

  it("IDLE + dirty_repo → DIRTY_REPO with SpokenDirtyPrompt, PersistState effects", () => {
    const IDLE_CTX: import("../../src/core/fsm.js").FsmContext = { state: "IDLE", pending: null };
    const result = transition(IDLE_CTX, { kind: "dirty_repo", jobId: "job-3" });
    expect(result.next.state).toBe("DIRTY_REPO");
    expect(result.next.pending?.type).toBe("dirty_repo");
    const effectTypes = result.effects.map((e) => e.effect);
    expect(effectTypes).toContain("SpokenDirtyPrompt");
    expect(effectTypes).toContain("PersistState");
  });

  it("DIRTY_REPO + unknown event → stays DIRTY_REPO with no effects (defensive)", () => {
    const result = transition(DIRTY_CTX, { kind: "resolved" });
    expect(result.next.state).toBe("DIRTY_REPO");
    expect(result.effects).toHaveLength(0);
  });
});

// WARNING-B: CONFIRM ambiguous must EnqueueAsTask with taskTranscript, not the prompt
describe("FSM: CONFIRM ambiguous uses taskTranscript (WARNING-B)", () => {
  it("CONFIRM ambiguous EnqueueAsTask uses taskTranscript, not the ¿Confirmás X? prompt", () => {
    const confirmPendingWithTranscript = {
      type: "confirm" as const,
      jobId: "job-1",
      repo: "myrepo",
      sessionName: "default",
      prompt: "¿Confirmás git push origin dev?",
      confirmedAction: "git push origin dev",
      resumeSessionId: "sess-1",
      allowlist: ["Bash(git push origin dev*)"],
      taskTranscript: "push the changes to dev",
      createdAt: "2026-07-07T00:00:00Z",
    };
    const ctx: import("../../src/core/fsm.js").FsmContext = {
      state: "CONFIRM",
      pending: confirmPendingWithTranscript,
    };

    const result = transition(ctx, { kind: "answer", classified: "ambiguous" });

    expect(result.next.state).toBe("IDLE");
    const enqueueEffect = result.effects.find((e) => e.effect === "EnqueueAsTask") as
      Extract<import("../../src/core/fsm.js").FsmEffect, { effect: "EnqueueAsTask" }>;
    expect(enqueueEffect).toBeDefined();
    // Must use the original dictation, NOT the confirmation question
    expect(enqueueEffect.text).toBe("push the changes to dev");
    expect(enqueueEffect.text).not.toContain("¿Confirmás");
  });

  it("CONFIRM ambiguous with no taskTranscript falls back to prompt (no regression)", () => {
    const confirmPendingNoTranscript = {
      type: "confirm" as const,
      jobId: "job-1",
      repo: "myrepo",
      sessionName: "default",
      prompt: "¿Confirmás git push origin dev?",
      confirmedAction: "git push origin dev",
      resumeSessionId: "sess-1",
      allowlist: ["Bash(git push origin dev*)"],
      createdAt: "2026-07-07T00:00:00Z",
    };
    const ctx: import("../../src/core/fsm.js").FsmContext = {
      state: "CONFIRM",
      pending: confirmPendingNoTranscript,
    };

    const result = transition(ctx, { kind: "answer", classified: "ambiguous" });

    const enqueueEffect = result.effects.find((e) => e.effect === "EnqueueAsTask") as
      Extract<import("../../src/core/fsm.js").FsmEffect, { effect: "EnqueueAsTask" }>;
    expect(enqueueEffect).toBeDefined();
    // Falls back to prompt when taskTranscript not present
    expect(enqueueEffect.text).toBe("¿Confirmás git push origin dev?");
  });
});

// CRITICAL-2: nested needs_confirmation during resume creates new CONFIRM
describe("FSM: nested needs_confirmation creates new CONFIRM (CRITICAL-2)", () => {
  it("CONFIRM + needs_confirmation event → replaces pending with new CONFIRM (nested action)", () => {
    const existingConfirm = {
      type: "confirm" as const,
      jobId: "job-1",
      repo: "myrepo",
      sessionName: "default",
      prompt: "¿Confirmás git push origin dev?",
      confirmedAction: "git push origin dev",
      resumeSessionId: "sess-1",
      allowlist: ["Bash(git push origin dev*)"],
      taskTranscript: "push the changes",
      createdAt: "2026-07-07T00:00:00Z",
    };
    const ctx: import("../../src/core/fsm.js").FsmContext = {
      state: "CONFIRM",
      pending: existingConfirm,
    };

    // A resume emits a second needs_confirmation for a different action
    const result = transition(ctx, {
      kind: "needs_confirmation",
      jobId: "job-1",
      action: "git push origin main",
      resumeSessionId: "sess-2",
    });

    expect(result.next.state).toBe("CONFIRM");
    expect(result.next.pending?.confirmedAction).toBe("git push origin main");
    expect(result.next.pending?.resumeSessionId).toBe("sess-2");
    // taskTranscript carried forward from existing pending
    expect(result.next.pending?.taskTranscript).toBe("push the changes");
    const effectTypes = result.effects.map((e) => e.effect);
    expect(effectTypes).toContain("SpawnConfirmVoice");
    expect(effectTypes).toContain("PersistState");
  });
});

describe("FSM: PersistState emitted on every pending enter/exit", () => {
  it("IDLE→GATE emits PersistState", () => {
    const result = transition(IDLE_CTX, { kind: "transcription_ready", jobId: "j1", transcript: "Tarea de prueba" });
    expect(result.effects.some((e) => e.effect === "PersistState")).toBe(true);
  });

  it("GATE→IDLE (affirm) emits PersistState", () => {
    const ctx: FsmContext = {
      state: "GATE",
      pending: { type: "gate", jobId: "j1", repo: "", sessionName: "default", prompt: "", createdAt: "" },
    };
    const result = transition(ctx, { kind: "answer", classified: "affirm" });
    expect(result.effects.some((e) => e.effect === "PersistState")).toBe(true);
  });

  it("GATE→IDLE (negate) emits PersistState", () => {
    const ctx: FsmContext = {
      state: "GATE",
      pending: { type: "gate", jobId: "j1", repo: "", sessionName: "default", prompt: "", createdAt: "" },
    };
    const result = transition(ctx, { kind: "answer", classified: "negate" });
    expect(result.effects.some((e) => e.effect === "PersistState")).toBe(true);
  });

  it("IDLE→RECOVERY emits PersistState", () => {
    const result = transition(IDLE_CTX, {
      kind: "recovery_needed",
      queuedCount: 0,
      pendingPrompt: null,
    });
    expect(result.effects.some((e) => e.effect === "PersistState")).toBe(true);
  });
});
