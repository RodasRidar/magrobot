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
    });

    expect(result.next.state).toBe("GATE");
    expect(result.next.pending).not.toBeNull();
    expect(result.next.pending?.type).toBe("gate");
    expect(result.next.pending?.jobId).toBe("job-1");

    const effectTypes = result.effects.map((e) => e.effect);
    expect(effectTypes).toContain("Speak");
    expect(effectTypes).toContain("ShowButtons");
    expect(effectTypes).toContain("PersistState");
  });

  it("IDLE + recovery_needed → RECOVERY with Announce, PersistState effects", () => {
    const result = transition(IDLE_CTX, { kind: "recovery_needed" });

    expect(result.next.state).toBe("RECOVERY");
    expect(result.next.pending?.type).toBe("recovery");

    const effectTypes = result.effects.map((e) => e.effect);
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

describe("FSM: PersistState emitted on every pending enter/exit", () => {
  it("IDLE→GATE emits PersistState", () => {
    const result = transition(IDLE_CTX, { kind: "transcription_ready", jobId: "j1" });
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
    const result = transition(IDLE_CTX, { kind: "recovery_needed" });
    expect(result.effects.some((e) => e.effect === "PersistState")).toBe(true);
  });
});
