import { describe, expect, test } from "bun:test";
import type { KanbanCard } from "./kanban.ts";
import { queuePosition, waitEstimate } from "./queue.ts";

const card = (id: string, over: Partial<KanbanCard> = {}): KanbanCard => ({
  id, title: id, body: "", assignee: "pi-local", tenant: null, status: "ready", priority: 0, created_at: 1_000, started_at: null, completed_at: null, workspace_kind: null, branch_name: null,
  max_runtime_seconds: null, model_override: null, provider_override: null, completion_contract: null, last_failure_error: null, ...over,
});

describe("the line for the local model (PRD rule 8)", () => {
  test("the oldest waiting card is first", () => {
    const cards = [card("t_00000002", { created_at: 2_000 }), card("t_00000001", { created_at: 1_000 }), card("t_00000003", { created_at: 3_000 })];
    expect(["t_00000001", "t_00000002", "t_00000003"].map((id) => queuePosition(cards, id))).toEqual([1, 2, 3]);
  });
  test("a higher priority goes first, then age", () => {
    const cards = [card("t_00000001", { created_at: 1_000 }), card("t_00000002", { created_at: 2_000, priority: 5 })];
    expect(queuePosition(cards, "t_00000002")).toBe(1);
    expect(queuePosition(cards, "t_00000001")).toBe(2);
  });
  test("a tie in priority and time is ordered by id, so the line never flickers between readings", () => {
    const cards = [card("t_0000000b"), card("t_0000000a")];
    expect(queuePosition(cards, "t_0000000a")).toBe(1);
  });
  test("only ready cards on the local lane stand in the line: a running, blocked, cloud or planner card does not", () => {
    const cards = [
      card("t_00000001", { status: "running" }), card("t_00000002", { status: "blocked" }), card("t_00000003", { assignee: "pi-cloud" }),
      card("t_00000004", { assignee: "cto" }), card("t_00000005", { status: "todo" }), card("t_00000006"),
    ];
    expect(queuePosition(cards, "t_00000006")).toBe(1);
    for (const id of ["t_00000001", "t_00000002", "t_00000003", "t_00000004", "t_00000005"]) expect(queuePosition(cards, id), id).toBeNull();
  });
  test("a card not in the list has no place", () => expect(queuePosition([card("t_00000001")], "t_0000000f")).toBeNull());
});

describe("the wait estimate says nothing before it knows something", () => {
  test("fewer than three recent tasks: no estimate, never a guess", () => {
    expect(waitEstimate(1, [])).toBeNull();
    expect(waitEstimate(1, [600, 900])).toBeNull();
  });
  test("with enough, it is the place times the median", () => {
    expect(waitEstimate(1, [600, 1200, 900])).toBe(900);
    expect(waitEstimate(3, [600, 1200, 900])).toBe(2700);
    expect(waitEstimate(2, [100, 100, 100, 5000])).toBe(200);
  });
  test("a place that is not a place has no estimate", () => {
    expect(waitEstimate(0, [1, 2, 3])).toBeNull();
    expect(waitEstimate(-1, [1, 2, 3])).toBeNull();
  });
});
