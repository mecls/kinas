// The only validators of an id the contract carries. Everything that reaches a command line or a file name passes one.

/** A Kanban card id as Hermes prints one: `t_` and eight lowercase hex digits. */
export const validCardId = (v: unknown): v is string => typeof v === "string" && /^t_[0-9a-f]{8}$/.test(v);

/** A request id for idempotence: 8 to 64 of letters, digits, `_` and `-`. */
export const validRequestId = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(v);

/** A project name: one segment of plain characters, not starting with `-` or `.`. */
export const validProject = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/.test(v);

/** A full git commit id. */
export const validSha = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{40}$/.test(v);

/** A pull request address on GitHub: https, an owner and a repository, `/pull/` and a number. */
export const validPrUrl = (v: unknown): v is string => typeof v === "string" && v.length <= 200 && /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[0-9]{1,7}$/.test(v);
