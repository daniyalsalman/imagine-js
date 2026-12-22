import { vi } from "vitest";
import { Imagine } from "../src/index.js";
import { sleep } from "../src/poll.js";

export interface Call {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: unknown;
}

type Reply = { delayMs?: number; status?: number; body?: unknown; headers?: Record<string, string> } | Error;

/**
 * Replaces global fetch with a queue of replies and records every call.
 * As with a real fetch, a signal that has already aborted rejects the call before anything is sent, and
 * one that aborts while a reply is delayed by `delayMs` rejects it then.
 */
export function mockFetch(...replies: Reply[]) {
  const calls: Call[] = [];
  const fn = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    if (init.signal?.aborted) throw init.signal.reason;
    const raw = init.body;
    calls.push({
      method: init.method ?? "GET",
      url: new URL(String(input)),
      headers: Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v])),
      body: typeof raw === "string" ? JSON.parse(raw) : raw,
    });
    const reply = replies.shift();
    if (!reply) throw new Error(`Unexpected fetch: ${init.method ?? "GET"} ${String(input)}`);
    if (reply instanceof Error) throw reply;
    if (reply.delayMs) await sleep(reply.delayMs, init.signal ?? undefined);
    const text = reply.body === undefined ? "" : typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body);
    return new Response(text, { status: reply.status ?? 200, headers: reply.headers ?? {} });
  });
  vi.stubGlobal("fetch", fn);
  return { calls, fn, remaining: () => replies.length };
}

export const ok = (data: unknown, extra: Record<string, unknown> = {}) => ({ body: { status: "success", data, ...extra } });
export const fail = (status: number, code: number, message: string, headers?: Record<string, string>) => ({
  status,
  body: { status: "error", code, error: "error", message },
  ...(headers ? { headers } : {}),
});

export const client = (options: ConstructorParameters<typeof Imagine>[0] = {}) =>
  new Imagine({ apiKey: "test-key", maxRetries: 0, ...options });

/** A 200 response whose body never arrives; it errors when `signal` aborts, as a real fetch body does. */
export function stalledResponse(signal: AbortSignal | null | undefined): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      signal?.addEventListener("abort", () => controller.error(signal.reason ?? new Error("aborted")), { once: true });
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
}
