import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionError, ImagineError, PollTimeoutError } from "../src/index.js";
import { client, fail, mockFetch, ok, stalledResponse } from "./helpers.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// Shapes recorded from a live upload on dev.
const created = {
  status: 201,
  ...ok({ id: "f1", type: "image", upload_url: "https://storage.test/unprocessed/f1?sig=1", content_type: "image/png", content_length: 3 }),
};
const pending = ok({ id: "f1", type: "image", status: "pending" });
const metadata = { type: "image", mime_type: "image/png", format_type: ".png", file_size: 3, width: 512, height: 512, has_audio: false };
const finished = ok({ id: "f1", type: "image", status: "finished", metadata });
const assetURL = "https://asset.imagine.art/processed/f1";

describe("files.upload", () => {
  it("creates the upload, PUTs the bytes without the API key, and waits for processing", async () => {
    vi.useFakeTimers();
    const bytes = new Uint8Array([1, 2, 3]);
    const { calls } = mockFetch(created, { status: 200 }, pending, finished);
    const promise = client().files.upload(bytes, { contentType: "image/png" });
    await vi.runAllTimersAsync();
    await expect(promise).resolves.toEqual({ id: "f1", type: "image", url: assetURL, status: "finished", metadata });

    expect(calls[0]).toMatchObject({ method: "POST", body: { content_type: "image/png", content_length: 3 } });
    expect(calls[0]!.url.pathname).toBe("/v1/assets/files/uploads");
    expect(calls[1]!.method).toBe("PUT");
    expect(calls[1]!.url.href).toBe("https://storage.test/unprocessed/f1?sig=1");
    expect(calls[1]!.headers).toEqual({ "content-type": "image/png" });
    expect(calls[1]!.body).toBe(bytes);
    expect(calls[2]!.url.pathname).toBe("/v1/assets/files/f1/status");
  });

  it("returns at once with wait: false", async () => {
    mockFetch(created, { status: 200 });
    await expect(client().files.upload(new Uint8Array([1]), { contentType: "image/png", wait: false })).resolves.toEqual({
      id: "f1",
      url: assetURL,
      status: "pending",
      type: "image",
    });
  });

  it("reads a file path and guesses its type from the extension", async () => {
    const dir = await mkdtemp(join(tmpdir(), "imagine-"));
    const path = join(dir, "photo.JPG");
    await writeFile(path, Buffer.from([9, 9]));
    try {
      const { calls } = mockFetch(created, { status: 200 });
      await client().files.upload(path, { wait: false });
      expect(calls[0]!.body).toEqual({ content_type: "image/jpeg", content_length: 2 });
      expect(Buffer.from(calls[1]!.body as Uint8Array)).toEqual(Buffer.from([9, 9]));
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it("rejects an oversized file path from its size, without reading it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "imagine-"));
    const path = join(dir, "huge.mp4");
    try {
      // Make a 3 GB file that takes almost no real space on disk, because nothing is written into it.
      // The old code tried to read all of it and crashed. The new code refuses it by its size alone.
      const handle = await open(path, "w");
      await handle.truncate(3 * 1024 ** 3);
      await handle.close();
      const { fn } = mockFetch();
      const error = await client().files.upload(path).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ImagineError);
      expect((error as Error).message).toMatch(/1 byte to 100 MB; this one is 3221225472 bytes/);
      expect(fn).not.toHaveBeenCalled();
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it("still reads a path that says its size is 0 but has content, as before", { skip: process.platform !== "linux" }, async () => {
    // On Linux, /proc/self/status says its size is 0, yet reading it gives real bytes.
    // The early size check must not refuse it, so it uploads just as it did before this change.
    const { calls } = mockFetch(created, { status: 200 });
    await client().files.upload("/proc/self/status", { contentType: "text/plain", wait: false });
    expect((calls[0]!.body as { content_length: number }).content_length).toBeGreaterThan(0);
  });

  it("still refuses an empty file path with the usual message", async () => {
    const dir = await mkdtemp(join(tmpdir(), "imagine-"));
    const path = join(dir, "empty.png");
    try {
      await writeFile(path, new Uint8Array());
      const { fn } = mockFetch();
      await expect(client().files.upload(path)).rejects.toThrow(/1 byte to 100 MB; this one is 0 bytes/);
      expect(fn).not.toHaveBeenCalled();
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it("does not take an inherited property for a file type", async () => {
    const { fn } = mockFetch();
    await expect(client().files.upload("/clips/take.constructor")).rejects.toThrow(/contentType/);
    expect(fn).not.toHaveBeenCalled();
  });

  it("uses a Blob's own type", async () => {
    const { calls } = mockFetch(created, { status: 200 });
    await client().files.upload(new Blob(["abcd"], { type: "audio/wav" }), { wait: false });
    expect(calls[0]!.body).toEqual({ content_type: "audio/wav", content_length: 4 });
  });

  it("needs a content type it can't guess, and a non-empty file", async () => {
    const { fn } = mockFetch();
    await expect(client().files.upload(new Uint8Array([1]))).rejects.toThrow(/contentType/);
    await expect(client().files.upload(new Uint8Array([]), { contentType: "image/png" })).rejects.toThrow(/1 byte to 100 MB/);
    expect(fn).not.toHaveBeenCalled();
  });

  it("gives up on a stalled status check at timeoutMs", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: unknown, init: RequestInit) => {
        if (init.method === "POST") return new Response(JSON.stringify(created.body));
        return init.method === "PUT" ? new Response("") : stalledResponse(init.signal);
      }),
    );
    const settled = vi.fn();
    const promise = client({ maxRetries: 2 })
      .files.upload(new Uint8Array([1]), { contentType: "image/png", timeoutMs: 10_000 })
      .catch((e: unknown) => e);
    void promise.then(settled);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(settled).toHaveBeenCalled();
    expect(await promise).toBeInstanceOf(PollTimeoutError);
  });

  it("finds a file that finishes after the last regular check", async () => {
    vi.useFakeTimers();
    const { calls } = mockFetch(
      created,
      { status: 200 },
      { delayMs: 500, ...pending },
      { delayMs: 500, ...pending },
      { delayMs: 500, ...finished },
    );
    const settled = vi.fn();
    const promise = client()
      .files.upload(new Uint8Array([1]), { contentType: "image/png", timeoutMs: 4000 })
      .catch((e: unknown) => e);
    void promise.then(settled);
    await vi.advanceTimersByTimeAsync(2999);
    expect(calls).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(550);
    expect(settled).toHaveBeenCalled();
    expect(await promise).toMatchObject({ status: "finished" });
    expect(calls).toHaveLength(5);
  });

  it("keeps polling through a brief 500 from the status endpoint", async () => {
    vi.useFakeTimers();
    mockFetch(created, { status: 200 }, fail(500, 1, "processing"), finished);
    const promise = client().files.upload(new Uint8Array([1]), { contentType: "image/png" });
    await vi.runAllTimersAsync();
    await expect(promise).resolves.toMatchObject({ status: "finished" });
  });

  it("throws when processing ends in error, or the PUT fails", async () => {
    vi.useFakeTimers();
    mockFetch(created, { status: 200 }, ok({ id: "f1", status: "error" }));
    const promise = client().files.upload(new Uint8Array([1]), { contentType: "image/png" }).catch((e: unknown) => e);
    await vi.runAllTimersAsync();
    expect(await promise).toMatchObject({ message: "File f1 could not be processed" });

    mockFetch(created, { status: 403 });
    const put = await client().files.upload(new Uint8Array([1]), { contentType: "image/png" }).catch((e: unknown) => e);
    expect(put).toBeInstanceOf(ImagineError);
    expect(put).toMatchObject({ status: 403 });
  });
});

describe("files.upload timeouts", () => {
  const createdBody = JSON.stringify(created.body);

  it("times out a stalled PUT with ConnectionError instead of hanging", async () => {
    let call = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: unknown, init: RequestInit) => {
        call += 1;
        if (call === 1) return new Response(createdBody, { status: 201 });
        return new Promise<Response>((_, reject) =>
          init.signal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true }),
        );
      }),
    );
    const error = await client({ timeoutMs: 20 })
      .files.upload(new Uint8Array([1]), { contentType: "image/png" })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConnectionError);
    expect((error as Error).message).toMatch(/Upload timed out after 0 s/);
    expect(call).toBe(2);
  });

  it("times out a PUT whose reply stalls", async () => {
    let call = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: unknown, init: RequestInit) => {
        call += 1;
        return call === 1 ? new Response(createdBody, { status: 201 }) : stalledResponse(init.signal);
      }),
    );
    await expect(client({ timeoutMs: 20 }).files.upload(new Uint8Array([1]), { contentType: "image/png" })).rejects.toThrow(
      /Upload timed out/,
    );
  });

  it("turns a network failure on the PUT into ConnectionError", async () => {
    mockFetch(created, new TypeError("fetch failed"));
    const error = await client().files.upload(new Uint8Array([1]), { contentType: "image/png" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConnectionError);
    expect((error as Error).message).toMatch(/Upload failed: TypeError: fetch failed/);
  });

  it("gives the PUT 4 s per MB on top of timeoutMs", async () => {
    vi.useFakeTimers();
    let aborted = false;
    let call = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: unknown, init: RequestInit) => {
        call += 1;
        if (call === 1) return new Response(createdBody, { status: 201 });
        return new Promise<Response>((_, reject) =>
          init.signal!.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("aborted"));
          }),
        );
      }),
    );
    const twoMB = new Uint8Array(2 * 1024 * 1024);
    const promise = client({ timeoutMs: 1000 }).files.upload(twoMB, { contentType: "video/mp4" }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1000 + 8000 - 1);
    expect(aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(aborted).toBe(true);
    expect(await promise).toBeInstanceOf(ConnectionError);
  });
});

describe("files", () => {
  it("lists uploads", async () => {
    const pagination = { limit: 20, has_more: false, next_cursor: null };
    const { calls } = mockFetch(ok([{ id: "f1", type: "image", created_at: "2026-11-23T05:16:53Z" }], { pagination }));
    await expect(client().files.list({ limit: 20 })).resolves.toMatchObject({ pagination, data: [{ id: "f1" }] });
    expect(calls[0]!.url.search).toBe("?limit=20");
  });

  it("gets a status with the asset URL", async () => {
    mockFetch(finished);
    await expect(client().files.status("f1")).resolves.toMatchObject({ id: "f1", url: assetURL });
  });

  it("deletes an upload", async () => {
    const { calls } = mockFetch(ok({ id: "f1", deleted: true }));
    await expect(client().files.delete("f1")).resolves.toEqual({ id: "f1", deleted: true });
    expect(calls[0]).toMatchObject({ method: "DELETE" });
    expect(calls[0]!.url.pathname).toBe("/v1/assets/files/f1");
  });
});
