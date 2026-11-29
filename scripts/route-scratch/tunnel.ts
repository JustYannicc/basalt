/**
 * The Home peer relay wire from the pool's side: credit-limited binary frames plus fin. A tunnel
 * ends when its signal aborts, so a check that runs out of time leaves no socket behind.
 */
export function tunnel(url: string, signal?: AbortSignal) {
  const socket = new WebSocket(url);
  socket.binaryType = "arraybuffer";
  let credit = 0;
  const inbox: Buffer[] = [];
  let buffered = 0;
  let finished = false;
  const waiters: Array<() => void> = [];
  const wake = () => waiters.splice(0).forEach((resolve) => resolve());
  const closed = new Promise<{ code: number }>((resolve) =>
    socket.addEventListener("close", (event) => {
      finished = true;
      wake();
      resolve({ code: event.code });
    }),
  );
  socket.addEventListener("message", (event) => {
    if (typeof event.data === "string") {
      const message = JSON.parse(event.data) as { credit?: number; fin?: boolean };
      if (message.credit) credit += message.credit;
      if (message.fin) finished = true;
    } else {
      const bytes = Buffer.from(event.data as ArrayBuffer);
      inbox.push(bytes);
      buffered += bytes.byteLength;
      socket.send(JSON.stringify({ credit: bytes.byteLength }));
    }
    wake();
  });
  const opened = new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => {
      socket.send(JSON.stringify({ credit: 65_536 }));
      resolve();
    });
    socket.addEventListener("error", () => reject(new Error("tunnel error")));
  });
  // A refusal check awaits only `closed`; a handshake that fails must not end the run unhandled.
  opened.catch(() => {});
  const end = () => {
    finished = true;
    wake();
    socket.close();
  };
  if (signal?.aborted) end();
  else signal?.addEventListener("abort", end, { once: true });
  const next = () => new Promise<void>((resolve) => waiters.push(resolve));
  return {
    opened,
    closed,
    async write(bytes: Buffer) {
      for (let offset = 0; offset < bytes.length;) {
        while (!credit) {
          if (finished) throw new Error("tunnel closed");
          await next();
        }
        const size = Math.min(credit, 16_384, bytes.length - offset);
        socket.send(Uint8Array.from(bytes.subarray(offset, offset + size)));
        credit -= size;
        offset += size;
      }
    },
    async read(count: number) {
      while (buffered < count && !finished) await next();
      const all = Buffer.concat(inbox.splice(0));
      const rest = all.subarray(count);
      if (rest.length) inbox.push(rest);
      buffered = rest.length;
      return all.subarray(0, count);
    },
    fin: () => socket.send(JSON.stringify({ fin: true })),
  };
}

/** A tunnel through the stand-in's SOCKS port to the echo it serves itself. */
export async function echoTunnel(url: string, signal?: AbortSignal) {
  const t = tunnel(url, signal);
  await t.opened;
  await t.write(Buffer.from([5, 1, 0]));
  if (Buffer.compare(await t.read(2), Buffer.from([5, 0])) !== 0) throw new Error("socks greeting");
  const host = Buffer.from("echo.invalid");
  await t.write(Buffer.concat([Buffer.from([5, 1, 0, 3, host.length]), host, Buffer.from([0, 7])]));
  const reply = await t.read(10);
  if (reply[1] !== 0) throw new Error("socks refused");
  return t;
}

/** Bytes sent through an echo tunnel and read back whole, compared byte for byte. */
export async function echoes(url: string, bytes: Buffer, signal?: AbortSignal) {
  const t = await echoTunnel(url, signal);
  const [, back] = await Promise.all([t.write(bytes), t.read(bytes.length)]);
  t.fin();
  return back.length === bytes.length && Buffer.compare(back, bytes) === 0;
}
