// Preloaded into run.ts's own runs in run.test.ts: every request is refused before it is sent, so
// those runs reach no network.
globalThis.fetch = () => Promise.reject(new TypeError("No network in this test"));
