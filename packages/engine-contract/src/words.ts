// The closed word lists of the engine contract (ADR 0035). A list here, never a free string, is what keeps the cloud
// summary free of text from code (PRD rule 12): a value outside its list is refused by the parser, not passed through.

export const TASK_WORDS = ["queued", "planning", "working", "waiting-model", "testing", "reviewing", "needs-you", "worker-says-done", "ready", "merged", "closed", "failed", "interrupted", "stuck", "unknown"] as const;
export type TaskWord = (typeof TASK_WORDS)[number];

export const TESTS_STATES = ["passed", "failed", "not-run", "unknown"] as const;
export type TestsState = (typeof TESTS_STATES)[number];

export const SECURITY_STATES = ["passed", "failed", "flagged", "not-run", "unknown"] as const;
export type SecurityState = (typeof SECURITY_STATES)[number];

export const SECURITY_CHECKS = ["plants", "secrets", "protected-paths"] as const;
export type SecurityCheck = (typeof SECURITY_CHECKS)[number];

export const ADVISORY_STATES = ["none", "pending", "consistent", "concerns"] as const;
export type AdvisoryState = (typeof ADVISORY_STATES)[number];

export const MODEL_KINDS = ["local", "cloud"] as const;
export type ModelKind = (typeof MODEL_KINDS)[number];

export const LANES = ["cto", "pi-local", "pi-cloud"] as const;
export type Lane = (typeof LANES)[number];

export const ESCALATION_REASONS = ["corrections-limit", "local-failed", "too-large", "model-unavailable", "captain"] as const;
export type EscalationReason = (typeof ESCALATION_REASONS)[number];

export const TOKEN_SOURCES = ["reported", "estimated", "unknown"] as const;
export type TokenSource = (typeof TOKEN_SOURCES)[number];

export const ENGINE_STATUSES = ["up", "degraded", "down"] as const;
export type EngineStatus = (typeof ENGINE_STATUSES)[number];

export const WORKER_STATUSES = ["claimed", "working", "waiting-model", "blocked", "finished"] as const;
export type WorkerStatus = (typeof WORKER_STATUSES)[number];

export const DECISION_KINDS = ["question", "ready-to-merge", "failed-needs-you"] as const;
export type DecisionKind = (typeof DECISION_KINDS)[number];

export const EVENT_WORDS = ["submitted", "claimed", "held", "answered", "tests-passed", "tests-failed", "tests-not-run", "corrected", "escalated", "ready", "merged", "closed", "failed", "interrupted"] as const;
export type EventWord = (typeof EVENT_WORDS)[number];

export const TRIGGERS = ["initial", "correction", "escalation", "restart"] as const;
export type Trigger = (typeof TRIGGERS)[number];

export const ACTIVITY_KINDS = ["prompt", "tool", "text", "test", "note", "question", "state"] as const;
export type ActivityKind = (typeof ACTIVITY_KINDS)[number];

export const UNKNOWN = "unknown" as const;
/** A value the engine may be unable to give: the value, or the word `unknown`. Never blank, never null (PRD rule 3). */
export type Known<T> = T | typeof UNKNOWN;
