import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthenticationError, GenerationFailedError, PollTimeoutError } from "../src/index.js";
import { client, fail, mockFetch, ok, stalledResponse } from "./helpers.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const image = { url: "https://cdn.imagine.art/out.png" };

describe("image.generate and video.generate", () => {
  it("submits and returns the pending generation with wait: false", async () => {
    const { calls } = mockFetch({ status: 202, ...ok({ id: "g1", status: "pending" }) });
    const result = await client().image.generate(
      { model: "z-image-turbo", input: { prompt: "a fox" } },
      { wait: false },
    );
    expect(result).toEqual({ id: "g1", status: "pending" });
    expect(calls[0]).toMatchObject({
      method: "POST",
      body: { model: "z-image-turbo", input: { prompt: "a fox" } },
    });
    expect(calls[0]!.url.pathname).toBe("/v1/image/generate");
    expect(calls[0]!.headers["content-type"]).toBe("application/json");
  });

  it("polls every 3 s until the image is completed", async () => {
    vi.useFakeTimers();
    const { calls } = mockFetch(
      { status: 202, ...ok({ id: "g1", status: "pending" }) },
      ok({ id: "g1", status: "pending" }),
      ok({ id: "g1", status: "processing" }),
      ok({ id: "g1", status: "completed", images: [image] }),
    );
    const promise = client().image.generate({ model: "m", input: {} });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(3000);
    expect(calls).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(3000);
    await expect(promise).resolves.toEqual({ id: "g1", status: "completed", images: [image] });
    expect(calls[1]!.url.pathname).toBe("/v1/generations/g1/status");
  });

  it("uses /video/generate and polls every 5 s", async () => {
    // Shapes recorded from a live minimax-h3-turbo run on dev.
    const input = { image_url: "https://asset.imagine.art/processed/b8a9", prompt: "Gentle ripples", resolution: "480P", duration: 3 };
    const video = { url: "https://video-to-video.r2.cloudflarestorage.com/processed/bfa2?X-Amz-Signature=abc" };
    const base = { id: "v1", input, images: [], videos: [] };
    vi.useFakeTimers();
    const { calls } = mockFetch(
      { status: 202, ...ok({ id: "v1", model: "minimax-h3-turbo", status: "pending", videos: [] }) },
      ok({ ...base, status: "processing", status_code: 1 }),
      ok({ ...base, status: "completed", status_code: 2, videos: [video] }),
    );
    const promise = client().video.generate({ model: "minimax-h3-turbo", input });
    await vi.advanceTimersByTimeAsync(4999);
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    await expect(promise).resolves.toEqual({ ...base, status: "completed", status_code: 2, videos: [video] });
    expect(calls[0]!.url.pathname).toBe("/v1/video/generate");
    expect(calls[0]!.body).toEqual({ model: "minimax-h3-turbo", input });
  });

  it("throws GenerationFailedError when the generation fails", async () => {
    mockFetch({ status: 202, ...ok({ id: "g1", status: "pending" }) }, ok({ id: "g1", status: "failed" }));
    const error = await client().image.generate({ model: "m", input: {} }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GenerationFailedError);
    expect((error as GenerationFailedError).result).toEqual({ id: "g1", status: "failed" });
  });

  it("finds a video that is ready after the last regular check", async () => {
    vi.useFakeTimers();
    const { calls } = mockFetch(
      { status: 202, ...ok({ id: "v1", status: "pending" }) },
      { delayMs: 500, ...ok({ id: "v1", status: "processing" }) },
      { delayMs: 500, ...ok({ id: "v1", status: "processing" }) },
      { delayMs: 500, ...ok({ id: "v1", status: "completed" }) },
    );
    const settled = vi.fn();
    const promise = client().video.generate({ model: "m", input: {} }, { timeoutMs: 10_000 }).catch((e: unknown) => e);
    void promise.then(settled);
    await vi.advanceTimersByTimeAsync(8999);
    expect(calls).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(500);
    expect(settled).toHaveBeenCalled();
    expect(await promise).toMatchObject({ status: "completed" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("still makes the last check when the one before it answers late", async () => {
    vi.useFakeTimers();
    const { calls } = mockFetch(
      { status: 202, ...ok({ id: "v1", status: "pending" }) },
      ok({ id: "v1", status: "processing" }),
      { delayMs: 4500, ...ok({ id: "v1", status: "processing" }) },
      { delayMs: 200, ...ok({ id: "v1", status: "completed" }) },
    );
    const settled = vi.fn();
    const promise = client().video.generate({ model: "m", input: {} }, { timeoutMs: 10_000 }).catch((e: unknown) => e);
    void promise.then(settled);
    await vi.advanceTimersByTimeAsync(9750);
    expect(settled).toHaveBeenCalled();
    expect(await promise).toMatchObject({ status: "completed" });
    expect(calls).toHaveLength(4);
  });

  it("throws PollTimeoutError once the last check before timeoutMs is not done", async () => {
    vi.useFakeTimers();
    const { calls } = mockFetch(
      { status: 202, ...ok({ id: "v1", status: "pending" }) },
      ...Array.from({ length: 5 }, () => ({ delayMs: 500, ...ok({ id: "v1", status: "processing" }) })),
    );
    const settled = vi.fn();
    const promise = client().video.generate({ model: "m", input: {} }, { timeoutMs: 10_000 }).catch((e: unknown) => e);
    void promise.then(settled);
    await vi.advanceTimersByTimeAsync(9499);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalled();
    expect(await promise).toBeInstanceOf(PollTimeoutError);
    expect(calls).toHaveLength(4);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ["stalls", { delayMs: 60_000 }],
    ["gets a 429 with a long Retry-After", fail(429, 1, "slow down", { "Retry-After": "60" })],
  ])("gives up at timeoutMs when the last check %s", async (_name, lastReply) => {
    vi.useFakeTimers();
    const { calls } = mockFetch(
      { status: 202, ...ok({ id: "v1", status: "pending" }) },
      ok({ id: "v1", status: "processing" }),
      ok({ id: "v1", status: "processing" }),
      lastReply,
    );
    const settled = vi.fn();
    const promise = client({ maxRetries: 2 })
      .video.generate({ model: "m", input: {} }, { timeoutMs: 10_000 })
      .catch((e: unknown) => e);
    void promise.then(settled);
    await vi.advanceTimersByTimeAsync(9999);
    expect(calls).toHaveLength(4);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalled();
    expect(await promise).toBeInstanceOf(PollTimeoutError);
    expect(calls).toHaveLength(4);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retries a 429 on the last check while there is time left", async () => {
    vi.useFakeTimers();
    const { calls } = mockFetch(
      { status: 202, ...ok({ id: "v1", status: "pending" }) },
      ok({ id: "v1", status: "processing" }),
      ok({ id: "v1", status: "processing" }),
      fail(429, 1, "slow down", { "Retry-After": "0.5" }),
      ok({ id: "v1", status: "completed" }),
    );
    const settled = vi.fn();
    const promise = client({ maxRetries: 2 })
      .video.generate({ model: "m", input: {} }, { timeoutMs: 10_000 })
      .catch((e: unknown) => e);
    void promise.then(settled);
    await vi.advanceTimersByTimeAsync(9999);
    expect(settled).toHaveBeenCalled();
    expect(await promise).toMatchObject({ status: "completed" });
    expect(calls).toHaveLength(5);
  });

  it("makes the last check only once when a timer fires 1 ms early", async () => {
    vi.useFakeTimers();
    const { calls } = mockFetch(
      { status: 202, ...ok({ id: "v1", status: "pending" }) },
      ...Array.from({ length: 5 }, () => ok({ id: "v1", status: "processing" })),
    );
    // Each status check finds the clock 1 ms further behind the timers.
    const now = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => now() - Math.max(0, calls.length - 1));
    const settled = vi.fn();
    const promise = client().video.generate({ model: "m", input: {} }, { timeoutMs: 10_000 }).catch((e: unknown) => e);
    void promise.then(settled);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(settled).toHaveBeenCalled();
    expect(await promise).toBeInstanceOf(PollTimeoutError);
    expect(calls).toHaveLength(4);
  });

  it("keeps a short pollIntervalMs going until one interval before timeoutMs", async () => {
    vi.useFakeTimers();
    const { calls } = mockFetch(
      { status: 202, ...ok({ id: "g1", status: "pending" }) },
      ...Array.from({ length: 20 }, () => ok({ id: "g1", status: "processing" })),
    );
    const settled = vi.fn();
    const promise = client()
      .image.generate({ model: "m", input: {} }, { pollIntervalMs: 100, timeoutMs: 1000 })
      .catch((e: unknown) => e);
    void promise.then(settled);
    await vi.advanceTimersByTimeAsync(1000);
    expect(settled).toHaveBeenCalled();
    expect(await promise).toBeInstanceOf(PollTimeoutError);
    expect(calls).toHaveLength(11);
  });

  it("gives up at timeoutMs when a status check stalls, and cancels that check", async () => {
    vi.useFakeTimers();
    let check: AbortSignal | undefined;
    const fetch = vi.fn(async (_url: unknown, init: RequestInit) => {
      if (init.method === "POST") return new Response(JSON.stringify(ok({ id: "g1", status: "pending" }).body));
      check = init.signal!;
      return stalledResponse(init.signal);
    });
    vi.stubGlobal("fetch", fetch);
    const settled = vi.fn();
    const promise = client({ maxRetries: 2 })
      .image.generate({ model: "m", input: {} }, { timeoutMs: 10_000 })
      .catch((e: unknown) => e);
    void promise.then(settled);
    await vi.advanceTimersByTimeAsync(9999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalled();
    expect(await promise).toBeInstanceOf(PollTimeoutError);
    expect(await promise).toMatchObject({ message: "Generation g1 did not finish within 10 s" });
    expect(check!.aborted).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives up at timeoutMs while a status check waits out a long Retry-After", async () => {
    vi.useFakeTimers();
    const { calls } = mockFetch(
      { status: 202, ...ok({ id: "g1", status: "pending" }) },
      fail(429, 1, "slow down", { "Retry-After": "60" }),
    );
    const settled = vi.fn();
    const promise = client({ maxRetries: 2 })
      .image.generate({ model: "m", input: {} }, { timeoutMs: 10_000 })
      .catch((e: unknown) => e);
    void promise.then(settled);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(settled).toHaveBeenCalled();
    expect(await promise).toBeInstanceOf(PollTimeoutError);
    expect(calls).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("still throws a status check's own error, and leaves no timer behind", async () => {
    vi.useFakeTimers();
    mockFetch({ status: 202, ...ok({ id: "g1", status: "pending" }) }, fail(401, 1000, "bad key"));
    await expect(client().image.generate({ model: "m", input: {} })).rejects.toBeInstanceOf(AuthenticationError);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rethrows the caller's reason when they abort during a stalled status check", async () => {
    vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init: RequestInit) => stalledResponse(init.signal)));
    const controller = new AbortController();
    const promise = client().generations.wait("g1", { signal: controller.signal }).catch((e: unknown) => e);
    setTimeout(() => controller.abort(new Error("stop")), 10);
    expect(await promise).toEqual(new Error("stop"));
  });

  it("stops polling when the signal aborts", async () => {
    vi.useFakeTimers();
    mockFetch({ status: 202, ...ok({ id: "g1", status: "pending" }) }, ok({ id: "g1", status: "pending" }));
    const controller = new AbortController();
    const promise = client().image.generate({ model: "m", input: {} }, { signal: controller.signal }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort(new Error("stop"));
    expect(await promise).toEqual(new Error("stop"));
  });

  it("keeps the 5 s video interval when pollIntervalMs is passed as undefined", async () => {
    vi.useFakeTimers();
    const { calls } = mockFetch(
      ok({ id: "v1", status: "pending" }),
      ok({ id: "v1", status: "processing" }),
      ok({ id: "v1", status: "completed" }),
    );
    const promise = client().video.generate({ model: "m", input: {} }, { pollIntervalMs: undefined });
    await vi.advanceTimersByTimeAsync(4999);
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    await expect(promise).resolves.toMatchObject({ status: "completed" });
  });
});

describe("generations", () => {
  it("gets a generation's status", async () => {
    const { calls } = mockFetch(ok({ id: "a b", status: "completed", images: [image] }));
    await expect(client().generations.get("a b")).resolves.toMatchObject({ status: "completed" });
    expect(calls[0]!.url.pathname).toBe("/v1/generations/a%20b/status");
  });

  it("lists with filters and returns the pagination", async () => {
    const pagination = { limit: 2, has_more: true, next_cursor: "c2" };
    const { calls } = mockFetch(ok([{ id: "g1", status: "completed" }], { pagination }));
    const page = await client().generations.list({ model: "m", status: "completed", limit: 2, cursor: "c1" });
    expect(page).toEqual({ data: [{ id: "g1", status: "completed" }], pagination });
    expect(Object.fromEntries(calls[0]!.url.searchParams)).toEqual({ model: "m", status: "completed", limit: "2", cursor: "c1" });
  });

  it("leaves unset filters out of the query", async () => {
    const { calls } = mockFetch(ok([]));
    await client().generations.list({ limit: 5 });
    expect(calls[0]!.url.search).toBe("?limit=5");
  });

  it("waits for an existing generation, checking straight away", async () => {
    const { calls } = mockFetch(ok({ id: "g1", status: "completed", images: [image] }));
    await expect(client().generations.wait("g1")).resolves.toMatchObject({ images: [image] });
    expect(calls).toHaveLength(1);
  });
});
