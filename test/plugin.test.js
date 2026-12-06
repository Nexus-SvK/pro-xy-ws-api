const assert = require("node:assert/strict");
const EventEmitter = require("node:events");
const http = require("node:http");
const path = require("node:path");
const { test } = require("node:test");

const { io } = require("socket.io-client");
const ioV2 = require("socket.io-client-v2");

const access = require("../lib/access");

const LIB = path.join(__dirname, "..", "lib");
const EVENTS = ["hello", "config", "request", "response", "request-body-chunk", "response-body-chunk", "request-body-end", "response-body-end"];

/** The plugin keeps module-level state, so every test loads a fresh copy. */
function freshPlugin() {
	for (const key of Object.keys(require.cache)) {
		if (key.startsWith(LIB)) {
			delete require.cache[key];
		}
	}
	return require("../lib/proxyWsApi");
}

/** A fake pro-xy around a real HTTP server; `handler` plays the proxied target. */
async function startHarness(config, handler = (req, res) => res.end("ok")) {
	const plugin = freshPlugin();
	const proxy = new EventEmitter();
	let current = structuredClone(config);
	proxy.getConfig = () => structuredClone(current);
	proxy.setConfigCalls = [];
	proxy.setConfig = (next) => {
		proxy.setConfigCalls.push(next);
		current = next;
		proxy.emit("configupdated", next);
	};
	const warnings = [];
	const logger = { trace() {}, debug() {}, info() {}, warn: (m) => warnings.push(m), error: (m) => warnings.push(m) };
	plugin.init(proxy, logger);

	const server = http.createServer((req, res) => {
		plugin.exec(current, req, res);
		handler(req, res);
	});
	await new Promise((resolve) => server.listen(0, resolve)); // dual-stack, like pro-xy
	proxy.emit("serverstarted", server);
	const sockets = [];
	return {
		port: server.address().port,
		proxy,
		warnings,
		track(socket) {
			sockets.push(socket);
			return socket;
		},
		async close() {
			sockets.forEach((s) => s.close());
			proxy.emit("serverstop");
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		}
	};
}

/** Connects and resolves once hello and config arrived; rejects on a refused connection. */
function connect(h, url, options = {}, client = io) {
	return new Promise((resolve, reject) => {
		const socket = h.track(client(url, Object.assign({ transports: ["websocket"], reconnection: false, forceNew: true }, options)));
		const events = [];
		for (const name of EVENTS) {
			socket.on(name, (data) => {
				events.push({ name, data });
				if (name === "config") {
					resolve({ socket, events });
				}
			});
		}
		socket.on("connect_error", (err) => reject(err));
		socket.on("error", (err) => reject(new Error(String(err))));
	});
}

function waitFor(events, predicate, timeoutMs = 3000) {
	return new Promise((resolve, reject) => {
		const started = Date.now();
		(function poll() {
			const hit = events.find(predicate);
			if (hit) {
				return resolve(hit);
			}
			if (Date.now() - started > timeoutMs) {
				return reject(new Error("timed out waiting for event; saw: " + events.map((e) => e.name).join(", ")));
			}
			setTimeout(poll, 10);
		})();
	});
}

function request(port, method, urlPath, body) {
	return new Promise((resolve, reject) => {
		const req = http.request({ host: "127.0.0.1", port, method, path: urlPath }, (res) => {
			const chunks = [];
			res.on("data", (c) => chunks.push(c));
			res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
		});
		req.on("error", reject);
		body !== undefined && req.write(body);
		req.end();
	});
}

const forId = (events, id) => events.filter((e) => e.data && e.data.id === id);

test("IPv4 clients can connect (0.1.x refused 127.0.0.1 on a dual-stack listener)", async () => {
	const h = await startHarness({ port: 0 });
	try {
		const { events } = await connect(h, `http://127.0.0.1:${h.port}`);
		assert.equal(events[0].name, "hello");
		assert.equal(events[0].data.protocol, 2);
		assert.equal(events[1].name, "config");
	} finally {
		await h.close();
	}
});

test("responses sent with res.end(body) keep their status, headers and body", async () => {
	const h = await startHarness({}, (req, res) => {
		res.statusCode = 502;
		res.setHeader("Content-Type", "text/plain");
		res.end(Buffer.from("connect ECONNREFUSED", "utf-8"));
	});
	try {
		const { events } = await connect(h, `http://127.0.0.1:${h.port}`);
		await request(h.port, "GET", "/down");
		const end = await waitFor(events, (e) => e.name === "response-body-end");
		const ours = forId(events, end.data.id);
		const response = ours.find((e) => e.name === "response");
		assert.equal(response.data.statusCode, 502);
		assert.equal(response.data.headers["content-type"], "text/plain");
		const body = Buffer.concat(ours.filter((e) => e.name === "response-body-chunk").map((e) => e.data.chunk));
		assert.equal(body.toString(), "connect ECONNREFUSED");
		assert.deepEqual(end.data, { id: end.data.id, bytes: 20, truncated: false });
	} finally {
		await h.close();
	}
});

test("events arrive in order with headers from setHeader and writeHead merged", async () => {
	const h = await startHarness({}, (req, res) => {
		const chunks = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", () => {
			res.setHeader("X-From-SetHeader", "a");
			res.writeHead(201, { "X-From-WriteHead": "b", "Content-Type": "application/json" });
			res.write("{\"echo\":");
			res.write(Buffer.concat(chunks));
			res.end("}");
		});
	});
	try {
		const { events } = await connect(h, `http://127.0.0.1:${h.port}`);
		await request(h.port, "POST", "/echo", "\"hi\"");
		const end = await waitFor(events, (e) => e.name === "response-body-end");
		const names = forId(events, end.data.id).map((e) => e.name);
		assert.deepEqual(names, ["request", "request-body-chunk", "request-body-end", "response", "response-body-chunk", "response-body-chunk", "response-body-chunk", "response-body-end"]);
		const response = forId(events, end.data.id).find((e) => e.name === "response");
		assert.equal(response.data.statusCode, 201);
		assert.equal(response.data.headers["x-from-setheader"], "a");
		assert.equal(response.data.headers["x-from-writehead"], "b");
		const body = Buffer.concat(forId(events, end.data.id).filter((e) => e.name === "response-body-chunk").map((e) => e.data.chunk));
		assert.equal(body.toString(), "{\"echo\":\"hi\"}");
	} finally {
		await h.close();
	}
});

test("web pages are refused by origin; desktop apps and non-browser clients are allowed", async () => {
	const h = await startHarness({});
	const url = `http://127.0.0.1:${h.port}`;
	try {
		await assert.rejects(connect(h, url, { extraHeaders: { origin: "https://evil.example" } }));
		await assert.rejects(connect(h, url, { extraHeaders: { origin: "http://localhost:3000" } }));
		await connect(h, url, { extraHeaders: { origin: "tauri://localhost" } });
		await connect(h, url, { extraHeaders: { origin: "chrome-extension://abcdefghijklmnop" } });
		await connect(h, url);
	} finally {
		await h.close();
	}
});

test("a configured token is required, from socket.io 4 (auth) and socket.io 2 (query) clients", async () => {
	const h = await startHarness({ "pro-xy-ws-api": { token: "s3cret" } });
	const url = `http://127.0.0.1:${h.port}`;
	try {
		await assert.rejects(connect(h, url));
		await assert.rejects(connect(h, url, { auth: { token: "wrong" } }));
		await connect(h, url, { auth: { token: "s3cret" } });
		await connect(h, url, { query: { token: "s3cret" } }, ioV2);
		await assert.rejects(connect(h, url, {}, ioV2));
	} finally {
		await h.close();
	}
});

test("socket.io 2 clients (the legacy NW.js UI) still receive traffic", async () => {
	const h = await startHarness({});
	try {
		const { events } = await connect(h, `http://localhost:${h.port}`, {}, ioV2);
		await request(h.port, "GET", "/legacy");
		const end = await waitFor(events, (e) => e.name === "response-body-end");
		const chunk = forId(events, end.data.id).find((e) => e.name === "response-body-chunk");
		assert.equal(Buffer.from(chunk.data.chunk).toString(), "ok");
	} finally {
		await h.close();
	}
});

test("maxBodyBytes cuts what is sent and reports the real size", async () => {
	const h = await startHarness({ "pro-xy-ws-api": { maxBodyBytes: 10 } }, (req, res) => {
		res.write("0123456");
		res.write("789abcdef");
		res.end("ghij");
	});
	try {
		const { events } = await connect(h, `http://127.0.0.1:${h.port}`);
		await request(h.port, "GET", "/big");
		const end = await waitFor(events, (e) => e.name === "response-body-end");
		const sent = Buffer.concat(forId(events, end.data.id).filter((e) => e.name === "response-body-chunk").map((e) => e.data.chunk));
		assert.equal(sent.toString(), "0123456789");
		assert.equal(end.data.bytes, 20);
		assert.equal(end.data.truncated, true);
	} finally {
		await h.close();
	}
});

test("a response cut off before it finished still gets a body-end, marked aborted", async () => {
	const h = await startHarness({}, (req, res) => {
		res.writeHead(200, { "content-type": "text/plain" });
		res.write("partial");
	});
	try {
		const { events } = await connect(h, `http://127.0.0.1:${h.port}`);
		await new Promise((resolve) => {
			const req = http.get({ host: "127.0.0.1", port: h.port, path: "/hang" }, (res) => res.once("data", () => {
				req.destroy();
				resolve();
			}));
			req.on("error", () => {});
		});
		const end = await waitFor(events, (e) => e.name === "response-body-end");
		assert.equal(end.data.aborted, true);
		assert.equal(end.data.bytes, 7);
	} finally {
		await h.close();
	}
});

test("configupdate merges, configreplace replaces, and non-objects are ignored", async () => {
	const h = await startHarness({ port: 8000, logLevel: "INFO" });
	try {
		const { socket, events } = await connect(h, `http://127.0.0.1:${h.port}`);
		socket.emit("configupdate", { logLevel: "DEBUG" });
		await waitFor(events, (e) => e.name === "config" && e.data.logLevel === "DEBUG");
		assert.deepEqual(h.proxy.setConfigCalls[0], { port: 8000, logLevel: "DEBUG" });

		socket.emit("configupdate", "not an object");
		socket.emit("configreplace", [1, 2]);
		socket.emit("configreplace", { port: 9000 });
		await waitFor(events, (e) => e.name === "config" && e.data.port === 9000);
		assert.equal(h.proxy.setConfigCalls.length, 2);
		assert.deepEqual(h.proxy.setConfigCalls[1], { port: 9000 });
		assert.ok(h.warnings.some((w) => w.includes("configupdate ignored")));
	} finally {
		await h.close();
	}
});

test("serverstop leaves pro-xy's HTTP server running", async () => {
	const h = await startHarness({});
	try {
		h.proxy.emit("serverstop");
		const res = await request(h.port, "GET", "/still-up");
		assert.equal(res.status, 200);
	} finally {
		await h.close();
	}
});

test("loopback detection covers IPv4, IPv6 and IPv4-mapped IPv6", () => {
	for (const address of ["127.0.0.1", "127.8.9.10", "::1", "::ffff:127.0.0.1"]) {
		assert.equal(access.isLoopback(address), true, address);
	}
	for (const address of ["192.168.1.20", "10.0.0.1", "::ffff:10.0.0.1", "fe80::1", "", undefined]) {
		assert.equal(access.isLoopback(address), false, String(address));
	}
});

test("remote clients are refused unless allowRemoteConnect and a token are both set", () => {
	const remoteReq = { socket: { remoteAddress: "192.168.1.20" }, headers: {} };

	assert.match(access.checkRequest(access.resolvePolicy({}), remoteReq), /remote connections are not allowed/);

	const noToken = access.resolvePolicy({ "pro-xy-ws-api": { allowRemoteConnect: true } });
	assert.equal(noToken.remote, false);
	assert.equal(noToken.warnings.length, 1);
	assert.ok(access.checkRequest(noToken, remoteReq));

	const withToken = access.resolvePolicy({ "pro-xy-ws-api": { allowRemoteConnect: true, token: "t" } });
	assert.equal(access.checkRequest(withToken, remoteReq), null);
	assert.ok(access.checkToken(withToken, { auth: {}, query: {} }));
	assert.equal(access.checkToken(withToken, { auth: { token: "t" }, query: {} }), null);
});

test("allowedOrigins replaces the default list", () => {
	const policy = access.resolvePolicy({ "pro-xy-ws-api": { allowedOrigins: ["http://localhost:5173"] } });
	const req = (origin) => ({ socket: { remoteAddress: "127.0.0.1" }, headers: { origin } });
	assert.equal(access.checkRequest(policy, req("http://localhost:5173")), null);
	assert.ok(access.checkRequest(policy, req("tauri://localhost")));
});
