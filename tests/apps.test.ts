import { afterEach, describe, expect, it, vi } from "vitest";
import { GenerationFailedError, PollTimeoutError } from "../src/index.js";
import { outputUrls } from "../src/resources/apps.js";
import { client, mockFetch, ok, stalledResponse } from "./helpers.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const app = {
  id: "app_1",
  name: "Product shot to ad",
  base_cost: 2916,
  inputs: [
    { id: "in_1", handle: "imageUrl", node_id: "n_3", node_type: "ImageUpload" },
    { id: "in_2", handle: "text", node_id: "n_4", node_type: "Prompt" },
    { id: "in_3", handle: "text", node_id: "n_5", node_type: "Prompt" },
  ],
};
// Shapes recorded from a live run on dev.
const pendingRun = {
  task_id: "t1",
  status: "pending",
  outputs: [{ id: "o1", type: "image", status: "pending", content: null }],
  metadata: null,
  created_at: "2026-12-09T12:40:28.377Z",
  updated_at: "2026-12-09T12:40:28.377Z",
};
const completedRun = {
  ...pendingRun,
  status: "completed",
  outputs: [
    {
      id: "o1",
      type: "image",
      status: "completed",
      content: {
        image: {
          id: "a1",
          content: "https://asset.imagine.art/processed/a1",
          urls: { generation: ["https://asset.imagine.art/processed/a1"], thumbnail: ["https://asset.imagine.art/video/thumbnails/a1"] },
          format: "url",
          status: "finished",
          node_id: "n_3",
          metadata: { type: "image", width: 512, height: 512 },
        },
      },
    },
  ],
};

describe("apps", () => {
  it("gives up on a stalled status check at timeoutMs", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init: RequestInit) => stalledResponse(init.signal)));
    const settled = vi.fn();
    const promise = client({ maxRetries: 2 }).apps.wait("t1", { timeoutMs: 10_000 }).catch((e: unknown) => e);
    void promise.then(settled);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(settled).toHaveBeenCalled();
    expect(await promise).toBeInstanceOf(PollTimeoutError);
  });

  it("finds a run that completes after the last regular check", async () => {
    vi.useFakeTimers();
    const { calls } = mockFetch(
      { delayMs: 500, ...ok(pendingRun) },
      { delayMs: 500, ...ok(pendingRun) },
      { delayMs: 500, ...ok(completedRun) },
    );
    const settled = vi.fn();
    const promise = client().apps.wait("t1", { timeoutMs: 10_000 }).catch((e: unknown) => e);
    void promise.then(settled);
    await vi.advanceTimersByTimeAsync(8999);
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(501);
    expect(settled).toHaveBeenCalled();
    expect(await promise).toMatchObject({ status: "completed" });
    expect(calls).toHaveLength(3);
  });

  it("lists public Apps, or yours with scope mine", async () => {
    const { calls } = mockFetch(ok([app]));
    await expect(client().apps.list({ scope: "mine" })).resolves.toMatchObject({ data: [app] });
    expect(calls[0]!.url.pathname).toBe("/v1/flow/app/");
    expect(calls[0]!.url.search).toBe("?scope=mine");
  });

  it("gets an App", async () => {
    const { calls } = mockFetch(ok(app));
    await expect(client().apps.get("app_1")).resolves.toEqual(app);
    expect(calls[0]!.url.pathname).toBe("/v1/flow/app/app_1");
  });

  it("builds the input list from a handle or id map, and returns one run per execution", async () => {
    const { calls } = mockFetch(ok(app), { status: 202, ...ok([pendingRun, { ...pendingRun, task_id: "t2" }]) });
    const runs = await client().apps.run(
      "app_1",
      { imageUrl: "https://example.com/bottle.png", in_3: "bold" },
      { wait: false, executionCount: 2 },
    );
    expect(runs.map((r) => [r.task_id, r.status, r.urls])).toEqual([
      ["t1", "pending", []],
      ["t2", "pending", []],
    ]);
    expect(calls[1]!.url.pathname).toBe("/v1/flow/app/run");
    expect(calls[1]!.body).toEqual({
      app_id: "app_1",
      execution_count: 2,
      inputs: [
        { id: "in_1", handle: "imageUrl", node_id: "n_3", node_type: "ImageUpload", value: "https://example.com/bottle.png" },
        { id: "in_3", handle: "text", node_id: "n_5", node_type: "Prompt", value: "bold" },
      ],
    });
  });

  it("rejects unknown and ambiguous keys before running", async () => {
    mockFetch(ok(app));
    await expect(client().apps.run("app_1", { nope: 1 })).rejects.toThrow(/no input "nope"/);
    const { calls } = mockFetch(ok(app));
    await expect(client().apps.run("app_1", { text: "hi" })).rejects.toThrow(/several inputs use the handle "text"/);
    expect(calls).toHaveLength(1);
  });

  it("sends a ready-made input array without fetching the App", async () => {
    const inputs = [{ ...app.inputs[0]!, value: "https://x" }];
    const { calls } = mockFetch(ok([pendingRun]));
    await client().apps.run("app_1", inputs, { wait: false });
    expect(calls).toHaveLength(1);
    expect((calls[0]!.body as { inputs: unknown }).inputs).toEqual(inputs);
  });

  it("waits for every run and collects its output URLs", async () => {
    vi.useFakeTimers();
    const { calls } = mockFetch(ok([pendingRun]), ok({ ...pendingRun, status: "processing" }), ok(completedRun));
    const promise = client().apps.run("app_1", [{ ...app.inputs[0]!, value: "https://x" }]);
    await vi.runAllTimersAsync();
    const [run] = await promise;
    expect(run).toMatchObject({ task_id: "t1", status: "completed", urls: ["https://asset.imagine.art/processed/a1"] });
    expect(calls[1]!.url.pathname).toBe("/v1/flow/app/t1/status");
  });

  it("gets a run's status", async () => {
    mockFetch(ok(completedRun));
    await expect(client().apps.status("t1")).resolves.toMatchObject({ status: "completed", urls: ["https://asset.imagine.art/processed/a1"] });
  });

  it("throws GenerationFailedError when a run fails", async () => {
    mockFetch(ok([pendingRun]), ok({ ...pendingRun, status: "failed" }));
    const error = await client().apps.run("app_1", []).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GenerationFailedError);
    expect((error as GenerationFailedError).result).toMatchObject({ task_id: "t1", status: "failed" });
  });

  it("waits for every execution of a multi-run", async () => {
    vi.useFakeTimers();
    const second = { ...completedRun, task_id: "t2" };
    mockFetch(ok([pendingRun, { ...pendingRun, task_id: "t2" }]), ok(completedRun), ok({ ...pendingRun, task_id: "t2" }), ok(second));
    const promise = client().apps.run("app_1", [], { executionCount: 2 });
    await vi.runAllTimersAsync();
    await expect(promise).resolves.toMatchObject([{ task_id: "t1", status: "completed" }, { task_id: "t2", status: "completed" }]);
  });

  it("stops polling the other runs once one fails", async () => {
    vi.useFakeTimers();
    const { calls } = mockFetch(
      ok([pendingRun, { ...pendingRun, task_id: "t2" }]),
      ok({ ...pendingRun, status: "failed" }),
      ok({ ...pendingRun, task_id: "t2" }),
    );
    const promise = client().apps.run("app_1", [], { executionCount: 2 });
    const settled = promise.catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await settled).toBeInstanceOf(GenerationFailedError);
    // One POST to start the runs, then one status check for each run.
    // After t1 fails, t2 must not be checked again.
    expect(calls.map((c) => c.url.pathname)).toEqual(["/v1/flow/app/run", "/v1/flow/app/t1/status", "/v1/flow/app/t2/status"]);
  });

  it("still cancels every run with the caller's signal", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const { calls } = mockFetch(ok([pendingRun, { ...pendingRun, task_id: "t2" }]), ok(pendingRun), ok({ ...pendingRun, task_id: "t2" }));
    const settled = client().apps.run("app_1", [], { executionCount: 2, signal: controller.signal }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1000);
    controller.abort(new Error("stop"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await settled).toMatchObject({ message: "stop" });
    expect(calls).toHaveLength(3);
  });

  it("lists an App's past runs", async () => {
    const { calls } = mockFetch(ok([{ task_id: "t1" }]));
    await client().apps.results("app_1", { limit: 5 });
    expect(calls[0]!.url.pathname).toBe("/v1/flow/app/app_1/results");
    expect(calls[0]!.url.search).toBe("?limit=5");
  });

  it("collects only finished outputs' URLs", () => {
    expect(outputUrls(completedRun.outputs as never)).toEqual(["https://asset.imagine.art/processed/a1"]);
    expect(outputUrls(pendingRun.outputs as never)).toEqual([]);
    expect(outputUrls(undefined)).toEqual([]);
  });
});
