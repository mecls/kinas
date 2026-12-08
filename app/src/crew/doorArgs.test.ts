import { describe, expect, test } from "bun:test";
import { allowlistArgs, answerEngineArgs, cutoverStepArgs, denyEngineArgs, escalateEngineArgs, factoryArgs, recordFirstTaskArgs, retryEngineArgs, setDefaultModelArgs, setEngineArgs, submitArgs } from "./doorArgs.ts";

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
  test("crew_deny_engine takes task, key, words and requestId (Rust's request_id)", () => {
    expect(denyEngineArgs("t1", `ready-${"a".repeat(40)}`, "add the missing test", "mac-1-1-0000")).toEqual({ task: "t1", key: `ready-${"a".repeat(40)}`, words: "add the missing test", requestId: "mac-1-1-0000" });
    expect(Object.keys(denyEngineArgs("a", "b", "c", "d")).sort()).toEqual(["key", "requestId", "task", "words"]);
  });
  test("crew_retry_engine and crew_escalate_engine take task, key and requestId, and no words", () => {
    expect(retryEngineArgs("t1", "b4-1796590000", "mac-1-1-0000")).toEqual({ task: "t1", key: "b4-1796590000", requestId: "mac-1-1-0000" });
    expect(escalateEngineArgs("t1", "b4-1796590000", "mac-1-1-0000")).toEqual({ task: "t1", key: "b4-1796590000", requestId: "mac-1-1-0000" });
    expect(Object.keys(retryEngineArgs("a", "b", "c")).sort()).toEqual(["key", "requestId", "task"]);
    expect(Object.keys(escalateEngineArgs("a", "b", "c")).sort()).toEqual(["key", "requestId", "task"]);
  });
  test("crew_set_default_model takes id and requestId (Rust's request_id)", () => {
    expect(setDefaultModelArgs("m-1", "mac-1-1-0000")).toEqual({ id: "m-1", requestId: "mac-1-1-0000" });
    expect(Object.keys(setDefaultModelArgs("a", "b")).sort()).toEqual(["id", "requestId"]);
  });
  test("crew_engine_factory takes to", () => {
    expect(factoryArgs(1_700_000_000_000)).toEqual({ to: 1_700_000_000_000 });
  });
  test("crew_record_first_task takes taskId (Rust's task_id) and confirm", () => {
    expect(recordFirstTaskArgs("t1")).toEqual({ taskId: "t1", confirm: true });
    expect(Object.keys(recordFirstTaskArgs("a")).sort()).toEqual(["confirm", "taskId"]);
  });
  test("crew_set_engine takes to and confirm; crew_backup_store and crew_record_reboot_check take confirm alone", () => {
    expect(setEngineArgs("hermes")).toEqual({ to: "hermes", confirm: true });
    expect(setEngineArgs("firstmate")).toEqual({ to: "firstmate", confirm: true });
    expect(cutoverStepArgs()).toEqual({ confirm: true });
  });
});
