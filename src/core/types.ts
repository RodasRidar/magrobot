// Shared domain types for Magrobot voice agent

export type PendingType =
  | "gate"        // transcription gate: show transcription, await Execute/Discard
  | "confirm"     // <needs_confirmation> critical action: awaiting spoken yes/no
  | "input"       // <needs_input> product/design question: awaiting spoken answer
  | "dirty_repo"  // uncommitted user changes before a task: awaiting OK/abort
  | "recovery";   // restart-recovery prompt: awaiting resume/discard

export type FsmState =
  | "IDLE"
  | "GATE"
  | "CONFIRM"
  | "INPUT"
  | "DIRTY_REPO"
  | "RECOVERY";

export interface Job {
  id: string;           // uuid
  chatId: number;
  fileId: string;       // telegram voice file_id (downloaded at run time)
  transcript: string | null; // STT transcription; null until transcription completes
  repo: string;         // repo alias captured at ENQUEUE time
  sessionName: string;  // named session captured at enqueue time (default "default")
  enqueuedAt: string;   // ISO timestamp
}

export interface Pending {
  type: PendingType;
  jobId: string | null; // the job this pending blocks (null for recovery)
  repo: string;
  sessionName: string;
  prompt: string;       // human-readable question already spoken/shown

  // confirm-only fields:
  confirmedAction?: string;    // the exact blocked action Claude asked to run
  resumeSessionId?: string;    // session to resume with relaxed allowlist
  allowlist?: string[];        // computed allowlist for the single action
  taskTranscript?: string;     // original task dictation (WARNING-B: used in ambiguous re-enqueue)

  // input-only fields:
  claudeQuestion?: string;     // relayed <needs_input> text

  createdAt: string;
}

export interface RepoSession {
  sessionId: string | null;   // UUID; null = fresh session next run
  startedAt: string | null;
}

export interface RepoState {
  path: string;                               // absolute repo path (from repos.json)
  sessions: Record<string, RepoSession>;      // name -> session ("default" always present)
}

export type ErrorShape = "spawn" | "runtime" | "truncated" | "empty";

export interface ErrorResult {
  kind: "error";
  shape: ErrorShape;
  sessionId: string | null;
  detail: string;
}

export interface AuditEvent {
  kind: "tool_use" | "permission_denial";
  name?: string;
  input?: unknown;
  detail?: string;
}
