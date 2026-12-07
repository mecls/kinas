import { describe, expect, test } from "bun:test";
import { allowlistArgs, answerEngineArgs, submitArgs } from "./doorArgs.ts";

// Tauri v2 turns a Rust command's snake_case arguments into camelCase on the JavaScript side: a wrong key is dropped and the call fails at
// run time, which nothing else would catch. So the argument objects are pure and their keys are held here.

describe("the doors' argument keys", () => {
  test("crew_submit takes project, words and requestId (Rust's request_id)", () => {
    expect(submitArgs("kinas", "do it", "mac-1-1-0000")).toEqual({ project: "kinas", words: "do it", requestId: "mac-1-1-0000" });
    expect(Object.keys(submitArgs("a", "b", "c")).sort()).toEqual(["project", "requestId", "words"]);
  });
  test("crew_set_allowlist takes project and on", () => {
    expect(allowlistArgs("kinas", true)).toEqual({ project: "kinas", on: true });
    expect(Object.keys(allowlistArgs("a", false)).sort()).toEqual(["on", "project"]);
  });
  test("crew_answer_engine takes task, key, words and requestId (Rust's request_id)", () => {
    expect(answerEngineArgs("t1", "b4-1796590000", "use the second", "mac-1-1-0000")).toEqual({ task: "t1", key: "b4-1796590000", words: "use the second", requestId: "mac-1-1-0000" });
    expect(Object.keys(answerEngineArgs("a", "b", "c", "d")).sort()).toEqual(["key", "requestId", "task", "words"]);
  });
});
