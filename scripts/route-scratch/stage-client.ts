/**
 * The exit-node checks' client for a deployed stage: route acquisitions, the pool cell's model
 * calls and the route's own tunnel, each over the stage's signed doors. The echo's address is used
 * only inside a CONNECT request on the tunnel and is never returned or printed.
 */
import { setTimeout as pause } from "node:timers/promises";
import { scratchClient } from "./checks.ts";
import type { CellAnswer, StageClient } from "./exit-checks.ts";
import { scratchRoute } from "./identity.ts";
import { tunnel } from "./tunnel.ts";

const within = (signal: AbortSignal, ms: number) =>
  AbortSignal.any([signal, AbortSignal.timeout(ms)]);

/** Counts Anthropic SSE deltas as they arrive; `completed` once `message_stop` came. */
export function sseCounter() {
  let pending = "";
  let deltas = 0;
  let completed = false;
  return {
    push(text: string) {
      pending += text;
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        const event = /^event:\s*(\S+)/u.exec(line.trim())?.[1];
        if (event === "content_block_delta") deltas += 1;
        if (event === "message_stop") completed = true;
      }
    },
    get deltas() {
      return deltas;
    },
    get completed() {
      return completed;
    },
  };
}

/** A SOCKS5 CONNECT for an IPv4 target, as the gateway's port 1080 takes it. */
export function socksConnect(address: string, port: number) {
  const octets = address.split(".").map(Number);
  if (
    octets.length !== 4 ||
    octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)
  )
    throw new Error("route_scratch_echo_address_invalid");
  return Buffer.from([5, 1, 0, 1, ...octets, port >> 8, port & 0xff]);
}

export function stageClient(
  origin: string,
  key: string,
  echo: { readonly address: string; readonly port: number },
): StageClient {
  const { acquire, harness } = scratchClient(origin, key);
  return {
    /** A fresh workers.dev name can take a moment to route; the receiver's own refusal proves it does. */
    async answers(signal) {
      while (!signal.aborted) {
        const response = await fetch(`${origin}/route/v1/acquisitions`, {
          method: "POST",
          body: "{}",
          signal: within(signal, 10_000),
        }).catch(() => undefined);
        const body = (await response?.json().catch(() => undefined)) as
          | { error?: string }
          | undefined;
        if (response?.status === 400 && body?.error === "bad_request") return true;
        await pause(2_000, undefined, { signal }).catch(() => {});
      }
      return false;
    },
    acquire,
    async cell(model, options) {
      const started = performance.now();
      const response = await fetch(await harness("/cell/v1/messages", "http"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model,
          max_tokens: 16,
          stream: options.stream === true,
          messages: [{ role: "user", content: "scratch" }],
        }),
        signal: within(options.signal, options.timeoutMs ?? 60_000),
      });
      const reader = response.body?.getReader();
      const counter = sseCounter();
      const decoder = new TextDecoder();
      let firstByteMs = Number.NaN;
      for (;;) {
        const chunk = await reader?.read();
        if (!chunk || chunk.done) break;
        if (Number.isNaN(firstByteMs)) firstByteMs = performance.now() - started;
        counter.push(decoder.decode(chunk.value, { stream: true }));
      }
      const answer: CellAnswer = {
        status: response.status,
        firstByteMs,
        deltas: counter.deltas,
        completed: options.stream ? counter.completed : response.ok,
      };
      return answer;
    },
    async killGateway(signal) {
      const response = await fetch(await harness("/kill", "http"), {
        signal: within(signal, 60_000),
      });
      await response.body?.cancel();
      return response.ok;
    },
    async restartCell(signal) {
      const response = await fetch(await harness("/cell/restart", "http"), {
        signal: within(signal, 60_000),
      });
      await response.body?.cancel();
      return response.ok;
    },
    async bulk(bytes, signal) {
      const t = tunnel(await harness(`/peer/${scratchRoute}`), signal);
      await t.opened;
      await t.write(Buffer.from([5, 1, 0]));
      const greeting = await t.read(2);
      // SOCKS5, no authentication: the only method the gateway offers.
      if (greeting[0] !== 5 || greeting[1] !== 0) return { ok: false, ms: Number.NaN };
      await t.write(socksConnect(echo.address, echo.port));
      if ((await t.read(10))[1] !== 0) return { ok: false, ms: Number.NaN };
      const started = performance.now();
      await t.write(
        Buffer.from(`GET /bulk/${bytes} HTTP/1.1\r\nHost: echo\r\nConnection: close\r\n\r\n`),
      );
      // The echo closes after the body, so reading to the end is reading the whole answer.
      const all = await t.read(Number.MAX_SAFE_INTEGER);
      const ms = performance.now() - started;
      const split = all.indexOf("\r\n\r\n");
      const ok =
        split > 0 &&
        all.subarray(0, 12).toString() === "HTTP/1.1 200" &&
        all.length - split - 4 === bytes;
      return { ok, ms };
    },
  };
}
