// The keys the two doors are called by. Tauri v2 maps a Rust command's snake_case arguments to camelCase on this side (`request_id` is
// `requestId`), and a key it does not know is dropped, so the call fails at run time; doorArgs.test.ts holds them.

export const submitArgs = (project: string, words: string, requestId: string) => ({ project, words, requestId });
export const allowlistArgs = (project: string, on: boolean) => ({ project, on });
/** `crew_answer_engine`: a worker's question answered, with the id that makes a resend one answer. */
export const answerEngineArgs = (task: string, key: string, words: string, requestId: string) => ({ task, key, words, requestId });
