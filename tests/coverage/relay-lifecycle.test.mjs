/** Simulate lifecycle and transport failures without listening or sending traffic. */
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, it, vi } from "vitest";
import assert from "node:assert/strict";
import { createServer } from "http";
import { connect } from "net";
import { promises } from "dns";
const stub = vi.hoisted(() => ({ createServer: vi.fn(), lookup: vi.fn(), connect: vi.fn() }));
vi.mock("net", async (load) => ({ ...(await load()), connect: stub.connect }));
vi.mock("http", async (load) => ({ ...(await load()), createServer: stub.createServer }));
vi.mock("dns", async (load) => ({ ...(await load()), promises: { lookup: stub.lookup } }));
import { startProxyRelay, parseConnectTarget, encodeSocksAddress } from "../../src/proxy-relay.js";

function socket() {
  const s = Object.assign(new EventEmitter(), {
    destroyed: false,
    pipe: vi.fn(),
    pause: vi.fn(),
    unshift: vi.fn(),
    write: vi.fn(),
    end: vi.fn(),
  });
  s.destroy = vi.fn(() => {
    if (!s.destroyed) {
      s.destroyed = true;
      s.emit("close");
    }
  });
  return s;
}
const settings = { server: "socks5://fixture.invalid", username: "user", password: "synthetic" };
const address = { address: "192.0.2.1", family: 4 };
let server, remote, client, response, relay;
beforeEach(() => {
  assert.equal(createServer, stub.createServer);
  assert.equal(connect, stub.connect);
  assert.equal(promises.lookup, stub.lookup);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.useFakeTimers();
  for (const m of Object.values(stub)) m.mockReset();
  server = Object.assign(new EventEmitter(), {
    listen: vi.fn((_, __, fn) => fn()),
    close: vi.fn(),
    address: vi.fn(() => ({ port: 1234 })),
  });
  remote = socket();
  client = socket();
  stub.createServer.mockReturnValue(server);
  stub.lookup.mockResolvedValue(address);
  stub.connect.mockImplementation(({ signal }) => {
    signal.addEventListener("abort", () => remote.destroy(), { once: true });
    return remote;
  });
});
afterEach(() => {
  relay?.stop();
  relay = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function begin(url = "192.0.2.19:443", head = Buffer.alloc(0)) {
  relay = await startProxyRelay(settings);
  const auth = Buffer.from(relay.username + ":" + relay.password).toString("base64");
  response = server.listeners("connect").at(-1)(
    { url, headers: { "proxy-authorization": "Basic " + auth } },
    client,
    head,
  );
  await vi.advanceTimersByTimeAsync(0);
  remote.emit("connect");
}
function data(bytes) {
  remote.emit("data", Buffer.from(bytes));
}
const greet = [5, 2],
  authenticated = [...greet, 1, 0],
  connected = [...authenticated, 5, 0, 0, 3, 2, 65, 66, 1, 187];

it("parses literal network addresses and rejects incomplete destinations early", () => {
  for (const name of ["", undefined, "[example.invalid]:443", "example.invalid:0", "example.invalid:65536"])
    assert.equal(parseConnectTarget(name), null);
  assert.deepEqual(parseConnectTarget("example.invalid"), { host: "example.invalid", port: 443 });
  for (const name of ["", "é".repeat(128)]) assert.throws(() => encodeSocksAddress(name), /1-255/);
  assert.deepEqual(encodeSocksAddress("::ffff:192.0.2.1"), encodeSocksAddress("0:0:0:0:0:ffff:c000:201"));
  assert.equal(encodeSocksAddress("::").length, 17);
});

it("closes a failed listener and rejects non-tunneling HTTP requests", async () => {
  server.address.mockReturnValueOnce(null);
  await assert.rejects(startProxyRelay(settings), /relay address/);
  assert.equal(server.close.mock.calls.length, 1);
  const res = { writeHead: vi.fn(), end: vi.fn() };
  stub.createServer.mock.calls[0][0]({}, res);
  assert.equal(res.writeHead.mock.calls[0][0], 405);
  assert.equal(res.end.mock.calls.length, 1);
  assert.equal(stub.connect.mock.calls.length, 0);
});

it.each(["timeout", "closed", "error", "method", "auth", "status", "unknown", "invalid"])(
  "finishes promptly after a %s failure",
  async (kind) => {
    await begin();
    if (kind === "timeout") await vi.advanceTimersByTimeAsync(15000);
    if (kind === "closed") remote.destroy();
    if (kind === "error") remote.emit("error", Error("unavailable"));
    if (kind === "method") data([5, 255]);
    if (kind === "auth") data([...greet, 1, 1]);
    if (kind === "status") data([...authenticated, 5, 1, 0, 1, 0]);
    if (kind === "unknown") data([...authenticated, 5, 0, 0, 99, 0]);
    if (kind === "invalid") data([...authenticated, 4, 0, 0, 1, 0, 0, 0, 0, 0, 0]);
    await response;
    assert.match(client.write.mock.calls[0][0], /502/);
    assert.equal(client.destroyed, true);
    assert.equal(vi.getTimerCount(), 0);
  },
);

it("does not open a remote socket for an abandoned lookup or a destination that cannot be encoded", async () => {
  stub.lookup.mockResolvedValueOnce(address).mockImplementationOnce(async () => {
    client.destroy();
    return address;
  });
  await begin("example.invalid");
  await response;
  assert.equal(stub.connect.mock.calls.length, 0);
  relay.stop();
  client = socket();
  stub.lookup.mockResolvedValueOnce(address).mockRejectedValueOnce(Error("no local answer"));
  await begin("x".repeat(256));
  await response;
  assert.match(client.write.mock.calls[0][0], /502/);
  assert.equal(stub.connect.mock.calls.length, 0);
});

it("stops in-flight handshakes and does not send anything to a closed client", async () => {
  await begin();
  relay.stop();
  relay = undefined;
  await response;
  assert.equal(remote.destroyed, true);
  assert.equal(client.write.mock.calls.length, 0);
  assert.equal(vi.getTimerCount(), 0);
});

it("disposes the remote end when the local connection closes during handoff", async () => {
  await begin();
  data(connected);
  client.destroy();
  await response;
  assert.equal(remote.destroyed, true);
  assert.equal(client.pipe.mock.calls.length, 0);
});

it.each(["local", "remote"])(
  "handles fragmented replies and initial bytes, then tears down after %s error",
  async (side) => {
    const head = Buffer.from("test-data");
    await begin("192.0.2.1:443", head);
    for (const b of connected) data([b]);
    await response;
    assert.match(client.write.mock.calls[0][0], /200/);
    assert.deepEqual(remote.write.mock.calls.at(-1), [head]);
    assert.equal(remote.pipe.mock.calls.length, 1);
    assert.equal(vi.getTimerCount(), 0);
    (side === "local" ? client : remote).emit("error", Error("interrupted"));
    assert(client.destroyed && remote.destroyed);
  },
);
