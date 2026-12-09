// The keys the two doors are called by. Tauri v2 maps a Rust command's snake_case arguments to camelCase on this side (`request_id` is
// `requestId`), and a key it does not know is dropped, so the call fails at run time; doorArgs.test.ts holds them.

export const submitArgs = (project: string, words: string, requestId: string) => ({ project, words, requestId });
export const allowlistArgs = (project: string, on: boolean) => ({ project, on });
/** `crew_answer_engine`: a worker's question answered, with the id that makes a resend one answer. */
export const answerEngineArgs = (task: string, key: string, words: string, requestId: string) => ({ task, key, words, requestId });
/** `crew_deny_engine`: a ready item sent back with the captain's note, with the id that makes a resend one correction. */
export const denyEngineArgs = (task: string, key: string, words: string, requestId: string) => ({ task, key, words, requestId });
/** `crew_retry_engine`: a held card tried again. No words. */
export const retryEngineArgs = (task: string, key: string, requestId: string) => ({ task, key, requestId });
/** `crew_escalate_engine`: a held card sent to a cloud model. No words. */
export const escalateEngineArgs = (task: string, key: string, requestId: string) => ({ task, key, requestId });
/** `crew_set_default_model`: the default local model changed, with the id that makes a resend one change. */
export const setDefaultModelArgs = (id: string, requestId: string) => ({ id, requestId });
/** `crew_engine_factory`: the Hermes engine's tasks before `to` (the end of the week on screen). */
export const factoryArgs = (to: number) => ({ to });
/** `crew_record_first_task`: the captain's deliberate press records the first real task. Rust's argument is `task_id`, which Tauri v2 takes as `taskId` here (slice 11). */
export const recordFirstTaskArgs = (taskId: string) => ({ taskId });
/** `crew_set_engine`: `hermes` starts the trial, `firstmate` goes back (slice 11). The dialog is the confirmation; no command takes a `confirm`. */
export const setEngineArgs = (to: "hermes" | "firstmate") => ({ to });
/** `crew_save_engine_address`: where the engine's machine is reached and the short name the Mac shows it by (slice 11). */
export const saveEngineAddressArgs = (target: string, label: string) => ({ target, label });
