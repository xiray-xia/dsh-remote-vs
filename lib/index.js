import { A as require_lib, C as DEFAULT_TIMEOUTS, D as clampExecTimeout, E as MIN_TIMEOUT_MS, F as storePath, I as viewSettingsPath, M as dshHome, N as ensurePrivateDir, O as envTimeoutMs, P as keysDir, S as DEFAULT_READ_TIMEOUT_MS, T as MAX_TIMEOUT_MS, _ as WriteConflictError, b as TransferCancelled, d as takeHostNotices, f as helperAvailability, g as RemoteFiles, h as seedHelperCache, j as aliasRoot, k as resolveTimeouts, m as pushPipeline, n as TombstonedError, p as probe, t as RemoteWorlds, u as drainHostNotices, v as attachmentHeader, w as DeadlineError, x as DEFAULT_GIT_TIMEOUT_MS, y as RateMeter } from "./worlds-C2a2XvS8.js";
import z from "@deepseek-ai/schemastery";
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { dirname, join, posix } from "node:path";
import { homedir } from "node:os";
import { createConnection, createServer } from "node:net";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { spawn } from "node:child_process";
import { defineTool } from "@deepseek-ai/dsh-tools";
//#region src/proxy.ts
/**
* Outbound proxy support for SSH dials.
*
* Why this is not just `HTTP_PROXY`: ssh2 dials a raw TCP socket, and the
* harness's proxy plumbing (`@deepseek-ai/dsh-http-proxy`) only wraps `fetch`,
* so a host that can only be reached through a proxy needs the tunnel built
* here. Three flavours, in the order a user meets them:
*
*  - `http` — `CONNECT host:port`, optional `Proxy-Authorization: Basic …`;
*  - `socks5` — greeting / optional user+password sub-negotiation / CONNECT;
*  - jump (`ProxyJump` / `ProxyCommand ssh -W`) — NOT dialled here: the pool
*    opens a `direct-tcpip` channel on ANOTHER pooled connection and hands it
*    to ssh2 as its socket. This module only parses those specs into a target.
*
* **Error taxonomy is the point.** "The proxy refused the tunnel" and "the
* target closed the port" and "your password is wrong" all fail the dial, and
* the user debugs the wrong thing if they all read "connection failed". Each
* failure therefore leaves as a `ProxyError` with a stable `reason` and one
* actionable sentence.
*
* **Bytes are never lost.** A proxy may send tunnel bytes in the same packet as
* its handshake reply; everything read past the handshake is pushed back onto
* the socket before it is handed to ssh2, or the SSH banner would be swallowed
* and the handshake would stall.
*
* @module
*/
/** A proxy dial failure that knows which layer broke. */
var ProxyError = class extends Error {
	reason;
	kind;
	constructor(reason, message, kind) {
		super(message);
		this.reason = reason;
		this.kind = kind;
		this.name = "ProxyError";
	}
};
/** Hostname / IPv4 / IPv6 accepted as a proxy or destination. */
const HOST_RE = /^[A-Za-z0-9._:[\]%-]{1,255}$/;
/** Longest credential string accepted (a proxy config, not a password manager). */
const MAX_CREDENTIAL = 255;
function cleanCredential(value) {
	if (typeof value !== "string") return void 0;
	if (value === "") return void 0;
	return value.length > MAX_CREDENTIAL ? value.slice(0, MAX_CREDENTIAL) : value;
}
/**
* Validate one proxy endpoint.
*
* @param input - value as it arrived from the browser / store file.
* @returns the normalized config (empty credentials dropped).
* @throws {ProxyError} `target` when a field is unusable, with the field named.
*/
function normalizeProxy(input) {
	if (typeof input !== "object" || input === null) throw new ProxyError("target", "proxy must be an object");
	const raw = input;
	const kind = raw.kind;
	if (kind !== "http" && kind !== "socks5") throw new ProxyError("target", "proxy.kind must be 'http' or 'socks5'");
	if (typeof raw.host !== "string" || !HOST_RE.test(raw.host)) throw new ProxyError("target", "proxy.host must be a hostname or IP address");
	const port = raw.port;
	if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) throw new ProxyError("target", "proxy.port must be an integer between 1 and 65535");
	const username = cleanCredential(raw.username);
	const password = cleanCredential(raw.password);
	return {
		kind,
		host: raw.host,
		port,
		...username === void 0 ? {} : { username },
		...password === void 0 ? {} : { password }
	};
}
/** One `user@host:port` hop of a ProxyJump chain. */
function parseHop(token) {
	const at = token.lastIndexOf("@");
	const user = at < 0 ? void 0 : token.slice(0, at);
	const rest = at < 0 ? token : token.slice(at + 1);
	if (rest === "") return void 0;
	if (rest.includes(" [") || /\s/.test(rest)) return void 0;
	let host = rest;
	let port = 22;
	const bracket = /^\[(.+)\]:(\d+)$/.exec(rest);
	if (bracket !== null) {
		host = `[${bracket[1]}]`;
		port = Number.parseInt(bracket[2] ?? "", 10);
	} else if (rest.startsWith("[") && rest.endsWith("]")) host = rest;
	else {
		const colon = rest.lastIndexOf(":");
		if (colon > 0) {
			const tail = rest.slice(colon + 1);
			if (/^\d+$/.test(tail)) {
				host = rest.slice(0, colon);
				port = Number.parseInt(tail, 10);
			}
		}
	}
	if (!HOST_RE.test(host)) return void 0;
	if (!Number.isInteger(port) || port < 1 || port > 65535) return void 0;
	return {
		...user === void 0 || user === "" ? {} : { user },
		host,
		port
	};
}
/**
* Parse an OpenSSH `ProxyJump` value (`jump`, `user@jump:2222`, `a,b`).
*
* Only a single hop is supported: the pool builds the tunnel on one existing
* pooled connection, and a chain would need nested channels whose failure modes
* we cannot explain to the user yet. Multi-hop is therefore a named refusal
* rather than a silent half-feature.
*/
function parseProxyJump(value) {
	const hops = value.split(",").map((hop) => hop.trim()).filter((hop) => hop !== "");
	if (hops.length === 0) return {
		ok: false,
		reason: "ProxyJump names no host"
	};
	if (hops.length > 1) return {
		ok: false,
		reason: `ProxyJump with ${hops.length} hops is not supported (one jump host only)`
	};
	const target = parseHop(hops[0] ?? "");
	if (target === void 0) return {
		ok: false,
		reason: "ProxyJump must look like user@host:port"
	};
	return {
		ok: true,
		target
	};
}
/** One tokenized ProxyCommand word (quotes dropped, `%h`/`%p` kept verbatim). */
function tokenize(command) {
	const out = [];
	let current = "";
	let quote;
	for (const char of command) {
		if (quote !== void 0) {
			if (char === quote) quote = void 0;
			else current += char;
			continue;
		}
		if (char === "\"" || char === "'") {
			quote = char;
			continue;
		}
		if (/\s/.test(char)) {
			if (current !== "") out.push(current);
			current = "";
			continue;
		}
		current += char;
	}
	if (current !== "") out.push(current);
	return out;
}
/** `host:port` used by nc/ncat proxy arguments. */
function parseProxyAddress(value) {
	const colon = value.lastIndexOf(":");
	if (colon <= 0) return void 0;
	const host = value.slice(0, colon);
	const port = Number.parseInt(value.slice(colon + 1), 10);
	if (!HOST_RE.test(host)) return void 0;
	if (!Number.isInteger(port) || port < 1 || port > 65535) return void 0;
	return {
		host,
		port
	};
}
/** ssh short options that take a following (or attached) value (OpenSSH usage line). */
const SSH_VALUE_OPTIONS = /* @__PURE__ */ new Set([
	"B",
	"b",
	"c",
	"D",
	"E",
	"e",
	"F",
	"I",
	"i",
	"J",
	"L",
	"l",
	"m",
	"O",
	"o",
	"P",
	"p",
	"Q",
	"R",
	"S",
	"W",
	"w"
]);
/** ssh short options that take no value and may be clustered (`-vN`, `-tt`). */
const SSH_NO_ARG_OPTIONS = /* @__PURE__ */ new Set([
	"4",
	"6",
	"A",
	"a",
	"C",
	"f",
	"G",
	"g",
	"K",
	"k",
	"M",
	"N",
	"n",
	"q",
	"s",
	"T",
	"t",
	"V",
	"v",
	"X",
	"x",
	"Y",
	"y"
]);
/**
* Map the ProxyCommand forms users actually write onto a tunnel we can build.
*
* Recognised: `ssh … -W %h:%p [user@]host`, `nc -X connect -x host:port %h %p`
* (http), `nc -x host:port %h %p` (socks5), `ncat --proxy … --proxy-type …`.
* Everything else is refused by name — a ProxyCommand is a shell command, and
* running one from a browser-supplied config is not a feature this plugin
* offers.
*/
function parseProxyCommand(command) {
	const words = tokenize(command);
	if (words.length === 0) return {
		kind: "unsupported",
		reason: "ProxyCommand is empty"
	};
	const program = (words[0] ?? "").split(/[\\/]/).pop() ?? "";
	if (program === "ssh") {
		/**
		* `ssh -W %h:%p bastion` — the canonical ProxyCommand — puts the DESTINATION
		* in `-W`'s argument and the JUMP HOST in the positional argument. Reading
		* `-W`'s value as the jump host is the mistake this loop exists to avoid:
		* it is always the literal `%h:%p`.
		*/
		let forwards = false;
		let user;
		let port;
		let destination;
		let endOfOptions = false;
		for (let index = 1; index < words.length; index += 1) {
			const word = words[index] ?? "";
			if (!endOfOptions && word === "--") {
				endOfOptions = true;
				continue;
			}
			if (!endOfOptions && word.length > 1 && word.startsWith("-")) {
				let consumedNext = false;
				for (let at = 1; at < word.length; at += 1) {
					const opt = word[at] ?? "";
					if (SSH_NO_ARG_OPTIONS.has(opt)) continue;
					if (!SSH_VALUE_OPTIONS.has(opt)) return {
						kind: "unsupported",
						reason: `ProxyCommand ssh option -${opt} is not supported`
					};
					let value = word.slice(at + 1);
					if (value.startsWith("=")) value = value.slice(1);
					if (value === "") {
						value = words[index + 1] ?? "";
						consumedNext = true;
					}
					if (opt === "W") forwards = true;
					else if (opt === "l") user = value;
					else if (opt === "p") {
						const parsedPort = Number.parseInt(value, 10);
						if (Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535) port = parsedPort;
					}
					break;
				}
				if (consumedNext) index += 1;
				continue;
			}
			destination ??= word;
		}
		if (!forwards) return {
			kind: "unsupported",
			reason: "ProxyCommand ssh must use -W %h:%p"
		};
		if (destination === void 0) return {
			kind: "unsupported",
			reason: "ProxyCommand ssh -W names no jump host"
		};
		const parsed = parseHop(user === void 0 || user === "" ? destination : `${user}@${destination}`);
		if (parsed === void 0) return {
			kind: "unsupported",
			reason: "ProxyCommand ssh -W: the jump host is not a host name"
		};
		return {
			kind: "jump",
			target: {
				...parsed,
				...port === void 0 ? {} : { port }
			}
		};
	}
	if (program === "nc" || program === "netcat") {
		const x = words.indexOf("-X");
		const xMode = x < 0 ? void 0 : words[x + 1] ?? "";
		const dash = words.indexOf("-x");
		const address = dash < 0 ? void 0 : parseProxyAddress(words[dash + 1] ?? "");
		if (address === void 0) return {
			kind: "unsupported",
			reason: "ProxyCommand nc must name a proxy with -x host:port"
		};
		if (xMode === "connect" || xMode === "http") return {
			kind: "proxy",
			proxy: {
				kind: "http",
				...address
			}
		};
		if (xMode === void 0 || xMode === "5" || xMode === "socks5") return {
			kind: "proxy",
			proxy: {
				kind: "socks5",
				...address
			}
		};
		return {
			kind: "unsupported",
			reason: `ProxyCommand nc -X ${xMode} is not supported`
		};
	}
	if (program === "ncat") {
		const at = words.indexOf("--proxy");
		const address = at < 0 ? void 0 : parseProxyAddress(words[at + 1] ?? "");
		if (address === void 0) return {
			kind: "unsupported",
			reason: "ProxyCommand ncat must name --proxy host:port"
		};
		const typeAt = words.indexOf("--proxy-type");
		const type = typeAt < 0 ? "http" : words[typeAt + 1] ?? "http";
		if (type === "http") return {
			kind: "proxy",
			proxy: {
				kind: "http",
				...address
			}
		};
		if (type === "socks5") return {
			kind: "proxy",
			proxy: {
				kind: "socks5",
				...address
			}
		};
		return {
			kind: "unsupported",
			reason: `ProxyCommand ncat --proxy-type ${type} is not supported`
		};
	}
	return {
		kind: "unsupported",
		reason: `ProxyCommand program ${program === "" ? "(none)" : program} is not supported (only ssh -W, nc -X connect -x and ncat --proxy)`
	};
}
/**
* Most bytes a proxy may send before completing its HTTP/SOCKS handshake.
*
* S-06 (SEC-S-6): `until('\r\n\r\n')` used to keep concatenating every chunk a
* proxy sent, with no ceiling — a hostile/broken proxy could stream hundreds of
* MB inside the 8 s budget and the Host's memory (and quadratic copies) went
* with it. An HTTP CONNECT reply plus the SSH banner riding with it is far
* below this; anything above is not a proxy answer and is refused.
*/
const MAX_HANDSHAKE_BYTES = 64 * 1024;
/** Buffered reads over one socket, keeping every byte it saw. */
var Reader = class {
	socket;
	maxBytes;
	kind;
	buffer = Buffer.alloc(0);
	waiter;
	ended = false;
	failure;
	/** Bound handlers, kept so `detach` can remove exactly what was added. */
	onData = (chunk) => {
		if (this.failure !== void 0 || this.ended) return;
		if (this.buffer.length + chunk.length > this.maxBytes) {
			this.failure = new ProxyError("protocol", `the proxy sent more than ${this.maxBytes} bytes without completing the handshake; refusing to buffer it`, this.kind);
			this.buffer = Buffer.alloc(0);
			this.wake();
			return;
		}
		this.buffer = Buffer.concat([this.buffer, chunk]);
		this.wake();
	};
	onError = (error) => {
		if (this.failure === void 0) this.failure = error;
		this.wake();
	};
	onClose = () => {
		this.ended = true;
		this.wake();
	};
	constructor(socket, maxBytes = MAX_HANDSHAKE_BYTES, kind) {
		this.socket = socket;
		this.maxBytes = maxBytes;
		this.kind = kind;
		socket.on("data", this.onData);
		socket.once("error", this.onError);
		socket.once("close", this.onClose);
	}
	wake() {
		const waiter = this.waiter;
		this.waiter = void 0;
		waiter?.();
	}
	/** Wait for more bytes; false when the socket closed or failed. */
	async more() {
		if (this.failure !== void 0) throw this.failure;
		if (this.ended) return;
		await new Promise((resolve) => {
			this.waiter = resolve;
		});
	}
	/** Read until `marker` inclusive (used for the HTTP header block). */
	async until(marker) {
		for (;;) {
			const at = this.buffer.indexOf(marker);
			if (at >= 0) {
				const end = at + marker.length;
				const head = this.buffer.subarray(0, end);
				this.buffer = this.buffer.subarray(end);
				return head;
			}
			await this.more();
			if (this.failure !== void 0) throw this.failure;
			if (this.ended) throw new ProxyError("protocol", "the proxy closed the tunnel before answering");
		}
	}
	/** Read exactly `count` bytes (SOCKS replies). */
	async exact(count) {
		for (;;) {
			if (this.buffer.length >= count) {
				const head = this.buffer.subarray(0, count);
				this.buffer = this.buffer.subarray(count);
				return head;
			}
			await this.more();
			if (this.failure !== void 0) throw this.failure;
			if (this.ended) throw new ProxyError("protocol", "the proxy closed the tunnel before answering");
		}
	}
	/** Push back tunnel bytes that arrived with the handshake reply. */
	release() {
		if (this.buffer.length > 0) {
			const leftover = this.buffer;
			this.buffer = Buffer.alloc(0);
			this.socket.unshift(leftover);
		}
	}
	/**
	* Stop observing the socket after a successful handshake.
	*
	* Without this the `data` listener keeps appending every tunnelled byte to
	* `buffer` for the whole life of the connection — an unbounded leak on an SSH
	* session that moves a few files. The socket belongs to the caller from here on
	* (ssh2 becomes its only reader).
	*
	* Called BEFORE `release()`: an attached `data` listener would immediately
	* consume the pushed-back bytes into `buffer` again, and the handover would lose
	* the SSH banner it just rescued.
	*/
	detach() {
		this.socket.off("data", this.onData);
		this.socket.off("error", this.onError);
		this.socket.off("close", this.onClose);
	}
};
/** The four octets of a dotted-quad IPv4 literal, or `undefined`. */
function ipv4Octets(value) {
	const parts = value.split(".");
	if (parts.length !== 4) return void 0;
	const octets = [];
	for (const part of parts) {
		if (!/^\d{1,3}$/.test(part)) return void 0;
		const octet = Number.parseInt(part, 10);
		if (octet > 255) return void 0;
		octets.push(octet);
	}
	return octets;
}
/**
* Expand one IPv6 literal into its eight 16-bit groups, or `undefined`.
*
* A SOCKS5 CONNECT carries the target as BYTES, so the literal has to be
* expanded before it is encoded — and `::` is what makes that non-obvious. The
* first cut appended a single `'0'` group wherever the text was short, so every
* compressed form encoded a DIFFERENT address than it names (`2001:db8::1` became
* `2001:db8:0:0:1:0:0:0`, `::1` became `0:0:0:1:0:0:0:0`): the tunnel opened,
* nothing errored, and the dial reached a host nobody asked for. Handing back
* `undefined` for an unexpandable literal is the point — the caller refuses the
* dial instead of encoding something.
*
* Accepted: exactly one `::` anywhere (leading / middle / trailing), eight
* explicit groups when there is no `::`, and a dotted IPv4 in the LAST group
* (RFC 4291 §2.2.3, e.g. `::ffff:1.2.3.4`). Two `::`, too many or too few
* groups, bad hex and a bad quad are all `undefined`, never a guess.
*/
function expandIPv6(value) {
	const halves = value.split("::");
	if (halves.length > 2) return void 0;
	const compressed = halves.length === 2;
	const readGroups = (part) => {
		if (part === void 0 || part === "") return [];
		const groups = part.split(":");
		const out = [];
		for (let index = 0; index < groups.length; index += 1) {
			const group = groups[index];
			if (group.includes(".")) {
				if (index !== groups.length - 1) return void 0;
				const octets = ipv4Octets(group);
				if (octets === void 0) return void 0;
				const [a = 0, b = 0, c = 0, d = 0] = octets;
				out.push(a << 8 | b, c << 8 | d);
				continue;
			}
			if (!/^[0-9A-Fa-f]{1,4}$/.test(group)) return void 0;
			out.push(Number.parseInt(group, 16));
		}
		return out;
	};
	const head = readGroups(halves[0]);
	const tail = compressed ? readGroups(halves[1]) : [];
	if (head === void 0 || tail === void 0) return void 0;
	const explicit = head.length + tail.length;
	if (!compressed) return explicit === 8 ? head : void 0;
	if (explicit > 7) return void 0;
	return [
		...head,
		...Array.from({ length: 8 - explicit }, () => 0),
		...tail
	];
}
/** Encode one SOCKS5 target address (domain / IPv4 / IPv6). */
function socksAddress(host, port) {
	const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
	const portBytes = Buffer.alloc(2);
	portBytes.writeUInt16BE(port, 0);
	const octets = ipv4Octets(bare);
	if (octets !== void 0) return Buffer.concat([
		Buffer.from([1]),
		Buffer.from(octets),
		portBytes
	]);
	if (bare.includes(":")) {
		const groups = expandIPv6(bare);
		if (groups === void 0) throw new ProxyError("target", bare.includes("%") ? `destination ${JSON.stringify(host)} is scoped (link-local); SOCKS5 cannot carry a zone id` : `destination ${JSON.stringify(host)} is not a valid IPv6 address`, "socks5");
		const bytes = groups.flatMap((group) => [group >> 8 & 255, group & 255]);
		return Buffer.concat([
			Buffer.from([4]),
			Buffer.from(bytes),
			portBytes
		]);
	}
	const name = Buffer.from(bare, "utf8");
	return Buffer.concat([
		Buffer.from([3, name.length]),
		name,
		portBytes
	]);
}
/** One SOCKS5 reply code as an actionable failure. */
function socksReplyError(code) {
	switch (code) {
		case 2: return new ProxyError("refused", "the proxy does not allow this connection (SOCKS5 rule denied)", "socks5");
		case 3: return new ProxyError("refused", "the proxy cannot reach the network (SOCKS5: network unreachable)", "socks5");
		case 4: return new ProxyError("refused", "the proxy cannot reach the host (SOCKS5: host unreachable)", "socks5");
		case 5: return new ProxyError("refused", "the connection was refused by the target host (via SOCKS5)", "socks5");
		case 6: return new ProxyError("refused", "the connection timed out at the proxy (SOCKS5: TTL expired)", "socks5");
		case 7: return new ProxyError("refused", "the proxy does not support CONNECT (SOCKS5: command not supported)", "socks5");
		case 8: return new ProxyError("protocol", "the proxy does not accept this address type (SOCKS5)", "socks5");
		default: return new ProxyError("refused", `the proxy refused the tunnel (SOCKS5 reply ${code})`, "socks5");
	}
}
/**
* Dial `host:port` through `proxy` and hand back the tunnelled socket.
*
* The caller owns the socket (ssh2 takes it as its transport). Everything read
* past the handshake is pushed back, so the SSH banner is not swallowed.
*
* @throws {ProxyError} when the proxy layer — not SSH — is what failed.
*/
async function openProxySocket(proxy, host, port, options = {}) {
	if (host === "" || !HOST_RE.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) throw new ProxyError("target", `destination must be host:port, got ${JSON.stringify(`${host}:${port}`)}`);
	const budget = options.timeoutMs ?? 8e3;
	const requestedMax = options.maxHandshakeBytes;
	const maxHandshakeBytes = typeof requestedMax === "number" && Number.isFinite(requestedMax) && requestedMax > 0 ? Math.min(Math.floor(requestedMax), MAX_HANDSHAKE_BYTES) : MAX_HANDSHAKE_BYTES;
	const socket = (options.connect ?? ((target, targetPort) => createConnection({
		host: target,
		port: targetPort
	})))(proxy.host, proxy.port);
	const reader = new Reader(socket, maxHandshakeBytes, proxy.kind);
	const timer = setTimeout(() => {
		socket.destroy(new ProxyError("timeout", `the proxy ${proxy.host}:${proxy.port} did not answer within ${budget / 1e3}s`, proxy.kind));
	}, budget);
	timer.unref?.();
	try {
		await new Promise((resolve, reject) => {
			socket.once("connect", () => resolve());
			socket.once("error", (error) => {
				const code = error.code;
				reject(code === "ECONNREFUSED" || code === "EHOSTUNREACH" || code === "ENETUNREACH" || code === "EACCES" || code === "ENOTFOUND" || code === "EAI_AGAIN" || code === "ETIMEDOUT" ? new ProxyError("unreachable", `cannot reach the proxy ${proxy.host}:${proxy.port} (${code ?? error.message})`, proxy.kind) : error);
			});
		});
		if (proxy.kind === "http") await httpTunnel(socket, reader, proxy, host, port);
		else await socks5Tunnel(socket, reader, proxy, host, port);
		reader.detach();
		reader.release();
		return socket;
	} catch (error) {
		try {
			socket.destroy();
		} catch {}
		throw error instanceof ProxyError ? error : new ProxyError("protocol", error instanceof Error ? error.message : String(error), proxy.kind);
	} finally {
		clearTimeout(timer);
	}
}
/** HTTP CONNECT: one request line, optional Basic auth, then a 2xx. */
async function httpTunnel(socket, reader, proxy, host, port) {
	const authority = host.includes(":") && !host.startsWith("[") ? `[${host}]:${port}` : `${host}:${port}`;
	const lines = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`];
	if (proxy.username !== void 0) {
		const token = Buffer.from(`${proxy.username}:${proxy.password ?? ""}`, "utf8").toString("base64");
		lines.push(`Proxy-Authorization: Basic ${token}`);
	}
	socket.write(`${lines.join("\r\n")}\r\n\r\n`);
	const statusLine = (await reader.until("\r\n\r\n")).toString("latin1").split("\r\n")[0] ?? "";
	const match = /^HTTP\/1\.[01] (\d{3})/.exec(statusLine);
	if (match === null) throw new ProxyError("protocol", `the proxy did not answer with HTTP (got ${JSON.stringify(statusLine.slice(0, 60))})`, "http");
	const status = Number.parseInt(match[1] ?? "", 10);
	if (status === 200 || status === 201) return;
	if (status === 407) throw new ProxyError("auth", proxy.username === void 0 ? "the proxy requires a username and password (HTTP 407)" : "the proxy rejected the username and password (HTTP 407)", "http");
	if (status === 403) throw new ProxyError("refused", "the proxy refused this destination (HTTP 403)", "http");
	if (status === 405) throw new ProxyError("refused", "the proxy does not allow CONNECT (HTTP 405)", "http");
	if (status === 502 || status === 503 || status === 504) throw new ProxyError("refused", `the proxy could not reach ${authority} (HTTP ${status})`, "http");
	throw new ProxyError("refused", `the proxy refused the tunnel (HTTP ${status})`, "http");
}
/** SOCKS5: greeting, optional user/password, CONNECT, reply. */
async function socks5Tunnel(socket, reader, proxy, host, port) {
	const wantsAuth = proxy.username !== void 0;
	socket.write(Buffer.from(wantsAuth ? [
		5,
		2,
		0,
		2
	] : [
		5,
		1,
		0
	]));
	const greeting = await reader.exact(2);
	if (greeting[0] !== 5) throw new ProxyError("protocol", "the proxy did not answer SOCKS5 (version byte mismatch)", "socks5");
	const method = greeting[1];
	if (method === 255) throw new ProxyError("auth", wantsAuth ? "the proxy rejected the offered SOCKS5 auth methods" : "the proxy requires SOCKS5 username/password", "socks5");
	if (method === 2) {
		if (proxy.username === void 0) throw new ProxyError("auth", "the proxy requires a SOCKS5 username and password", "socks5");
		const user = Buffer.from(proxy.username, "utf8").subarray(0, 255);
		const pass = Buffer.from(proxy.password ?? "", "utf8").subarray(0, 255);
		socket.write(Buffer.concat([
			Buffer.from([1, user.length]),
			user,
			Buffer.from([pass.length]),
			pass
		]));
		const reply = await reader.exact(2);
		if (reply[0] !== 1 || reply[1] !== 0) throw new ProxyError("auth", "the proxy rejected the SOCKS5 username and password", "socks5");
	} else if (method !== 0) throw new ProxyError("protocol", `the proxy chose an unknown SOCKS5 auth method (${method})`, "socks5");
	socket.write(Buffer.concat([Buffer.from([
		5,
		1,
		0
	]), socksAddress(host, port)]));
	const head = await reader.exact(4);
	if (head[0] !== 5) throw new ProxyError("protocol", "the proxy answered SOCKS5 CONNECT with a bad version", "socks5");
	const code = head[1] ?? 0;
	const atyp = head[3];
	const addressBytes = atyp === 1 ? 4 : atyp === 4 ? 16 : atyp === 3 ? (await reader.exact(1))[0] ?? 0 : -1;
	if (addressBytes < 0) throw new ProxyError("protocol", "the proxy answered SOCKS5 with an unknown address type", "socks5");
	await reader.exact(addressBytes + 2);
	if (code !== 0) throw socksReplyError(code);
}
//#endregion
//#region src/store.ts
/**
* Durable store for dsh-remote-vs: hosts + workspace bindings in
* $DSH_HOME/dsh-remote.json (0600, atomic tmp+rename writes).
*/
/** Empty document. */
function emptyDoc() {
	return {
		version: 1,
		hosts: [],
		workspaces: [],
		tombstones: []
	};
}
/**
* Placeholder for a pinned fingerprint that cannot be trusted.
*
* S-03 (SEC-S-3): `loadDoc` used to DROP a malformed `hostFingerprints[alias]`
* entry, which turned a corrupt pin into "this host was never seen" — the next
* dial then recorded (and accepted) whatever key arrived. Keeping the fact that
* a pin EXISTED is what makes the verifier fail closed: this marker is not valid
* base64, so it can never equal a computed SHA-256 fingerprint. Only an endpoint
* change / host removal discards it, the same lifecycle as a real pin.
*/
const CORRUPT_HOST_FINGERPRINT = "!corrupt";
/** What a fingerprint string must look like to be trusted as a SHA-256 pin. */
function isValidHostFingerprint(value) {
	return typeof value === "string" && value.length <= 128 && /^[A-Za-z0-9+/]+={0,2}$/.test(value);
}
/** The proxy modes a stored host decision may name. */
const PROXY_MODES = [
	"inherit",
	"direct",
	"proxy",
	"jump"
];
/** Narrow an untrusted value to a declared mode (garbage falls back to `inherit`). */
function proxyModeOf(mode) {
	return PROXY_MODES.includes(mode) ? mode : "inherit";
}
/** Message of an error without assuming it is an `Error`. */
function messageOf$5(error) {
	return error instanceof Error ? error.message : String(error);
}
/**
* Read a stored default-proxy block, tolerating hand-edited garbage.
*
* A malformed value is DROPPED (→ direct) rather than throwing: a store file an
* older version or a text editor touched must still load, and "direct" is the
* behaviour an upgrade would have had anyway.
*/
function sanitizeDefaultProxy(value) {
	if (typeof value !== "object" || value === null) return void 0;
	const raw = value;
	if (raw.proxy === void 0) return { mode: raw.mode === "proxy" ? "proxy" : "direct" };
	try {
		return {
			mode: raw.mode === "proxy" ? "proxy" : "direct",
			proxy: normalizeProxy(raw.proxy)
		};
	} catch {
		return { mode: "direct" };
	}
}
/** Same file identity (both absent counts as same). */
function sameStamp$1(left, right) {
	if (left === null || right === null) return left === right;
	return left.mtimeMs === right.mtimeMs && left.size === right.size;
}
/** Alias grammar: 1-64 chars of letters/digits/._- */
const ALIAS_RE$1 = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
function assertAlias(alias) {
	if (typeof alias !== "string" || !ALIAS_RE$1.test(alias)) throw new Error("alias must match [A-Za-z0-9._-]{1,64} and start with an alphanumeric");
}
/**
* Replays one read-modify-write before giving up. Two processes sharing
* `$DSH_HOME` (desktop + `dsh web`) can each land an edit between the other's
* read and write; a single retry almost always settles it, and the third attempt
* fails loud instead of silently dropping someone's change.
*/
const MUTATION_ATTEMPTS = 3;
/**
* Validate the SHAPE of an `auth` patch before it is merged.
*
* `update()` used to treat anything whose `kind` was not `'key'` as a password
* patch: `{kind:'garbage'}` silently kept the stored password (HTTP 200), and
* `auth: null` threw an engine TypeError. The merge below (and `normalize()`)
* must only ever see the two declared kinds, with a real object to read from.
*/
function assertAuthPatch(auth) {
	if (typeof auth !== "object" || auth === null) throw new Error("auth must be an object");
	const kind = auth.kind;
	if (kind !== "key" && kind !== "password") throw new Error("auth.kind must be key or password");
}
/**
* Canonicalize an absolute POSIX root path segment by segment: collapse
* redundant separators and `.` segments, resolve `..` without escaping the
* filesystem root, and drop trailing slashes. Never returns an empty string
* (`//` and `/` both become `/`, the catch-all root).
*/
function normalizeRootPath(path) {
	const segments = [];
	for (const segment of path.split("/")) {
		if (segment === "" || segment === ".") continue;
		if (segment === "..") {
			segments.pop();
			continue;
		}
		segments.push(segment);
	}
	return segments.length === 0 ? "/" : `/${segments.join("/")}`;
}
/** Boundary-aware POSIX containment: true when `child` is strictly under `parent`. */
function rootContains(parent, child) {
	if (parent === "/") return child !== "/";
	return child.startsWith(`${parent}/`);
}
/**
* Validate a root path list for create/setRoots and return it normalized.
* Throws with the exact problem; callers surface it verbatim.
*/
function validateRootPaths(paths) {
	if (!Array.isArray(paths) || paths.length === 0) throw new Error("at least one remote root is required");
	if (paths.length > 8) throw new Error(`at most 8 remote roots per workspace`);
	const normalized = paths.map((path) => {
		if (typeof path !== "string" || path.trim() === "") throw new Error("remote root must be a non-empty absolute POSIX path");
		const trimmed = path.trim();
		if (!trimmed.startsWith("/")) throw new Error(`remote root must be an absolute POSIX path: ${trimmed}`);
		return normalizeRootPath(trimmed);
	});
	for (let i = 0; i < normalized.length; i += 1) for (let j = i + 1; j < normalized.length; j += 1) {
		const a = normalized[i];
		const b = normalized[j];
		if (a === b) throw new Error(`duplicate remote root: ${a}`);
		if (rootContains(a, b)) throw new Error(`remote roots must not nest: ${a} contains ${b}`);
		if (rootContains(b, a)) throw new Error(`remote roots must not nest: ${b} contains ${a}`);
	}
	return normalized;
}
/**
* Derive a binding's roots from its stored shape: a valid stored list wins;
* anything else falls back to the legacy single `remotePath` as the primary.
* Tolerant by design (load path): an unusable record keeps the legacy field
* untouched rather than failing the whole store.
*/
function sanitizeBindingRoots(binding) {
	const raw = binding.roots;
	if (Array.isArray(raw) && raw.length > 0) {
		const roots = [];
		const seenPaths = /* @__PURE__ */ new Set();
		const seenIds = /* @__PURE__ */ new Set();
		for (const entry of raw) {
			if (roots.length >= 8) break;
			if (typeof entry !== "object" || entry === null) continue;
			const { id, path } = entry;
			if (typeof id !== "string" || !/^[A-Za-z0-9_-]+$/.test(id)) continue;
			if (typeof path !== "string" || !path.startsWith("/")) continue;
			const normalized = normalizeRootPath(path);
			if (seenPaths.has(normalized)) continue;
			const rootId = roots.length === 0 ? "main" : id;
			if (seenIds.has(rootId)) continue;
			seenPaths.add(normalized);
			seenIds.add(rootId);
			roots.push({
				id: rootId,
				path: normalized
			});
		}
		if (roots.length > 0) try {
			validateRootPaths(roots.map((root) => root.path));
			return {
				...binding,
				roots,
				remotePath: roots[0].path
			};
		} catch {
			const primary = roots[0];
			return {
				...binding,
				roots: [{
					id: "main",
					path: primary.path
				}],
				remotePath: primary.path
			};
		}
	}
	if (typeof binding.remotePath === "string" && binding.remotePath.startsWith("/")) {
		const path = normalizeRootPath(binding.remotePath);
		return {
			...binding,
			remotePath: path,
			roots: [{
				id: "main",
				path
			}]
		};
	}
	return {
		...binding,
		roots: []
	};
}
var RemoteStore = class {
	file;
	doc;
	/** File identity when `doc` was read from disk (undefined = `doc` is not known fresh). */
	stamp;
	constructor(file) {
		this.file = file ?? storePath();
		this.doc = emptyDoc();
		this.reload();
	}
	/**
	* Absolute path of the JSON document.
	*
	* Diagnostics only: a corrupt file must name itself in the error a surface
	* shows, otherwise the user only sees "the request failed".
	*/
	get filePath() {
		return this.file;
	}
	/**
	* Reload from disk (picks up external edits).
	*
	* Re-reading on every access is deliberate: the root fs router asks this store
	* 2-4 times per routed file operation, and an edit made by another process
	* must be visible without a restart. A stat is orders of magnitude cheaper
	* than read + parse, so the file's identity (mtime + size) decides instead —
	* unchanged means the cached doc is already the file's content. The stamp is
	* taken BEFORE the read: a write landing in between leaves the older stamp
	* behind, so the next access re-reads rather than trusting a stale doc. The
	* one edit this cannot see is a same-length rewrite inside the filesystem's
	* mtime granularity (sub-ms on NTFS/ext4).
	*/
	reload() {
		const stamp = this.stampOf();
		if (stamp !== void 0 && this.stamp !== void 0 && sameStamp$1(stamp, this.stamp)) return;
		this.doc = this.loadDoc();
		this.stamp = stamp;
	}
	/**
	* File identity right now: `null` when the file is absent, `undefined` when it
	* cannot be statted at all. Both cases fall through to a full load, so the
	* missing-file and unreadable-file paths behave exactly as they did before.
	*/
	stampOf() {
		try {
			const stat = statSync(this.file, { throwIfNoEntry: false });
			return stat === void 0 ? null : {
				mtimeMs: stat.mtimeMs,
				size: stat.size
			};
		} catch {
			return;
		}
	}
	loadDoc() {
		if (!existsSync(this.file)) return emptyDoc();
		let parsed;
		try {
			parsed = JSON.parse(readFileSync(this.file, "utf8"));
		} catch (error) {
			throw new Error(`cannot parse ${this.file}: ${error instanceof Error ? error.message : String(error)}`);
		}
		if (typeof parsed !== "object" || parsed === null) throw new Error(`${this.file}: root must be an object`);
		const doc = parsed;
		if (doc.version !== 1) throw new Error(`${this.file}: unsupported version ${doc.version}`);
		if (!Array.isArray(doc.hosts) || !Array.isArray(doc.workspaces)) throw new Error(`${this.file}: hosts/workspaces must be arrays`);
		return {
			version: 1,
			hosts: doc.hosts,
			workspaces: doc.workspaces.map((binding) => sanitizeBindingRoots(binding)),
			tombstones: Array.isArray(doc.tombstones) ? doc.tombstones.filter((t) => typeof t === "string") : [],
			...(() => {
				const defaultProxy = sanitizeDefaultProxy(doc.defaultProxy);
				return defaultProxy === void 0 ? {} : { defaultProxy };
			})(),
			...(() => {
				const raw = doc.hostFingerprints;
				if (raw === void 0) return {};
				if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error(`${this.file}: hostFingerprints must be an object`);
				const clean = {};
				for (const [alias, fingerprint] of Object.entries(raw)) clean[alias] = isValidHostFingerprint(fingerprint) ? fingerprint : CORRUPT_HOST_FINGERPRINT;
				return Object.keys(clean).length > 0 ? { hostFingerprints: clean } : {};
			})(),
			...(() => {
				const raw = doc.looseRoots;
				if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
				const clean = {};
				for (const [dirName, entry] of Object.entries(raw)) {
					if (typeof entry !== "object" || entry === null) continue;
					const { alias, remotePath } = entry;
					if (typeof alias !== "string" || alias === "" || typeof remotePath !== "string" || !remotePath.startsWith("/")) continue;
					clean[dirName] = {
						alias,
						remotePath: normalizeRootPath(remotePath)
					};
				}
				return Object.keys(clean).length > 0 ? { looseRoots: clean } : {};
			})()
		};
	}
	save() {
		this.stamp = void 0;
		const payload = JSON.stringify(this.doc, null, 2);
		const dir = dirname(this.file);
		ensurePrivateDir(dir);
		const tmp = `${this.file}.${process.pid}.tmp`;
		const fd = openSync(tmp, "w", 384);
		try {
			writeSync(fd, payload);
			try {
				fsyncSync(fd);
			} catch {}
		} finally {
			closeSync(fd);
		}
		renameSync(tmp, this.file);
		if (process.platform !== "win32") {
			let dirFd;
			try {
				dirFd = openSync(dir, "r");
				fsyncSync(dirFd);
			} catch {} finally {
				if (dirFd !== void 0) try {
					closeSync(dirFd);
				} catch {}
			}
		}
	}
	/**
	* Re-read, mutate, then write only while the file has not changed underneath.
	*
	* Every mutation here rewrites the WHOLE document, so a plain
	* read-modify-write let the last writer win: desktop and `dsh web` share
	* `$DSH_HOME/dsh-remote.json` by design, and one side's host edit could
	* disappear without any error. Re-reading at the start plus a stamp re-check
	* right before the write turns that into a replay on fresh content.
	*
	* `apply` must only touch `this.doc` and return a value (no I/O, no logging):
	* a conflicting attempt is executed again against the reloaded document.
	* The final rename window is still unguarded (a real lock needs blocking I/O);
	* this narrows the lost-update window from a whole user edit to microseconds.
	*/
	mutate(apply) {
		for (let attempt = 0; attempt < MUTATION_ATTEMPTS; attempt += 1) {
			this.reload();
			const base = this.stamp ?? null;
			const before = JSON.stringify(this.doc);
			const result = apply(this.doc);
			if (JSON.stringify(this.doc) === before) return result;
			if (!sameStamp$1(base, this.stampOf() ?? null)) continue;
			this.save();
			return result;
		}
		throw new Error(`${this.file}: another process keeps editing the store; retry the operation`);
	}
	list() {
		this.reload();
		return [...this.doc.hosts];
	}
	get(alias) {
		this.reload();
		return this.doc.hosts.find((h) => h.alias === alias);
	}
	require(alias) {
		const entry = this.get(alias);
		if (entry === void 0) throw new Error(`unknown host alias: ${alias}`);
		return entry;
	}
	create(payload) {
		assertAlias(payload.alias);
		return this.mutate(() => {
			if (this.doc.hosts.some((host) => host.alias === payload.alias)) throw new Error(`alias already exists: ${payload.alias}`);
			const entry = this.normalize(payload, void 0);
			this.doc.hosts.push(entry);
			if (this.doc.hostFingerprints !== void 0) delete this.doc.hostFingerprints[payload.alias];
			return entry;
		});
	}
	update(alias, patch) {
		if (patch.auth !== void 0) assertAuthPatch(patch.auth);
		return this.mutate(() => {
			const index = this.doc.hosts.findIndex((h) => h.alias === alias);
			if (index < 0) throw new Error(`unknown host alias: ${alias}`);
			const current = this.doc.hosts[index];
			let auth = patch.auth ?? current.auth;
			if (patch.auth !== void 0) if (patch.auth.kind === "key") {
				const keyPath = (patch.auth.keyPath ?? "").trim();
				auth = {
					kind: "key",
					keyPath: keyPath !== "" ? keyPath : current.auth.kind === "key" ? current.auth.keyPath : "",
					...patch.auth.passphrase !== void 0 ? { passphrase: patch.auth.passphrase } : current.auth.kind === "key" && current.auth.passphrase !== void 0 ? { passphrase: current.auth.passphrase } : {}
				};
			} else {
				const password = patch.auth.password ?? "";
				auth = {
					kind: "password",
					password: password !== "" ? password : current.auth.kind === "password" ? current.auth.password : ""
				};
			}
			const merged = {
				alias,
				host: patch.host ?? current.host,
				port: patch.port ?? current.port,
				user: patch.user ?? current.user,
				auth,
				proxy: patch.proxy ?? current.proxy,
				description: patch.description ?? current.description,
				tags: patch.tags ?? current.tags
			};
			const next = this.normalize(merged, current);
			if (proxyModeOf(next.proxy?.mode) === "jump" && proxyModeOf(current.proxy?.mode) !== "jump") {
				const dependent = this.doc.hosts.find((host) => host.alias !== alias && proxyModeOf(host.proxy?.mode) === "jump" && host.proxy?.jump?.viaAlias === alias);
				if (dependent !== void 0) throw new Error(`host "${dependent.alias}" jumps through this host; change it first`);
			}
			const endpointChanged = current.host !== next.host || current.port !== next.port;
			if (endpointChanged || current.user !== next.user) delete next.deploy;
			this.doc.hosts[index] = next;
			if (endpointChanged && this.doc.hostFingerprints !== void 0) delete this.doc.hostFingerprints[alias];
			return next;
		});
	}
	/**
	* Delete one host AND its workspace bindings.
	*
	* The cascade has to keep the tombstone contract (see `removeWorkspace`): a
	* binding that disappears while its alias dir stays on disk is no longer
	* routed, but DSH's workspace registry still lists that dir, so a session
	* rooted there would quietly execute LOCALLY against an empty folder instead
	* of failing closed. Every cascaded binding is therefore tombstoned in the
	* SAME atomic write as the removal — there is no on-disk state where the
	* binding is gone but its tombstone is missing.
	*/
	remove(alias) {
		return this.mutate(() => {
			const hosts = this.doc.hosts.filter((h) => h.alias !== alias);
			if (hosts.length === this.doc.hosts.length) return false;
			this.doc.hosts = hosts;
			if (this.doc.hostFingerprints !== void 0) delete this.doc.hostFingerprints[alias];
			for (const binding of this.doc.workspaces) if (binding.alias === alias) this.recordTombstone(join(aliasRoot(), binding.id));
			this.doc.workspaces = this.doc.workspaces.filter((w) => w.alias !== alias);
			return true;
		});
	}
	normalize(payload, current) {
		if (typeof payload.host !== "string" || payload.host.trim() === "") throw new Error("host must be a non-empty string");
		const port = payload.port ?? 22;
		if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("port must be an integer 1-65535");
		if (typeof payload.user !== "string" || payload.user.trim() === "") throw new Error("user must be a non-empty string");
		const auth = payload.auth;
		if (auth === void 0 || auth.kind !== "key" && auth.kind !== "password") throw new Error("auth.kind must be key or password");
		if (auth.kind === "key") {
			if (typeof auth.keyPath !== "string" || auth.keyPath.trim() === "") throw new Error("auth.keyPath is required for key auth");
			if (auth.passphrase !== void 0 && typeof auth.passphrase !== "string") throw new Error("auth.passphrase must be a string when provided");
		} else if (typeof auth.password !== "string" || auth.password === "") throw new Error("auth.password must be a non-empty string for password auth");
		if (payload.description !== void 0 && typeof payload.description !== "string") throw new Error("description must be a string when provided");
		if (payload.tags !== void 0 && (!Array.isArray(payload.tags) || payload.tags.some((t) => typeof t !== "string"))) throw new Error("tags must be string[] when provided");
		const proxy = payload.proxy === void 0 ? void 0 : this.validateHostProxy(payload.proxy, payload.alias, current);
		const now = Date.now();
		return {
			alias: payload.alias,
			host: payload.host.trim(),
			port,
			user: payload.user.trim(),
			auth: {
				kind: auth.kind,
				...auth.keyPath !== void 0 ? { keyPath: auth.keyPath } : {},
				...auth.passphrase !== void 0 ? { passphrase: auth.passphrase } : {},
				...auth.password !== void 0 ? { password: auth.password } : {}
			},
			...proxy === void 0 ? {} : { proxy },
			...payload.description !== void 0 ? { description: payload.description } : {},
			tags: payload.tags ?? [],
			...current?.deploy !== void 0 ? { deploy: current.deploy } : {},
			createdAt: current?.createdAt ?? now,
			updatedAt: now
		};
	}
	/**
	* Validate one host's stored proxy decision.
	*
	* The rules are the ones the two-level model needs to stay explainable:
	* - the mode is one of the four declared values;
	* - `proxy` needs an endpoint, `jump` needs another EXISTING alias (a host
	*   cannot jump through itself, and a chain is impossible to resolve with one
	*   pooled hop);
	* - fields that the chosen mode does not use are DROPPED rather than stored, so
	*   switching modes cannot leave a stale endpoint behind that a later reader
	*   would take for the active one.
	*
	* @returns the normalized setting, or undefined for `inherit` (stored as the
	*   field's absence, which is what older files have).
	*/
	validateHostProxy(input, alias, current) {
		if (typeof input !== "object" || input === null) throw new Error("proxy must be an object");
		const mode = input.mode;
		if (!PROXY_MODES.includes(mode)) throw new Error("proxy.mode must be inherit, direct, proxy or jump");
		if (mode === "inherit") return void 0;
		if (mode === "direct") return { mode };
		if (mode === "proxy") {
			if (input.proxy === void 0) throw new Error("proxy.mode \"proxy\" requires a proxy endpoint");
			return {
				mode,
				proxy: this.mergeProxyTarget(input.proxy, current?.proxy?.proxy)
			};
		}
		const viaAlias = input.jump?.viaAlias;
		if (typeof viaAlias !== "string" || viaAlias === "") throw new Error("proxy.mode \"jump\" requires proxy.jump.viaAlias");
		if (viaAlias === alias) throw new Error("proxy.jump.viaAlias must name another host, not this one");
		if (!this.doc.hosts.some((host) => host.alias === viaAlias)) throw new Error(`proxy.jump.viaAlias: unknown host alias ${viaAlias}`);
		return {
			mode,
			jump: { viaAlias }
		};
	}
	/**
	* Why a host's proxy decision cannot be used, when it cannot.
	*
	* Reads NEVER throw for this: a host that points at a deleted jump host must
	* still be listed (with the reason on its row) instead of making the whole host
	* list fail. The dial path asks {@link resolveProxy}, which does fail closed.
	*/
	proxyProblem(entry, mode) {
		const setting = entry.proxy;
		if (mode === "proxy") {
			if (setting?.proxy === void 0) return "proxy mode is selected but no proxy endpoint is configured";
			try {
				normalizeProxy(setting.proxy);
				return;
			} catch (error) {
				return messageOf$5(error);
			}
		}
		if (mode !== "jump") return void 0;
		const viaAlias = setting?.jump?.viaAlias;
		if (viaAlias === void 0 || viaAlias === "") return "jump mode is selected but no jump host is configured";
		if (viaAlias === entry.alias) return "a host cannot jump through itself";
		const via = this.doc.hosts.find((host) => host.alias === viaAlias);
		if (via === void 0) return `jump host "${viaAlias}" is not configured`;
		if (proxyModeOf(via.proxy?.mode) === "jump") return `jump host "${viaAlias}" itself uses a jump host (one hop only)`;
	}
	/** Secret-free view of one stored proxy endpoint. */
	targetView(setting) {
		return {
			kind: setting.kind,
			host: setting.host,
			port: setting.port,
			...setting.username === void 0 || setting.username === "" ? {} : { username: setting.username },
			hasPassword: typeof setting.password === "string" && setting.password !== ""
		};
	}
	/** Secret-free view of one host's proxy decision (always present). */
	proxyView(entry) {
		const mode = proxyModeOf(entry.proxy?.mode);
		const view = { mode };
		if (entry.proxy?.proxy !== void 0) try {
			view.target = this.targetView(normalizeProxy(entry.proxy.proxy));
		} catch {}
		if (entry.proxy?.jump?.viaAlias !== void 0) view.jumpVia = entry.proxy.jump.viaAlias;
		const problem = this.proxyProblem(entry, mode);
		if (problem !== void 0) view.problem = problem;
		return view;
	}
	/** Secret-free projection for browser/agent surfaces. */
	summarize(entry) {
		let keyReady = false;
		if (entry.auth.kind === "key" && entry.auth.keyPath !== void 0) try {
			keyReady = existsSync(entry.auth.keyPath);
		} catch {
			keyReady = false;
		}
		return {
			alias: entry.alias,
			host: entry.host,
			port: entry.port,
			user: entry.user,
			auth: entry.auth.kind,
			keyReady,
			managedKey: entry.auth.kind === "key" && entry.auth.keyPath !== void 0 && entry.auth.keyPath.startsWith(keysDir() + (process.platform === "win32" ? "\\" : "/")),
			...entry.description !== void 0 ? { description: entry.description } : {},
			tags: [...entry.tags],
			proxy: this.proxyView(entry),
			...entry.deploy !== void 0 ? { deploy: entry.deploy } : {},
			createdAt: entry.createdAt,
			updatedAt: entry.updatedAt
		};
	}
	/** Secret-free view of the profile-wide proxy default (read-only). */
	getDefaultProxy() {
		this.reload();
		return this.defaultProxyView();
	}
	/** View of the in-memory document (no reload: callers already reloaded). */
	defaultProxyView() {
		const stored = this.doc.defaultProxy;
		const view = { defaultMode: stored?.mode === "proxy" ? "proxy" : "direct" };
		if (stored?.proxy !== void 0) try {
			view.target = this.targetView(normalizeProxy(stored.proxy));
		} catch {
			view.defaultMode = "direct";
		}
		else if (view.defaultMode === "proxy") view.defaultMode = "direct";
		return view;
	}
	/**
	* Patch the profile-wide proxy default.
	*
	* `target` semantics follow the host form: omitted keeps the stored endpoint,
	* `null` clears it, an object replaces it — and an EMPTY PASSWORD keeps the
	* stored one, because the browser never receives secrets back.
	*/
	patchDefaultProxy(patch) {
		if (typeof patch !== "object" || patch === null) throw new Error("proxy settings patch must be an object");
		return this.mutate(() => {
			const current = this.doc.defaultProxy ?? { mode: "direct" };
			let proxy = current.proxy;
			if (patch.target === null) proxy = void 0;
			else if (patch.target !== void 0) proxy = this.mergeProxyTarget(patch.target, current.proxy);
			const mode = patch.defaultMode ?? current.mode;
			if (mode !== "direct" && mode !== "proxy") throw new Error("defaultMode must be 'direct' or 'proxy'");
			if (mode === "proxy" && proxy === void 0) throw new Error("defaultMode \"proxy\" requires a proxy target");
			this.doc.defaultProxy = {
				mode,
				...proxy === void 0 ? {} : { proxy }
			};
			return this.defaultProxyView();
		});
	}
	/**
	* Normalize a patched endpoint, keeping the stored password on an empty one.
	*
	* "Empty means keep" is only sound for the SAME endpoint: the browser never
	* receives the secret back, so every PATCH of a proxied host arrives without
	* one — but when kind/host/port/username changed, the stored password is a
	* credential for a DIFFERENT server, and carrying it over would send the old
	* secret to a new address (a 407 at best, a leaked credential at worst). A
	* changed endpoint therefore drops it and the user re-enters it.
	*/
	mergeProxyTarget(target, current) {
		const next = normalizeProxy(target);
		if ((typeof target.password === "string" ? target.password : "") === "") if (current !== void 0 && current.kind === next.kind && current.host === next.host && current.port === next.port && (current.username ?? "") === (next.username ?? "") && current.password !== void 0) next.password = current.password;
		else delete next.password;
		return next;
	}
	/**
	* Resolve one host's EFFECTIVE route, in the precedence the UI describes:
	* the host's own decision, else the profile default, else direct.
	*
	* Unlike {@link summarize}, this FAILS CLOSED for an unusable jump: dialing
	* through a deleted host (or a second jump) cannot work, and the caller must say
	* why instead of silently connecting some other way.
	*/
	resolveProxy(alias) {
		const entry = this.require(alias);
		const mode = proxyModeOf(entry.proxy?.mode);
		if (mode === "direct") return { kind: "direct" };
		if (mode === "proxy") {
			const stored = entry.proxy?.proxy;
			if (stored === void 0) throw new Error(`host ${alias}: proxy mode is selected but no proxy endpoint is configured`);
			return {
				kind: "proxy",
				proxy: this.requireStoredProxy(stored, alias),
				source: "host"
			};
		}
		if (mode === "jump") {
			const viaAlias = entry.proxy?.jump?.viaAlias;
			if (viaAlias === void 0 || viaAlias === "") throw new Error(`host ${alias}: jump mode is selected but no jump host is configured`);
			if (viaAlias === alias) throw new Error(`host ${alias}: a host cannot jump through itself`);
			const via = this.get(viaAlias);
			if (via === void 0) throw new Error(`host ${alias}: jump host "${viaAlias}" is not configured`);
			if (proxyModeOf(via.proxy?.mode) === "jump") throw new Error(`host ${alias}: jump host "${viaAlias}" itself uses a jump host (one hop only)`);
			return {
				kind: "jump",
				viaAlias
			};
		}
		const storedDefault = this.doc.defaultProxy;
		if (storedDefault?.mode === "proxy" && storedDefault.proxy !== void 0) return {
			kind: "proxy",
			proxy: this.requireStoredProxy(storedDefault.proxy, alias),
			source: "default"
		};
		return { kind: "direct" };
	}
	requireStoredProxy(stored, alias) {
		try {
			return normalizeProxy(stored);
		} catch (error) {
			throw new Error(`host ${alias}: invalid proxy configuration (${messageOf$5(error)})`);
		}
	}
	setDeploy(alias, state) {
		this.mutate(() => {
			const entry = this.doc.hosts.find((h) => h.alias === alias);
			if (entry === void 0) throw new Error(`unknown host alias: ${alias}`);
			entry.deploy = state;
			entry.updatedAt = Date.now();
		});
	}
	/**
	* Every pinned host-key fingerprint (alias -> sha256 base64); `{}` when none.
	*
	* An entry that could not be trusted as a fingerprint is reported with
	* {@link CORRUPT_HOST_FINGERPRINT} instead of being dropped, so callers can
	* tell "no pin" from "a pin exists but is unusable" (see `RemotePool.hostVerifierFor`).
	*/
	hostFingerprints() {
		this.reload();
		return { ...this.doc.hostFingerprints };
	}
	/** The pinned fingerprint for one alias, or undefined when none is recorded. */
	hostFingerprint(alias) {
		this.reload();
		return this.doc.hostFingerprints?.[alias];
	}
	/**
	* Record the fingerprint a first dial presented (TOFU), durably.
	*
	* Same-value writes are a no-op (the mutation layer compares before/after
	* and skips the rewrite), so a verifier that re-presents the recorded key
	* never touches disk.
	*/
	setHostFingerprint(alias, fingerprint) {
		if (!isValidHostFingerprint(fingerprint)) throw new Error("invalid host fingerprint");
		this.mutate(() => {
			if (this.doc.hostFingerprints === void 0) this.doc.hostFingerprints = {};
			this.doc.hostFingerprints[alias] = fingerprint;
		});
	}
	/** Forget one alias's pinned fingerprint; a missing record is a no-op. */
	clearHostFingerprint(alias) {
		this.mutate(() => {
			if (this.doc.hostFingerprints !== void 0) delete this.doc.hostFingerprints[alias];
		});
	}
	listWorkspaces() {
		this.reload();
		return [...this.doc.workspaces];
	}
	createWorkspace(payload) {
		if (typeof payload.name !== "string" || payload.name.trim() === "") throw new Error("name must be a non-empty string");
		const paths = validateRootPaths(payload.roots ?? [payload.remotePath]);
		if (payload.roots !== void 0 && payload.remotePath !== void 0 && typeof payload.remotePath === "string" && payload.remotePath.startsWith("/")) {
			if (normalizeRootPath(payload.remotePath) !== paths[0]) throw new Error("remotePath must equal the primary (first) root");
		}
		return this.mutate(() => {
			if (!this.doc.hosts.some((host) => host.alias === payload.alias)) throw new Error(`unknown host alias: ${payload.alias}`);
			const roots = paths.map((path, index) => ({
				id: index === 0 ? "main" : `r${index + 1}`,
				path
			}));
			const binding = {
				id: randomUUID().slice(0, 8),
				name: payload.name.trim(),
				alias: payload.alias,
				remotePath: roots[0].path,
				roots,
				createdAt: Date.now()
			};
			this.doc.workspaces.push(binding);
			return binding;
		});
	}
	/**
	* Replace a binding's root list. The primary root (first) is immutable —
	* changing it would re-home the native workspace record and every session
	* in it — but additional roots may be appended or removed. Existing paths
	* keep their root ids; removed roots get a tombstone per alias dir so
	* sessions parked in a removed root fail closed instead of going local.
	*/
	setWorkspaceRoots(id, paths) {
		const normalized = validateRootPaths(paths);
		return this.mutate(() => {
			const binding = this.doc.workspaces.find((w) => w.id === id);
			if (binding === void 0) throw new Error(`unknown workspace: ${id}`);
			const current = sanitizeBindingRoots(binding);
			const primaryPath = current.roots[0]?.path;
			if (primaryPath === void 0) throw new Error(`workspace ${id} has no usable primary root (corrupt remotePath); fix the store record first`);
			if (normalized[0] !== primaryPath) throw new Error("the primary root cannot change; create a new workspace to re-home it");
			const kept = new Set(normalized);
			for (const root of current.roots) {
				if (root.id === "main" || kept.has(root.path)) continue;
				this.recordTombstone(join(aliasRoot(), `${id}~${root.id}`));
			}
			const tombstoneIds = /* @__PURE__ */ new Set();
			for (const tombstone of this.doc.tombstones) {
				const base = tombstone.split(/[\\/]/).pop() ?? "";
				if (base.startsWith(`${id}~`)) tombstoneIds.add(base.slice(id.length + 1));
			}
			const usedIds = /* @__PURE__ */ new Set();
			const roots = normalized.map((path) => {
				const existing = current.roots.find((root) => root.path === path);
				if (existing !== void 0) {
					usedIds.add(existing.id);
					return {
						id: existing.id,
						path
					};
				}
				let n = 2;
				while (usedIds.has(`r${n}`) || tombstoneIds.has(`r${n}`) || current.roots.some((root) => root.id === `r${n}`)) n += 1;
				usedIds.add(`r${n}`);
				return {
					id: `r${n}`,
					path
				};
			});
			binding.roots = roots;
			binding.remotePath = roots[0].path;
			return binding;
		});
	}
	/** Alias-dir basename -> the remote root it was materialized for (adoption sidecar). */
	listLooseRoots() {
		this.reload();
		return { ...this.doc.looseRoots };
	}
	recordLooseRoot(dirName, alias, remotePath) {
		this.mutate(() => {
			this.doc.looseRoots = {
				...this.doc.looseRoots,
				[dirName]: {
					alias,
					remotePath: normalizeRootPath(remotePath)
				}
			};
		});
	}
	dropLooseRoot(dirName) {
		this.mutate(() => {
			if (this.doc.looseRoots?.[dirName] === void 0) return;
			const next = { ...this.doc.looseRoots };
			delete next[dirName];
			this.doc.looseRoots = next;
		});
	}
	removeWorkspace(id) {
		return this.mutate(() => {
			const victim = this.doc.workspaces.find((w) => w.id === id);
			if (victim === void 0) return false;
			const current = sanitizeBindingRoots(victim);
			this.recordTombstone(join(aliasRoot(), id));
			for (const root of current.roots) if (root.id !== "main") this.recordTombstone(join(aliasRoot(), `${id}~${root.id}`));
			this.doc.workspaces = this.doc.workspaces.filter((w) => w.id !== id);
			return true;
		});
	}
	/**
	* Record one tombstone without writing (idempotent).
	*
	* The caller owns `save()` so a change covering several bindings lands in ONE
	* atomic write: a crash between two writes must never leave a binding removed
	* while its tombstone is still missing.
	*/
	recordTombstone(aliasPath) {
		if (!this.doc.tombstones.includes(aliasPath)) this.doc.tombstones.push(aliasPath);
	}
	/** Record a removed alias path (idempotent). */
	addTombstone(aliasPath) {
		this.mutate(() => {
			this.recordTombstone(aliasPath);
		});
	}
	listTombstones() {
		this.reload();
		return [...this.doc.tombstones];
	}
};
//#endregion
//#region src/protocol.ts
/**
* Wire contract between the host half (routes.ts) and the browser half
* (client/api.ts). Pure types + path constants only — imported by both
* halves, bundled into each, no runtime identity to share. The one exception
* is {@link CONNECTION_ERROR_RE}: a pure regex constant both halves must apply
* identically, so it lives here rather than in two drifting copies.
*/
/** API route table (all loopback-only). */
const REMOTE_API = {
	hosts: "/api/dsh-remote/hosts",
	/**
	* Explicit trust for a CHANGED host key (audit S-01).
	*
	* `GET /hosts` reports a pending `hostKeyIssue`; this POST accepts it only
	* with `{alias, accept: true, fingerprint}` where `fingerprint` is the exact
	* `now` value the verifier refused, the stored pin is still the recorded
	* `was`, and the host still targets the recorded endpoint. It PINS `now`
	* directly (no first-use window in which an old or third key could win the
	* race); no other request changes a pin.
	*/
	hostKey: "/api/dsh-remote/hostkey",
	test: "/api/dsh-remote/test",
	/** Per-alias SSH connection health for the client's status indicator. */
	status: "/api/dsh-remote/status",
	keygen: "/api/dsh-remote/keygen",
	exec: "/api/dsh-remote/exec",
	/** Streaming exec (server-sent events) for the long network verbs. */
	execStream: "/api/dsh-remote/exec-stream",
	files: "/api/dsh-remote/files",
	/** Streaming binary upload: raw request body, host and path in the query. */
	upload: "/api/dsh-remote/upload",
	/** Streaming binary download: raw response body, host and path in the query. */
	download: "/api/dsh-remote/download",
	/** Streaming directory download: a remote `tar -czf -` of the directory. */
	downloadDir: "/api/dsh-remote/download-dir",
	/**
	* Streaming multi-selection download: ONE POSTed remote tar.
	*
	* The selection rides in the JSON body (`{alias, paths}`), never in the
	* query: 100 entries with ~140-char paths built a ~17 KB request line that
	* Node's default `maxHeaderSize` refused with 431 before the route ran
	* (audit S-13). The URL therefore stays bare whatever the paths are.
	*/
	downloadMany: "/api/dsh-remote/download-many",
	/**
	* Short-lived link for a multi-selection archive when the browser has no
	* save-file picker (N2).
	*
	* POST `{alias, paths}` validates the selection in a bounded JSON body and
	* answers `{ticket, url, expiresInMs}`; GET `?ticket=...` on this same path
	* streams the archive. That keeps the request line short (S-13) while still
	* giving the anchor-click fallback a GET URL it can hand to the browser for
	* bodies too large to buffer in the tab (audit follow-up N2).
	*/
	downloadManyTicket: "/api/dsh-remote/download-many-ticket",
	/** Cross-host transfer: copy a selection from one host to another's directory. */
	transfer: "/api/dsh-remote/transfer",
	/** Compress a selection into a `.tar.gz`, or extract one, on the remote host. */
	archive: "/api/dsh-remote/archive",
	workspaces: "/api/dsh-remote/workspaces",
	deploy: "/api/dsh-remote/deploy",
	importSshConfig: "/api/dsh-remote/import-ssh-config",
	importDshSsh: "/api/dsh-remote/import-dsh-ssh",
	terminal: "/api/dsh-remote/terminal",
	terminalClose: "/api/dsh-remote/terminal-close",
	routing: "/api/dsh-remote/routing",
	/** Client view preferences (auto-open the remote page + its width share). */
	viewSettings: "/api/dsh-remote/view-settings",
	/** Profile-wide proxy default (per-host overrides live on the host rows). */
	proxySettings: "/api/dsh-remote/proxy-settings",
	/** Live SSH pool shape per host: connections, channels, slot occupancy. */
	connections: "/api/dsh-remote/connections",
	/** Current working directory of one live session (click resolution helper). */
	sessionCwd: "/api/dsh-remote/session-cwd",
	/** What one live session changed on its remote host (the review panel). */
	changes: "/api/dsh-remote/changes",
	/** Local TCP forwards (`ssh -L` semantics) for the port panel. */
	forwards: "/api/dsh-remote/forwards",
	/** Remote listening TCP sockets for the port panel (one bounded probe). */
	listenPorts: "/api/dsh-remote/listen-ports",
	/** Live system metrics for the monitor panel (one bounded probe per host). */
	metrics: "/api/dsh-remote/metrics",
	/** One bounded process table for the monitor page, plus TERM/KILL actions. */
	processes: "/api/dsh-remote/processes",
	/**
	* The workbench family/session RPC (one POST, method in the body).
	*
	* Everything under it is SESSION-domain, not host-domain: the agent family of
	* the viewed session and the background jobs it owns. None of it reads the
	* remote host, so it works for a remote session exactly like for a local one —
	* the page binds no workspace and never opens SSH.
	*/
	workbench: "/api/dsh-remote/workbench"
};
/** Suggested/attachment file name for one multi-selection archive. */
function selectionDownloadName(count) {
	return `selection-${count}.tar.gz`;
}
/**
* `code` the archive route's 409 carries when `extract` targets an EXISTING
* REAL directory and the request did not confirm it (`confirm: true`).
*
* The client shows its confirmation box and retries with the flag; the route
* inspects the destination again on that second request. A symlink or any
* other existing type is refused with the same status but no such code.
*/
const EXTRACT_CONFIRM_REQUIRED = "confirm-required";
/** The answers a fresh profile gets before anything is saved. */
const REMOTE_VIEW_SETTINGS_DEFAULTS = {
	autoOpenRemoteWorkspace: false,
	remoteWorkspaceWidthRatio: .45
};
/** Narrowest useful share of the frame width (a smaller panel hides its tools). */
const REMOTE_VIEW_WIDTH_MIN = .2;
/** Widest share the column itself allows (DSH caps the column at 70 %). */
const REMOTE_VIEW_WIDTH_MAX = .7;
/**
* Clamp one width share into the allowed band.
*
* Pure and shared by both halves: the Host validates what it stores, and the
* browser clamps what it applies (an older Host may omit or round the field).
*/
function clampViewWidthRatio(value) {
	return Math.min(REMOTE_VIEW_WIDTH_MAX, Math.max(REMOTE_VIEW_WIDTH_MIN, value));
}
/**
* Transport-level failure texts, shared by BOTH halves (audit S-12).
*
* One pattern on purpose: the Host (`pool.ts`) decides whether an operation
* failure paints the alias red, and the browser (`client/connection.ts`)
* applies the same rule locally to turn a failure into an immediate indicator
* update. Two near-identical copies drifted independently; a message the two
* halves classify differently either hides a dead link on one side or paints
* a business error red on the other. Deliberately about the TRANSPORT, not
* about the remote's answer: a missing file, a rejected password prompt or a
* non-zero git exit are business outcomes. `timed out` is in here because a
* handshake/channel deadline means the link (or the server behind it) is not
* answering — note the CLIENT side still honours its `deadline` flag first
* (see `isConnectionFailure` there), so an operation budget that merely ran
* out is not classified as transport by the text alone.
*/
const CONNECTION_ERROR_RE = /not connected|no response from server|connection lost|connection closed|connection refused|socket hang up|channel open fail(?:ed|ure)|stalled|host .* was disconnected|timed out|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EHOSTDOWN|EPIPE/i;
//#endregion
//#region src/view-settings.ts
/**
* Durable store for the two client view preferences: `$DSH_HOME/dsh-remote-view.json`.
*
* Why a file of its own (and not the routing store, nor a browser-local key):
*  - the settings describe how the PLUGIN behaves in the right panel, and they
*    must apply to every Web/Desktop window of this profile — the browser's
*    localStorage is per origin/per machine and would drift;
*  - they are GUI behaviour, not routing facts: keeping them out of
*    `dsh-remote.json` means a hand-edited preference can never break the store
*    the routers read on every remote operation.
*
* Shape of the file (`version: 1`), written atomically (tmp + rename, 0600):
*
*   { "version": 1, "autoOpenRemoteWorkspace": false, "remoteWorkspaceWidthRatio": 0.45 }
*
* Field-by-field validation with defaults on READ (so a missing, older or
* half-edited field costs only that field), and a flat PATCH on write (unknown
* keys are ignored — the browser is the only writer, and a stale tab must not be
* able to corrupt the file with an extra key).
*/
/** Defaults as a fresh copy (callers may own the object). */
function defaults() {
	return { ...REMOTE_VIEW_SETTINGS_DEFAULTS };
}
/** Same file identity (both absent counts as same). */
function sameStamp(left, right) {
	if (left === null || right === null) return left === right;
	return left.mtimeMs === right.mtimeMs && left.size === right.size;
}
/**
* Replays one read-modify-write before giving up.
*
* Desktop and `dsh web` share `$DSH_HOME/dsh-remote-view.json` by design, and
* every patch rewrites the WHOLE document: a plain read-merge-write let the last
* window win and silently dropped the other one's preference. A stamp re-check
* right before the write turns that into a replay on fresh content; a third
* failed attempt fails loud instead of losing a setting.
*/
const PATCH_ATTEMPTS = 3;
/** A finite width share, clamped into the allowed band; anything else is a miss. */
function readWidthRatio(value) {
	if (typeof value !== "number" || !Number.isFinite(value)) return void 0;
	return clampViewWidthRatio(value);
}
var RemoteViewSettingsStore = class {
	file;
	constructor(file = viewSettingsPath()) {
		this.file = file;
	}
	/**
	* The current preferences (a missing file answers the defaults).
	*
	* Read from disk on every call: the file is tiny, GET hands it to a page load,
	* and two processes sharing `$DSH_HOME` (desktop + `dsh web`) must see each
	* other's edit without a restart.
	*/
	get() {
		if (!existsSync(this.file)) return defaults();
		let parsed;
		try {
			parsed = JSON.parse(readFileSync(this.file, "utf8"));
		} catch (error) {
			throw new Error(`cannot parse ${this.file}: ${error instanceof Error ? error.message : String(error)}`);
		}
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error(`${this.file}: root must be an object`);
		const doc = parsed;
		if (doc.version !== void 0 && doc.version !== 1) throw new Error(`${this.file}: unsupported version ${String(doc.version)}`);
		return {
			autoOpenRemoteWorkspace: typeof doc.autoOpenRemoteWorkspace === "boolean" ? doc.autoOpenRemoteWorkspace : REMOTE_VIEW_SETTINGS_DEFAULTS.autoOpenRemoteWorkspace,
			remoteWorkspaceWidthRatio: readWidthRatio(doc.remoteWorkspaceWidthRatio) ?? REMOTE_VIEW_SETTINGS_DEFAULTS.remoteWorkspaceWidthRatio
		};
	}
	/**
	* Merge one flat patch into the stored preferences and persist the result.
	*
	* Unknown keys are ignored and an unusable value of a known field keeps the
	* stored one: the browser's controls only ever send valid values, so a bad
	* field means a stale client, not something the user should be told about.
	*
	* @param patch - a partial document straight from the POST body.
	* @returns the settings as stored.
	*/
	patch(patch) {
		for (let attempt = 0; attempt < PATCH_ATTEMPTS; attempt += 1) {
			const before = this.stampOf();
			const current = this.get();
			const next = {
				autoOpenRemoteWorkspace: typeof patch.autoOpenRemoteWorkspace === "boolean" ? patch.autoOpenRemoteWorkspace : current.autoOpenRemoteWorkspace,
				remoteWorkspaceWidthRatio: readWidthRatio(patch.remoteWorkspaceWidthRatio) ?? current.remoteWorkspaceWidthRatio
			};
			if (!sameStamp(before, this.stampOf())) continue;
			this.save(next);
			return next;
		}
		throw new Error(`${this.file}: another process keeps editing the view settings; retry the operation`);
	}
	/**
	* File identity right now; `null` when the file is absent (or cannot be
	* statted — `get()` fails loud on that case anyway).
	*/
	stampOf() {
		try {
			const stat = statSync(this.file, { throwIfNoEntry: false });
			return stat === void 0 ? null : {
				mtimeMs: stat.mtimeMs,
				size: stat.size
			};
		} catch {
			return null;
		}
	}
	/** Write one document atomically: a crash never leaves a half-written file. */
	save(settings) {
		const doc = {
			version: 1,
			...settings
		};
		const payload = `${JSON.stringify(doc, null, 2)}\n`;
		mkdirSync(dirname(this.file), { recursive: true });
		const tmp = `${this.file}.${process.pid}.tmp`;
		const fd = openSync(tmp, "w", 384);
		try {
			writeSync(fd, payload);
			try {
				fsyncSync(fd);
			} catch {}
		} finally {
			closeSync(fd);
		}
		renameSync(tmp, this.file);
	}
};
//#endregion
//#region src/pool.ts
/**
* Persistent ssh2 connection pool: one long-lived connection per host alias,
* dropped after 30 idle minutes. All remote ops (exec / shell / sftp) ride it.
*
* Trust model: host keys are accepted on first use (TOFU) and the fingerprint
* is persisted in the store (`hostFingerprints`, seeded into `hostKeys` at
* construction); a CHANGED key for a known host is refused (`hostVerifierFor`
* returns false, so ssh2 aborts the handshake), logged with both fingerprints,
* and recorded per alias as a `RemoteHostKeyIssue` so the UI can show was/now
* and the user can explicitly trust the new key (`POST /api/dsh-remote/hostkey`).
* Editing a host's DESTINATION (host/port) or deleting it clears the pin
* (`forget` + the store write), so a re-added alias starts over; a per-host
* proxy/jump change keeps the pin because the destination did not change
* (audit S-04).
*/
var import_lib = require_lib();
/** Idle time after which a pooled connection is closed. */
const IDLE_MS = 1800 * 1e3;
/**
* How long a port forward waits for its DEDICATED connection before falling back.
*
* The dedicated connection is an optimization, so it must never become the reason
* a local socket waits: a server that silently DROPS the extra connection (a very
* common `MaxStartups` symptom) would otherwise cost the whole connect watchdog
* (45s) per forward channel, with the user staring at a hanging page. Three
* seconds is plenty for a second handshake to a host that is already reachable
* (the shared connection is up by definition); past that, use the shared one and
* let the abandoned dial finish in the background.
*
* Override with DSH_REMOTE_VS_FORWARD_BUDGET_MS (milliseconds, >= 10) so the gate
* does not spend three seconds per case.
*/
const FORWARD_DEDICATED_BUDGET_MS = (() => {
	const raw = Number(process.env.DSH_REMOTE_VS_FORWARD_BUDGET_MS);
	return Number.isFinite(raw) && raw >= 10 ? raw : 3e3;
})();
/**
* How long a refused/timed-out dedicated forward connection is skipped per alias.
*
* A browser opens several forward channels per page; retrying the same refused
* handshake for every one of them is exactly the waiting we just removed. One
* minute covers the burst; `drop(alias)` (host edited/deleted) and a successful
* dedicated connection clear it immediately.
*/
const FORWARD_DEDICATED_BLOCK_MS = 6e4;
/**
* How long a file operation waits for its DEDICATED SFTP connection before
* falling back to the shared one.
*
* Same argument as {@link FORWARD_DEDICATED_BUDGET_MS}, and it binds harder
* here: browsing fires one request per folder open (plus a stat per entry), so a
* server that silently DROPS the extra connection would otherwise stall the
* explorer for the whole connect watchdog on EVERY click. The dedicated
* connection is an optimization; it must never be what the user waits on.
*
* Override with DSH_REMOTE_VS_SFTP_BUDGET_MS (milliseconds, >= 10).
*/
const SFTP_DEDICATED_BUDGET_MS = (() => {
	const raw = Number(process.env.DSH_REMOTE_VS_SFTP_BUDGET_MS);
	return Number.isFinite(raw) && raw >= 10 ? raw : 3e3;
})();
/**
* How long a refused dedicated SFTP connection is skipped per alias.
*
* Without it the fallback would be re-dialed by every browse request — the exact
* waiting the dedicated budget above just removed. One minute covers a burst of
* browsing; `drop(alias)` (host edited/deleted) and a successful dedicated
* connection clear it immediately.
*/
const SFTP_DEDICATED_BLOCK_MS = 6e4;
/**
* How long one MONITOR sample waits for its DEDICATED connection before falling
* back to the shared one.
*
* Same argument as {@link SFTP_DEDICATED_BUDGET_MS}, from the other side of the
* request: the monitor polls on a timer while the panel is visible, so a server
* that silently DROPS the extra connection must not make every sample wait out the
* 45 s connect watchdog — the answer would arrive several poll intervals late and
* the panel would read "unknown" for a host that is perfectly reachable. Past this
* budget the probe rides the shared connection, which is exactly the behaviour
* before the lane existed.
*
* Override with DSH_REMOTE_VS_MONITOR_BUDGET_MS (milliseconds, >= 10).
*/
const MONITOR_DEDICATED_BUDGET_MS = (() => {
	const raw = Number(process.env.DSH_REMOTE_VS_MONITOR_BUDGET_MS);
	return Number.isFinite(raw) && raw >= 10 ? raw : 3e3;
})();
/**
* How long a refused dedicated monitor connection is skipped per alias.
*
* Without it every poll (5 s by default) would re-dial the refused handshake. One
* minute covers the burst; `drop(alias)` (host edited/deleted) and a successful
* dedicated connection clear it immediately.
*/
const MONITOR_DEDICATED_BLOCK_MS = 6e4;
/**
* Channels the DEDICATED monitor connection may run at once.
*
* Two, for one concrete pair: the steady probe, plus the replacement started while
* a probe whose promise was forgotten (`HostMonitor.forget` on a host edit) is
* still in flight. The sampler's single-flight means a THIRD never happens in
* practice; the budget is non-blocking for exactly that reason (a forgotten probe
* must not make the next poll wait `CHANNEL_WAIT_MS`). This budget is NOT part of
* the shared connection's 9+1 ceiling — it lives on a connection of its own, whose
* `MaxSessions` (10) it does not share.
*
* A sample that FELL BACK to the shared connection does not spend this budget at
* all: it spends the shared exec table, like any other exec, so the 9+1 ledger
* stays true (`execMonitor` picks the table from the lane that actually runs).
*/
const MONITOR_CHANNEL_LIMIT = 2;
/**
* Channels the DEDICATED subprocess connection may run at once.
*
* Eight, chosen against the server's ten-channel ceiling rather than by taste:
* every one of these channels is LONG-LIVED (an agent bash process from
* `p2/ssh-proc.ts`, or a streaming archive download from `routes.ts`), so eight
* concurrent background commands fit on the dedicated connection while the last
* two `MaxSessions` slots stay free for the TRANSIENT control channels a cancel
* needs (the TERM/KILL commands themselves, which ride this same link and must
* never be refused). They used to spend one of the shared connection's four exec
* slots for their whole lifetime, so four concurrent background shells filled the
* budget and every short command (agent tools, the process panel, listening-port
* enumeration) queued 30 s and answered "host is busy" — even though the shells
* themselves were healthy.
*
* A channel that FELL BACK to the shared connection spends the shared exec
* table, exactly like the pre-lane behaviour (`execChannel` picks the table from
* the connection it actually rides), so the 9+1 ledger stays true.
*/
const PROC_CHANNEL_LIMIT = 8;
/**
* How many agent channels may OVERFLOW onto the shared connection at once.
*
* The dedicated budget is 8; a full one lets a new channel borrow a shared exec
* slot instead of queueing (see `execChannel`). The borrow is deliberately
* CAPPED at two: the shared table holds four exec slots, and the other two must
* stay free for the short commands the whole lane split exists to protect (agent
* tools, the process panel, port enumeration). Eight dedicated + two borrowed is
* the worst case; the third overflow channel waits on the dedicated table rather
* than turning the original "background jobs starve short commands" defect into a
* 12-channel version of itself.
*/
const PROC_OVERFLOW_LIMIT = 2;
/**
* How long one subprocess channel waits for its DEDICATED connection before
* falling back to the shared one.
*
* Same argument as {@link MONITOR_DEDICATED_BUDGET_MS}: a server that silently
* drops the extra connection must not make every agent bash spawn pay the 45 s
* connect watchdog. Past this budget the channel rides the shared connection,
* which is the pre-lane behaviour.
*
* Override with DSH_REMOTE_VS_PROC_BUDGET_MS (milliseconds, >= 10).
*/
const PROC_DEDICATED_BUDGET_MS = (() => {
	const raw = Number(process.env.DSH_REMOTE_VS_PROC_BUDGET_MS);
	return Number.isFinite(raw) && raw >= 10 ? raw : 3e3;
})();
/** How long a refused dedicated subprocess connection is skipped per alias. */
const PROC_DEDICATED_BLOCK_MS = 6e4;
/**
* Connection establishment timeout, including authentication.
*
* This was 15s, which is not a handshake budget so much as a CPU budget: on a
* two-core host running a build, sshd could not complete a PASSWORD exchange
* inside it, and every call failed with "Timed out while waiting for handshake"
* while the banner was arriving in 15ms. Key auth fixed the common case (~1s),
* but a loaded host is still slow enough to be worth headroom.
*
* Override with DSH_REMOTE_VS_CONNECT_TIMEOUT_MS (milliseconds, >= 1000;
* clamped to the shared timeout ceiling so an absurd value cannot overflow
* ssh2's timers).
*/
const READY_TIMEOUT_MS = (() => {
	return envTimeoutMs(process.env.DSH_REMOTE_VS_CONNECT_TIMEOUT_MS, 45e3);
})();
/**
* Extra wall clock on top of `READY_TIMEOUT_MS` for the dial's own watchdog.
*
* `readyTimeout` only covers "the socket stays open and the handshake stalls":
* ssh2 clears it as soon as the socket closes, and it only re-reports a close as
* an `error` when the SSH banner never arrived (client.js `onDone`). The shape
* left over is "no event at all", which used to leave the dial promise pending
* forever and the caller holding a channel slot. Override with
* DSH_REMOTE_VS_DIAL_GUARD_MS (milliseconds, >= 0); the dial gate keeps its case
* fast that way.
*/
const DIAL_GUARD_MARGIN_MS = (() => {
	const raw = Number(process.env.DSH_REMOTE_VS_DIAL_GUARD_MS);
	return Number.isFinite(raw) && raw >= 0 ? raw : 5e3;
})();
/**
* Default per-stream output cap (stdout/stderr each); overflow truncates with
* a marker. A caller that legitimately needs more raises it for that ONE call
* through {@link ExecOptions.maxOutputBytes} (the session-change ledger's
* base64 reads do — see `readPaths` in `changes/recorder.ts`).
*/
const OUTPUT_CAP = 2 * 1024 * 1024;
/**
* Wall-clock cap for one SFTP callback body (and for opening the session). SSH
* gives no request timeout of its own, so a server that never answers would hold
* the session (and the pooled connection's hold count) open forever — the leak
* that eventually exhausts the server's channel budget. The timeout rejects so
* the caller's `finally` still ends the session and releases the connection.
*
* Override with DSH_REMOTE_VS_SFTP_TIMEOUT_MS (milliseconds, >= 100) so the
* session-lifecycle gate can exercise the deadline without waiting a minute.
*/
const SFTP_OP_TIMEOUT_MS = (() => {
	const raw = Number(process.env.DSH_REMOTE_VS_SFTP_TIMEOUT_MS);
	return Number.isFinite(raw) && raw >= 100 ? raw : 6e4;
})();
/**
* No-progress budget for a bulk upload. Deliberately an *idle* timeout rather
* than a wall clock: the point is to catch a stream that stopped moving, not
* to give up on a large file that is transferring fine on a slow link.
* `fastPut` resets it on every chunk via its `step` callback.
*/
const UPLOAD_IDLE_MS = 6e4;
/**
* Marker appended when a stream goes past its cap. The limit is part of the
* text, so the default (2 MiB) stays byte-identical to the historical marker
* while a raised cap names itself; readers match the sentence, not a size.
*/
function truncatedMarker(limit) {
	return `\n[... truncated: output exceeded ${formatOutputLimit(limit)} ...]\n`;
}
function formatOutputLimit(limit) {
	if (limit >= 1024 * 1024 && limit % (1024 * 1024) === 0) return `${limit / (1024 * 1024)} MiB`;
	if (limit >= 1024 && limit % 1024 === 0) return `${limit / 1024} KiB`;
	return `${limit} bytes`;
}
/** Leading line the session wrapper prints so the timeout can kill its group. */
const PGID_MARKER = "RV_PID=";
/** One-shot `setsid --wait` capability probe (see RemotePool.supportsSetsid). */
const SETSID_PROBE = "setsid --wait sh -c 'exit 7' 2>/dev/null; test $? -eq 7 && echo RV_SETSID=1";
const SETSID_PROBE_MARK = "RV_SETSID=1";
/** Deadline for the probe and for a group kill; both are one tiny command. */
const CONTROL_TIMEOUT_MS = 15e3;
const PROC_CONTROL_LIMIT = 2;
/**
* How long a control command waits for the control lane before giving up.
*
* Only group kills / `execControl` queue: they must not be refused (a refused
* kill leaks a remote process group), but waiting forever behind a wedged
* control channel is no better. Kill commands normally finish in milliseconds;
* the budget exists so a pathological connection still fails observably instead
* of hanging the timeout path.
*
* Override with DSH_REMOTE_VS_CONTROL_WAIT_MS (milliseconds, >= 10).
*/
const CONTROL_WAIT_MS = (() => {
	const raw = Number(process.env.DSH_REMOTE_VS_CONTROL_WAIT_MS);
	return Number.isFinite(raw) && raw >= 10 ? raw : CONTROL_TIMEOUT_MS;
})();
/**
* How long a killed group gets to report its exit before TERM escalates to
* KILL. Without the escalation a command that ignores TERM would survive the
* timeout, which is the leak this kill exists to close (p2/ssh-proc.ts uses
* the same grace before its own escalation).
*/
const GROUP_KILL_GRACE_MS = 3e3;
/**
* Concurrent EXEC channels the pool opens per alias on the SHARED connection.
*
* The server's own `MaxSessions` (10 on the hosts this was measured against) is
* the real ceiling, and a channel past it is refused HARD — ssh2 reports
* "administratively prohibited" and nobody retries, so the operation fails in a
* way that looks like a broken host. Queueing is the readable alternative, which
* is why every counted channel kind goes through a budget instead.
*
* The counting is now honest — every `conn.exec` channel takes a slot on the
* connection it really rides:
* - `runExec` (every ordinary command) on this budget;
* - `execChannel` (the subprocess runtime's long-lived channels, and streaming
*   archive downloads) on `procSlots`/its own connection — this budget only when
*   that connection is refused (fallback) or its budget is full and the channel
*   borrows one of the two overflow slots;
* - network verbs ({@link NET_CHANNEL_LIMIT}) and git commands
*   ({@link GIT_CHANNEL_LIMIT}), on their own budgets on the same connection.
* PTY terminals, port forwards, SFTP sessions and agent subprocesses ride their
* OWN connections, so they cannot exhaust this allowance at all.
*
* **The arithmetic (shared connection, measured `MaxSessions` 10)**:
* counted channels are exec 4 + network 2 + git 3 = **9**. The tenth session is
* the pool's own housekeeping (`bare` — the one-shot `setsid` capability probe
* and the group kill). Those are transient, but they must never be refused,
* because a refused probe silently degrades the timeout path and a refused kill
* leaks a remote process. So 9 + 1 is a BOUNDED DESIGN, not spare headroom: a
* tenth counted channel would put the sum at 10 only as long as nothing
* transient ever fires — an assumption the pool cannot make. The 1 is enforced
* by the control lane (`SHARED_CONTROL_LIMIT`): kills queue when it is busy and
* a probe stands down rather than opening past the ceiling. The proc connection
* has the same shape: 8 counted + at most 2 control = 10.
*
* **Why 4 and not more** — this is a deliberate split of the same nine, not a
* reduction of it. The field call: "several workspaces / repositories scanning at
* once" is the common shape, while "an agent running many exec commands at once"
* is rarer, so one slot moved from exec to the git lane (git 2 → 3) and the
* network lane stayed at two (push and pull must not serialize). The known cost:
* exec concurrency drops from five to four, so agent tool commands plus the
* process panel plus the listening-port enumeration can fill it and the fifth
* waits — bounded at 30 s with a readable message, and
* visible as `Shared 4/4 · N queued` in the monitor. If exec turns out to be the
* real bottleneck, move the slot back; the total must stay 9.
*
* The budget is PER CONNECTION, and the pool holds up to six connections per
* alias, so the other classes (PTY/forward/SFTP/monitor/subprocess) keep their
* own ceilings.
*/
const CHANNEL_LIMIT = 4;
/**
* Concurrent SFTP sessions on the DEDICATED file connection.
*
* Deliberately its own number rather than {@link CHANNEL_LIMIT}: the shared
* connection's ceiling is tight because three budgets share it with the bounded
* control lane (1 transient `bare` probe/kill), while the file connection carries
* nothing but SFTP sessions and has the whole `MaxSessions` (10) to itself. Six is what the transfer
* measurement landed on (the extra channel windows a download may open), and it is
* unchanged by the exec/network/git rebalance.
*/
const SFTP_CHANNEL_LIMIT = 6;
/**
* Concurrent NETWORK verbs (`git fetch` / `pull` / `push` / `sync`) per alias.
*
* They ride the SHARED connection (no fifth link: the traffic is not the problem,
* the HOLD TIME is) but get their own budget, because their timeout is measured
* in minutes — 20 by default. On the exec budget one stuck push pinned one of the
* exec slots for the whole budget, and a couple of them filled the table: status
* refreshes, the process panel, the monitor and every agent tool then queued 30 s
* and failed with "host is busy". With a separate table that can no longer happen.
*
* Two is enough for the real concurrency (a push and a pull side by side; `sync`
* runs its steps sequentially). A third verb waits, and says so in its own words
* (see `budgetOf`). The full per-connection arithmetic lives on
* {@link CHANNEL_LIMIT}: exec 4 + network 2 + git 3 = 9 counted, with one session
* left for the transient `bare` probe/kill via the control lane.
*/
const NET_CHANNEL_LIMIT = 2;
/**
* Concurrent GIT commands (`git status` / `diff` / `log` reads AND the local
* writes — commit, stage, discard, branch create/rename/delete, merge) per alias.
*
* Same argument as the network lane, from the other end of the timeout scale: a
* big repository's `git status` alone is allowed 300 s by default
* (`DEFAULT_GIT_TIMEOUT_MS`, up to 30 minutes), and every git command used to
* hold one of the exec slots for its whole run — while the monitor, the process
* panel, the ledger's own next scan and every agent tool queued behind it and
* answered "host is busy" after 30 s.
*
* NOTE the lane is "git commands", not "repository reads": the SCM panel sends its
* local writes (`git commit`, `git add`, `git restore`, branch verbs) here too,
* because they are git commands with a git timeout. They are fast, and they no
* longer occupy a slot out of the same few the monitor and the agent tools use.
*
* **Why three** (shared connection, measured `MaxSessions` 10):
* - counted channels: exec 4 + network 2 + git 3 = 9, plus the one session kept
*   free for the transient `bare` probe/kill — see {@link CHANNEL_LIMIT};
* - three covers the load the field actually shows: several open workspaces or
*   repositories scanning at once (each runs a tracked status AND, outside the
*   client queue, an untracked walk), which is more common than an agent running
*   many commands at the same instant — hence the extra slot came out of exec;
* - four would make 10 counted with the probe reserve gone; the surplus channel
*   past `MaxSessions` is refused HARD by sshd ("administratively prohibited", no
*   retry) — the exact failure these budgets exist to replace with a bounded
*   queue. Raising this further means taking the slot from exec again.
*/
const GIT_CHANNEL_LIMIT = 3;
/**
* How long an operation waits for a channel slot before failing. Bounded on
* purpose: queueing forever behind a peer that never finishes is worse than a
* readable error that tells the user to retry.
*
* Override with DSH_REMOTE_VS_CHANNEL_WAIT_MS (milliseconds, >= 10) so a gate can
* assert the "busy" message without waiting the production 30 s.
*/
const CHANNEL_WAIT_MS = (() => {
	const raw = Number(process.env.DSH_REMOTE_VS_CHANNEL_WAIT_MS);
	return Number.isFinite(raw) && raw >= 10 ? raw : 3e4;
})();
/**
* Idle time after which the shared BROWSE SFTP session is closed.
*
* Browsing is bursty (open a folder, look around, edit for a while, browse
* again), so a channel that survives only the burst costs one channel-open
* round trip per burst and saves one per request inside it. Two minutes covers
* the burst without keeping a channel slot parked for a five-minute pause. The
* slot it holds is the one a per-request session took, so peak channel usage
* against the server's MaxSessions does not change; the parked-slot trade-off
* is spelled out in withBrowseSftp's docstring.
*/
const BROWSE_IDLE_MS = 120 * 1e3;
/**
* Whether `error` is a transport-level failure worth showing as a link problem.
*
* The texts live in ONE place (`CONNECTION_ERROR_RE` in protocol.ts, audit
* S-12): the browser applies the same classification locally, and the two
* halves disagreeing about one message is how a healthy host gets painted
* red — or a dead link gets missed.
*/
function isConnectionFailure(error) {
	const message = error instanceof Error ? error.message : String(error ?? "");
	return message !== "" && CONNECTION_ERROR_RE.test(message);
}
/**
* The control lane did not free up within {@link CONTROL_WAIT_MS}.
*
* Tagged (rather than matched by message text) because `execControl` must be
* able to try the OTHER connection's reserved control lane when this one is
* wedged: a cancel that only warns can leave the remote process group running.
* A host edit while queued throws a plain `Error` instead — that kill belongs to
* the OLD host and must not be re-sent down the next endpoint's link.
*/
var ControlLaneBusyError = class extends Error {};
var RemotePool = class {
	store;
	conns = /* @__PURE__ */ new Map();
	/**
	* Dedicated connections for PTY shells (one per alias).
	*
	* Why a SECOND connection instead of a channel on the shared one: ssh2
	* multiplexes channels over ONE TCP connection, and SSH has no per-channel
	* priority or flow control. A large SFTP transfer / git output on that
	* connection therefore delays everything else on it — including the echo of a
	* keystroke — which is exactly the "typing stutters when something else is
	* moving data" report. A terminal gets its own connection, so its bytes never
	* queue behind browse/exec traffic, and shells stop consuming the shared
	* connection's channel budget as well.
	*
	* Cost: one extra SSH handshake per alias the first time a terminal opens,
	* plus one held TCP connection per host with a terminal. `shell()` falls back
	* to the shared connection if this one cannot be established at all, so a host
	* that refuses extra connections still gets a working terminal.
	*/
	shellConns = /* @__PURE__ */ new Map();
	/**
	* Dedicated connections for `ssh -L` port forwards (one per alias).
	*
	* The other half of the same argument: a forwarded channel carries arbitrary
	* TCP (a database, an SSH tunnel, a whole browser page), so it is long-lived
	* and can move a lot of data. Multiplexed onto the shared connection it would
	* queue ahead of exec/SFTP channels (SSH has no per-channel priority), and a
	* remote service that stalls would hold the window `git status` needs. A
	* terminal already gets its own connection (`shellConns`); forward traffic gets
	* its own for exactly the same reason.
	*
	* Cost: one extra handshake per alias that actually receives a forwarded
	* connection, plus one held TCP connection while any of its forward channels is
	* open (the 30-minute idle eviction applies once the last one closes).
	* `forwardOut` falls back to the shared connection when this one cannot be
	* established (e.g. the server refuses extra connections), so a forward never
	* stops working because of it — it only loses the isolation.
	*/
	forwardConns = /* @__PURE__ */ new Map();
	/**
	* Dedicated connections for FILE operations (one per alias).
	*
	* The third instance of the same argument. Browse/read/write/upload/download
	* used to ride the shared connection, which meant a `git status` burst or a
	* long exec could sit in front of a directory refresh (SSH offers no
	* per-channel priority), AND that the shared link's channel budget was shared
	* with file I/O: a few in-flight git/search commands and the explorer could not
	* open a channel at all. A file operation is exactly the traffic a user is
	* watching (a folder must open, a save must land), so it gets its own
	* connection and its own channel budget (`sftpSlots`).
	*
	* Cost: one extra handshake per alias that touches files, plus one held TCP
	* connection while any of its channels is open (the 30-minute idle eviction
	* applies once the last one ends). `acquireSftp` falls back to the
	* shared connection when this one cannot be established — a host that refuses
	* extra connections still serves files, it only loses the isolation.
	*/
	sftpConns = /* @__PURE__ */ new Map();
	/** Aliases whose dedicated-SFTP downgrade was already logged (once per alias). */
	sftpFallbackNoted = /* @__PURE__ */ new Set();
	/** alias -> timestamp until which the dedicated SFTP connection is skipped. */
	sftpBlocked = /* @__PURE__ */ new Map();
	/**
	* Aliases whose file operations are DOWNGRADED right now (sticky until a
	* dedicated connection succeeds again or the host is edited).
	*
	* Purely diagnostic: `stats()` reports it so the monitor page can say "these
	* files are riding the shared connection" instead of leaving the user to
	* wonder why a browse refresh still queues behind git.
	*/
	sftpFallback = /* @__PURE__ */ new Set();
	/** Aliases whose dedicated-forward downgrade was already logged (once per alias). */
	forwardFallbackNoted = /* @__PURE__ */ new Set();
	/** alias -> timestamp until which the dedicated forward connection is skipped. */
	forwardBlocked = /* @__PURE__ */ new Map();
	/**
	* Dedicated connections for the MONITOR probe (one per alias).
	*
	* The fourth instance of the same argument (PTY / forward / SFTP), with one twist
	* that decides its shape: monitoring is the only caller driven by a CLOCK, so it
	* is the one whose failure mode is visible as "the panel says the host is busy
	* while I am looking at it". The shared connection's exec budget (4) is spent by
	* agent tools and the process panel; a 5 s sampler queued behind four long execs
	* reports that as its own state. A dedicated connection gives the probe its own
	* channel budget and its own TCP window, and — unlike a monitor table on the
	* shared connection — it does not have to take a slot away from exec: the shared
	* link's 9+1 ceiling is untouched, this link has its own `MaxSessions`.
	*
	* Cost: one extra handshake per alias the first time its monitor samples, plus
	* one held TCP connection while the panel is visible (the 30-minute idle
	* eviction applies once the last probe ends). A server that refuses the extra
	* link is not a failure: `acquireMonitor` falls back to the shared connection,
	* exactly like the other dedicated lanes.
	*/
	monitorConns = /* @__PURE__ */ new Map();
	/** Aliases whose dedicated-monitor downgrade was already logged (once per alias). */
	monitorFallbackNoted = /* @__PURE__ */ new Set();
	/** alias -> timestamp until which the dedicated monitor connection is skipped. */
	monitorBlocked = /* @__PURE__ */ new Map();
	/**
	* Aliases whose monitor samples ride the SHARED connection right now.
	*
	* Diagnostic, like `sftpFallback`: the numbers still work, the isolation is
	* gone. `stats()` reports it so the monitor page can say why its own samples
	* are competing with agent commands again instead of leaving the user to
	* wonder why a 5 s timer sometimes arrives 30 s late.
	*/
	monitorFallback = /* @__PURE__ */ new Set();
	/**
	* Dedicated connections for the SUBPROCESS runtime (one per alias).
	*
	* The fifth instance of the same argument (PTY / forward / SFTP / monitor), and
	* the one with the clearest victim: `execChannel` is the pool's only LONG-LIVED
	* exec channel. An agent bash process or a streaming archive download holds its
	* channel until the command ends, so while it rode the shared connection it also
	* held one of the four exec slots — four background shells and every short
	* command queued 30 s behind them. Their own connection gives these channels
	* their own `MaxSessions` and their own budget, and leaves the shared 9+1
	* ledger for the short commands it was sized for.
	*
	* Cost: one extra handshake per alias the first time the agent runs a shell,
	* plus one held TCP connection while any subprocess channel is open (the
	* 30-minute idle eviction applies once the last one closes). A server that
	* refuses the extra link is not a failure: `acquireProc` falls back to the
	* shared connection and the channel spends the shared exec budget again.
	*/
	procConns = /* @__PURE__ */ new Map();
	/** Aliases whose dedicated-subprocess downgrade was already logged (once per alias). */
	procFallbackNoted = /* @__PURE__ */ new Set();
	/** alias -> timestamp until which the dedicated subprocess connection is skipped. */
	procBlocked = /* @__PURE__ */ new Map();
	/**
	* Aliases whose subprocess channels ride the SHARED connection right now.
	*
	* Diagnostic, like `sftpFallback`: the shells still work, they just compete with
	* short commands again. `stats()` reports it so the monitor page can explain a
	* queue instead of leaving the user to guess.
	*/
	procFallback = /* @__PURE__ */ new Set();
	/**
	* How many channels of one alias are CURRENTLY borrowing a shared exec slot
	* because the dedicated budget was full (capped at {@link PROC_OVERFLOW_LIMIT}).
	*
	* A counter, not a set: two overflow channels can be open at once, and the
	* third must queue on the dedicated table instead of eating the last shared
	* slots the short commands need.
	*/
	procBorrowed = /* @__PURE__ */ new Map();
	/**
	* Per-alias "the host entry changed" counter, bumped by `drop()`.
	*
	* A monitor dial that is in flight when the host is edited/removed must not
	* write its verdicts (`monitorBlocked` / `monitorFallbackNoted`) back into a
	* host that no longer exists: `drop()` just cleared them, and the "refused"
	* story would be false for the NEXT host under the same alias. The generation
	* captured before the dial is compared on failure.
	*/
	dropGenerations = /* @__PURE__ */ new Map();
	/**
	* TOFU fingerprints (alias -> sha256 base64): seeded from the store's
	* persisted `hostFingerprints` at construction, extended whenever a dial
	* presents an unrecorded key (and persisted back through the store).
	*/
	hostKeys = /* @__PURE__ */ new Map();
	/**
	* Latest host-key refusal per alias, read by the hosts route to show was/now
	* and to gate the explicit trust (`POST /api/dsh-remote/hostkey`).
	*
	* Cleared when the key matches, a first-use key is recorded, or `forget` runs
	* (host edited/removed). A corrupt/unreadable pin stays fail-closed (S-03):
	* it is recorded for the UI but can never be accepted, only repaired.
	*/
	keyIssues = /* @__PURE__ */ new Map();
	/** Per-alias `setsid --wait` capability, probed once (see supportsSetsid). */
	setsidProbes = /* @__PURE__ */ new Map();
	/**
	* Channel slots of the SHARED connection (see acquireSlot), and of the
	* dedicated SFTP connection.
	*
	* Two tables because the budget is per connection (`MaxSessions` counts
	* channels on one link): a fallback SFTP operation counts against the shared
	* table — the connection it really rides — and never against both.
	*/
	slots = /* @__PURE__ */ new Map();
	sftpSlots = /* @__PURE__ */ new Map();
	/**
	* Channel budget of the NETWORK verbs (see {@link NET_CHANNEL_LIMIT}).
	*
	* A third table on the SHARED connection: unlike the SFTP lane this is not about
	* isolating bytes, it is about isolating TIME. A `git push` holds its channel
	* for minutes, and the failure mode it caused — a full exec table, so every
	* status refresh answered "host is busy" after 30 s — came from the two kinds
	* sharing one ceiling.
	*/
	netSlots = /* @__PURE__ */ new Map();
	/**
	* Channel budget of the GIT COMMANDS (see {@link GIT_CHANNEL_LIMIT}).
	*
	* A fourth table on the SHARED connection, for the same reason as the network
	* one — hold TIME, not traffic: a `git status` on a big tree may run for
	* minutes, and a git command must not be the reason a monitor sample or an agent
	* tool waits.
	*/
	gitSlots = /* @__PURE__ */ new Map();
	/**
	* Channel budget of the MONITOR connection (see {@link MONITOR_CHANNEL_LIMIT}).
	*
	* On its OWN connection, unlike the network/git tables: the shared connection's
	* ceiling is `MaxSessions` 10 and its 9+1 budget is deliberately full, so a
	* monitor table there would have to take a slot from exec. The dedicated
	* connection has its own allowance; this table only bounds the probe itself.
	*/
	monitorSlots = /* @__PURE__ */ new Map();
	/**
	* Channel budget of the SUBPROCESS connection (see {@link PROC_CHANNEL_LIMIT}).
	*
	* On its own connection: these are long-lived channels, and the shared
	* connection's four exec slots are exactly what they must stop occupying.
	* A channel that fell back spends the shared table instead, never both.
	*/
	procSlots = /* @__PURE__ */ new Map();
	/**
	* Control (bare) lanes keyed by the connection map they bound (see
	* `acquireControl`): the shared connection keeps 9 counted + 1 control, the
	* dedicated subprocess connection 8 + 2. A WeakMap because the connection maps
	* are stable objects owned by this pool.
	*/
	controlGates = /* @__PURE__ */ new WeakMap();
	/**
	* Holds that outlived their `Pooled` entry (evicted by `drop` or a link close
	* while an operation was in flight), keyed by connection map + alias in the
	* order the entries were evicted. `releaseIn` drains these BEFORE it touches
	* the current entry, so an old holder's `finally` cannot decrement a successor
	* connection's hold count (which used to arm a 30-minute idle timer under a
	* live user). The retired entries are garbage once their count reaches zero.
	*/
	retiredHolds = /* @__PURE__ */ new WeakMap();
	/** Per-alias BROWSE SFTP session (see withBrowseSftp). */
	browsed = /* @__PURE__ */ new Map();
	/** Per-alias connection health for the browser's status chip (see status). */
	health = /* @__PURE__ */ new Map();
	constructor(store) {
		this.store = store;
		try {
			const stored = typeof store.hostFingerprints === "function" ? store.hostFingerprints() : void 0;
			if (stored !== void 0) {
				for (const [alias, fingerprint] of Object.entries(stored)) if (fingerprint !== "!corrupt") this.hostKeys.set(alias, fingerprint);
			}
		} catch {}
	}
	/** Drop one pooled connection (call after host update/delete). */
	drop(alias) {
		this.evictBrowse(alias);
		this.setsidProbes.delete(alias);
		this.evictFrom(this.conns, alias);
		this.evictFrom(this.shellConns, alias);
		this.evictFrom(this.forwardConns, alias);
		this.evictFrom(this.sftpConns, alias);
		this.evictFrom(this.monitorConns, alias);
		this.evictFrom(this.procConns, alias);
		this.forwardBlocked.delete(alias);
		this.forwardFallbackNoted.delete(alias);
		this.sftpBlocked.delete(alias);
		this.sftpFallbackNoted.delete(alias);
		this.sftpFallback.delete(alias);
		this.monitorBlocked.delete(alias);
		this.monitorFallbackNoted.delete(alias);
		this.monitorFallback.delete(alias);
		this.procBlocked.delete(alias);
		this.procFallbackNoted.delete(alias);
		this.procFallback.delete(alias);
		this.dropGenerations.set(alias, (this.dropGenerations.get(alias) ?? 0) + 1);
		for (const table of [
			this.slots,
			this.sftpSlots,
			this.netSlots,
			this.gitSlots,
			this.monitorSlots,
			this.procSlots
		]) this.rejectSlotWaiters(alias, table);
		for (const map of [
			this.conns,
			this.shellConns,
			this.forwardConns,
			this.sftpConns,
			this.monitorConns,
			this.procConns
		]) this.rejectControlWaiters(alias, map);
		this.slots.delete(alias);
		this.sftpSlots.delete(alias);
		this.netSlots.delete(alias);
		this.gitSlots.delete(alias);
		this.monitorSlots.delete(alias);
		this.procSlots.delete(alias);
		this.procBorrowed.delete(alias);
	}
	/** Close every pooled connection. */
	dispose() {
		for (const alias of /* @__PURE__ */ new Set([
			...this.conns.keys(),
			...this.shellConns.keys(),
			...this.forwardConns.keys(),
			...this.sftpConns.keys(),
			...this.monitorConns.keys(),
			...this.procConns.keys()
		])) this.drop(alias);
	}
	/**
	* Forget one alias's connection HEALTH (host edited/removed), not just its
	* connection.
	*
	* `drop` is also the idle eviction path, so it must keep the health record
	* (idle-closed is not an error). Only a host mutation discards what the pool
	* learned about that alias.
	*/
	forget(alias) {
		this.drop(alias);
		this.health.delete(alias);
		this.hostKeys.delete(alias);
		this.keyIssues.delete(alias);
	}
	/** The latest host-key refusal recorded for one alias, if any (audit S-01). */
	hostKeyIssue(alias) {
		return this.keyIssues.get(alias);
	}
	/** Every recorded host-key refusal, keyed by alias (a copy, safe to serialize). */
	hostKeyIssues() {
		return Object.fromEntries(this.keyIssues);
	}
	/**
	* The ssh2 `hostVerifier` every dial of `alias` shares (pool and helper RPC).
	*
	* Semantics: an unrecorded fingerprint is recorded (memory + store) and
	* accepted (TOFU); the recorded one is accepted; a DIFFERENT one is refused
	* — ssh2 aborts the handshake on `false` — and logged with both fingerprints
	* and the alias. One implementation for both transports is the point: the
	* helper dial must not be able to accept a key the pool would refuse (or
	* vice versa) for the same alias.
	*
	* The verifier is bound to the endpoint generation it was created for: an
	* in-flight handshake for the OLD host must not record the old host's key as
	* the NEW endpoint's pin after the host was edited (`store.update` clears the
	* pin, `pool.forget` bumps the generation and drops the in-memory copy). Such
	* a verifier answers `false` (ssh2 aborts the stale handshake) and writes
	* nothing — neither memory nor store. The endpoint snapshot also catches a
	* store edit made without `pool.forget` (a sibling process sharing the store).
	*
	* Fail closed (S-03, SEC-S-3): "no pin" and "cannot read the pin" are NOT the
	* same thing. A store read error, or a pinned record `loadDoc` could not
	* trust, refuses the handshake instead of falling through to first-use — a
	* changed key must never be accepted because the pin was unreadable/corrupt.
	*
	* Every refusal is recorded on the pool (`keyIssues`) as a
	* `RemoteHostKeyIssue` so the hosts route can show was/now and the user can
	* explicitly trust the new key (S-01); a corrupt/unreadable pin is recorded
	* for guidance only and never becomes actionable. A matching key, a first-use
	* recording or `forget` clears the pending issue.
	*
	* Every verdict re-reads the store pin first (D2-08): `store.hostFingerprint`
	* re-reads the shared file, so a sibling process's re-pin wins over this
	* pool's memory copy — memory-first refused the sibling's just-trusted key
	* forever, and the trust route then 409-staled against an issue whose `was`
	* this pool could never move (a refresh-proof dead loop).
	*/
	hostVerifierFor(alias) {
		const generation = this.dropGenerations.get(alias) ?? 0;
		const endpoint = this.endpointSnapshot(alias);
		return (key) => {
			if (!this.verifierStillCurrent(alias, generation, endpoint)) {
				console.warn(`[dsh-remote-vs] ignoring stale host key check for ${alias}: the host was changed while dialing`);
				return false;
			}
			if (endpoint === void 0) {
				const stored = this.readStoredFingerprint(alias);
				if (stored.state === "unreadable") {
					this.keyIssues.set(alias, {
						kind: "unreadable",
						at: Date.now()
					});
					console.warn(`[dsh-remote-vs] refusing ${alias}: its pinned host key cannot be read (${stored.error}); fix ${this.storePathForLog()} instead of trusting a changed key`);
				} else {
					this.keyIssues.set(alias, {
						kind: "unreadable",
						at: Date.now()
					});
					console.warn(`[dsh-remote-vs] refusing ${alias}: the host entry cannot be read while checking its host key; fix ${this.storePathForLog()}`);
				}
				return false;
			}
			const fingerprint = createHash("sha256").update(key).digest("base64");
			const stored = this.readStoredFingerprint(alias);
			if (stored.state === "unreadable") {
				this.keyIssues.set(alias, {
					kind: "unreadable",
					at: Date.now()
				});
				console.warn(`[dsh-remote-vs] refusing ${alias}: its pinned host key cannot be read (${stored.error}); fix ${this.storePathForLog()} instead of trusting a changed key`);
				return false;
			}
			let known;
			if (stored.state === "pinned") {
				known = stored.fingerprint;
				if (known !== "!corrupt") this.hostKeys.set(alias, known);
			} else known = this.hostKeys.get(alias);
			if (known === void 0) {
				this.hostKeys.set(alias, fingerprint);
				this.persistFingerprint(alias, fingerprint);
				this.keyIssues.delete(alias);
				console.warn(`[dsh-remote-vs] host key recorded for ${alias}: ${fingerprint} (trusted on first use; a changed key will be refused)`);
				return true;
			}
			if (known === "!corrupt") {
				this.keyIssues.set(alias, {
					kind: "corrupt",
					at: Date.now()
				});
				console.warn(`[dsh-remote-vs] refusing ${alias}: its pinned host key record is corrupt/unreadable; fix the fingerprint in ${this.storePathForLog()} (or delete the host entry) to re-trust`);
				return false;
			}
			if (known === fingerprint) {
				this.hostKeys.set(alias, fingerprint);
				this.keyIssues.delete(alias);
				return true;
			}
			this.keyIssues.set(alias, {
				kind: "changed",
				was: known,
				now: fingerprint,
				at: Date.now(),
				endpoint
			});
			console.warn(`[dsh-remote-vs] host key changed for ${alias}: was ${known}, now ${fingerprint}; rejecting connection`);
			return false;
		};
	}
	/**
	* The destination identity a verifier is created for: the same fields
	* `store.update` treats as "a new identity claim" (host, port). A per-host
	* proxy/jump change reroutes the SAME destination, so it keeps the pin and
	* does not make an in-flight verifier stale (audit S-04).
	*/
	endpointSnapshot(alias) {
		try {
			const host = this.store.require(alias);
			return {
				host: host.host,
				port: host.port
			};
		} catch {
			return;
		}
	}
	/**
	* A verifier may only judge/record while its endpoint generation and
	* destination are current. If the destination was unreadable when the verifier
	* was built, the only allowed state is "still unreadable": the verifier then
	* classifies the pin and refuses via the endpoint-undefined branch (fail closed).
	*/
	verifierStillCurrent(alias, generation, endpoint) {
		if ((this.dropGenerations.get(alias) ?? 0) !== generation) return false;
		const current = this.endpointSnapshot(alias);
		if (endpoint === void 0) return current === void 0;
		return current !== void 0 && current.host === endpoint.host && current.port === endpoint.port;
	}
	/**
	* The store's pinned fingerprint for one alias, WITHOUT conflating the two
	* "no usable pin" cases: `absent` (first use — TOFU may record) and
	* `unreadable` (fail closed, never record). See `hostVerifierFor` (S-03).
	*/
	readStoredFingerprint(alias) {
		try {
			if (typeof this.store.hostFingerprint !== "function") return { state: "absent" };
			const fingerprint = this.store.hostFingerprint(alias);
			return fingerprint === void 0 ? { state: "absent" } : {
				state: "pinned",
				fingerprint
			};
		} catch (error) {
			return {
				state: "unreadable",
				error: error instanceof Error ? error.message : String(error)
			};
		}
	}
	/** Best-effort store path for the operator-facing log line (never throws). */
	storePathForLog() {
		const file = this.store.filePath;
		return typeof file === "string" ? file : "dsh-remote.json";
	}
	/** Persist a first-seen fingerprint; a failed write degrades to in-memory TOFU. */
	persistFingerprint(alias, fingerprint) {
		try {
			if (typeof this.store.setHostFingerprint === "function") this.store.setHostFingerprint(alias, fingerprint);
		} catch (error) {
			console.warn(`[dsh-remote-vs] cannot persist host key for ${alias}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	/**
	* Per-alias connection health for the browser's status indicator.
	*
	* Read-only and dial-free: it reports what the pool already knows, so the
	* indicator's poll never creates a connection as a side effect.
	*/
	status() {
		const aliases = /* @__PURE__ */ new Set([...this.conns.keys(), ...this.health.keys()]);
		/** The host rows, read ONCE for the whole answer (see `configuredEgress`). */
		const hosts = /* @__PURE__ */ new Map();
		try {
			for (const host of this.store.list()) {
				aliases.add(host.alias);
				hosts.set(host.alias, host);
			}
		} catch {}
		return [...aliases].sort().map((alias) => {
			const entry = this.health.get(alias);
			const pooled = this.conns.get(alias);
			const egress = this.liveEgress(alias);
			const configured = egress === void 0 ? this.configuredEgress(alias, hosts.get(alias)) : void 0;
			return {
				alias,
				state: entry?.state ?? "idle",
				open: pooled !== void 0 && pooled.connecting === void 0 || this.shellConns.get(alias)?.connecting === void 0 && this.shellConns.has(alias) || this.forwardConns.get(alias)?.connecting === void 0 && this.forwardConns.has(alias) || this.sftpConns.get(alias)?.connecting === void 0 && this.sftpConns.has(alias) || this.monitorConns.get(alias)?.connecting === void 0 && this.monitorConns.has(alias) || this.procConns.get(alias)?.connecting === void 0 && this.procConns.has(alias),
				...entry?.okAt === void 0 ? {} : { okAt: entry.okAt },
				...entry?.errorAt === void 0 ? {} : { errorAt: entry.errorAt },
				...entry?.error === void 0 ? {} : { error: entry.error },
				...egress === void 0 ? {} : { egress },
				...configured === void 0 ? {} : { configured }
			};
		});
	}
	/**
	* Live pool shape per host: connections, channels, and channel-budget
	* occupancy (see `RemoteHostPoolStats`).
	*
	* Same contract as `status()`: read-only and dial-free, so the monitor's poll
	* reports what the pool already knows instead of creating work. Answers every
	* alias the store knows PLUS every alias the pool holds something for — a host
	* removed from the store still has a connection for a moment, and a page that
	* shows connections must not hide exactly those.
	*/
	stats() {
		const aliases = /* @__PURE__ */ new Set([
			...this.conns.keys(),
			...this.shellConns.keys(),
			...this.forwardConns.keys(),
			...this.sftpConns.keys(),
			...this.monitorConns.keys(),
			...this.procConns.keys(),
			...this.health.keys()
		]);
		try {
			for (const host of this.store.list()) aliases.add(host.alias);
		} catch {}
		return [...aliases].sort().map((alias) => {
			const shared = this.conns.get(alias);
			const sharedOpen = shared !== void 0 && shared.connecting === void 0;
			return {
				alias,
				connections: {
					shared: this.laneOf(this.conns, alias),
					pty: this.laneOf(this.shellConns, alias),
					forward: this.laneOf(this.forwardConns, alias),
					sftp: this.laneOf(this.sftpConns, alias),
					monitor: this.laneOf(this.monitorConns, alias),
					proc: this.laneOf(this.procConns, alias)
				},
				slots: this.slotsOf(this.slots.get(alias)),
				...this.sftpSlots.has(alias) ? { sftpSlots: this.slotsOf(this.sftpSlots.get(alias), SFTP_CHANNEL_LIMIT) } : {},
				...this.netSlots.has(alias) ? { netSlots: this.slotsOf(this.netSlots.get(alias), NET_CHANNEL_LIMIT) } : {},
				...this.gitSlots.has(alias) ? { gitSlots: this.slotsOf(this.gitSlots.get(alias), GIT_CHANNEL_LIMIT) } : {},
				...this.monitorSlots.has(alias) ? { monitorSlots: this.slotsOf(this.monitorSlots.get(alias), MONITOR_CHANNEL_LIMIT) } : {},
				...this.procSlots.has(alias) ? { procSlots: this.slotsOf(this.procSlots.get(alias), PROC_CHANNEL_LIMIT) } : {},
				...sharedOpen && shared.egress !== void 0 ? { egress: shared.egress } : {},
				...this.sftpFallback.has(alias) ? { sftpFallback: true } : {},
				...this.monitorFallback.has(alias) ? { monitorFallback: true } : {},
				...this.procFallback.has(alias) ? { procFallback: true } : {}
			};
		});
	}
	/** One lane of one host: dialed or not, its open channels, its pinned rounds. */
	laneOf(map, alias) {
		const pooled = map.get(alias);
		if (pooled === void 0) return {
			open: false,
			channels: 0,
			held: 0
		};
		return {
			open: pooled.connecting === void 0,
			channels: pooled.channels ?? 0,
			held: pooled.held
		};
	}
	/** One channel budget, as reported (a budget nobody touched is empty, not absent). */
	slotsOf(state, limit = CHANNEL_LIMIT) {
		return {
			active: state?.active ?? 0,
			queued: state?.queue.length ?? 0,
			limit
		};
	}
	/**
	* The egress of the alias' LIVE connection, whichever class owns it.
	*
	* All six classes open through the same resolved route, so the first one that
	* is up answers for the alias; the shared connection is preferred because it is
	* the one exec/browse (the surface the chip describes) rides.
	*/
	liveEgress(alias) {
		for (const map of [
			this.conns,
			this.forwardConns,
			this.shellConns,
			this.sftpConns,
			this.monitorConns,
			this.procConns
		]) {
			const pooled = map.get(alias);
			if (pooled === void 0 || pooled.connecting !== void 0) continue;
			if (pooled.egress !== void 0) return pooled.egress;
		}
	}
	/**
	* The route the stored configuration resolves to, for an alias with NO live
	* connection. Pure observation, and absorbed: a dangling jump chain or a
	* half-configured proxy makes `resolveProxy` throw, and a status poll must
	* answer "the stored route is broken, here is why" instead of failing — the
	* chip still has to render, and a 500 would hide the reason it exists to show.
	*/
	configuredEgress(alias, host) {
		if (host === void 0) return void 0;
		try {
			return egressOf(this.store.resolveProxy(alias), host);
		} catch (error) {
			return {
				...storedEgress(host),
				problem: messageOf$4(error)
			};
		}
	}
	/** Record a successful dial or transport-level operation. */
	markOk(alias) {
		this.health.set(alias, {
			state: "ok",
			okAt: Date.now()
		});
	}
	/** Record a connection-level failure the status chip should show. */
	markError(alias, error) {
		const message = error instanceof Error ? error.message : String(error ?? "");
		this.health.set(alias, {
			state: "error",
			errorAt: Date.now(),
			error: message
		});
	}
	/**
	* Record one operation's failure, EXCEPT when the budget simply ran out.
	*
	* A deadline means "this request did not answer in time", not "the link is
	* down": the connection can be perfectly healthy and merely slow (a huge
	* directory, an 8 MiB read on a thin link, a cold filesystem). Painting the
	* chip red used to flip the editor to read-only and block saving — a false
	* alarm with a real cost. Real transport failures still arrive as transport
	* errors (`close`, `No response from server`, a channel open failure), and
	* those keep marking; the operation itself still fails either way.
	*/
	noteOpFailure(alias, error) {
		if (error instanceof DeadlineError) return;
		if (isConnectionFailure(error)) this.markError(alias, error);
	}
	/**
	* Probe one connection and record the outcome for the status indicator.
	*
	* "Test" must PROVE the link, not report that a pooled Client object exists:
	* the old version answered ok without any traffic, so a retry against a
	* half-open link painted the host green until the next real request failed.
	*
	* It must also NOT disturb the pool: this is what host settings' "test" and
	* the chip's retry run, and the host being tested is often the one the user is
	* working on (a terminal open, a transfer running). So a live connection gets
	* a real round trip on itself (a trivial bare command under the control
	* deadline), and only a COLD alias dials. Tearing the connection down instead
	* would end every channel on it, including the terminal that the user opened
	* to debug the flaky host.
	*/
	async test(alias) {
		const started = Date.now();
		const finish = (ok, error) => ({
			ok,
			...error === void 0 ? {} : { error },
			durationMs: Date.now() - started
		});
		if (this.conns.has(alias)) try {
			const probe = await this.exec(alias, "true", {
				timeoutMs: CONTROL_TIMEOUT_MS,
				bare: true
			});
			if (probe.success || probe.exitCode !== null) {
				this.markOk(alias);
				return finish(true);
			}
			if (probe.error !== void 0 && isConnectionFailure(probe.error)) this.markError(alias, probe.error);
			return finish(false, probe.error ?? "the probe command did not complete");
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (isConnectionFailure(error)) this.markError(alias, error);
			return finish(false, message);
		}
		try {
			await this.acquire(alias);
			this.markOk(alias);
			return finish(true);
		} catch (error) {
			if (isConnectionFailure(error)) this.markError(alias, error);
			return finish(false, error instanceof Error ? error.message : String(error));
		}
	}
	/**
	* Run one non-interactive command.
	*
	* The command needs a channel slot: a burst of SCM or search calls is exactly
	* how a host runs past `MaxSessions`, where the surplus channels fail instead
	* of queueing. The pool's own housekeeping (`bare`: the setsid probe and the
	* group kill) stays outside the counted budgets — a kill that waits behind
	* user traffic would be a worse bug than the one it fixes — but takes the
	* connection's bounded control lane instead (see `runBare`).
	*
	* `opts.lane` picks the budget: network verbs (`git fetch/pull/push/sync`) have
	* their own small one, so a 20-minute push cannot starve the exec slots.
	* Acquisition and release use the SAME grant object — a mismatch would leak a
	* slot on one budget and double-count on the other, and (after `drop`) release
	* a successor generation's row.
	*/
	async exec(alias, command, opts = {}) {
		if (opts.bare === true) return this.runBare(alias, command, opts, this.conns);
		if (opts.lane === "monitor") return this.execMonitor(alias, command, opts);
		const started = Date.now();
		const slots = this.execBudget(opts.lane);
		/**
		* M-06: register the cancellation BEFORE anything that can wait — the slot
		* queue, the one-time setsid probe, a cold dial. `onCancel` used to arrive
		* only after all of that; a request aborted in those windows was remembered
		* by the route and then cancelled the run the moment its handle appeared —
		* too late, because the executor fell through into `conn.exec` and opened a
		* channel after the slot/hold had already been returned. The early handle
		* flips `cancelRequested` immediately and wakes a queued slot wait through
		* `AbortSignal`; `runExec` re-checks the flag before every step that could
		* start the command.
		*/
		let cancelRequested = false;
		let cancelAbort;
		if (opts.onCancel !== void 0) {
			cancelAbort = new AbortController();
			opts.onCancel(() => {
				cancelRequested = true;
				cancelAbort?.abort();
			});
		}
		if (cancelRequested) return cancelledExecResult(started);
		let grant;
		try {
			grant = await this.acquireSlot(alias, slots, cancelAbort?.signal);
		} catch (error) {
			if (cancelRequested) return cancelledExecResult(started);
			return {
				success: false,
				exitCode: null,
				timedOut: false,
				stdout: "",
				stderr: "",
				durationMs: Date.now() - started,
				error: error instanceof Error ? error.message : String(error)
			};
		}
		try {
			if (cancelRequested) return cancelledExecResult(started);
			const result = await this.runExec(alias, command, opts);
			if (result.error !== void 0 && isConnectionFailure(result.error)) this.markError(alias, result.error);
			else if (result.success || result.exitCode !== null) this.markOk(alias);
			return result;
		} finally {
			this.releaseSlot(grant);
		}
	}
	/**
	* Run one `bare` control command through the connection's bounded control
	* lane (see {@link SHARED_CONTROL_LIMIT}).
	*
	* Every bare `conn.exec` goes through here: the setsid probe (non-blocking,
	* `tryAcquireControl`), the group kill, `execControl`, and the caller-supplied
	* bare probe (`test`). The lane is bounded per connection so a burst of
	* simultaneous timeouts cannot open more bare channels than the server's
	* remaining `MaxSessions` allowance; a kill that finds the lane busy queues
	* (bounded by {@link CONTROL_WAIT_MS}) and a probe simply stands down.
	*
	* A lane timeout is returned as a result with `error` (callers decide whether
	* to retry or report); this method never throws for it — so the kill path can
	* always observe the failure instead of losing it in a floating promise.
	*/
	async runBare(alias, command, opts, connMap = this.conns) {
		const started = Date.now();
		let gate;
		try {
			gate = await this.acquireControl(alias, connMap);
		} catch (error) {
			return {
				success: false,
				exitCode: null,
				timedOut: false,
				stdout: "",
				stderr: "",
				durationMs: Date.now() - started,
				error: `control channel on ${alias} unavailable: ${error instanceof Error ? error.message : String(error)}`
			};
		}
		try {
			return await this.runExec(alias, command, opts, connMap);
		} finally {
			this.releaseControl(connMap, alias, gate);
		}
	}
	/**
	* Take one connection's control lane, run `fn`, and give the lane back however
	* `fn` ends.
	*
	* `execControl` uses this directly (instead of `runBare`) so it can tell the
	* two "no lane" stories apart: {@link ControlLaneBusyError} means "the lane
	* stayed wedged — try the other connection's reserved lane", while any other
	* error means the host changed under the queued kill (that pgid belongs to the
	* old host and must never be re-sent down the successor's link).
	*/
	async withControlLane(alias, connMap, fn) {
		const gate = await this.acquireControl(alias, connMap);
		try {
			return await fn();
		} finally {
			this.releaseControl(connMap, alias, gate);
		}
	}
	/**
	* Deliver one group signal over the connection's control lane.
	*
	* Not `void runExec(...).catch(() => undefined)` any more: a refused channel
	* open comes back as `result.error` (the promise RESOLVES), so that form
	* discarded the failure and the remote process group kept running with no
	* trace. Here a failed attempt is retried once (unless the host was edited
	* meanwhile — the old pgid belongs to the old host) and, if it still does not
	* land, reported via console.warn. A plain non-zero exit is reported too: the
	* signal ran but may not have reached a live group (ESRCH/EPERM).
	*/
	signalGroup(alias, signal, pgid, connMap, generation) {
		const command = `kill -${signal} -- -${pgid}`;
		const attempt = (retried) => {
			this.runBare(alias, command, {
				timeoutMs: CONTROL_TIMEOUT_MS,
				bare: true
			}, connMap).then((result) => {
				if (result.error !== void 0 || result.timedOut) {
					if (!retried && (this.dropGenerations.get(alias) ?? 0) === generation) {
						attempt(true);
						return;
					}
					const detail = result.error ?? `timed out after ${CONTROL_TIMEOUT_MS / 1e3}s`;
					console.warn(`[dsh-remote-vs] group kill ${command} on ${alias} failed: ${detail}; the remote process group may still be running`);
					return;
				}
				if (result.exitCode !== 0) {
					const detail = result.stderr.trim() === "" ? "" : `: ${result.stderr.trim()}`;
					console.warn(`[dsh-remote-vs] group kill ${command} on ${alias} did not succeed (exit ${String(result.exitCode)})${detail}; the signal may not have reached the process group`);
				}
			}, (error) => {
				const detail = error instanceof Error ? error.message : String(error);
				if (!retried && (this.dropGenerations.get(alias) ?? 0) === generation) {
					attempt(true);
					return;
				}
				console.warn(`[dsh-remote-vs] group kill ${command} on ${alias} failed: ${detail}; the remote process group may still be running`);
			});
		};
		attempt(false);
	}
	/** The channel budget an exec spends, by lane (see `ExecOptions.lane`). */
	execBudget(lane) {
		if (lane === "network") return this.netSlots;
		if (lane === "git") return this.gitSlots;
		return this.slots;
	}
	/**
	* Run one MONITOR probe: its own channel slot, its own connection when the host
	* accepts one, the shared connection otherwise.
	*
	* The channel slot follows the connection the sample ACTUALLY rides (the same
	* rule `withSftp` follows with `laneSlots`): the dedicated connection's own
	* budget when the host accepted one, the SHARED exec table when it fell back.
	* Charging a fallback sample to the monitor table would put a real channel on
	* the shared link without a slot behind it, and the shared connection's 9+1
	* ceiling (`MaxSessions` 10) would stop bounding anything.
	*
	* Health: a fallback sample reports the shared link's outcome (it IS that link);
	* a sample on the dedicated connection does not touch the chip — the same
	* `quiet` rule `forwardOut` follows, because the chip answers "is the shared
	* link healthy", not "is the extra connection up".
	*/
	async execMonitor(alias, command, opts) {
		const started = Date.now();
		const fail = (error) => ({
			success: false,
			exitCode: null,
			timedOut: false,
			stdout: "",
			stderr: "",
			durationMs: Date.now() - started,
			error
		});
		let lane;
		try {
			lane = await this.acquireMonitor(alias);
		} catch (error) {
			return fail(error instanceof Error ? error.message : String(error));
		}
		const slots = lane.dedicated ? this.monitorSlots : this.slots;
		let grant;
		if (lane.dedicated) {
			const immediate = this.tryAcquireSlot(alias, slots);
			if (immediate === void 0) return fail("a monitor sample for this host is already in flight");
			grant = immediate;
		} else try {
			grant = await this.acquireSlot(alias, slots);
		} catch (error) {
			return fail(error instanceof Error ? error.message : String(error));
		}
		try {
			const result = await this.runExec(alias, command, opts, lane.connMap);
			if (!lane.dedicated) {
				if (result.error !== void 0 && isConnectionFailure(result.error)) this.markError(alias, result.error);
				else if (result.success || result.exitCode !== null) this.markOk(alias);
			}
			return result;
		} finally {
			this.releaseSlot(grant);
		}
	}
	/**
	* The connection a monitor sample should ride: the dedicated one, else the
	* shared one (recorded as the fallback).
	*
	* Same three-part shape as the PTY/forward/SFTP precedents, for the same
	* reasons: `quiet` on the dial (a refused OPTIMIZATION says nothing about the
	* shared link), a short own budget ({@link MONITOR_DEDICATED_BUDGET_MS}) so a
	* refused extra connection cannot delay the sample past its poll interval, and a
	* cooldown ({@link MONITOR_DEDICATED_BLOCK_MS}) so the next poll does not pay the
	* same budget again. A success or `drop()` clears the cooldown.
	*/
	async acquireMonitor(alias) {
		const pooled = this.monitorConns.get(alias);
		if (pooled !== void 0 && pooled.connecting === void 0) {
			this.monitorBlocked.delete(alias);
			this.monitorFallback.delete(alias);
			return {
				connMap: this.monitorConns,
				dedicated: true
			};
		}
		if (!this.monitorCoolingDown(alias)) {
			const generation = this.dropGenerations.get(alias) ?? 0;
			const dialing = this.acquireIn(this.monitorConns, alias, true);
			try {
				await withDeadline$1(dialing, MONITOR_DEDICATED_BUDGET_MS, `dedicated monitor connection to ${alias} did not settle within ${MONITOR_DEDICATED_BUDGET_MS / 1e3}s`);
				this.monitorBlocked.delete(alias);
				this.monitorFallback.delete(alias);
				return {
					connMap: this.monitorConns,
					dedicated: true
				};
			} catch (error) {
				dialing.catch(() => void 0);
				if ((this.dropGenerations.get(alias) ?? 0) !== generation) throw error;
				this.blockMonitor(alias, error);
			}
		}
		await this.acquire(alias);
		this.monitorFallback.add(alias);
		return {
			connMap: this.conns,
			dedicated: false
		};
	}
	/**
	* Is this alias's dedicated monitor connection in its short cooldown?
	*
	* Expired entries are dropped eagerly so the map cannot grow per alias forever.
	*/
	monitorCoolingDown(alias) {
		const until = this.monitorBlocked.get(alias);
		if (until === void 0) return false;
		if (Date.now() >= until) {
			this.monitorBlocked.delete(alias);
			return false;
		}
		return true;
	}
	/** Park the dedicated monitor connection for one alias and log the downgrade, once. */
	blockMonitor(alias, error) {
		this.monitorBlocked.set(alias, Date.now() + MONITOR_DEDICATED_BLOCK_MS);
		if (this.monitorFallbackNoted.has(alias)) return;
		this.monitorFallbackNoted.add(alias);
		const detail = error instanceof Error ? error.message : String(error ?? "");
		console.warn(`[dsh-remote-vs] dedicated monitor connection to ${alias} failed; using the shared one:`, detail);
	}
	/** The exec body, run while the caller already holds a channel slot. */
	async runExec(alias, command, opts = {}, connMap = this.conns) {
		const started = Date.now();
		const timeoutMs = opts.timeoutMs ?? 6e4;
		const outputCap = normalizeOutputCap(opts.maxOutputBytes);
		/** Host generation this run belongs to: a retried kill must stay on the same host. */
		const generation = this.dropGenerations.get(alias) ?? 0;
		/**
		* M-06: a cancel can arrive before the channel exists — while a caller
		* queues for a slot, while the setsid probe runs, or while the connection
		* is still dialing. Register a flag-only handle NOW so those waits cannot
		* lose it; the handle that actually closes the channel is installed again
		* inside the promise below. `exec` has already registered one before the
		* slot wait; a direct `runExec` caller (the monitor lane) gets the same
		* protection.
		*/
		let cancelRequested = false;
		if (opts.onCancel !== void 0) opts.onCancel(() => {
			cancelRequested = true;
		});
		if (cancelRequested) return cancelledExecResult(started);
		let session = false;
		if (opts.bare !== true) {
			session = await this.supportsSetsid(alias, connMap);
			if (cancelRequested) return cancelledExecResult(started);
		}
		let conn;
		try {
			conn = await this.acquireIn(connMap, alias);
			if (cancelRequested) return cancelledExecResult(started);
			this.holdIn(connMap, alias);
		} catch (error) {
			return {
				success: false,
				exitCode: null,
				timedOut: false,
				stdout: "",
				stderr: "",
				durationMs: Date.now() - started,
				error: error instanceof Error ? error.message : String(error)
			};
		}
		try {
			return await new Promise((resolve) => {
				let settled = false;
				let timedOut = false;
				/** Server-confirmed child exit; a bare channel close is not proof. */
				let exited = false;
				/** Session/process-group id, from the wrapper's leading marker line. */
				let pgid;
				let markerPending = session;
				let warned = false;
				/** Say once, and only once, that the timeout could not reach the command. */
				const warnOnce = () => {
					if (warned) return;
					warned = true;
					warnDetached(alias);
				};
				const finish = (result) => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					this.releaseIn(connMap, alias);
					resolve({
						...result,
						durationMs: Date.now() - started
					});
				};
				/**
				* Signal the command's process group over a fresh channel: the timed-out
				* channel is closing, and `channel.signal()` would only reach the outer
				* shell anyway. `bare` keeps the kill out of the wrapper — a kill that
				* hung would otherwise try to kill its own group.
				*/
				const killGroup = (signal) => {
					if (pgid === void 0) return;
					this.signalGroup(alias, signal, pgid, connMap, generation);
				};
				const terminateGroup = () => {
					killGroup("TERM");
					setTimeout(() => {
						if (!exited) killGroup("KILL");
					}, GROUP_KILL_GRACE_MS).unref?.();
				};
				const timer = setTimeout(() => {
					timedOut = true;
					try {
						stream?.close();
					} catch {}
					if (pgid !== void 0) terminateGroup();
					else if (!session) warnOnce();
					finish({
						success: false,
						exitCode: null,
						timedOut: true,
						stdout: out,
						stderr: err
					});
				}, timeoutMs);
				let stream;
				let out = "";
				let err = "";
				/** Set by the cancel handle: closed + group-killed, reported as error. */
				let cancelled = false;
				const outDecoder = new StringDecoder("utf8");
				const errDecoder = new StringDecoder("utf8");
				/** Wrapper marker never reaches the live log (see the data handler). */
				let pendingForward = "";
				const forward = (kind, text) => {
					if (text !== "" && opts.onData !== void 0) opts.onData(kind, text);
				};
				/**
				* Cancel the run: close our channel and kill the remote process group.
				*
				* `finish` reports it as an error rather than a timeout — "the user
				* stopped it" and "the budget ran out" are different stories, and the
				* UI must not blame the host for the former.
				*/
				const cancel = () => {
					if (settled) return;
					cancelled = true;
					try {
						stream?.close();
					} catch {}
					if (pgid !== void 0) terminateGroup();
					else if (!session) warnOnce();
					finish({
						success: false,
						exitCode: null,
						timedOut: false,
						stdout: out,
						stderr: err,
						error: "cancelled by user"
					});
				};
				opts.onCancel?.(cancel);
				if (cancelRequested || settled) {
					if (!settled) {
						cancelled = true;
						finish({
							success: false,
							exitCode: null,
							timedOut: false,
							stdout: out,
							stderr: err,
							error: "cancelled by user"
						});
					}
					return;
				}
				conn.exec(session ? sessionLine(command) : command, (execError, channel) => {
					if (execError !== void 0 && execError !== null) {
						finish({
							success: false,
							exitCode: null,
							timedOut: false,
							stdout: "",
							stderr: "",
							error: execError.message
						});
						return;
					}
					if (settled) setTimeout(() => {
						if (pgid === void 0) warnOnce();
						try {
							channel.close();
						} catch {}
					}, GROUP_KILL_GRACE_MS).unref?.();
					else stream = channel;
					this.countChannel(connMap, alias, channel);
					channel.on("close", (code, signalName) => {
						if (code !== null && code !== void 0 || signalName !== null && signalName !== void 0) exited = true;
						if (timedOut && session && pgid === void 0) warnOnce();
						if (pendingForward !== "") {
							const newline = pendingForward.indexOf("\n");
							const visible = markerPending ? pendingForward.startsWith(PGID_MARKER) ? newline < 0 ? "" : pendingForward.slice(newline + 1) : pendingForward : pendingForward;
							pendingForward = "";
							forward("out", visible);
						}
						const tailOut = outDecoder.end();
						const tailErr = errDecoder.end();
						if (tailOut !== "") {
							out = appendCapped(out, tailOut, outputCap);
							forward("out", tailOut);
						}
						if (tailErr !== "") {
							err = appendCapped(err, tailErr, outputCap);
							forward("err", tailErr);
						}
						finish({
							success: code === 0,
							exitCode: code,
							timedOut: false,
							stdout: out,
							stderr: err
						});
					});
					channel.on("data", (chunk) => {
						const text = outDecoder.write(chunk);
						out = appendCapped(out, text, outputCap);
						if (pgid !== void 0 || !markerPending) {
							forward("out", text);
							return;
						}
						pendingForward += text;
						const marker = takePgid(out);
						if (marker.pgid !== void 0) {
							pgid = marker.pgid;
							out = marker.out;
							markerPending = false;
							if (timedOut) terminateGroup();
							if (cancelled) terminateGroup();
							const newline = pendingForward.indexOf("\n");
							const visible = newline < 0 ? "" : pendingForward.slice(newline + 1);
							pendingForward = "";
							forward("out", visible);
							return;
						}
						if (out.includes("\n") || pendingForward.length > 8192) {
							markerPending = false;
							const visible = pendingForward;
							pendingForward = "";
							forward("out", visible);
						}
					});
					channel.stderr.on("data", (chunk) => {
						const text = errDecoder.write(chunk);
						err = appendCapped(err, text, outputCap);
						forward("err", text);
					});
				});
			});
		} catch (error) {
			this.releaseIn(connMap, alias);
			return {
				success: false,
				exitCode: null,
				timedOut: false,
				stdout: "",
				stderr: "",
				durationMs: Date.now() - started,
				error: error instanceof Error ? error.message : String(error)
			};
		}
	}
	/** Open an interactive PTY shell. The caller owns the channel lifecycle. */
	async shell(alias, opts = {}) {
		/**
		* Prefer the DEDICATED PTY connection so terminal bytes never queue behind
		* SFTP/git/exec traffic on the shared one (SSH has no channel priority).
		* A host that refuses the extra connection still gets a terminal: the fallback
		* is the shared connection, exactly the old behaviour.
		*/
		let conn;
		let dedicated = true;
		let grant;
		try {
			conn = await this.acquireShell(alias);
			this.holdIn(this.shellConns, alias);
		} catch (error) {
			dedicated = false;
			conn = await this.acquire(alias);
			this.hold(alias);
			if (!(error instanceof Error) || !isConnectionFailure(error)) console.warn("[dsh-remote-vs] dedicated PTY connection failed; using the shared one:", error);
			try {
				grant = await this.acquireSlot(alias, this.slots);
			} catch (slotError) {
				this.release(alias);
				throw slotError;
			}
		}
		let released = false;
		/** Give the hold (and, on the fallback, the shared slot) back exactly once: close, error and an open failure can all race, and a second release would hand a successor's grant out twice. */
		const releaseOnce = () => {
			if (released) return;
			released = true;
			if (dedicated) this.releaseIn(this.shellConns, alias);
			else {
				this.release(alias);
				if (grant !== void 0) this.releaseSlot(grant);
			}
		};
		try {
			const channel = await new Promise((resolve, reject) => {
				conn.shell({
					cols: opts.cols ?? 80,
					rows: opts.rows ?? 24,
					term: "xterm-256color"
				}, (error, stream) => {
					if (error !== void 0 && error !== null) reject(error);
					else resolve(stream);
				});
			});
			channel.once("close", releaseOnce);
			if (!dedicated) channel.once("error", releaseOnce);
			this.countChannel(dedicated ? this.shellConns : this.conns, alias, channel);
			this.markOk(alias);
			return channel;
		} catch (error) {
			releaseOnce();
			if (isConnectionFailure(error)) this.markError(alias, error);
			throw error;
		}
	}
	/**
	* The connection a SUBPROCESS channel should ride: the dedicated one, else the
	* shared one (recorded as the fallback).
	*
	* Same three-part shape as the monitor/forward/SFTP precedents: `quiet` on the
	* dial (a refused OPTIMIZATION says nothing about the shared link), its own
	* short budget ({@link PROC_DEDICATED_BUDGET_MS}) so an agent bash spawn never
	* waits out the 45 s connect watchdog for the extra link, and a cooldown
	* ({@link PROC_DEDICATED_BLOCK_MS}) so the next spawn does not pay it again. A
	* pooled dedicated connection is reused even inside the cooldown (an abandoned
	* dial may have succeeded after its deadline), and a success / `drop()` clears
	* the cooldown.
	*/
	async acquireProc(alias) {
		const pooled = this.procConns.get(alias);
		if (pooled !== void 0 && pooled.connecting === void 0) {
			this.procBlocked.delete(alias);
			this.procFallback.delete(alias);
			return {
				conn: pooled.conn,
				connMap: this.procConns,
				dedicated: true
			};
		}
		if (!this.procCoolingDown(alias)) {
			const generation = this.dropGenerations.get(alias) ?? 0;
			const dialing = this.acquireIn(this.procConns, alias, true);
			try {
				const conn = await withDeadline$1(dialing, PROC_DEDICATED_BUDGET_MS, `dedicated subprocess connection to ${alias} did not settle within ${PROC_DEDICATED_BUDGET_MS / 1e3}s`);
				this.procBlocked.delete(alias);
				this.procFallback.delete(alias);
				return {
					conn,
					connMap: this.procConns,
					dedicated: true
				};
			} catch (error) {
				dialing.catch(() => void 0);
				if ((this.dropGenerations.get(alias) ?? 0) !== generation) throw error;
				this.blockProc(alias, error);
			}
		}
		const conn = await this.acquire(alias);
		this.procFallback.add(alias);
		return {
			conn,
			connMap: this.conns,
			dedicated: false
		};
	}
	/** Is this alias's dedicated subprocess connection in its short cooldown? */
	procCoolingDown(alias) {
		const until = this.procBlocked.get(alias);
		if (until === void 0) return false;
		if (Date.now() >= until) {
			this.procBlocked.delete(alias);
			return false;
		}
		return true;
	}
	/** Park the dedicated subprocess connection for one alias and log the downgrade, once. */
	blockProc(alias, error) {
		this.procBlocked.set(alias, Date.now() + PROC_DEDICATED_BLOCK_MS);
		if (this.procFallbackNoted.has(alias)) return;
		this.procFallbackNoted.add(alias);
		const detail = error instanceof Error ? error.message : String(error ?? "");
		console.warn(`[dsh-remote-vs] dedicated subprocess connection to ${alias} failed; using the shared one:`, detail);
	}
	/**
	* Reserve one overflow slot BEFORE any `await`.
	*
	* The cap must be checked and taken atomically: three `execChannel` calls racing
	* into a full dedicated budget all read the same counter, and if the increment
	* happens after `acquire()`/`tryAcquireSlot()` they all pass the check — the
	* exact "four borrowed slots fill the shared table" shape the cap exists to
	* prevent. The caller rolls the reservation back if the channel does not open.
	*
	* Returns the host generation it was reserved in (undefined = cap reached).
	* `drop()` resets the counter for the NEXT host generation, so a release must
	* present the generation it reserved: an old overflow channel's release must
	* not decrement the new host's borrow count.
	*/
	reserveBorrow(alias) {
		const current = this.procBorrowed.get(alias) ?? 0;
		if (current >= PROC_OVERFLOW_LIMIT) return void 0;
		this.procBorrowed.set(alias, current + 1);
		return this.dropGenerations.get(alias) ?? 0;
	}
	/**
	* Give one overflow reservation back, only if it belongs to the current host
	* generation (idempotent by the caller's own guards).
	*/
	releaseBorrow(alias, generation) {
		if ((this.dropGenerations.get(alias) ?? 0) !== generation) return;
		const left = (this.procBorrowed.get(alias) ?? 1) - 1;
		if (left <= 0) this.procBorrowed.delete(alias);
		else this.procBorrowed.set(alias, left);
	}
	/**
	* Open one exec channel. The caller owns the channel lifecycle.
	*
	* These are the pool's LONG-LIVED channels: the subprocess runtime opens one for
	* every agent bash process (`p2/ssh-proc.ts`) and the archive download opens one
	* for a whole streaming transfer (`routes.ts`). They ride the DEDICATED
	* subprocess connection and spend its own budget, so four background shells can
	* no longer occupy the four shared exec slots that short commands poll on. A
	* channel that fell back spends the SHARED exec table instead — the budget
	* follows the connection the channel really rides, so the 9+1 ledger stays true
	* (`MaxSessions` counts channels per connection).
	*
	* OVERFLOW: the shell seam carries no foreground/background label — DSH starts
	* both through the same `ctx.shell.execute` — so the pool cannot reserve the
	* ninth channel for a foreground command. Instead, when the eight dedicated
	* slots are all held, a new channel borrows ONE shared exec slot WITHOUT
	* queueing (same accounting as a fallback channel), up to
	* {@link PROC_OVERFLOW_LIMIT} channels at once. That is what keeps a foreground
	* command runnable while eight background jobs are busy; the remaining shared
	* slots stay free for the short commands the lane split exists for. A channel
	* past the borrow cap (or with the shared table full too) waits on the dedicated
	* table, whose busy message names the long-lived channels.
	*/
	async execChannel(alias, command) {
		const lane = await this.acquireProc(alias);
		let conn = lane.conn;
		let connMap = lane.connMap;
		let dedicated = lane.dedicated;
		const hold = () => {
			this.holdIn(connMap, alias);
		};
		let grant;
		let overflowBorrowed = false;
		let borrowGeneration;
		if (dedicated) {
			const immediate = this.tryAcquireSlot(alias, this.procSlots);
			if (immediate !== void 0) {
				grant = immediate;
				hold();
			} else {
				let borrowed = false;
				const generation = this.reserveBorrow(alias);
				if (generation !== void 0) {
					try {
						const shared = await this.acquire(alias);
						const sharedGrant = this.tryAcquireSlot(alias, this.slots);
						if (sharedGrant !== void 0) {
							conn = shared;
							connMap = this.conns;
							dedicated = false;
							grant = sharedGrant;
							hold();
							overflowBorrowed = true;
							borrowGeneration = generation;
							borrowed = true;
						}
					} catch {}
					if (!borrowed) this.releaseBorrow(alias, generation);
				}
				if (!borrowed) {
					hold();
					try {
						grant = await this.acquireSlot(alias, this.procSlots);
					} catch (error) {
						this.releaseIn(connMap, alias);
						throw error;
					}
				}
			}
		} else {
			hold();
			try {
				grant = await this.acquireSlot(alias, this.slots);
			} catch (error) {
				this.releaseIn(connMap, alias);
				throw error;
			}
		}
		let released = false;
		/** Give the slot and the hold back exactly once (close and error may both fire). */
		const releaseOnce = () => {
			if (released) return;
			released = true;
			if (overflowBorrowed && borrowGeneration !== void 0) this.releaseBorrow(alias, borrowGeneration);
			this.releaseIn(connMap, alias);
			if (grant !== void 0) this.releaseSlot(grant);
		};
		try {
			const channel = await new Promise((resolve, reject) => {
				conn.exec(command, (error, stream) => {
					if (error !== void 0 && error !== null) reject(error);
					else resolve(stream);
				});
			});
			channel.once("close", releaseOnce);
			channel.once("error", releaseOnce);
			this.countChannel(connMap, alias, channel);
			if (!dedicated) this.markOk(alias);
			return channel;
		} catch (error) {
			releaseOnce();
			if (!dedicated && isConnectionFailure(error)) this.markError(alias, error);
			throw error;
		}
	}
	/**
	* Run a CONTROL command for a long-lived subprocess channel (today: the group
	* kill on cancel).
	*
	* It rides the SAME connection the channel rides — the dedicated subprocess one
	* when it is open, else the shared one — and stays outside every counted channel
	* budget. The dedicated connection deliberately keeps two of its `MaxSessions`
	* slots free for exactly this (see {@link PROC_CHANNEL_LIMIT}), and on the shared
	* connection the reserved `bare` slot is the equivalent. Both are enforced by
	* the bounded control lane (`runBare`): a kill that queued behind a full counted
	* budget was the original defect, and a kill storm must not walk past
	* `MaxSessions` either. A kill that finds the control lane busy queues for it
	* instead of being refused; if it still cannot land, `reportControl` says so
	* (the subprocess runtime ignores this promise's value, so silence would be a
	* lost cancel).
	*
	* It never dials the DEDICATED connection: if that link is not pooled (the
	* channel fell back, or it was idle-evicted) the control command rides the
	* shared connection's `bare` slot. The shared fallback below CAN dial the shared
	* connection when it is not open yet (a pure-agent host has only the dedicated
	* link up) — that dial is bounded by the normal connect watchdog, and a cancel
	* that waits for a dial is still strictly better than a cancel that never
	* reaches the remote process.
	*
	* FALLBACK: the dedicated link has two spare `MaxSessions` slots for these
	* channels, but "usually fits" is not "always fits". Two shapes can cost the
	* kill: a channel-open failure or a link blip (a CONNECTION-level failure), and
	* a proc control lane that stays wedged for `CONTROL_WAIT_MS` (both spare slots
	* held by long controls — the wait is bounded, so returning the failure would
	* mean the cancel never landed). A cancel that cannot reach the remote process
	* is worse than a cancel that rides the wrong connection, so BOTH shapes retry
	* ONCE on the shared connection's reserved control slot. That slot is its own
	* bound (shared: 9 counted + 1 control = 10) and it is the same host/ssh
	* session tree, so `kill -- -<pgid>` is just as valid there. A plain command
	* failure (kill's own non-zero exit) is returned as-is: retrying it would just
	* send the same signal twice. A host edit while queued is neither shape: it
	* reports instead of retrying, because the pgid belongs to the old host.
	*/
	async execControl(alias, command, opts = {}) {
		const started = Date.now();
		const proc = this.procConns.get(alias);
		if (proc !== void 0 && proc.connecting === void 0) try {
			const onProc = await this.withControlLane(alias, this.procConns, () => this.runExec(alias, command, {
				timeoutMs: opts.timeoutMs,
				bare: true
			}, this.procConns));
			if (onProc.error === void 0 || !isConnectionFailure(onProc.error)) return this.reportControl(alias, command, onProc);
		} catch (error) {
			if (!(error instanceof ControlLaneBusyError)) {
				const detail = error instanceof Error ? error.message : String(error);
				return this.reportControl(alias, command, {
					success: false,
					exitCode: null,
					timedOut: false,
					stdout: "",
					stderr: "",
					durationMs: Date.now() - started,
					error: detail
				});
			}
		}
		const fallback = await this.runBare(alias, command, {
			timeoutMs: opts.timeoutMs,
			bare: true
		}, this.conns);
		return this.reportControl(alias, command, fallback);
	}
	/**
	* Record a control command that did not succeed.
	*
	* `execControl`'s caller in `p2/ssh-proc.ts` fires it as `void ...catch(() =>
	* undefined)` and ignores the resolved value, so a refused channel-open or a
	* control-lane timeout used to vanish. The result is returned unchanged; this
	* only makes the failure visible. Transport errors, timeouts and a non-zero
	* `kill` exit (ESRCH/EPERM) are all reported.
	*/
	reportControl(alias, command, result) {
		if (result.success) return result;
		const detail = result.error ?? (result.timedOut ? "timed out" : result.stderr.trim() !== "" ? result.stderr.trim() : `exit ${String(result.exitCode)}`);
		console.warn(`[dsh-remote-vs] control command on ${alias} did not land: ${command}: ${detail}`);
		return result;
	}
	/**
	* Open one direct-tcpip channel to a TCP target reachable FROM the remote
	* host (`ssh -L` semantics). The caller owns the channel lifecycle.
	*
	* Deliberately NOT routed through `acquireSlot`: that table bounds the pool's
	* own request channels (exec / SFTP) and its ceiling leaves room for the
	* long-lived channels the pool does not count (PTY terminals, the subprocess
	* runtime, the helper). A local forward is the same kind of long-lived
	* channel, so the port panel keeps its own per-alias budget instead.
	*
	* A channel-open failure is NOT a connection failure: sshd answers
	* "administratively prohibited" when forwarding is forbidden and "connect
	* failed" when the remote port is closed — both on a perfectly healthy link,
	* and painting the connection chip red for either would send the user to
	* debug their network. Real transport failures still arrive through the
	* pooled connection's own close/error events.
	*/
	async forwardOut(alias, dstHost, dstPort, srcPort = 0, opts = {}) {
		/**
		* Prefer the DEDICATED forward connection (see `forwardConns`). A host that
		* refuses the extra connection still forwards: the fallback is the shared
		* connection, i.e. exactly the old behaviour. The downgrade is logged once per
		* alias — a browser opens several forward channels per page, and one warning
		* per server refusal is information while one per channel is noise.
		*
		* Two short-circuits keep that preference from costing time:
		* - a recent refusal/timeout parks the alias for {@link FORWARD_DEDICATED_BLOCK_MS},
		*   so the next channel goes straight to the shared connection;
		* - while a dedicated dial is already in flight, a second channel rides the
		*   shared connection instead of waiting for the same handshake (it can only
		*   be used by ONE `acquireIn` caller anyway).
		*/
		let conn;
		let dedicated = opts.dedicated !== false;
		const pooledForward = this.forwardConns.get(alias);
		const pooledForwardReady = pooledForward !== void 0 && pooledForward.connecting === void 0;
		if (dedicated && !pooledForwardReady && this.forwardCoolingDown(alias)) dedicated = false;
		if (dedicated && this.forwardConns.get(alias)?.connecting !== void 0) dedicated = false;
		if (dedicated) try {
			conn = await this.acquireForward(alias);
			this.holdIn(this.forwardConns, alias);
			this.forwardBlocked.delete(alias);
		} catch (error) {
			dedicated = false;
			this.blockForward(alias, error);
			conn = await this.acquire(alias);
			this.hold(alias);
		}
		else {
			conn = await this.acquire(alias);
			this.hold(alias);
		}
		/**
		* What the channel-open callback does after the deadline already answered.
		*
		* ssh2 has no channel-open timeout (see `openSession`'s note), so the
		* deadline above can fire while the callback is still in flight. Without
		* this flag a late success would hand back a channel nobody owns — a
		* direct-tcpip that outlives every reference to it. The late channel is
		* closed here instead, and no `close`→`release` handler is attached to it
		* (the hold was already released by the timeout path).
		*/
		let settled = false;
		try {
			const channel = await withDeadline$1(new Promise((resolve, reject) => {
				conn.forwardOut("127.0.0.1", srcPort, dstHost, dstPort, (error, stream) => {
					if (settled) {
						if (error === void 0 || error === null) try {
							stream.close();
						} catch {}
						return;
					}
					settled = true;
					if (error !== void 0 && error !== null) reject(error);
					else resolve(stream);
				});
			}), CONTROL_TIMEOUT_MS, `forwarding channel to ${dstHost}:${dstPort} did not open within ${CONTROL_TIMEOUT_MS / 1e3}s`);
			channel.once("close", () => {
				if (dedicated) this.releaseIn(this.forwardConns, alias);
				else this.release(alias);
			});
			this.countChannel(dedicated ? this.forwardConns : this.conns, alias, channel);
			if (!dedicated) this.markOk(alias);
			return {
				channel,
				dedicated
			};
		} catch (error) {
			settled = true;
			if (dedicated) this.releaseIn(this.forwardConns, alias);
			else this.release(alias);
			/**
			* NO `markError` here — deliberately.
			*
			* ssh2 reports EVERY direct-tcpip failure as
			* `(SSH) Channel open failure: <reason>`, and the pool's
			* `CONNECTION_ERROR_RE` matches `channel open fail`. A closed remote port or
			* `AllowTcpForwarding no` therefore LOOKS like a transport failure and used
			* to paint the connection chip red (sending the user to debug a healthy
			* network, and putting the editor into read-only). The function's contract
			* is the opposite: a channel-open refusal is the RULE's failure
			* (`forward.lastError`), while real transport failures surface through the
			* pooled connection's own close/error events.
			*/
			throw error;
		}
	}
	/**
	* Is this alias's dedicated forward connection in its short cooldown?
	*
	* Expired entries are dropped eagerly so the map cannot grow per alias forever.
	*/
	forwardCoolingDown(alias) {
		const until = this.forwardBlocked.get(alias);
		if (until === void 0) return false;
		if (Date.now() >= until) {
			this.forwardBlocked.delete(alias);
			return false;
		}
		return true;
	}
	/** Park the dedicated connection for one alias and log the downgrade, once. */
	blockForward(alias, error) {
		this.forwardBlocked.set(alias, Date.now() + FORWARD_DEDICATED_BLOCK_MS);
		this.noteForwardFallback(alias, error);
	}
	/** Log one alias's forward downgrade to the shared connection, once. */
	noteForwardFallback(alias, error) {
		if (this.forwardFallbackNoted.has(alias)) return;
		this.forwardFallbackNoted.add(alias);
		const detail = error instanceof Error ? error.message : String(error ?? "");
		console.warn(`[dsh-remote-vs] dedicated forward connection to ${alias} failed; using the shared one:`, detail);
	}
	/** Run one callback with a fresh SFTP session (closed afterwards). */
	async withSftp(alias, fn, opts = {}) {
		const lane = await this.acquireSftp(alias);
		const slots = this.laneSlots(lane.lane);
		const connMap = this.laneConns(lane.lane);
		const grant = await this.acquireSlot(alias, slots);
		this.holdIn(connMap, alias);
		try {
			const sftp = await this.openSession(lane.conn, alias, connMap);
			try {
				const limit = opts.timeoutMs ?? SFTP_OP_TIMEOUT_MS;
				const result = limit <= 0 ? await fn(sftp) : await withDeadline$1(fn(sftp), limit, `SFTP operation timed out after ${limit / 1e3}s`);
				this.markOk(alias);
				return result;
			} finally {
				try {
					sftp.end();
				} catch {}
			}
		} catch (error) {
			this.noteOpFailure(alias, error);
			throw error;
		} finally {
			this.releaseIn(connMap, alias);
			this.releaseSlot(grant);
		}
	}
	/**
	* Run one bulk-transfer callback with a dedicated SFTP session, plus extra
	* channel windows on demand (`addChannel`).
	*
	* Why extra channels: ssh2 (Channel.js `MAX_WINDOW`) and OpenSSH cap ONE SSH
	* channel's window at 2 MiB, so a single channel can never hold 8 MiB of READs
	* in flight however much concurrency the caller asks for; the rest queue
	* client-side. Each extra session is another 2 MiB window. Measured against a
	* real host (96 MiB file, 256 KiB chunks, same total concurrency):
	* 1 channel 28.6 MiB/s, 2 channels 46.1, 4 channels 51.3 — two channels take
	* most of the gain, four cost twice the channels for little more. Uploads
	* showed no such gain (server-side write bound: 46.0 → 50.4 MiB/s), so only
	* downloads spread out.
	*
	* `addChannel` is best-effort and late on purpose: a small download must not
	* pay for a second channel, so the caller opens one only after it has the
	* size. It never queues for a channel slot (a 30 s wait would stall a body that
	* is already streaming) and a late call after the callback settled is a no-op.
	* Every session opened here is closed, and every slot/hold released, when the
	* callback settles — including a partially successful `addChannel`.
	*
	* There is no wall-clock deadline of its own: streaming is progress-bounded by
	* the caller, and the caller also bounds the one-shot SFTP calls it makes
	* around the stream (metadata phase, optional channel opens), because nothing
	* there produces progress to watch.
	*/
	async withTransferSftp(alias, fn) {
		const sessions = [];
		/** Every slot lease this transfer took (from the lane's own table). */
		const grants = [];
		let holds = 0;
		/** Which lane the transfer got; undefined until the acquisition succeeded. */
		let lane;
		/** Set when the callback settles: a late `addChannel` must not leak resources. */
		let closed = false;
		try {
			const lease = await this.acquireSftp(alias);
			lane = lease.lane;
			const slotTable = this.laneSlots(lease.lane);
			const connMap = this.laneConns(lease.lane);
			grants.push(await this.acquireSlot(alias, slotTable));
			this.holdIn(connMap, alias);
			holds += 1;
			sessions.push(await this.openSession(lease.conn, alias, connMap));
			const addChannel = async () => {
				if (closed) return void 0;
				const extraGrant = this.tryAcquireSlot(alias, slotTable);
				if (extraGrant === void 0) return void 0;
				grants.push(extraGrant);
				this.holdIn(connMap, alias);
				holds += 1;
				try {
					const extra = await this.openSession(lease.conn, alias, connMap);
					if (closed) {
						try {
							extra.end();
						} catch {}
						return;
					}
					sessions.push(extra);
					return extra;
				} catch {
					return;
				}
			};
			const result = await fn(sessions[0], addChannel);
			this.markOk(alias);
			return result;
		} catch (error) {
			this.noteOpFailure(alias, error);
			throw error;
		} finally {
			closed = true;
			for (const session of sessions) try {
				session.end();
			} catch {}
			if (lane !== void 0) {
				for (let i = 0; i < holds; i += 1) this.releaseIn(this.laneConns(lane), alias);
				for (const grant of grants) this.releaseSlot(grant);
			}
		}
	}
	/**
	* Run one callback on this alias's long-lived BROWSE SFTP session.
	*
	* Why: every list/stat/read used to open its own SFTP session, which is a
	* whole channel-open round trip BEFORE the operation's own round trip. A single
	* folder open is one list plus a stat per entry the explorer probes, and the
	* panel's revision refresh re-lists every open directory, so that open/close
	* churn sat directly on the click-to-pixels path. The session is shared by
	* every browse request for the alias; ssh2 multiplexes concurrent requests
	* over one channel by packet id (the same request map fastGet/fastPut use).
	*
	* Only read-only browse operations use it (`RemoteFiles.list/stat/read`):
	* writes, uploads and downloads keep their own short-lived session, so a
	* mutation never inherits a channel that a previous request may have left in
	* an odd state.
	*
	* The session holds one channel slot and one connection hold while it exists,
	* which is what a per-request session took too, so peak channel usage against
	* the server's MaxSessions does not change. The trade-off is that the slot
	* stays PARKED for up to `BROWSE_IDLE_MS` after the last request: the extras a
	* bulk transfer asks for use `tryAcquireSlot`, so they never wait on it.
	*/
	async withBrowseSftp(alias, fn, opts = {}) {
		let lease;
		try {
			lease = await this.leaseBrowse(alias);
		} catch (error) {
			this.noteOpFailure(alias, error);
			throw error;
		}
		const limit = opts.timeoutMs ?? SFTP_OP_TIMEOUT_MS;
		try {
			const result = limit <= 0 ? await fn(lease.sftp) : await withDeadline$1(fn(lease.sftp), limit, `SFTP operation on ${alias} timed out after ${limit / 1e3}s`);
			this.markOk(alias);
			return result;
		} catch (error) {
			if (error instanceof DeadlineError) lease.state.stale = true;
			else this.noteOpFailure(alias, error);
			throw error;
		} finally {
			this.touchBrowse(alias, lease.state);
		}
	}
	/** Upload one local file to an absolute remote path (parallel fastPut). */
	async putFile(alias, localPath, remotePath) {
		await this.withSftp(alias, async (sftp) => {
			await new Promise((resolve, reject) => {
				let settled = false;
				let timer;
				const finish = (error) => {
					if (settled) return;
					settled = true;
					if (timer !== void 0) clearTimeout(timer);
					if (error === void 0) resolve();
					else reject(error);
				};
				const arm = () => {
					if (timer !== void 0) clearTimeout(timer);
					timer = setTimeout(() => {
						try {
							sftp.end();
						} catch {}
						finish(/* @__PURE__ */ new Error(`SFTP upload stalled: no progress for ${UPLOAD_IDLE_MS / 1e3}s`));
					}, UPLOAD_IDLE_MS);
					timer.unref?.();
				};
				arm();
				sftp.fastPut(localPath, remotePath, {
					concurrency: 64,
					chunkSize: 256 * 1024,
					step: () => {
						arm();
					}
				}, (error) => {
					finish(error === void 0 || error === null ? void 0 : new Error(error.message));
				});
			});
		}, { timeoutMs: 0 });
	}
	/**
	* Open one SFTP session under its own deadline.
	*
	* ssh2 has no channel-open timeout: a server that never answers leaves this
	* promise pending forever, which pins the connection's hold count and blocks
	* idle re-arming (the "SSH looks dead" symptom) while the HTTP request hangs.
	*
	* The deadline is spelled out here instead of wrapped around the promise
	* because the ANSWER can arrive after it: `conn.sftp`'s callback is the only
	* place that can still see the session, and a late one would otherwise leak a
	* server-side channel that no slot or hold accounts for (the caller has long
	* returned its own and moved on).
	*
	* `alias`/`map` name the connection the session rides, so the channel it holds
	* is counted on the right lane (see `countChannel`).
	*/
	openSession(conn, alias, map) {
		return new Promise((resolve, reject) => {
			let settled = false;
			const timer = setTimeout(() => {
				if (settled) return;
				settled = true;
				reject(new DeadlineError(`SFTP session open timed out after ${SFTP_OP_TIMEOUT_MS / 1e3}s`));
			}, SFTP_OP_TIMEOUT_MS);
			timer.unref?.();
			const finish = (error, session) => {
				if (settled) {
					try {
						session?.end();
					} catch {}
					return;
				}
				settled = true;
				clearTimeout(timer);
				if (error !== void 0 && error !== null) {
					reject(error);
					return;
				}
				this.countChannel(map, alias, session);
				resolve(session);
			};
			try {
				conn.sftp((error, session) => finish(error, session));
			} catch (error) {
				finish(error);
			}
		});
	}
	/**
	* Take the browse channel for one operation (open it on first use).
	*
	* The returned lease counts as one in-flight operation; the caller's `finally`
	* calls touchBrowse(). An open failure takes neither a slot nor a hold, so a
	* failed host does not leave the pool's accounting skewed.
	*/
	async leaseBrowse(alias) {
		const state = this.browseState(alias);
		if (state.stale) {
			this.evictBrowse(alias, state);
			return this.leaseBrowse(alias);
		}
		if (state.idle !== void 0) {
			clearTimeout(state.idle);
			state.idle = void 0;
		}
		if (state.session !== void 0) {
			state.active += 1;
			return {
				state,
				sftp: state.session
			};
		}
		if (state.opening === void 0) state.opening = this.openBrowse(alias, state);
		const opening = state.opening;
		try {
			const sftp = await opening;
			state.active += 1;
			return {
				state,
				sftp
			};
		} finally {
			if (state.opening === opening) state.opening = void 0;
		}
	}
	/**
	* Open the browse session: a channel slot + a connection hold + the SFTP
	* session itself, all released together by evictBrowse().
	*
	* The lane is chosen HERE, once per session, and recorded on the state: the
	* eviction path must give the slot and the hold back to the connection that
	* actually served the session (dedicated SFTP, or the shared fallback).
	*/
	async openBrowse(alias, state) {
		const lane = await this.acquireSftp(alias);
		state.lane = lane.lane;
		const slots = this.laneSlots(lane.lane);
		const connMap = this.laneConns(lane.lane);
		if (this.browsed.get(alias) !== state) throw new Error(`host ${alias} was disconnected while opening the browse session`);
		const slotGrant = await this.acquireSlot(alias, slots);
		if (this.browsed.get(alias) !== state) {
			this.releaseSlot(slotGrant);
			throw new Error(`host ${alias} was disconnected while opening the browse session`);
		}
		state.slotGrant = slotGrant;
		this.holdIn(connMap, alias);
		state.leased = true;
		try {
			const sftp = await this.openSession(lane.conn, alias, connMap);
			if (this.browsed.get(alias) !== state || !state.leased) {
				try {
					sftp.end();
				} catch {}
				throw new Error(`host ${alias} was disconnected while opening the browse session`);
			}
			state.session = sftp;
			sftp.on("close", () => {
				if (state.session !== sftp) return;
				state.session = void 0;
				this.evictBrowse(alias, state);
			});
			return sftp;
		} catch (error) {
			this.evictBrowse(alias, state);
			throw error;
		}
	}
	/** One completed browse operation: idle-close the channel when it is unused. */
	touchBrowse(alias, state) {
		if (state.active > 0) state.active -= 1;
		if (state.active > 0) return;
		if (state.stale) {
			this.evictBrowse(alias, state);
			return;
		}
		if (state.idle !== void 0) clearTimeout(state.idle);
		state.idle = setTimeout(() => {
			state.idle = void 0;
			if (state.active === 0) this.evictBrowse(alias, state);
		}, BROWSE_IDLE_MS);
		state.idle.unref?.();
	}
	/**
	* Close the browse session and give its slot and hold back. Idempotent; every
	* way the session can end (idle, open failure, channel close, connection drop)
	* goes through here so the accounting cannot drift.
	*
	* `expected` ties the eviction to ONE session object: a timer or a channel
	* `close` event that fires after the state was already replaced must not close
	* its successor. Callers that end the connection (drop/dispose) omit it.
	*/
	evictBrowse(alias, expected) {
		const state = this.browsed.get(alias);
		if (state === void 0) return;
		if (expected !== void 0 && state !== expected) return;
		this.browsed.delete(alias);
		if (state.idle !== void 0) {
			clearTimeout(state.idle);
			state.idle = void 0;
		}
		const session = state.session;
		state.session = void 0;
		if (session !== void 0) try {
			session.end();
		} catch {}
		if (state.leased) {
			state.leased = false;
			this.releaseIn(this.laneConns(state.lane), alias);
			if (state.slotGrant !== void 0) {
				this.releaseSlot(state.slotGrant);
				state.slotGrant = void 0;
			}
		}
	}
	browseState(alias) {
		const existing = this.browsed.get(alias);
		if (existing !== void 0) return existing;
		const created = {
			session: void 0,
			opening: void 0,
			active: 0,
			stale: false,
			leased: false,
			slotGrant: void 0,
			lane: "shared",
			idle: void 0
		};
		this.browsed.set(alias, created);
		return created;
	}
	/**
	* Take one channel slot for `alias` on the budget `slots` names, waiting FIFO
	* when the limit is reached. The wait is bounded: waiting forever behind a peer
	* that never finishes is worse than a readable error naming the cause.
	*
	* `slots` defaults to the SHARED connection's exec budget — the table every
	* caller meant before the lanes existed; dedicated-lane callers pass theirs.
	*
	* Returns a {@link SlotGrant} bound to the exact `Slots` object the slot came
	* from; the caller MUST release that grant (not look the row up by alias), so
	* a `drop()` + redial in between cannot make an old holder decrement or hand a
	* slot to the successor generation's table.
	*
	* `signal` is the exec route's M-06 cancel handle: an abort marks the waiter
	* as taken, splices it out of the FIFO and rejects immediately instead of
	* sitting out CHANNEL_WAIT_MS. The grant/handover path is unchanged and every
	* existing caller simply omits it.
	*/
	async acquireSlot(alias, slots = this.slots, signal) {
		const { limit, noun } = this.budgetOf(slots);
		const state = this.slotState(alias, slots);
		if (state.active < limit) {
			state.active += 1;
			return {
				alias,
				slots,
				state
			};
		}
		const generation = this.dropGenerations.get(alias) ?? 0;
		await new Promise((resolve, reject) => {
			const waiter = {
				granted: false,
				resolve,
				reject,
				timer: void 0
			};
			waiter.timer = setTimeout(() => {
				if (waiter.granted) return;
				waiter.granted = true;
				const index = state.queue.indexOf(waiter);
				if (index >= 0) state.queue.splice(index, 1);
				reject(/* @__PURE__ */ new Error(`remote host ${alias} is busy: ${limit} ${noun} already hold channels (this one waited ${CHANNEL_WAIT_MS / 1e3}s — retry once the earlier work finishes)`));
			}, CHANNEL_WAIT_MS);
			waiter.timer.unref?.();
			state.queue.push(waiter);
			if (signal !== void 0) {
				const onAbort = () => {
					if (waiter.granted) return;
					waiter.granted = true;
					const index = state.queue.indexOf(waiter);
					if (index >= 0) state.queue.splice(index, 1);
					if (waiter.timer !== void 0) clearTimeout(waiter.timer);
					reject(/* @__PURE__ */ new Error("cancelled by user"));
				};
				if (signal.aborted) onAbort();
				else signal.addEventListener("abort", onAbort, { once: true });
			}
		});
		if ((this.dropGenerations.get(alias) ?? 0) !== generation) throw new Error(`remote host ${alias} changed while waiting for a channel slot (retry the operation)`);
		return {
			alias,
			slots,
			state
		};
	}
	/**
	* The ceiling and the wording of one budget.
	*
	* The TABLE is the budget's identity: a caller that hands in a table gets that
	* budget's own ceiling AND its own nouns, so a full network lane says "2
	* network operations already hold channels" and a full git lane says "2 git
	* commands already hold channels" instead of borrowing the exec sentence — a
	* user reading "5 operations" about a two-slot lane would go looking for
	* operations that do not exist. A new budget is described here, once.
	*/
	budgetOf(slots) {
		if (slots === this.netSlots) return {
			limit: NET_CHANNEL_LIMIT,
			noun: "network operations"
		};
		if (slots === this.gitSlots) return {
			limit: GIT_CHANNEL_LIMIT,
			noun: "git commands"
		};
		if (slots === this.monitorSlots) return {
			limit: MONITOR_CHANNEL_LIMIT,
			noun: "monitor samples"
		};
		if (slots === this.procSlots) return {
			limit: PROC_CHANNEL_LIMIT,
			noun: "agent-shell sessions"
		};
		if (slots === this.sftpSlots) return {
			limit: SFTP_CHANNEL_LIMIT,
			noun: "operations"
		};
		return {
			limit: CHANNEL_LIMIT,
			noun: "operations"
		};
	}
	/**
	* Take one channel slot only if one is free RIGHT NOW; never queue.
	*
	* Optional work (a bulk transfer's second channel) must not wait behind
	* `CHANNEL_WAIT_MS` of other operations: a "best effort" extra channel that
	* delays the body of an already-streaming download by 30 s is worse than the
	* one channel the transfer would have used anyway. A queued waiter also blocks
	* the attempt on purpose — it has been waiting longer, and stealing its slot
	* would just move the wait.
	*
	* Returns the grant the caller must pass back to `releaseSlot` (undefined when
	* nothing was taken).
	*/
	tryAcquireSlot(alias, slots = this.slots) {
		const { limit } = this.budgetOf(slots);
		const state = this.slotState(alias, slots);
		if (state.active >= limit || state.queue.length > 0) return void 0;
		state.active += 1;
		return {
			alias,
			slots,
			state
		};
	}
	/** Reject every queued slot waiter of one alias (called by `drop`). */
	rejectSlotWaiters(alias, slots) {
		const state = slots.get(alias);
		if (state === void 0) return;
		for (const waiter of state.queue.splice(0)) {
			if (waiter.granted) continue;
			waiter.granted = true;
			if (waiter.timer !== void 0) clearTimeout(waiter.timer);
			waiter.reject(/* @__PURE__ */ new Error(`remote host ${alias} changed while waiting for a channel slot (retry the operation)`));
		}
	}
	/**
	* Give a slot back to the budget it was granted from, handing it straight to
	* that row's longest waiter.
	*
	* Identity, not alias lookup: after `drop()` the alias' row has been replaced
	* (or is absent) and the grant's `state` is the ORPHANED old row. Decrementing
	* that old row is correct (its in-flight channels are ending with the old
	* connection) and it must never `shift` a waiter off the successor's row or
	* delete the successor's row. The map cleanup only fires when the map still
	* points at the same object — an old row that reaches zero simply disappears
	* with its last reference.
	*/
	releaseSlot(grant) {
		const { alias, slots, state } = grant;
		const waiter = state.queue.shift();
		if (waiter !== void 0) {
			if (waiter.timer !== void 0) clearTimeout(waiter.timer);
			waiter.granted = true;
			waiter.resolve();
			return;
		}
		if (state.active > 0) state.active -= 1;
		if (state.active === 0 && slots.get(alias) === state) slots.delete(alias);
	}
	slotState(alias, slots) {
		const existing = slots.get(alias);
		if (existing !== void 0) return existing;
		const created = {
			active: 0,
			queue: []
		};
		slots.set(alias, created);
		return created;
	}
	/** The control-lane ceiling for one connection class (see {@link SHARED_CONTROL_LIMIT}). */
	controlLimit(connMap) {
		return connMap === this.procConns ? PROC_CONTROL_LIMIT : 1;
	}
	/** The control-lane row for (connection map, alias). */
	controlState(connMap, alias) {
		let gates = this.controlGates.get(connMap);
		if (gates === void 0) {
			gates = /* @__PURE__ */ new Map();
			this.controlGates.set(connMap, gates);
		}
		let gate = gates.get(alias);
		if (gate === void 0) {
			gate = {
				active: 0,
				queue: []
			};
			gates.set(alias, gate);
		}
		return {
			gate,
			gates
		};
	}
	/**
	* Take one control-lane slot without waiting; undefined when the lane is busy.
	* Used by the setsid probe: a probe is an optimization and must not queue a
	* user operation behind a kill window — when the lane is busy it stands down
	* (false, not cached) and the command runs unwrapped until the next exec.
	*/
	tryAcquireControl(alias, connMap) {
		const { gate } = this.controlState(connMap, alias);
		if (gate.active >= this.controlLimit(connMap) || gate.queue.length > 0) return void 0;
		gate.active += 1;
		return gate;
	}
	/**
	* Take one control-lane slot, queueing FIFO for it when the lane is full.
	* Used by group kills / execControl: these must never be refused, so they wait
	* up to {@link CONTROL_WAIT_MS} rather than open a channel past `MaxSessions`.
	*/
	async acquireControl(alias, connMap) {
		const immediate = this.tryAcquireControl(alias, connMap);
		if (immediate !== void 0) return immediate;
		const { gate } = this.controlState(connMap, alias);
		const generation = this.dropGenerations.get(alias) ?? 0;
		await new Promise((resolve, reject) => {
			const waiter = {
				granted: false,
				resolve,
				reject,
				timer: void 0
			};
			waiter.timer = setTimeout(() => {
				if (waiter.granted) return;
				waiter.granted = true;
				const index = gate.queue.indexOf(waiter);
				if (index >= 0) gate.queue.splice(index, 1);
				reject(new ControlLaneBusyError(`remote host ${alias} is busy: the control channel lane did not free up within ${CONTROL_WAIT_MS / 1e3}s`));
			}, CONTROL_WAIT_MS);
			waiter.timer.unref?.();
			gate.queue.push(waiter);
		});
		if ((this.dropGenerations.get(alias) ?? 0) !== generation) throw new Error(`remote host ${alias} changed while waiting for a control channel`);
		return gate;
	}
	/** Hand a control-lane slot to the longest-queued kill, or give it back. */
	releaseControl(connMap, alias, gate) {
		const waiter = gate.queue.shift();
		if (waiter !== void 0) {
			if (waiter.timer !== void 0) clearTimeout(waiter.timer);
			waiter.granted = true;
			waiter.resolve();
			return;
		}
		if (gate.active > 0) gate.active -= 1;
		if (gate.active !== 0) return;
		const gates = this.controlGates.get(connMap);
		if (gates?.get(alias) === gate) gates.delete(alias);
	}
	/** Reject every queued control waiter of one alias and forget its lane row (called by `drop`). */
	rejectControlWaiters(alias, connMap) {
		const gates = this.controlGates.get(connMap);
		const gate = gates?.get(alias);
		if (gate === void 0) return;
		for (const waiter of gate.queue.splice(0)) {
			if (waiter.granted) continue;
			waiter.granted = true;
			if (waiter.timer !== void 0) clearTimeout(waiter.timer);
			waiter.reject(/* @__PURE__ */ new Error(`remote host ${alias} changed while waiting for a control channel (retry the operation)`));
		}
		gates?.delete(alias);
	}
	/**
	* Whether this alias offers a util-linux-style `setsid --wait` — the only
	* shape that both detaches the command into its own session AND reports its
	* exit code (p2/ssh-proc.ts:7-21 learned that plain `setsid` double-forks and
	* the channel then reports the wrapper's exit 0, which would turn every exit
	* fact into fiction). The probe also verifies status propagation, so a broken
	* setsid fails it instead of quietly corrupting exit codes.
	*
	* Probed once per alias: the probe is a whole extra channel, and exec is the
	* hot path (SCM polling, search, agent tools). A remote without a compatible
	* setsid keeps the pre-existing behaviour, where a timeout can only close the
	* channel, and says so in the log.
	*
	* The capability is a property of the HOST, not of one link, so the probe may
	* ride any pooled connection: a monitor sample probes over its own dedicated
	* connection instead of waking the shared one (otherwise "monitoring only"
	* would still dial a second connection per host on the first sample).
	*
	* Only SUCCESS is remembered. A failed probe means "this host has no
	* setsid OR this one call did not get through", and folding the second case
	* into the first would be permanent: a single transient blip — a dropped
	* connection, a 15 s probe timeout on a slow link — would silently switch the
	* alias to the unwrapped path for the rest of the process, i.e. quietly
	* disable the kill this wrapper exists to perform. Every other backoff in
	* this codebase retries rather than blacklisting; so does this one now.
	*/
	supportsSetsid(alias, connMap = this.conns) {
		const cached = this.setsidProbes.get(alias);
		if (cached !== void 0) return cached;
		const probe = this.probeSetsid(alias, connMap);
		this.setsidProbes.set(alias, probe);
		probe.then((supported) => {
			if (!supported && this.setsidProbes.get(alias) === probe) this.setsidProbes.delete(alias);
		});
		return probe;
	}
	/** The one-shot `setsid` probe, under the control lane (non-blocking). */
	async probeSetsid(alias, connMap) {
		const gate = this.tryAcquireControl(alias, connMap);
		if (gate === void 0) return false;
		try {
			return (await this.runExec(alias, SETSID_PROBE, {
				timeoutMs: CONTROL_TIMEOUT_MS,
				bare: true
			}, connMap)).stdout.includes(SETSID_PROBE_MARK);
		} catch {
			return false;
		} finally {
			this.releaseControl(connMap, alias, gate);
		}
	}
	/** Hold the connection against idle eviction (balanced by release). */
	hold(alias) {
		this.holdIn(this.conns, alias);
	}
	holdIn(map, alias) {
		const pooled = map.get(alias);
		if (pooled === void 0) return;
		pooled.held += 1;
		pooled.lastUse = Date.now();
		if (pooled.timer !== void 0) {
			clearTimeout(pooled.timer);
			pooled.timer = void 0;
		}
	}
	release(alias) {
		this.releaseIn(this.conns, alias);
	}
	/**
	* Count one SSH channel that is now open on a pooled connection, and give the
	* number back when the channel closes.
	*
	* `held` is NOT this number (see `Pooled.channels`): a jump tunnel pins the
	* jump host twice for its single channel, and `stats()` reports both, so the
	* monitor page never prints a hold count as a channel count. The close listener
	* mutates the entry OBJECT it was registered on, so a channel that outlives its
	* entry cannot decrement the counter of a successor entry.
	*
	* The entry is looked up when the channel is COUNTED, so a session that answers
	* pathologically late (after `drop()` and a fresh dial) is charged to the
	* successor entry and given back when it closes. Accepted: the window needs a
	* reply that outlives a host edit, the number is diagnostic, and the pair is
	* still symmetric (one increment, one decrement).
	*/
	countChannel(map, alias, channel) {
		const pooled = map.get(alias);
		if (pooled === void 0 || typeof channel.on !== "function") return;
		pooled.channels = (pooled.channels ?? 0) + 1;
		let counted = true;
		channel.on("close", () => {
			if (!counted) return;
			counted = false;
			if (pooled.channels > 0) pooled.channels -= 1;
		});
	}
	/**
	* Give one connection hold back.
	*
	* Holds are attributed to the OLDEST outstanding entry of this (map, alias),
	* not blindly to `map.get(alias)`: `drop()` and a link close evict a `Pooled`
	* entry while operations still hold it, and a successor entry for the same
	* alias starts at zero. Retired entries stay on a small ledger until their
	* holds drain (see `evictFrom`), so an old holder's release decrements the old
	* entry (or an older one), never the successor's count — a successor's hold
	* can only be decremented by a release after every older hold is gone, so it
	* can never be undercounted (and idle-evicted while a user still holds it).
	*/
	releaseIn(map, alias) {
		const retired = this.oldestRetiredHold(map, alias);
		if (retired !== void 0) {
			if (retired.held > 0) retired.held -= 1;
			retired.lastUse = Date.now();
			if (retired.held === 0) this.dropRetiredHold(map, alias, retired);
			return;
		}
		const pooled = map.get(alias);
		if (pooled === void 0) return;
		if (pooled.held > 0) pooled.held -= 1;
		pooled.lastUse = Date.now();
		if (pooled.held > 0) return;
		this.armIdle(map, alias, pooled);
	}
	/** Arm the 30-minute idle eviction for an entry with no live holds. */
	armIdle(map, alias, pooled) {
		if (pooled.timer !== void 0) clearTimeout(pooled.timer);
		pooled.timer = setTimeout(() => this.evictFrom(map, alias), IDLE_MS);
		if (typeof pooled.timer === "object" && "unref" in pooled.timer) pooled.timer.unref();
	}
	/** Remember an entry evicted while operations still held it (see `releaseIn`). */
	rememberRetiredHold(map, alias, pooled) {
		if (pooled.held <= 0) return;
		let byAlias = this.retiredHolds.get(map);
		if (byAlias === void 0) {
			byAlias = /* @__PURE__ */ new Map();
			this.retiredHolds.set(map, byAlias);
		}
		const list = byAlias.get(alias);
		if (list === void 0) byAlias.set(alias, [pooled]);
		else list.push(pooled);
	}
	/** The oldest retired entry of this (map, alias) that still has an outstanding hold. */
	oldestRetiredHold(map, alias) {
		const list = this.retiredHolds.get(map)?.get(alias);
		if (list === void 0) return void 0;
		for (const entry of list) if (entry.held > 0) return entry;
	}
	/** Remove a drained retired entry from the ledger. */
	dropRetiredHold(map, alias, pooled) {
		const byAlias = this.retiredHolds.get(map);
		const list = byAlias?.get(alias);
		if (byAlias === void 0 || list === void 0) return;
		const index = list.indexOf(pooled);
		if (index >= 0) list.splice(index, 1);
		if (list.length === 0) byAlias.delete(alias);
	}
	async acquire(alias) {
		return this.acquireIn(this.conns, alias);
	}
	/** `acquire` for the dedicated PTY connection map. */
	async acquireShell(alias) {
		return this.acquireIn(this.shellConns, alias);
	}
	/**
	* `acquire` for the dedicated port-forward connection map.
	*
	* `quiet`: a dedicated forward connection is an OPTIMIZATION. If the server
	* refuses it (MaxStartups, `MaxSessions`, a per-source limit) the forward still
	* works over the shared connection, so the shared link is healthy — painting
	* the connection chip red here would send the user to debug a network that is
	* fine (and `forwardOut` reports the rule's own error separately).
	*
	* The dial also gets its OWN short budget ({@link FORWARD_DEDICATED_BUDGET_MS}):
	* a server that silently drops the extra connection would otherwise make every
	* forward channel wait the full connect watchdog before falling back. The
	* abandoned dial keeps running — if it eventually succeeds the connection is
	* pooled and the next channel uses it; its failure is already handled inside
	* `acquireIn`.
	*/
	async acquireForward(alias) {
		const dialing = this.acquireIn(this.forwardConns, alias, true);
		try {
			return await withDeadline$1(dialing, FORWARD_DEDICATED_BUDGET_MS, `dedicated forward connection to ${alias} did not settle within ${FORWARD_DEDICATED_BUDGET_MS / 1e3}s`);
		} catch (error) {
			dialing.catch(() => void 0);
			throw error;
		}
	}
	/**
	* Take the connection a FILE operation should ride: the dedicated SFTP one,
	* else the shared one (recorded as the fallback).
	*
	* Same three-part shape as the PTY/forward precedents, for the same reasons:
	*
	* 1. `quiet` on the dial — a dedicated connection is an optional isolation, so
	*    the server refusing it (MaxStartups, a per-user limit) says nothing about
	*    the shared link and must not paint the connection chip red.
	* 2. A short own budget ({@link SFTP_DEDICATED_BUDGET_MS}) — browsing is one
	*    request per folder, so waiting out the 45 s connect watchdog before falling
	*    back would freeze the explorer. The abandoned dial keeps running: if it
	*    eventually succeeds the connection is pooled and the next request uses it.
	* 3. A cooldown ({@link SFTP_DEDICATED_BLOCK_MS}) — without it every browse
	*    request would pay that budget again. A success or `drop()` clears it.
	*
	* The shared fallback's own dial failure is NOT quiet (it is a real link
	* failure and `acquire` reports it as one).
	*/
	async acquireSftp(alias) {
		const pooled = this.sftpConns.get(alias);
		const pooledReady = pooled !== void 0 && pooled.connecting === void 0;
		if (!this.sftpCoolingDown(alias) || pooledReady) {
			const dialing = this.acquireIn(this.sftpConns, alias, true);
			try {
				const conn = await withDeadline$1(dialing, SFTP_DEDICATED_BUDGET_MS, `dedicated file connection to ${alias} did not settle within ${SFTP_DEDICATED_BUDGET_MS / 1e3}s`);
				this.sftpBlocked.delete(alias);
				this.sftpFallback.delete(alias);
				return {
					conn,
					lane: "sftp"
				};
			} catch (error) {
				dialing.catch(() => void 0);
				this.blockSftp(alias, error);
			}
		}
		const conn = await this.acquire(alias);
		this.sftpFallback.add(alias);
		return {
			conn,
			lane: "shared"
		};
	}
	/** The pooled map behind a lane: the dedicated SFTP connection, or the shared one. */
	laneConns(lane) {
		return lane === "sftp" ? this.sftpConns : this.conns;
	}
	/** The channel budget behind a lane: each connection has its own `MaxSessions`. */
	laneSlots(lane) {
		return lane === "sftp" ? this.sftpSlots : this.slots;
	}
	/**
	* Is this alias's dedicated SFTP connection in its short cooldown?
	*
	* Expired entries are dropped eagerly so the map cannot grow per alias forever.
	*/
	sftpCoolingDown(alias) {
		const until = this.sftpBlocked.get(alias);
		if (until === void 0) return false;
		if (Date.now() >= until) {
			this.sftpBlocked.delete(alias);
			return false;
		}
		return true;
	}
	/** Park the dedicated SFTP connection for one alias and log the downgrade, once. */
	blockSftp(alias, error) {
		this.sftpBlocked.set(alias, Date.now() + SFTP_DEDICATED_BLOCK_MS);
		this.sftpFallback.add(alias);
		this.noteSftpFallback(alias, error);
	}
	/** Log one alias's file-operation downgrade to the shared connection, once. */
	noteSftpFallback(alias, error) {
		if (this.sftpFallbackNoted.has(alias)) return;
		this.sftpFallbackNoted.add(alias);
		const detail = error instanceof Error ? error.message : String(error ?? "");
		console.warn(`[dsh-remote-vs] dedicated file connection to ${alias} failed; using the shared one:`, detail);
	}
	async acquireIn(map, alias, quiet = false) {
		const pooled = map.get(alias);
		if (pooled !== void 0 && pooled.connecting !== void 0) return pooled.connecting;
		if (pooled !== void 0) {
			pooled.lastUse = Date.now();
			return pooled.conn;
		}
		const entry = {
			conn: void 0,
			timer: void 0,
			lastUse: Date.now(),
			connecting: void 0,
			held: 0,
			channels: 0
		};
		map.set(alias, entry);
		/**
		* The entry object IS the ownership token: `drop()` deletes it and a later
		* `acquire()` creates a NEW one, so comparing identity answers "does this
		* dial still own the alias?" without any extra field.
		*
		* Both halves matter. Without the success check, a dial that finishes after
		* `drop()` (host edited/deleted while connecting) leaves a live connection
		* nobody can ever close: the entry is out of the map, `release()` is a no-op
		* so no idle timer arms, and `dispose()` only walks the map. Without the
		* failure check, a failed OLD dial deletes the NEW entry by alias.
		*/
		entry.connecting = this.dial(alias, (egress) => {
			if (map.get(alias) === entry) entry.egress = egress;
		}).then((conn) => {
			if (map.get(alias) !== entry) {
				try {
					conn.end();
				} catch {}
				throw new Error(`host ${alias} was disconnected while connecting`);
			}
			entry.conn = conn;
			entry.connecting = void 0;
			if (!quiet) this.markOk(alias);
			conn.on("close", () => {
				if (map.get(alias) !== entry) return;
				if (!quiet) this.markError(alias, /* @__PURE__ */ new Error("connection closed"));
				this.evictFrom(map, alias);
			});
			conn.on("error", (error) => {
				if (map.get(alias) !== entry) return;
				if (!quiet) this.markError(alias, error);
				this.evictFrom(map, alias);
			});
			if (entry.held === 0) this.armIdle(map, alias, entry);
			return conn;
		}, (error) => {
			if (map.get(alias) === entry) {
				map.delete(alias);
				if (!quiet) this.markError(alias, error);
			}
			throw error;
		});
		return entry.connecting;
	}
	/** Evict ONE alias from ONE map (host removal drops both maps explicitly). */
	evictFrom(map, alias) {
		const pooled = map.get(alias);
		if (pooled === void 0) return;
		map.delete(alias);
		this.rememberRetiredHold(map, alias, pooled);
		if (pooled.timer !== void 0) clearTimeout(pooled.timer);
		pooled.egress = void 0;
		try {
			pooled.conn.end();
		} catch {}
	}
	/**
	* The ssh2 client factory.
	*
	* A seam, not a preference: `dial` is the only place that has to react to
	* "connect emitted close but never error", and a fake client is the only way a
	* self-check can produce that shape without a real server. Production never
	* overrides it.
	*/
	makeClient() {
		return new import_lib.Client();
	}
	/**
	* Open the transport `alias`'s configured route requires, WITHOUT dialing SSH.
	*
	* This is the part of {@link dial} that turns a `ResolvedProxy` decision into a
	* socket: nothing for a direct route, a tunnel socket for a proxy, and a
	* `direct-tcpip` channel riding the jump host's pooled connection for a jump.
	* Extracted so a SECOND ssh2 dialer — p2's helper transport, which owns its own
	* `Client` — takes exactly the same route instead of a bare direct connection
	* (otherwise a host reachable only through a proxy or jump host answers exec and
	* SFTP but fails every file/Git fast path).
	*
	* `route` may be passed in when the caller has already resolved it and needs the
	* decision for its own purposes (`dial` reports the egress it settled on): the
	* default resolves it from the store.
	*
	* The returned `release` is IDEMPOTENT and belongs to the caller: it tears down
	* the tunnel (destroys the proxy socket / closes the channel and gives the jump
	* host's hold back). It must be called exactly once by whoever owns the socket —
	* on failure, on close, and on dispose. A direct route has nothing to release,
	* so it gets a no-op.
	*/
	async openRoute(alias, route = this.store.resolveProxy(alias)) {
		const host = this.store.require(alias);
		/** The socket ssh2 will ride, when a proxy/jump built one. */
		let sock;
		/** Runs once: tears the tunnel down (close the channel, release the jump). */
		let releaseTunnel;
		if (route.kind === "proxy") {
			try {
				sock = await openProxySocket(route.proxy, host.host, host.port);
			} catch (error) {
				throw proxyDialError(error, route.proxy);
			}
			releaseTunnel = () => {
				try {
					sock?.destroy();
				} catch {}
			};
		} else if (route.kind === "jump") {
			const via = route.viaAlias;
			try {
				await this.acquire(via);
				this.hold(via);
			} catch (error) {
				throw new Error(`jump host "${via}" failed: ${messageOf$4(error)}`);
			}
			let channel;
			try {
				channel = (await this.forwardOut(via, host.host, host.port, 0, { dedicated: false })).channel;
			} catch (error) {
				this.release(via);
				throw new Error(`jump host "${via}" failed: ${messageOf$4(error)}`);
			}
			let released = false;
			releaseTunnel = () => {
				if (released) return;
				released = true;
				try {
					channel.close();
				} catch {}
				this.release(via);
			};
			sock = channel;
		}
		return {
			...sock === void 0 ? {} : { sock },
			release: releaseTunnel ?? (() => {})
		};
	}
	/**
	* The routed transport for `alias`, for a caller that dials its OWN ssh2 client.
	*
	* Same decision, same error layering (`proxy auth failed: …`, `jump host "x"
	* failed: …`), same socket as a pooled connection would ride — p2's helper
	* transport uses this so "reachable only through the jump host" stops meaning
	* "exec works, files do not".
	*
	* **The caller owns the result**: when `sock` is set, ssh2 must be given `{ sock }`
	* and NOT `host`/`port` (both together let ssh2 choose between dialing the target
	* itself and riding the tunnel). `release` must be called exactly once — on
	* failure, on the connection's close, and on dispose — or the jump host's hold
	* leaks and the proxy socket stays open.
	*/
	async openRoutedSocket(alias) {
		return this.openRoute(alias);
	}
	/**
	* Open one SSH connection, through whatever route the store resolves.
	*
	* Three routes, and only the first is the pre-proxy code path:
	* - `direct`: unchanged (`host` / `port` in the connect config);
	* - `proxy`: the proxy module builds the tunnel and ssh2 rides the returned
	*   socket (`sock`), so `host`/`port` are deliberately omitted (ssh2 ignores
	*   them when `sock` is present);
	* - `jump`: the tunnel is a `direct-tcpip` channel on the JUMP host's pooled
	*   connection, held for as long as the client lives. Its close/error handlers
	*   close that channel and give the hold back — a leak here would pin the jump
	*   host's connection forever.
	*
	* Every failure is a DIAL failure, so it keeps the existing `markError`
	* semantics; only the message is layered, so the user can tell which hop broke:
	* `proxy auth failed: …`, `proxy refused: …`, `jump host "x" failed: …`.
	*
	* `report` receives the route this dial ACTUALLY settled on, once and only on
	* success — a caller that asked "did this go through the jump host?" must not
	* be answered from a configuration that may have changed since. It is a
	* callback rather than a wider return type so the seam keeps returning the
	* `Client` the existing callers (and gates) hand around.
	*/
	async dial(alias, report) {
		const host = this.store.require(alias);
		const hostVerifier = this.hostVerifierFor(alias);
		const route = this.store.resolveProxy(alias);
		const egress = egressOf(route, host);
		/**
		* The transport this connection rides. Resolved with the SAME route the egress
		* was computed from, so the reported hop and the socket can never disagree —
		* and `openRoute` builds it exactly the way this method used to inline
		* (proxy tunnel socket / jump-host `direct-tcpip` channel / nothing at all).
		*/
		const routed = await this.openRoute(alias, route);
		return new Promise((resolve, reject) => {
			const conn = this.makeClient();
			let settled = false;
			let guard;
			const fail = (error) => {
				if (settled) return;
				settled = true;
				if (guard !== void 0) clearTimeout(guard);
				try {
					conn.end();
				} catch {}
				routed.release();
				reject(explainAuthError(host, error));
			};
			conn.on("ready", () => {
				if (settled) return;
				settled = true;
				if (guard !== void 0) clearTimeout(guard);
				report?.(egress);
				resolve(conn);
			});
			conn.on("error", (error) => fail(error));
			/**
			* ssh2 turns a socket close into an `error` only when the SSH banner never
			* arrived (client.js `onDone`: `wasConnected && !sawHeader`). A clean FIN
			* after the banner — a server restart or a middlebox dropping the flow
			* during KEX/auth — emits `end`/`close` and nothing else, which used to
			* leave this promise pending forever while the caller held a channel slot.
			*/
			conn.on("close", () => fail(/* @__PURE__ */ new Error("connection closed during SSH handshake")));
			conn.once("close", () => routed.release());
			conn.once("error", () => routed.release());
			guard = setTimeout(() => {
				fail(/* @__PURE__ */ new Error(`SSH handshake did not settle within ${(READY_TIMEOUT_MS + DIAL_GUARD_MARGIN_MS) / 1e3}s`));
			}, READY_TIMEOUT_MS + DIAL_GUARD_MARGIN_MS);
			guard.unref?.();
			conn.on("keyboard-interactive", (_name, _instructions, _lang, prompts, finish) => {
				const password = host.auth.kind === "password" ? host.auth.password : void 0;
				if (password !== void 0 && prompts.length === 1 && prompts[0]?.echo === false) {
					try {
						finish([password]);
					} catch {}
					return;
				}
				fail(/* @__PURE__ */ new Error("server requested keyboard-interactive auth (unsupported shape; use key auth or a password challenge)"));
				try {
					finish([]);
				} catch {}
			});
			try {
				const transport = routed.sock === void 0 ? {
					host: host.host,
					port: host.port
				} : { sock: routed.sock };
				if (host.auth.kind === "key") {
					const keyPath = host.auth.keyPath;
					conn.connect({
						...transport,
						username: host.user,
						privateKey: readFileSync(keyPath),
						passphrase: host.auth.passphrase,
						readyTimeout: READY_TIMEOUT_MS,
						keepaliveInterval: 3e4,
						keepaliveCountMax: 3,
						hostVerifier
					});
				} else conn.connect({
					...transport,
					username: host.user,
					password: host.auth.password,
					tryKeyboard: true,
					readyTimeout: READY_TIMEOUT_MS,
					keepaliveInterval: 3e4,
					keepaliveCountMax: 3,
					hostVerifier
				});
			} catch (error) {
				fail(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}
};
/**
* The route one resolved proxy decision describes, in the shape the chip prints.
*
* `detail` is the HOP, never a sentence: the target `host:port` for a direct
* connection, the proxy `host:port` for a tunnel, the jump host's alias for a
* chain. The wording belongs to the localized client — a second English sentence
* baked in here would leak into the Chinese tooltip.
*/
function egressOf(route, host) {
	if (route.kind === "proxy") return {
		kind: "proxy",
		detail: `${route.proxy.host}:${route.proxy.port}`,
		source: route.source,
		proxyKind: route.proxy.kind
	};
	if (route.kind === "jump") return {
		kind: "jump",
		detail: route.viaAlias,
		viaAlias: route.viaAlias
	};
	return {
		kind: "direct",
		detail: `${host.host}:${host.port}`
	};
}
/**
* Best-effort route from the STORED fields, for the one case `resolveProxy`
* refuses to answer (a dangling jump chain, a self-jump, a proxy setting that
* does not validate). The caller adds `problem` with the reason; the shape here
* only says WHICH kind of route is broken, so the chip can name it.
*/
function storedEgress(host) {
	const jump = host.proxy?.jump?.viaAlias;
	if (host.proxy?.mode === "jump") return {
		kind: "jump",
		detail: jump ?? "",
		...jump === void 0 ? {} : { viaAlias: jump }
	};
	const proxy = host.proxy?.proxy;
	if (proxy !== void 0) return {
		kind: "proxy",
		detail: `${proxy.host}:${proxy.port}`,
		proxyKind: proxy.kind
	};
	return {
		kind: "direct",
		detail: `${host.host}:${host.port}`
	};
}
/** Message of an unknown thrown value, without assuming it is an `Error`. */
function messageOf$4(error) {
	return error instanceof Error ? error.message : String(error ?? "");
}
/**
* Fixed prefix per proxy failure reason.
*
* The dial fails either way; the prefix is what tells the user WHICH layer broke —
* their password, the proxy host, the tunnel policy, or the destination. The raw
* detail is kept after it, so nothing is lost.
*/
const PROXY_FAILURE_PREFIX = {
	unreachable: "proxy unreachable",
	timeout: "proxy timed out",
	auth: "proxy auth failed",
	refused: "proxy refused",
	protocol: "proxy protocol error",
	target: "proxy target invalid"
};
/** One proxy dial failure, with the layer in front of the original message. */
function proxyDialError(error, proxy) {
	if (error instanceof ProxyError) {
		const prefix = PROXY_FAILURE_PREFIX[error.reason];
		const where = error.reason === "target" ? "" : ` ${proxy.kind} proxy ${proxy.host}:${proxy.port}`;
		return /* @__PURE__ */ new Error(`${prefix}${where}: ${error.message}`);
	}
	return /* @__PURE__ */ new Error(`proxy failed: ${proxy.kind} proxy ${proxy.host}:${proxy.port}: ${messageOf$4(error)}`);
}
/**
* Translate ssh2's generic auth failure into something actionable. Never
* includes secrets — only the entry shape and the likely server-side causes.
*/
function explainAuthError(host, error) {
	if (host.auth.kind !== "password" || !/authentication methods failed/i.test(error.message)) return error;
	const hints = ["verify the password (it may have changed/expired)", "many servers only offer keyboard-interactive (now auto-answered — retry the test)"];
	if (host.user === "root") hints.push("OpenSSH 7+ defaults prohibit password login for root (PermitRootLogin); use a non-root user or switch to key auth");
	return /* @__PURE__ */ new Error(`${error.message} — password rejected by the server; ${hints.join("; ")}`);
}
/**
* A caller's per-call output cap: a positive integer, else the default.
*
* Zero/negative/NaN is not "no output": it is a bad option, and silently
* clearing the cap is the one answer that could blow up host memory.
*/
function normalizeOutputCap(value) {
	if (value === void 0 || !Number.isFinite(value)) return OUTPUT_CAP;
	const cap = Math.floor(value);
	return cap > 0 ? cap : OUTPUT_CAP;
}
/**
* Append to a capped stream: keep at most `cap` characters and, once the
* stream passes it, end with a marker naming that cap. The default is the
* historical 2 MiB {@link OUTPUT_CAP}; callers raise it per exec via
* {@link ExecOptions.maxOutputBytes}.
*/
function appendCapped(current, chunk, cap = OUTPUT_CAP) {
	if (current.length > cap) return current;
	const next = current + chunk;
	if (next.length <= cap) return next;
	return next.slice(0, cap) + truncatedMarker(cap);
}
/**
* Put one shell line in its own session/process group.
*
* `setsid --wait` is what makes the timeout able to end the command: the
* wrapper echoes its own pid, which IS the new session's process-group id, and
* this pid is what `kill -- -<pgid>` needs. Everything the command spawns stays
* in that group, so a pipeline's whole tree dies with it — `channel.close()`
* only releases our side, and `channel.signal()` addresses the outer shell.
*
* `$0` is the login shell sshd itself used for this line, so a bashism in a
* caller's line keeps working on a remote whose /bin/sh is dash (a leading dash
* — login-shell argv[0] — is not an executable, hence the fallback to `sh`).
* The line travels as a positional argument rather than being re-quoted into
* the wrapper, so quoting and `$` expansion stay exactly as they were.
*/
function sessionLine(command) {
	return `rv_shell="\${0:-sh}"; case "\$rv_shell" in -*) rv_shell=sh;; esac; exec ${`setsid --wait "$rv_shell" -c 'echo ${PGID_MARKER}$$; exec "$0" -c "$1"' "$rv_shell" ${shq$1(command)}`}`;
}
/** Single-quote one word for POSIX sh (same quoting p2/ssh-proc.ts uses). */
function shq$1(word) {
	if (word.includes("\0")) throw new Error("NUL byte in shell argument");
	return `'${word.replaceAll("'", `'\\''`)}'`;
}
/**
* Consume the session wrapper's leading `RV_PID=<pgid>` line. The wrapper
* writes it before it execs the target, so it is the first line of the stream
* by construction; anything else is left untouched, which keeps a command that
* happens to print a similar first line intact.
*/
function takePgid(out) {
	const newline = out.indexOf("\n");
	if (newline < 0) return {
		pgid: void 0,
		out
	};
	const line = out.slice(0, newline).replace(/\r$/, "");
	if (!line.startsWith(PGID_MARKER)) return {
		pgid: void 0,
		out
	};
	const digits = line.slice(7);
	if (!/^\d+$/.test(digits)) return {
		pgid: void 0,
		out
	};
	return {
		pgid: Number(digits),
		out: out.slice(newline + 1)
	};
}
/**
* A timed-out line whose process group was never learned cannot be killed, so
* say it out loud instead of pretending the command stopped.
*/
function warnDetached(alias) {
	console.warn(`[dsh-remote-vs] exec timed out on ${alias}: the channel is closed but the remote command may still be running (no killable process group)`);
}
/**
* The result a user-cancelled exec reports (see `runExec`'s `cancel`).
*
* `timedOut: false` on purpose: "the user stopped it" and "the budget ran out"
* are different stories, and the UI must not blame the host for the former.
* Used by the early-cancel checkpoints (M-06) before a channel exists.
*/
function cancelledExecResult(started) {
	return {
		success: false,
		exitCode: null,
		timedOut: false,
		stdout: "",
		stderr: "",
		durationMs: Date.now() - started,
		error: "cancelled by user"
	};
}
/**
* Reject when `promise` has not settled within `ms`, so a stalled remote
* callback cannot keep a session (and its pooled connection) alive forever.
*/
function withDeadline$1(promise, ms, message) {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new DeadlineError(message)), ms);
		timer.unref?.();
		promise.then((value) => {
			clearTimeout(timer);
			resolve(value);
		}, (error) => {
			clearTimeout(timer);
			reject(error instanceof Error ? error : new Error(String(error)));
		});
	});
}
/** What every forward binds to (never a LAN address). */
const LOOPBACK = "127.0.0.1";
/** Alias grammar (same rule the host store enforces). */
const ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/**
* Hostname / IPv4 / IPv6 accepted as the REMOTE target.
*
* The string never reaches a shell — ssh2 hands it to the server as the
* direct-tcpip destination — so this is a sanity fence (no whitespace, no
* control characters, bounded length) rather than escaping. A hostname with
* underscores and an IPv6 literal with brackets are both legal here.
*/
const REMOTE_HOST_RE = /^[A-Za-z0-9._:[\]%-]{1,255}$/;
function messageOf$3(error) {
	return error instanceof Error ? error.message : String(error ?? "");
}
/**
* Validate one request from the browser.
*
* `localPort` deliberately accepts 0 = "let the OS pick": the panel defaults to
* auto-assignment because a fixed port invites EADDRINUSE from whatever else
* the developer runs locally.
*/
function validateForwardRequest(input) {
	if (typeof input !== "object" || input === null) return {
		ok: false,
		error: "a JSON object is required"
	};
	const raw = input;
	if (typeof raw.alias !== "string" || !ALIAS_RE.test(raw.alias)) return {
		ok: false,
		error: "alias must be 1-64 chars of letters/digits/._- and start with an alphanumeric"
	};
	if (typeof raw.remoteHost !== "string" || !REMOTE_HOST_RE.test(raw.remoteHost)) return {
		ok: false,
		error: "remoteHost must be a hostname or IP address"
	};
	const remotePort = raw.remotePort;
	if (typeof remotePort !== "number" || !Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) return {
		ok: false,
		error: "remotePort must be an integer between 1 and 65535"
	};
	const localRaw = raw.localPort;
	let localPort = 0;
	if (localRaw !== void 0 && localRaw !== null) {
		if (typeof localRaw !== "number" || !Number.isInteger(localRaw) || localRaw < 0 || localRaw > 65535) return {
			ok: false,
			error: "localPort must be 0 (auto) or an integer between 1 and 65535"
		};
		localPort = localRaw;
	}
	return {
		ok: true,
		value: {
			alias: raw.alias,
			remoteHost: raw.remoteHost,
			remotePort,
			...localPort === 0 ? {} : { localPort }
		}
	};
}
/**
* Stable rule identity.
*
* `localPort` is the port the CALLER asked for (0 = auto), not the one the OS
* assigned: asking twice for the same automatic rule must return the running
* forward instead of opening a second listener on a second random port.
*/
function forwardIdOf(alias, remoteHost, remotePort, localPort) {
	return `${alias}|${remoteHost}|${remotePort}|${localPort}`;
}
/** What the panel copies / opens for one forward. */
function forwardLocalUrl(localPort) {
	return `http://127.0.0.1:${localPort}/`;
}
/** Listens on loopback and proxies every accepted connection over SSH. */
var ForwardManager = class {
	deps;
	forwards = /* @__PURE__ */ new Map();
	/**
	* Rules whose listener is still BINDING.
	*
	* Two clicks (or a restore racing the panel's own poll) must share one bind:
	* without this map the second call binds a SECOND listener on a different
	* automatic port, overwrites the first entry in `forwards`, and leaves the
	* first listener orphaned — unreachable from the panel and never closed.
	*/
	starting = /* @__PURE__ */ new Map();
	/**
	* Rules stopped while their listener was still BINDING.
	*
	* A pending bind is not in `forwards` yet, so `stop()`, `stopAlias()`,
	* `stopAll()` and `dispose()` used to see nothing to close: the listener the
	* OS was about to hand out stayed bound with no panel row left to stop it
	* (click a forward, immediately disable the plugin or delete the host, and
	* `127.0.0.1:<port>` stayed taken until the Host restarted). The id sits here
	* until the bind settles; a settling bind that finds its id records itself as
	* stopped and closes the fresh listener instead of entering `forwards`.
	*/
	stoppedWhileBinding = /* @__PURE__ */ new Set();
	/** Set on unload so a bind that settles afterwards closes itself. */
	disposed = false;
	constructor(deps) {
		this.deps = deps;
	}
	/**
	* Start one rule (idempotent for the same requested tuple).
	*
	* Resolves with the state once the local listener is BOUND; a bind failure
	* (EADDRINUSE, permission) rejects, which the route maps to a caller-visible
	* status. A remote-side failure cannot be known yet — the first connection
	* discovers it and records it on the rule.
	*/
	async start(request) {
		const requestedLocalPort = request.localPort ?? 0;
		const id = forwardIdOf(request.alias, request.remoteHost, request.remotePort, requestedLocalPort);
		const existing = this.forwards.get(id);
		if (existing !== void 0) return this.stateOf(existing);
		const inFlight = this.starting.get(id);
		if (inFlight !== void 0) return inFlight;
		const pendingOnAlias = [...this.starting.keys()].filter((key) => key.startsWith(`${request.alias}|`)).length;
		const perAlias = [...this.forwards.values()].filter((forward) => forward.alias === request.alias).length + pendingOnAlias;
		const maxPerAlias = this.deps.maxPerAlias ?? 16;
		if (perAlias >= maxPerAlias) throw new Error(`host ${request.alias} already has ${maxPerAlias} local forwards; stop one first`);
		const pending = this.bindForward(id, request, requestedLocalPort).then((forward) => {
			if (this.disposed || this.stoppedWhileBinding.has(id)) {
				this.closeForward(forward);
				throw new Error(this.disposed ? "the port-forward manager was unloaded while the rule was binding" : "the rule was stopped while its local listener was binding");
			}
			this.forwards.set(id, forward);
			this.log("info", `forward ${id} listening on 127.0.0.1:${forward.localPort}`);
			return this.stateOf(forward);
		}).finally(() => {
			this.starting.delete(id);
			this.stoppedWhileBinding.delete(id);
		});
		this.starting.set(id, pending);
		return pending;
	}
	/** Stop one rule. Returns false when the id is unknown (already stopped). */
	stop(id) {
		const forward = this.forwards.get(id);
		if (forward !== void 0) {
			this.forwards.delete(id);
			this.closeForward(forward);
			this.log("info", `forward ${id} stopped`);
			return true;
		}
		if (!this.starting.has(id)) return false;
		this.stoppedWhileBinding.add(id);
		this.log("info", `forward ${id} stopped while binding; its listener will close on settle`);
		return true;
	}
	/**
	* Stop every rule for one host alias (the host was deleted).
	*
	* A deleted host disappears from the panel — there is no row left to press
	* "stop" on — so leaving its listeners bound would squat the local ports
	* until the Host restarts. Returns how many rules were closed.
	*/
	stopAlias(alias) {
		let stopped = 0;
		for (const [id, forward] of [...this.forwards]) {
			if (forward.alias !== alias) continue;
			this.forwards.delete(id);
			this.closeForward(forward);
			stopped += 1;
		}
		for (const id of [...this.starting.keys()]) {
			if (this.forwards.has(id) || !id.startsWith(`${alias}|`)) continue;
			this.stoppedWhileBinding.add(id);
			stopped += 1;
		}
		if (stopped > 0) this.log("info", `stopped ${stopped} forward(s) for deleted host ${alias}`);
		return stopped;
	}
	/**
	* Stop every rule but keep the manager alive (plugin disabled).
	*
	* `dispose()` is the unload path and flips a flag that makes later binds
	* throw; a settings toggle needs the listeners gone without burning the
	* instance, because re-enabling the plugin must be able to start rules again.
	*/
	stopAll() {
		let stopped = 0;
		for (const id of [...this.forwards.keys()]) if (this.stop(id)) stopped += 1;
		for (const id of [...this.starting.keys()]) {
			if (this.forwards.has(id)) continue;
			this.stoppedWhileBinding.add(id);
			stopped += 1;
		}
		return stopped;
	}
	/** Every rule, optionally narrowed to one host alias. */
	list(alias) {
		return [...this.forwards.values()].filter((forward) => alias === void 0 || forward.alias === alias).sort((left, right) => left.alias.localeCompare(right.alias) || left.localPort - right.localPort).map((forward) => this.stateOf(forward));
	}
	/** Close every listener and every proxied connection (plugin unload). */
	dispose() {
		this.disposed = true;
		this.stopAll();
	}
	/** Bind the loopback listener. Split out so the error path is one place. */
	async bindForward(id, request, requestedLocalPort) {
		const server = createServer();
		const forward = {
			id,
			alias: request.alias,
			remoteHost: request.remoteHost,
			remotePort: request.remotePort,
			localPort: 0,
			server,
			sockets: /* @__PURE__ */ new Set(),
			channels: /* @__PURE__ */ new Set(),
			bytesIn: 0,
			bytesOut: 0,
			lastError: void 0,
			transport: void 0,
			startedAt: Date.now()
		};
		server.on("connection", (socket) => {
			this.accept(forward, socket);
		});
		await new Promise((resolve, reject) => {
			const onError = (error) => {
				server.removeListener("listening", onListening);
				reject(error);
			};
			const onListening = () => {
				server.removeListener("error", onError);
				resolve();
			};
			server.once("error", onError);
			server.once("listening", onListening);
			server.listen(requestedLocalPort, LOOPBACK);
		});
		forward.localPort = server.address().port;
		server.on("error", (error) => {
			forward.lastError = messageOf$3(error);
			this.log("warn", `forward ${id} listener error: ${forward.lastError}`);
		});
		return forward;
	}
	/** One accepted local TCP connection: bound, or refused when the rule is full. */
	accept(forward, socket) {
		const maxConnections = this.deps.maxConnections ?? 32;
		if (forward.sockets.size >= maxConnections) {
			forward.lastError = `too many simultaneous connections (limit ${maxConnections}); close one and retry`;
			this.log("warn", `forward ${forward.id}: ${forward.lastError}`);
			socket.destroy();
			return;
		}
		forward.sockets.add(socket);
		/**
		* A reset in the DIAL WINDOW must never crash the Host.
		*
		* `finish` — the handler that owns the socket/channel pair and absorbs both
		* errors — is attached only AFTER a channel exists. A cold dial takes
		* seconds (up to the 15 s channel-open deadline), and a client that resets
		* in that window emits `error` on a socket with no listener: Node turns
		* that into an `uncaughtException`, and the DSH Host exits on those. This
		* accept-time handler ends the local half; the later `finish` closes the
		* channel if the dial wins the race.
		*/
		const dropSocket = () => {
			forward.sockets.delete(socket);
			socket.destroy();
		};
		socket.once("close", dropSocket);
		socket.once("error", dropSocket);
		this.connect(forward, socket);
	}
	/**
	* Open one direct-tcpip channel for a local socket and pipe both ways.
	*
	* The channel is opened through the pool, so a dropped SSH connection is
	* re-dialed per new local connection; an in-flight one fails with the pool's
	* reason and is recorded on the rule.
	*/
	async connect(forward, socket) {
		let channel;
		try {
			/**
			* Ask for the host's DEDICATED forward connection: forwarding traffic is
			* long-lived and heavy, and multiplexed onto the shared connection it would
			* queue ahead of exec/SFTP channels. The pool falls back on its own when the
			* server refuses the extra connection, and tells us which one was used so
			* the row can say so.
			*/
			const opened = await this.deps.pool.forwardOut(forward.alias, forward.remoteHost, forward.remotePort, 0, { dedicated: true });
			channel = opened.channel;
			forward.transport = opened.dedicated ? "dedicated" : "shared";
		} catch (error) {
			forward.lastError = messageOf$3(error);
			this.log("warn", `forward ${forward.id} -> ${forward.remoteHost}:${forward.remotePort} failed: ${forward.lastError}`);
			forward.sockets.delete(socket);
			socket.destroy();
			return;
		}
		if (socket.destroyed) {
			try {
				channel.close();
			} catch {}
			return;
		}
		forward.channels.add(channel);
		forward.lastError = void 0;
		socket.on("data", (chunk) => {
			forward.bytesIn += chunk.length;
		});
		channel.on("data", (chunk) => {
			forward.bytesOut += chunk.length;
		});
		let finished = false;
		const finish = () => {
			if (finished) return;
			finished = true;
			forward.sockets.delete(socket);
			forward.channels.delete(channel);
			socket.destroy();
			try {
				channel.close();
			} catch {}
		};
		socket.once("close", finish);
		socket.once("error", finish);
		channel.once("close", finish);
		channel.once("error", finish);
		socket.pipe(channel);
		channel.pipe(socket);
	}
	/** Tear one rule down: listener, then every proxied connection. */
	closeForward(forward) {
		try {
			forward.server.close();
		} catch {}
		for (const socket of [...forward.sockets]) try {
			socket.destroy();
		} catch {}
		forward.sockets.clear();
		for (const channel of [...forward.channels]) try {
			channel.close();
		} catch {}
		forward.channels.clear();
	}
	stateOf(forward) {
		return {
			id: forward.id,
			alias: forward.alias,
			remoteHost: forward.remoteHost,
			remotePort: forward.remotePort,
			localPort: forward.localPort,
			localUrl: forwardLocalUrl(forward.localPort),
			state: forward.lastError === void 0 ? "listening" : "error",
			connections: forward.sockets.size,
			bytesIn: forward.bytesIn,
			bytesOut: forward.bytesOut,
			...forward.lastError === void 0 ? {} : { lastError: forward.lastError },
			...forward.transport === void 0 ? {} : { transport: forward.transport },
			startedAt: forward.startedAt
		};
	}
	log(level, message) {
		try {
			this.deps.log?.(level, message);
		} catch {}
	}
};
//#endregion
//#region src/http.ts
const JSON_HEADERS = {
	"content-type": "application/json; charset=utf-8",
	"referrer-policy": "no-referrer"
};
/**
* Extra bytes a too-large body may stream past its cap before the socket is
* dropped. Draining the rest keeps the caller's error response readable; the
* hard stop below refuses to read an unbounded body from a stuck/hostile client.
*/
const DRAIN_LIMIT_BYTES = 8 * 1024 * 1024;
/**
* Bounded body reader with a truthful outcome.
*
* Oversize no longer destroys the request immediately: returning early from the
* `for await` loop would tear the socket down, and the caller's 400/413 then
* reaches the client as a connection reset (the reported A11 symptom). The body
* is drained instead, up to `DRAIN_LIMIT_BYTES`, so the route can answer with a
* readable JSON error; an absurd stream is still cut off with `destroy()`.
*/
async function readJsonBodyResult(req, opts = {}) {
	const maxBytes = opts.maxBytes ?? 64 * 1024;
	const chunks = [];
	let size = 0;
	let tooLarge = false;
	for await (const chunk of req) {
		const buffer = chunk;
		size += buffer.length;
		if (!tooLarge && size > maxBytes) {
			tooLarge = true;
			chunks.length = 0;
		}
		if (tooLarge) {
			if (size > maxBytes + DRAIN_LIMIT_BYTES) {
				req.destroy();
				return {
					kind: "too-large",
					maxBytes
				};
			}
			continue;
		}
		chunks.push(buffer);
	}
	if (tooLarge) return {
		kind: "too-large",
		maxBytes
	};
	const text = Buffer.concat(chunks).toString("utf8");
	if (text === "") return { kind: "empty" };
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		return { kind: "invalid" };
	}
	if (opts.objectOnly === true && !isJsonObject(parsed)) return { kind: "invalid" };
	return {
		kind: "ok",
		value: parsed
	};
}
function isJsonObject(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
/**
* The host alias one response is about (consumed by {@link writeJson}).
*
* A response may only carry news about the host it concerns, otherwise one
* window shows another window's silent helper push and the queue loses it for
* the window that caused it. `null` is the explicit "about no single host"
* answer (a hosts/workspaces listing): it leaves the queue alone. An untouched
* response keeps the historical drain-all answer — only this plugin's route
* table marks its responses, and every route states what it is about.
*/
const noticeAliasOf = /* @__PURE__ */ new WeakMap();
/** Declare which host the response being written concerns (`null` = no host). */
function scopeHostNotices(res, alias) {
	noticeAliasOf.set(res, alias === "" ? null : alias);
}
/** The notices this response may carry and consume. */
function noticesFor(res, attachable, status) {
	if (!attachable || status >= 400) return [];
	if (!noticeAliasOf.has(res)) return drainHostNotices();
	const alias = noticeAliasOf.get(res);
	return typeof alias === "string" && alias !== "" ? takeHostNotices(alias) : [];
}
/** Write one JSON response. */
function writeJson(res, status, body, headers = {}) {
	const notices = noticesFor(res, typeof body === "object" && body !== null && !Array.isArray(body), status);
	const payload = notices.length > 0 ? {
		...body,
		notices
	} : body;
	res.writeHead(status, {
		...JSON_HEADERS,
		...headers
	});
	res.end(JSON.stringify(payload));
}
/**
* Write one failed-operation response, tagging a budget that merely ran out.
*
* `code: 'deadline'` is what lets the browser tell "this one request was too
* slow" from "the link is down": the client keeps the status chip green and the
* editor editable, while the operation still fails with a readable reason. Only
* the error object carries that distinction — the message is prose, and matching
* on prose stops working the moment the sentence changes.
*/
function writeRouteError(res, error) {
	const deadline = error instanceof DeadlineError || typeof error === "object" && error !== null && error.code === "deadline";
	writeJson(res, 502, {
		error: error instanceof Error ? error.message : String(error),
		...deadline ? { code: "deadline" } : {}
	});
}
//#endregion
//#region src/loopback.ts
function isIPv4Loopback(v4) {
	const parts = v4.split(".");
	return parts.length === 4 && parts[0] === "127" && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}
function isLoopbackAddress(address) {
	if (address === void 0) return false;
	const normalized = address.toLowerCase();
	if (normalized === "::1") return true;
	if (normalized.startsWith("::ffff:")) return isIPv4Loopback(normalized.slice(7));
	return isIPv4Loopback(normalized);
}
function isLoopbackHostname(hostname) {
	if (hostname === "localhost" || hostname === "[::1]") return true;
	return isIPv4Loopback(hostname);
}
function isLoopbackRequest(request) {
	if (!isLoopbackAddress(request.socket.remoteAddress)) return false;
	const host = request.headers.host;
	if (typeof host !== "string") return false;
	let hostUrl;
	try {
		hostUrl = new URL("http://" + host);
	} catch {
		return false;
	}
	if (!isLoopbackHostname(hostUrl.hostname)) return false;
	if (request.headers["sec-fetch-site"] === "cross-site") return false;
	const origin = request.headers.origin;
	if (origin === void 0) return true;
	try {
		return new URL(origin).host === hostUrl.host;
	} catch {
		return false;
	}
}
//#endregion
//#region src/git-format.ts
/** Wrap a value for POSIX sh single-quote context. */
function shQuote(value) {
	if (value.includes("\0")) throw new Error("NUL byte in shell argument");
	return `'${value.replace(/'/g, `'\\''`)}'`;
}
//#endregion
//#region src/archive.ts
/**
* Remote directory archiving for the download route.
*
* The archive is produced ON the remote host (`tar -czf -`) and streamed
* straight into the HTTP response, so the Host never builds it in memory or
* writes it to its own disk. Pure string builders (no fs, no exec) so the
* download gate can pin the exact command shape.
*/
/**
* Best-effort normal form of one remote path, shared by the guard, the command
* and the download NAME.
*
* The name used to take its basename from the RAW string while the command
* normalized: `/a/b/..` archived `/a` but was saved as `...tar.gz`. One
* normalization for both is the only way the file name can be trusted to name
* what is inside.
*
* A literal `\` is an ordinary POSIX filename character and is KEPT (audit
* C-8/S-22): rewriting it to `/` made the archive name and member disagree with
* the path `list()` returned and `assertRemovablePath()` validates.
*/
function normalizeArchivePath(raw) {
	return posix.normalize(String(raw)).replace(/\/+$/, "");
}
/** Download file name for one archived directory (normalized like the command). */
function directoryArchiveName(dir) {
	const trimmed = normalizeArchivePath(dir);
	const at = trimmed.lastIndexOf("/");
	const base = at < 0 ? trimmed : trimmed.slice(at + 1);
	return `${base === "" ? "root" : base}.tar.gz`;
}
/**
* Normalize one remote path into the exact string the tar command will use.
*
* The normalization has to live HERE, not only in the caller: `files.stat()`
* normalizes internally (`remotePath()`), so a raw `/..` passed the "is it a
* directory" check and still reached the builder un-normalized — `-C '/' './..'`
* then archived the whole remote root, which is exactly what the guard is
* supposed to refuse. Guard and command therefore have to be derived from the
* SAME value; a character-class check on the raw string cannot do it.
*
* `/a/b/..` → `/a`: climbing down to a real directory is a legitimate target,
* only the root itself (and anything relative) is refused.
*/
function archivePath(raw) {
	const path = normalizeArchivePath(raw);
	if (path === "" || path === "/") throw new Error("refusing to archive the remote root");
	if (!path.startsWith("/")) throw new Error("remote path must be absolute");
	if (path.split("/").includes("..")) throw new Error("path must not contain ..");
	return path;
}
/**
* See `compress.ts` `tarCreate`: GNU tar unquotes `\` in command-line member
* names while busybox/BSD tar take it literally. Only a member containing a
* literal backslash pays for the `--no-unquote` probe; ordinary names keep the
* exact command the download gate pins. The probe is a command substitution,
* not an `if`, so the command remains executable by `timeout` in
* `archiveCommandWithDeadline`.
*/
function tarCreate$1(members, build) {
	if (!members.some((member) => member.includes("\\"))) return build("");
	return build("$(tar --help 2>&1 | grep -q no-unquote && printf '%s' --no-unquote) ");
}
/**
* One POSIX shell command that writes the directory's gzip tar to stdout.
*
* The member name is prefixed with `./` so a directory whose name starts with
* `-` cannot be read as a tar option; `-C` names the parent instead of relying
* on a shell `cd`, and both paths are single-quoted (`shQuote`) so spaces,
* quotes and `$()` in a real path cannot escape into the command.
*/
function directoryArchiveCommand(dir) {
	const path = archivePath(dir);
	const parent = posix.dirname(path);
	const member = `./${posix.basename(path)}`;
	return tarCreate$1([member], (options) => `tar ${options}-czf - -C ${shQuote(parent)} ${shQuote(member)}`);
}
/**
* One POSIX shell command archiving several selected paths to stdout.
*
* GNU tar accepts one `-C` before each member, so every entry is stored as its
* own bare `./name` while keeping its real parent on the remote side; that is
* what lets a selection span several directories (mixed files and directories
* are fine — tar recurses into directories). Two entries with the same basename
* from different directories collide inside the archive by design: the
* alternative would be a synthetic directory tree the remote never had.
*/
function selectionArchiveCommand(paths) {
	if (paths.length === 0) throw new Error("refusing to archive an empty selection");
	if (paths.length > 100) throw new Error(`too many entries: ${paths.length} (max 100)`);
	const entries = [];
	for (const raw of paths) {
		const path = archivePath(raw);
		entries.push({
			parent: posix.dirname(path),
			member: `./${posix.basename(path)}`
		});
	}
	return tarCreate$1(entries.map((entry) => entry.member), (options) => {
		let command = `tar ${options}-czf -`;
		for (const entry of entries) command += ` -C ${shQuote(entry.parent)} ${shQuote(entry.member)}`;
		return command;
	});
}
//#endregion
//#region src/keygen.ts
/**
* Password -> key bootstrap (Q2 decision): a password host gets a dedicated
* ed25519 keypair generated locally (ssh-keygen), the public half is appended
* to the remote ~/.ssh/authorized_keys over the password connection, and the
* store entry flips to key auth with the managed keyPath.
*/
/**
* Budget for one local ssh-keygen invocation. ssh-keygen is sub-second here;
* the timeout is a backstop so a prompt we did not foresee (a passphrased
* private half, a locked file) fails loudly instead of parking bootstrap
* forever. `stdio[0]: 'ignore'` additionally hands the child a null stdin,
* so an overwrite prompt can never wait on a pipe nobody writes to (D2-05).
*
* A `spawn` wrapper rather than `execFile` because the execFile option types
* admit neither `stdio` nor `input`, and null stdin is the load-bearing half
* of the fix: with an inherited pipe stdin ssh-keygen's overwrite prompt
* waits forever (the original D2-05 hang).
*/
const SSH_KEYGEN_TIMEOUT_MS = 1e4;
function runSshKeygen(args) {
	return new Promise((resolve, reject) => {
		const child = spawn("ssh-keygen", args, {
			timeout: SSH_KEYGEN_TIMEOUT_MS,
			stdio: [
				"ignore",
				"pipe",
				"pipe"
			]
		});
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk) => {
			stdout += chunk;
		});
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk) => {
			stderr += chunk;
		});
		child.on("error", reject);
		child.on("close", (code, signal) => {
			if (code === 0) {
				resolve({ stdout });
				return;
			}
			const detail = stderr.trim() !== "" ? `: ${stderr.trim()}` : "";
			reject(/* @__PURE__ */ new Error(signal !== null ? `ssh-keygen killed by ${signal}${detail}` : `ssh-keygen exited with code ${String(code)}${detail}`));
		});
	});
}
/**
* `type base64` — the only two fields of a `.pub` file that are key material.
*
* ssh-keygen appends a free-text comment, and that comment is NOT part of the
* key. The old code only checked the line's prefix and then spliced the WHOLE
* line into a single-quoted remote shell command; a garbled or tampered `.pub`
* therefore reached `sh -c` as code. The strict grammar below admits nothing
* but the two safe fields, and the comment is regenerated from the alias.
*/
const PUBLIC_KEY_FIELDS_RE = /^(ssh-ed25519) ([A-Za-z0-9+/]+={0,2})$/;
/** Ed25519 wire blob: 4-byte length + "ssh-ed25519", 4-byte length + 32 bytes. */
function isEd25519Blob(blob) {
	const decoded = Buffer.from(blob, "base64");
	if (decoded.length !== 51) return false;
	if (decoded.readUInt32BE(0) !== 11) return false;
	if (decoded.subarray(4, 15).toString("latin1") !== "ssh-ed25519") return false;
	return decoded.readUInt32BE(15) === 32;
}
/**
* Normalize one `.pub` line to `ssh-ed25519 <base64> dsh-remote-vs/<alias>`.
*
* Throws when the line is not a well-formed ed25519 public key, so the caller
* sees a clear "this file is not a key" error instead of a remote login that
* fails later. The returned text is the only form that may enter the shell
* command: its comment is ours, and both remaining fields are shell-inert.
*/
function formatPublicKey(raw, alias) {
	const fields = raw.trim().split(/\s+/);
	const type = fields[0];
	const blob = fields[1];
	if (fields.length < 2 || type === void 0 || blob === void 0 || !PUBLIC_KEY_FIELDS_RE.test(`${type} ${blob}`)) throw new Error("expected an \"ssh-ed25519 <base64>\" public key line");
	if (!isEd25519Blob(blob)) throw new Error("the base64 blob is not a valid ed25519 public key");
	return `${type} ${blob} dsh-remote-vs/${alias.replace(/[^A-Za-z0-9._-]/g, "_")}`;
}
/** Ensure the managed keypair exists; return the private key path. */
async function ensureKeypair(alias, dir = keysDir()) {
	ensurePrivateDir(dir);
	const privatePath = join(dir, alias);
	const publicPath = `${privatePath}.pub`;
	const hasPrivate = existsSync(privatePath);
	const hasPublic = existsSync(publicPath);
	if (hasPrivate && !hasPublic) {
		let exported;
		try {
			const { stdout } = await runSshKeygen([
				"-y",
				"-f",
				privatePath
			]);
			exported = formatPublicKey(stdout, alias);
		} catch (error) {
			throw new Error(`ssh-keygen -y failed (cannot export the public key from ${privatePath}; delete the half keypair and retry): ${error instanceof Error ? error.message : String(error)}`);
		}
		writeFileSync(publicPath, `${exported}\n`);
	} else if (!hasPrivate) {
		if (hasPublic) rmSync(publicPath, { force: true });
		try {
			await runSshKeygen([
				"-t",
				"ed25519",
				"-f",
				privatePath,
				"-N",
				"",
				"-C",
				`dsh-remote-vs/${alias}`
			]);
		} catch (error) {
			throw new Error(`ssh-keygen failed (required for key bootstrap): ${error instanceof Error ? error.message : String(error)}`);
		}
		try {
			chmodSync(privatePath, 384);
		} catch {}
	}
	let publicKey;
	try {
		publicKey = formatPublicKey(readFileSync(publicPath, "utf8"), alias);
	} catch (error) {
		throw new Error(`unexpected public key format in ${publicPath}: ${error instanceof Error ? error.message : String(error)}`);
	}
	return {
		privatePath,
		publicKey
	};
}
/**
* Bootstrap one host: install the managed public key remotely, then flip the
* entry to key auth and drop the pooled password connection.
*/
async function bootstrap(pool, store, alias) {
	const entry = store.require(alias);
	if (entry.auth.kind !== "password") return {
		alias,
		keyPath: entry.auth.keyPath ?? "",
		flipped: false,
		detail: "host already uses key auth"
	};
	const { privatePath, publicKey } = await ensureKeypair(alias);
	const script = [
		"mkdir -p ~/.ssh && chmod 700 ~/.ssh",
		`touch ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys`,
		`grep -qF '${publicKey.split(" ").slice(0, 2).join(" ")}' ~/.ssh/authorized_keys 2>/dev/null || echo '${publicKey}' >> ~/.ssh/authorized_keys`
	].join(" && ");
	const result = await pool.exec(alias, script, { timeoutMs: 3e4 });
	if (!result.success) throw new Error(`key install failed [exit code: ${result.exitCode}]: ${result.stderr || result.stdout || result.error || "unknown"}`);
	store.update(alias, { auth: {
		kind: "key",
		keyPath: privatePath
	} });
	pool.forget(alias);
	const check = await pool.test(alias);
	if (!check.ok) throw new Error(`key installed but key login failed: ${check.error} (password entry was already flipped; fix the key or re-enter the password)`);
	return {
		alias,
		keyPath: privatePath,
		flipped: true,
		detail: "public key installed; entry now uses key auth"
	};
}
//#endregion
//#region src/importers.ts
/**
* One-shot importers: ~/.ssh/config and the existing dsh-ssh.json. Both only
* READ the source and produce payloads for our own store — no runtime coupling.
* Hosts are direct key hosts; the egress half of a `Host` block (`ProxyJump` /
* `ProxyCommand`) is mapped onto the store's `proxy` field when it names
* something this import actually produces, and refused BY NAME when it names a
* form this plugin cannot dial (multi-hop, a shell command, a jump host that is
* not part of the config). A silent skip used to be the answer to all of them;
* "one hop, from this same config" is the honest boundary.
*/
/** Expand a leading ~ to the user home. */
function expandHome(path) {
	if (path === "~") return homedir();
	if (path.startsWith("~/") || path.startsWith("~\\")) return join(homedir(), path.slice(2));
	return path;
}
/**
* Parse one configured port (number, or a decimal string from older stores).
*
* `undefined` means absent (caller defaults to 22); `NaN`/out-of-range returns
* `undefined` too, and callers turn that into an explicit skip — silently
* importing an invalid port as 22 would connect to the wrong sshd (or none).
*/
function validPort(value) {
	const port = typeof value === "number" ? value : /^\d+$/.test(value) ? Number(value) : NaN;
	if (!Number.isInteger(port) || port < 1 || port > 65535) return void 0;
	return port;
}
/** `ProxyJump none` / `ProxyCommand none` is OpenSSH for "explicitly no proxy". */
function isNone(value) {
	return value.trim().toLowerCase() === "none";
}
/**
* Index every name an imported host answers to: its alias and its `HostName`.
*
* `ProxyJump bastion` may name the `Host bastion` alias or the literal hostname
* it resolves to, so both are accepted; a name with no host behind it in THIS
* config cannot become a `viaAlias` (the stored setting would dangle).
*/
function nameIndex(candidates) {
	const index = /* @__PURE__ */ new Map();
	for (const candidate of candidates) {
		index.set(candidate.alias, candidate.alias);
		index.set(candidate.alias.toLowerCase(), candidate.alias);
		index.set(candidate.hostname, candidate.alias);
		index.set(candidate.hostname.toLowerCase(), candidate.alias);
	}
	return index;
}
/** Resolve one jump host name against the hosts this import creates. */
function resolveJump(self, name, index) {
	const viaAlias = index.get(name) ?? index.get(name.toLowerCase());
	if (viaAlias === void 0) return {
		ok: false,
		reason: `jump host '${name}' is not imported by this config — a jump host must be one of its Host entries`
	};
	if (viaAlias === self) return {
		ok: false,
		reason: `jump host '${name}' is this host itself`
	};
	return {
		ok: true,
		proxy: {
			mode: "jump",
			jump: { viaAlias }
		}
	};
}
/**
* Turn one block's egress directive into the store's proxy decision.
*
* Precedence matches OpenSSH (a set `ProxyJump` wins over `ProxyCommand`), and
* everything unusable keeps the PARSER's own reason so the report says what to
* fix ("only one hop", "not supported program") instead of a generic skip.
*/
function resolveProxy(self, fields, index) {
	const jump = fields.get("proxyjump");
	if (jump !== void 0) {
		if (isNone(jump)) return { ok: true };
		const parsed = parseProxyJump(jump);
		if (!parsed.ok) return {
			ok: false,
			reason: parsed.reason
		};
		return resolveJump(self, parsed.target.host, index);
	}
	const command = fields.get("proxycommand");
	if (command !== void 0) {
		if (isNone(command)) return { ok: true };
		const plan = parseProxyCommand(command);
		if (plan.kind === "proxy") return {
			ok: true,
			proxy: {
				mode: "proxy",
				proxy: {
					kind: plan.proxy.kind,
					host: plan.proxy.host,
					port: plan.proxy.port
				}
			}
		};
		if (plan.kind === "jump") return resolveJump(self, plan.target.host, index);
		return {
			ok: false,
			reason: plan.reason
		};
	}
	return { ok: true };
}
/** Parse OpenSSH client config text into host payloads. */
function parseSshConfig(text) {
	const skipped = [];
	const blocks = [];
	let current;
	for (const rawLine of text.split("\n")) {
		const line = rawLine.trim();
		if (line === "" || line.startsWith("#")) continue;
		const match = /^(\S+)\s+(.*)$/.exec(line);
		if (match === null) continue;
		const key = match[1].toLowerCase();
		let value = match[2].trim().replace(/^"(.*)"$/, "$1");
		const hash = value.indexOf(" #");
		if (hash >= 0) value = value.slice(0, hash).trim();
		if (key === "host") {
			current = {
				patterns: value.split(/\s+/),
				fields: /* @__PURE__ */ new Map()
			};
			blocks.push(current);
		} else if (key === "match") {
			current = void 0;
			skipped.push({
				alias: "(match)",
				reason: "Match conditional blocks are not imported"
			});
		} else if (key === "include") skipped.push({
			alias: "(include)",
			reason: `Include ${value} is not expanded — import that file separately`
		});
		else if (current !== void 0 && !current.fields.has(key)) current.fields.set(key, value);
	}
	const globalDefaults = /* @__PURE__ */ new Map();
	for (const block of blocks) {
		if (block.patterns.length !== 1 || block.patterns[0] !== "*") continue;
		for (const [key, value] of block.fields) {
			if (key === "hostname") continue;
			if (!globalDefaults.has(key)) globalDefaults.set(key, value);
		}
	}
	const candidates = [];
	for (const block of blocks) {
		const concrete = block.patterns.filter((pattern) => pattern !== "" && !/[*?!]/.test(pattern));
		const special = block.patterns.filter((pattern) => pattern !== "" && /[*?!]/.test(pattern));
		if (special.length > 0) skipped.push({
			alias: special.join(" "),
			reason: "wildcard/negation patterns are not imported"
		});
		if (concrete.length === 0) {
			if (special.length === 0) skipped.push({
				alias: "(empty)",
				reason: "Host line has no pattern"
			});
			continue;
		}
		const effectiveFields = new Map(globalDefaults);
		for (const [key, value] of block.fields) effectiveFields.set(key, value);
		const rawPort = effectiveFields.get("port");
		const port = rawPort === void 0 ? 22 : validPort(rawPort);
		const identityFile = effectiveFields.get("identityfile")?.split(/\s+/)[0];
		const user = effectiveFields.get("user") ?? "";
		for (const alias of concrete) {
			if (port === void 0) {
				skipped.push({
					alias,
					reason: `invalid Port '${rawPort ?? ""}' (expected 1-65535)`
				});
				continue;
			}
			if (user === "") {
				skipped.push({
					alias,
					reason: "no User in ssh_config — set the login user after import"
				});
				continue;
			}
			if (identityFile === void 0) {
				skipped.push({
					alias,
					reason: "no IdentityFile in ssh_config — add the key or password after import"
				});
				continue;
			}
			candidates.push({
				alias,
				hostname: effectiveFields.get("hostname") ?? alias,
				port,
				user,
				identityFile,
				fields: effectiveFields
			});
		}
	}
	const index = nameIndex(candidates);
	const payloads = [];
	for (const candidate of candidates) {
		const resolution = resolveProxy(candidate.alias, candidate.fields, index);
		if (!resolution.ok) {
			skipped.push({
				alias: candidate.alias,
				reason: resolution.reason
			});
			continue;
		}
		payloads.push({
			alias: candidate.alias,
			host: candidate.hostname,
			port: candidate.port,
			user: candidate.user,
			auth: {
				kind: "key",
				keyPath: expandHome(candidate.identityFile)
			},
			tags: ["imported:ssh-config"],
			...resolution.proxy === void 0 ? {} : { proxy: resolution.proxy }
		});
	}
	return {
		payloads,
		skipped
	};
}
/** Read the default ~/.ssh/config (throws when missing). */
function readDefaultSshConfig() {
	const file = join(homedir(), ".ssh", "config");
	if (!existsSync(file)) throw new Error(`no such file: ${file}`);
	return readFileSync(file, "utf8");
}
/** Migrate entries from the third-party dsh-ssh.json (one-shot copy). */
function migrateDshSsh(home = dshHome()) {
	const file = join(home, "dsh-ssh.json");
	if (!existsSync(file)) throw new Error(`no such file: ${file} (nothing to import)`);
	const doc = JSON.parse(readFileSync(file, "utf8"));
	if (typeof doc !== "object" || doc === null) throw new Error(`${file}: hosts is not an array`);
	const hosts = doc.hosts;
	if (!Array.isArray(hosts)) throw new Error(`${file}: hosts is not an array`);
	const payloads = [];
	const skipped = [];
	for (const element of hosts) {
		if (typeof element !== "object" || element === null) {
			skipped.push({
				alias: "(unknown)",
				reason: "host entry is not an object"
			});
			continue;
		}
		const raw = element;
		const alias = typeof raw.alias === "string" ? raw.alias : "(unknown)";
		const auth = raw.auth ?? {};
		const kind = auth.kind;
		const proxyJump = raw.proxyJump;
		const proxyCommand = raw.proxyCommand;
		const hasProxy = Array.isArray(proxyJump) && proxyJump.length > 0 || typeof proxyJump === "string" && proxyJump !== "" || typeof proxyCommand === "string" && proxyCommand !== "";
		if (kind !== "key" && kind !== "password") {
			skipped.push({
				alias,
				reason: `auth kind '${String(kind)}' needs P1 (key/password only in P0)`
			});
			continue;
		}
		if (hasProxy) {
			skipped.push({
				alias,
				reason: "proxyJump/proxyCommand in dsh-ssh.json is not mapped — import from ~/.ssh/config instead"
			});
			continue;
		}
		if (kind === "key" && (typeof auth.keyPath !== "string" || auth.keyPath.trim() === "")) {
			skipped.push({
				alias,
				reason: "key auth without keyPath"
			});
			continue;
		}
		if (kind === "password" && (typeof auth.password !== "string" || auth.password === "")) {
			skipped.push({
				alias,
				reason: "password auth without stored password (enter it manually)"
			});
			continue;
		}
		const host = typeof raw.host === "string" ? raw.host : "";
		const user = typeof raw.user === "string" ? raw.user : "";
		const rawPort = raw.port;
		const port = rawPort === void 0 ? 22 : validPort(rawPort);
		if (host === "") {
			skipped.push({
				alias,
				reason: "no host address — enter it manually after import"
			});
			continue;
		}
		if (user === "") {
			skipped.push({
				alias,
				reason: "no login user — enter it manually after import"
			});
			continue;
		}
		if (port === void 0) {
			skipped.push({
				alias,
				reason: `invalid port '${String(rawPort)}' (expected 1-65535)`
			});
			continue;
		}
		payloads.push({
			alias,
			host,
			port,
			user,
			auth: kind === "key" ? {
				kind: "key",
				keyPath: auth.keyPath,
				...typeof auth.passphrase === "string" ? { passphrase: auth.passphrase } : {}
			} : {
				kind: "password",
				password: auth.password
			},
			...typeof raw.description === "string" && raw.description !== "" ? { description: raw.description } : {},
			tags: ["imported:dsh-ssh"]
		});
	}
	return {
		payloads,
		skipped
	};
}
//#endregion
//#region src/terminal.ts
/**
* Remote PTY terminal sessions: one ssh2 shell per session, surviving socket
* detaches (reattach by id). Frames are JSON text (see protocol.ts).
*/
/**
* A session with no attached socket is kept this long so that a page reload
* can reattach by id. Past it the session closes and the remote shell dies.
*
* Without this sweep nothing ever released the session: its `pool.hold` never
* returned to zero, so the connection could not idle out, and the remote sshd
* session slot stayed taken for the life of the host process. Ten minutes is
* far longer than a reload needs and far shorter than "until you restart DSH".
*/
const EMPTY_SOCKET_TTL_MS = 10 * 6e4;
/**
* Terminal output is a live stream with no natural end, so it needs a bound.
* When a socket falls this far behind, pause the channel — that pushes the
* brake all the way back to the remote command, instead of growing the host
* process. Resume once the socket has drained.
*
* The pause is real backpressure, not a local buffer: ssh2 only sends a window
* adjustment while the stream is flowing, so a paused channel lets the peer's
* send window drain to zero and the remote command blocks on its own write.
* The retained ceiling is therefore this mark plus ssh2's window (2 MiB) plus
* whatever is in flight — bounded, but not exactly 4 MiB.
*
* The mark is RESPONSIVENESS, not just memory: everything already handed to a
* socket has to be parsed and painted by the browser before a later keystroke's
* echo can appear, so a large mark means "type during a huge dump and wait
* seconds". 2 MiB still absorbs a burst comfortably (a keystroke is bytes) while
* keeping the worst-case echo delay down; ssh2's own 2 MiB window is the part we
* cannot shrink from here.
*
* The counter is per session, not per socket: one lagging socket pauses the
* channel for every socket attached to that shell. That is deliberate — the
* alternative is letting the slowest consumer grow the host process.
*/
const OUT_HIGH_WATER = 2 * 1024 * 1024;
const OUT_LOW_WATER = 512 * 1024;
/** Default window for coalescing output frames (0 = one frame per chunk). */
const OUT_COALESCE_MS = 8;
/**
* Flush immediately past this much buffered text (measured in UTF-16 code
* units, i.e. `String.length`): a producer faster than the window must not turn
* into an unbounded string copy (the channel backpressure bounds the bytes
* handed to the SOCKETS, not this buffer).
*
* Code units rather than bytes on purpose: converting to a byte count would
* copy the whole buffer on every chunk just to compare a threshold. CJK/emoji
* output therefore flushes at up to ~3x this many bytes, which is still far
* below the 1 MiB client-frame cap this path never approaches (it is the
* client→host direction).
*/
const OUT_COALESCE_CHARS = 64 * 1024;
/**
* How long the output must have been quiet for the NEXT chunk to be sent at once.
*
* A terminal echoes what the user types. Holding that echo for the coalescing
* window is invisible at 8 ms — but under load the window itself is a timer in
* an event loop shared with the agent, and the delay adds up. After a quiet
* period the chunk is therefore flushed synchronously; only a running stream
* (where `lastFlushAt` is fresh) is batched.
*/
const OUT_ECHO_IDLE_MS = 24;
/**
* How much recent output a reattaching socket receives (see `Session.replay`).
*
* 128 Ki UTF-16 units is a few screens of logs plus the prompt line; the buffer
* may grow to twice this between trims, so one terminal costs at most ~512 KiB
* of the host's memory in replay state.
*/
const REPLAY_MAX_CHARS = 128 * 1024;
/**
* The largest client frame accepted, in bytes.
*
* The only frame with a payload is `in` — keystrokes, and pastes, which the
* client chunks to stay under this. The upgrade server (`routes.ts`) passes
* this value as ws's `maxPayload`, so an oversized frame is refused before it
* is buffered at all; the check in `hookSocket` is the second layer, and it is
* what keeps such a frame from becoming a string plus an object graph in the
* process that also runs the agent.
*/
const TERMINAL_MAX_FRAME_BYTES = 1024 * 1024;
/**
* Input buffered while `pool.shell()` is still dialing (see `open`): the
* ceiling for the pre-connect queue, in UTF-16 code units. A cold dial
* takes seconds and the client's socket is already open, so keystrokes and
* a paste or two land here; past this bound further frames are dropped and
* the drop is announced on the terminal, never silent.
*/
const PRE_READY_INPUT_MAX_CHARS = 1024 * 1024;
/** Bracketed-paste markers (see the client-side input chunking). */
const BRACKETED_PASTE_START = "\x1B[200~";
const BRACKETED_PASTE_END = "\x1B[201~";
function countMarker(text, marker) {
	let count = 0;
	let at = 0;
	while ((at = text.indexOf(marker, at)) !== -1) {
		count += 1;
		at += marker.length;
	}
	return count;
}
/**
* The reset a TRUNCATED pre-ready flush must append — or '' when none is due.
*
* The dial-window buffer is sticky-truncated at its bound: if the cut lands
* inside a bracketed paste (its `ESC[201~` frame was dropped), flushing the
* prefix alone would leave the shell in paste mode, swallowing every later
* keystroke as paste text. Appending the end marker closes the block the
* shell actually received. A paste the buffer already closed (more starts
* than ends is false) gets no spurious marker.
*/
function unterminatedBracketedPasteReset(text) {
	return countMarker(text, BRACKETED_PASTE_START) > countMarker(text, BRACKETED_PASTE_END) ? BRACKETED_PASTE_END : "";
}
/**
* `WebSocket.OPEN` (RFC 6455 readyState 1).
*
* Used to detect a socket that closed while a shell was still being opened: the
* library never replays a `close` event to a listener attached afterwards.
*/
const WS_OPEN = 1;
var TerminalSessionRegistry = class {
	pool;
	options;
	sessions = /* @__PURE__ */ new Map();
	constructor(pool, options = {}) {
		this.pool = pool;
		this.options = options;
	}
	/** The window this registry coalesces within (`0` = every chunk is a frame). */
	get coalesceMs() {
		return this.options.coalesceMs ?? OUT_COALESCE_MS;
	}
	/** Open a shell and attach the first socket. */
	async open(ws, alias, cols, rows) {
		const id = randomUUID().slice(0, 8);
		const preReadyInput = [];
		let preReadyChars = 0;
		let preReadyDropped = false;
		let preReadySize;
		let dialing = true;
		ws.on("message", (raw) => {
			if (!dialing) return;
			if ((Array.isArray(raw) ? raw.reduce((total, part) => total + part.byteLength, 0) : raw.byteLength) > 1048576) {
				dialing = false;
				preReadyInput.length = 0;
				try {
					ws.close(1009);
				} catch {}
				return;
			}
			let parsed;
			try {
				parsed = JSON.parse(String(raw));
			} catch {
				return;
			}
			if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
			const frame = parsed;
			if (frame.t === "in" && typeof frame.d === "string") {
				if (preReadyDropped || preReadyChars + frame.d.length > PRE_READY_INPUT_MAX_CHARS) {
					preReadyDropped = true;
					return;
				}
				preReadyChars += frame.d.length;
				preReadyInput.push(frame.d);
			} else if (frame.t === "resize" && typeof frame.cols === "number" && Number.isFinite(frame.cols) && typeof frame.rows === "number" && Number.isFinite(frame.rows)) preReadySize = {
				cols: frame.cols,
				rows: frame.rows
			};
		});
		let channel;
		try {
			channel = await this.pool.shell(alias, {
				cols,
				rows
			});
		} catch (error) {
			dialing = false;
			this.send(ws, {
				t: "error",
				message: error instanceof Error ? error.message : String(error)
			});
			try {
				ws.close(1011);
			} catch {}
			throw error;
		}
		const session = {
			id,
			alias,
			channel,
			alive: true,
			exitCode: null,
			sockets: /* @__PURE__ */ new Set(),
			pending: 0,
			paused: false,
			outBuffer: "",
			outTimer: void 0,
			replay: "",
			lastFlushAt: 0,
			outstanding: /* @__PURE__ */ new Map(),
			reap: void 0,
			outDecoder: new StringDecoder("utf8"),
			errDecoder: new StringDecoder("utf8")
		};
		this.sessions.set(id, session);
		channel.on("data", (chunk) => {
			const text = session.outDecoder.write(chunk);
			if (text !== "") this.queueOut(session, text);
		});
		channel.stderr.on("data", (chunk) => {
			const text = session.errDecoder.write(chunk);
			if (text !== "") this.queueOut(session, text);
		});
		channel.on("close", (code) => {
			session.alive = false;
			session.exitCode = code;
			for (const tail of [session.outDecoder.end(), session.errDecoder.end()]) if (tail !== "") this.queueOut(session, tail);
			this.flushOut(session);
			this.broadcast(session, {
				t: "exit",
				code
			});
			for (const socket of session.sockets) try {
				socket.close(1e3);
			} catch {}
		});
		dialing = false;
		if (preReadySize !== void 0) try {
			channel.setWindow(preReadySize.rows, preReadySize.cols, 0, 0);
		} catch {}
		this.hookSocket(session, ws);
		for (const text of preReadyInput) try {
			channel.write(text);
		} catch {}
		if (preReadyDropped) {
			const pasteReset = unterminatedBracketedPasteReset(preReadyInput.join(""));
			if (pasteReset !== "") try {
				channel.write(pasteReset);
			} catch {}
			this.queueOut(session, "\r\n[dsh-remote] input typed while connecting exceeded the pre-connect buffer; excess was dropped\r\n");
		}
		this.send(ws, {
			t: "ready",
			id
		});
		return id;
	}
	/**
	* Attach another socket to a live session; false when unknown/dead.
	*
	* The size in the URL is deliberately NOT applied here. It is the same
	* fixed 80x24 the view uses to open a shell, and re-applying it on every
	* reattach — which is what a page reload does — SHRANK a running shell:
	* SIGWINCH, and a full-screen program re-laying itself out at 80 columns,
	* until that tab became visible and refit. The session already has a size.
	* The socket sends a real `resize` frame as soon as it can measure itself
	* (`XTerm.pushSize`), which is the only place that knows how wide it is.
	*
	* The parameters stay because the upgrade handler owns the URL and passes
	* them on both paths; they matter to `open` (the PTY's initial size) only.
	*/
	attach(ws, id, _cols, _rows) {
		const session = this.sessions.get(id);
		if (session === void 0 || !session.alive) return false;
		this.hookSocket(session, ws);
		if (session.replay !== "") this.sendOutTo(session, ws, JSON.stringify({
			t: "out",
			d: session.replay
		}));
		this.flushOut(session);
		this.send(ws, {
			t: "ready",
			id
		});
		return true;
	}
	/** Close one session (kills the remote shell). */
	close(id) {
		const session = this.sessions.get(id);
		if (session === void 0) return false;
		this.sessions.delete(id);
		this.cancelReap(session);
		this.flushOut(session);
		try {
			session.channel.close();
		} catch {}
		for (const socket of session.sockets) try {
			socket.close(1e3);
		} catch {}
		session.sockets.clear();
		session.outstanding.clear();
		session.pending = 0;
		return true;
	}
	/** Close every session (plugin unload). */
	dispose() {
		for (const id of [...this.sessions.keys()]) this.close(id);
	}
	list() {
		return [...this.sessions.values()].map((s) => ({
			id: s.id,
			alias: s.alias,
			alive: s.alive
		}));
	}
	hookSocket(session, ws) {
		this.cancelReap(session);
		session.sockets.add(ws);
		ws.on("message", (raw) => {
			if ((Array.isArray(raw) ? raw.reduce((total, part) => total + part.byteLength, 0) : raw.byteLength) > 1048576) {
				try {
					ws.close(1009);
				} catch {}
				return;
			}
			let parsed;
			try {
				parsed = JSON.parse(String(raw));
			} catch {
				return;
			}
			if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
			const frame = parsed;
			if (!session.alive) return;
			if (frame.t === "in" && typeof frame.d === "string") try {
				session.channel.write(frame.d);
			} catch {}
			else if (frame.t === "resize" && typeof frame.cols === "number" && Number.isFinite(frame.cols) && typeof frame.rows === "number" && Number.isFinite(frame.rows)) try {
				session.channel.setWindow(frame.rows, frame.cols, 0, 0);
			} catch {}
		});
		const detach = () => {
			this.flushOut(session);
			const unsettled = session.outstanding.get(ws);
			if (unsettled !== void 0) {
				session.outstanding.delete(ws);
				session.pending = Math.max(0, session.pending - unsettled);
				if (session.pending <= OUT_LOW_WATER) this.setPaused(session, false);
			}
			session.sockets.delete(ws);
			if (session.sockets.size > 0) return;
			session.pending = 0;
			session.outstanding.clear();
			this.setPaused(session, false);
			this.armReap(session);
		};
		ws.on("close", detach);
		ws.on("error", detach);
		/**
		* The socket may have closed while `pool.shell()` was still dialing: a cold
		* connection takes seconds, and a page reload (or a closed tab) during it
		* happens well before those listeners exist. EventEmitter does not replay
		* events, so without this the socket would sit in `sockets` forever, no
		* detach would ever run, no reap would ever arm — and the session, its PTY
		* and the pooled connection's hold would leak for the life of the process.
		* `readyState` is the only way to observe "already gone" from here.
		*/
		if (ws.readyState !== WS_OPEN) detach();
	}
	/** Keep the shell for a while (reload can reattach), then close it for good. */
	armReap(session) {
		this.cancelReap(session);
		const timer = setTimeout(() => {
			session.reap = void 0;
			if (this.sessions.get(session.id) !== session) return;
			if (session.sockets.size === 0) this.close(session.id);
		}, EMPTY_SOCKET_TTL_MS);
		timer.unref?.();
		session.reap = timer;
	}
	cancelReap(session) {
		if (session.reap === void 0) return;
		clearTimeout(session.reap);
		session.reap = void 0;
	}
	/**
	* Queue one output chunk and schedule the coalesced frame.
	*
	* `coalesceMs === 0` broadcasts immediately (the checks rely on that
	* synchrony). A chunk that arrives after an idle gap is also sent at once —
	* that is the interactive echo path (a keystroke must not wait for the
	* window) — while a stream that keeps producing coalesces.
	*/
	queueOut(session, text) {
		if (text === "") return;
		const idle = Date.now() - session.lastFlushAt >= OUT_ECHO_IDLE_MS;
		session.outBuffer += text;
		if (session.outBuffer.length >= OUT_COALESCE_CHARS || this.coalesceMs <= 0 || idle) {
			this.flushOut(session);
			return;
		}
		if (session.outTimer !== void 0) return;
		const timer = setTimeout(() => {
			session.outTimer = void 0;
			this.flushOut(session);
		}, this.coalesceMs);
		timer.unref?.();
		session.outTimer = timer;
	}
	/** Send the buffered output as ONE `out` frame (no-op when empty). */
	flushOut(session) {
		if (session.outTimer !== void 0) {
			clearTimeout(session.outTimer);
			session.outTimer = void 0;
		}
		if (session.outBuffer === "") return;
		const text = session.outBuffer;
		session.outBuffer = "";
		session.replay += text;
		if (session.replay.length > REPLAY_MAX_CHARS * 2) session.replay = session.replay.slice(-131072);
		session.lastFlushAt = Date.now();
		this.broadcast(session, {
			t: "out",
			d: text
		});
	}
	setPaused(session, paused) {
		if (session.paused === paused) return;
		session.paused = paused;
		try {
			if (paused) session.channel.pause();
			else session.channel.resume();
		} catch {}
	}
	send(ws, frame) {
		try {
			ws.send(JSON.stringify(frame));
		} catch {}
	}
	broadcast(session, frame) {
		const text = JSON.stringify(frame);
		for (const socket of session.sockets) this.sendOutTo(session, socket, text);
		if (session.pending > OUT_HIGH_WATER) this.setPaused(session, true);
	}
	/**
	* Send one already-stringified `out` frame to ONE socket with accounting.
	*
	* Shared by `broadcast` and by the replay on `attach`; the byte count must be
	* counted once per socket so the session's brake reflects every socket's
	* backlog (see `Session.pending`).
	*/
	sendOutTo(session, socket, text) {
		const size = Buffer.byteLength(text, "utf8");
		let settled = false;
		const done = () => {
			if (settled) return;
			settled = true;
			const left = session.outstanding.get(socket);
			if (left === void 0) return;
			const remaining = Math.max(0, left - size);
			if (remaining === 0) session.outstanding.delete(socket);
			else session.outstanding.set(socket, remaining);
			session.pending = Math.max(0, session.pending - size);
			if (session.pending <= OUT_LOW_WATER) this.setPaused(session, false);
		};
		session.pending += size;
		session.outstanding.set(socket, (session.outstanding.get(socket) ?? 0) + size);
		try {
			socket.send(text, done);
		} catch {
			done();
		}
	}
};
//#endregion
//#region src/listen-ports.ts
/** Prefix of every control line the probe prints (also the "did it answer" proof). */
const LISTEN_PORTS_MARK = "@@RVS-PORTS";
/**
* Budget for the whole probe. A handful of local commands over one channel; if
* `ss` hangs (a stuck kernel table), the route answers with the exec deadline
* instead of holding the panel's refresh forever.
*/
const LISTEN_PORTS_TIMEOUT_MS = 15e3;
/**
* The remote probe line.
*
* `if/elif/fi` rather than `a && b || c` chains: the shell's operator
* precedence would make a failing `ss` fall through into `netstat`'s branch in
* ways that depend on the last command's status, and one missing tool would be
* indistinguishable from a tool that ran and failed.
*
* `-p` is requested first and silently degrades to `-n`: it only ADDS process
* names, and it is allowed for a non-root user (the kernel just omits other
* users' sockets). `netstat -an` is the last resort for macOS, whose `-l` is
* not the Linux spelling; the parser understands both the colon and the dotted
* `addr.port` form.
*/
function listenPortsCommand() {
	return [
		"export LC_ALL=C",
		"if command -v ss >/dev/null 2>&1; then",
		`  echo "${LISTEN_PORTS_MARK} ss"`,
		"  ss -ltnp 2>/dev/null || ss -ltn 2>/dev/null",
		"elif command -v netstat >/dev/null 2>&1; then",
		`  echo "${LISTEN_PORTS_MARK} netstat"`,
		"  netstat -ltnp 2>/dev/null || netstat -ltn 2>/dev/null || netstat -an 2>/dev/null",
		"else",
		`  echo "${LISTEN_PORTS_MARK} none"`,
		"fi",
		`echo "${LISTEN_PORTS_MARK} end"`
	].join("\n");
}
function splitAddressPort(value) {
	let addr;
	let portText;
	const dotted = /^(.*)\.(\d+)$/.exec(value);
	if (dotted !== null) {
		addr = dotted[1] ?? "";
		portText = dotted[2] ?? "";
	} else if (value.includes(":")) {
		const at = value.lastIndexOf(":");
		addr = value.slice(0, at);
		portText = value.slice(at + 1);
		if (addr.startsWith("[") && addr.endsWith("]")) addr = addr.slice(1, -1);
	} else return;
	if (addr === "" || !/^[0-9]+$/.test(portText)) return void 0;
	const port = Number(portText);
	if (!Number.isInteger(port) || port < 1 || port > 65535) return void 0;
	return {
		addr,
		port
	};
}
/** `[::]:22` → `[::]` for display; the bracket strip above already handles it. */
function normalizeAddr(addr) {
	if (addr === "" || addr === "*") return "*";
	return addr;
}
/** Process name out of `users:(("sshd",pid=1,fd=3))`, if the tool printed one. */
function processOf(text) {
	const match = /users:\(\("([^"]+)"/.exec(text);
	if (match !== null) return match[1];
	const short = /(?:^|\s)[0-9]+\/([^\s/]+)/.exec(text);
	return short === null ? void 0 : short[1];
}
/** One `ss -ltn[p]` row, or undefined for headers/foreign lines. */
function parseSsLine(line) {
	if (!line.startsWith("LISTEN ")) return void 0;
	const fields = line.split(/\s+/);
	const local = fields[3];
	if (local === void 0) return void 0;
	const split = splitAddressPort(local);
	if (split === void 0) return void 0;
	const process = fields.length > 5 ? processOf(fields.slice(5).join(" ")) : void 0;
	return {
		addr: normalizeAddr(split.addr),
		port: split.port,
		...process === void 0 ? {} : { process }
	};
}
/** One `netstat -ltn[p]` / `netstat -an` row, or undefined for headers. */
function parseNetstatLine(line) {
	if (!/^tcp[0-9]*\s/.test(line)) return void 0;
	const fields = line.split(/\s+/);
	const stateAt = fields.indexOf("LISTEN");
	if (stateAt < 0) return void 0;
	const local = fields[3];
	if (local === void 0) return void 0;
	const split = splitAddressPort(local);
	if (split === void 0) return void 0;
	const tail = fields.slice(stateAt + 1).join(" ");
	const process = tail === "" ? void 0 : processOf(tail);
	return {
		addr: normalizeAddr(split.addr),
		port: split.port,
		...process === void 0 ? {} : { process }
	};
}
/**
* Parse one probe's stdout into the panel's result.
*
* @param stdout - the probe's standard output (both tools plus markers).
* @param exitCode - the exec exit code; a non-zero run with no `end` marker is
*   reported as `unknown`, because an interrupted probe proves nothing about
*   the ports it never reached.
*/
function parseListenPorts(stdout, exitCode) {
	let tool = "unknown";
	let sawEnd = false;
	/** Lines that looked like a candidate row, for the "parsed nothing" verdict. */
	let sawCandidate = false;
	const seen = /* @__PURE__ */ new Map();
	for (const raw of stdout.split("\n")) {
		const line = raw.trim();
		if (line === "") continue;
		if (line.startsWith("@@RVS-PORTS")) {
			const arg = line.slice(11).trim();
			if (arg === "end") sawEnd = true;
			else if (arg === "ss" || arg === "netstat" || arg === "none") tool = arg;
			continue;
		}
		const parsed = tool === "ss" ? parseSsLine(line) : tool === "netstat" ? parseNetstatLine(line) : void 0;
		if (parsed !== void 0) {
			const key = `${parsed.addr}|${parsed.port}`;
			if (!seen.has(key)) seen.set(key, parsed);
			sawCandidate = true;
			continue;
		}
		if (tool === "ss" && line.startsWith("LISTEN ")) sawCandidate = true;
		if (tool === "netstat" && /^tcp[0-9]*\s/.test(line) && line.includes("LISTEN")) sawCandidate = true;
	}
	if (tool === "none") return {
		tool,
		ports: [],
		error: "neither ss nor netstat is installed on the remote host"
	};
	if (tool === "unknown") return {
		tool,
		ports: [],
		error: "the remote probe did not answer (no marker line in its output)"
	};
	if (!sawEnd && exitCode !== null && exitCode !== 0) return {
		tool,
		ports: [],
		error: `the remote probe exited with code ${exitCode} before it finished`
	};
	if (exitCode === null) return {
		tool: "unknown",
		ports: [],
		error: "the remote probe ended without an exit status (the SSH channel closed)"
	};
	const ports = [...seen.values()].sort((left, right) => left.port - right.port || (left.addr < right.addr ? -1 : left.addr > right.addr ? 1 : 0));
	if (ports.length === 0 && sawCandidate) return {
		tool,
		ports: [],
		error: `${tool} printed listening sockets but the output could not be parsed`
	};
	if (ports.length > 500) return {
		tool,
		ports: ports.slice(0, 500),
		error: `only the first 500 listening sockets are listed`
	};
	return {
		tool,
		ports
	};
}
//#endregion
//#region src/metrics.ts
/**
* One bounded POSIX probe for the host monitor panel, and its pure parser.
*
* Why a shell one-liner instead of the helper or Python on the remote:
* - the plugin targets bare POSIX hosts (the doctor probe already works this
*   way); requiring `python3`/`psutil` would make the panel dead on a stock
*   router or NAS;
* - one `exec` over the pooled SSH channel needs no helper deploy and no
*   version handshake, so the panel also works on a host the deploy pipeline
*   never touched.
*
* Every fact is a marker line (`@@RVS-MET key detail`), so a banner printed by
* a login shell or a stray line of a command can never be mistaken for a
* measurement. A metric the host cannot answer is `null` (rendered as unknown),
* never zero: a VM without a thermal zone has no temperature, it does not have
* 0 °C.
*
* CPU% and the network rate are DELTAS over the previous sample: the caller
* keeps the counters (`cpuPercent` / `netRateBps` below). The first sample is
* honestly unknown instead of a made-up number.
*
* Linux is the supported source (`/proc`). A host that is not Linux simply
* answers `unknown`, which the UI renders as "unknown", not as an empty host.
*/
/** Prefix of every control line the probe prints (also the "did it answer" proof). */
const METRICS_MARK = "@@RVS-MET";
/**
* Budget for the whole probe.
*
* A handful of `/proc` reads over one channel: if the host itself is stuck (a
* hung mount, a thief of a process, a network blip) the route must answer with
* the exec deadline instead of holding the monitor's poll forever.
*/
const METRICS_TIMEOUT_MS = 8e3;
/**
* The remote probe line.
*
* `printf` never interpolates the input; every value comes from a fixed local
* command. `2>/dev/null` is only used where the missing tool/file is itself a
* normal answer (`/proc` on a non-Linux host); the parser then sees an empty
* value and reports it as unknown rather than as a zero.
*/
function metricsCommand() {
	const mark = METRICS_MARK;
	return [
		"export LC_ALL=C",
		`printf '%s begin\\n' '${mark}'`,
		`printf '%s kernel %s\\n' '${mark}' "$(uname -srm 2>/dev/null)"`,
		`printf '%s cores %s\\n' '${mark}' "$(getconf _NPROCESSORS_ONLN 2>/dev/null || nproc 2>/dev/null)"`,
		`printf '%s uptime %s\\n' '${mark}' "$(cut -d' ' -f1 /proc/uptime 2>/dev/null)"`,
		`printf '%s load %s\\n' '${mark}' "$(cut -d' ' -f1-3 /proc/loadavg 2>/dev/null)"`,
		`printf '%s cpu %s\\n' '${mark}' "$(awk '/^cpu /{print $2,$3,$4,$5,$6,$7,$8,$9; exit}' /proc/stat 2>/dev/null)"`,
		`printf '%s mem %s\\n' '${mark}' "$(awk '/^MemTotal:/{t=$2} /^MemAvailable:/{a=$2} /^MemFree:/{f=$2} /^Buffers:/{b=$2} /^Cached:/{c=$2} END{if(t=="")exit; if(a=="")a=f+b+c; printf "%s %s", t, a}' /proc/meminfo 2>/dev/null)"`,
		`printf '%s swap %s\\n' '${mark}' "$(awk '/^SwapTotal:/{t=$2} /^SwapFree:/{f=$2} END{if(t=="")exit; printf "%s %s", t, f}' /proc/meminfo 2>/dev/null)"`,
		`printf '%s disk %s\\n' '${mark}' "$(df -Pk / 2>/dev/null | awk 'NR==2{print $2, $3}')"`,
		`printf '%s net %s\\n' '${mark}' "$(awk 'NR>2{iface=$1; sub(/:$/,"",iface); if(iface=="lo")next; rx+=$2; tx+=$10; n++} END{if(n==0)exit; printf "%s %s", rx+0, tx+0}' /proc/net/dev 2>/dev/null)"`,
		`printf '%s temp %s\\n' '${mark}' "$(for f in /sys/class/thermal/thermal_zone*/temp; do if [ -r "$f" ]; then cat "$f"; break; fi; done 2>/dev/null)"`,
		`printf '%s model %s\\n' '${mark}' "$(awk -F: '/model name/{sub(/^[ \\t]+/,"",$2); print $2; exit}' /proc/cpuinfo 2>/dev/null)"`,
		`printf '%s ip %s\\n' '${mark}' "$(hostname -I 2>/dev/null | awk '{print $1}')"`,
		`printf '%s procs %s\\n' '${mark}' "$(n=0; for d in /proc/[0-9]*; do [ -d "$d" ] && n=$((n+1)); done; printf '%s' "$n")"`,
		`printf '%s threads %s\\n' '${mark}' "$(awk '{split($4,a,"/"); print a[2]; exit}' /proc/loadavg 2>/dev/null)"`,
		`printf '%s socks %s\\n' '${mark}' "$(s=''; for f in /proc/net/sockstat /proc/net/sockstat6; do [ -r "$f" ] && s="$s $f"; done; [ -n "$s" ] && awk '/^TCP:/{t=$3} /^UDP:/{u=$3} /^TCP6:/{t6=$3} /^UDP6:/{u6=$3} END{if(t==""&&t6=="")exit; printf "%s %s", t+t6, u+u6}' $s)"`,
		`printf '%s distro %s\\n' '${mark}' "$(for f in /etc/os-release /usr/lib/os-release; do [ -r "$f" ] || continue; v=$(awk -F= '/^PRETTY_NAME=/{sub(/^"/,"",$2); sub(/"$/,"",$2); print $2; exit}' "$f"); [ -n "$v" ] && { printf '%s' "$v"; break; }; done)"`,
		`printf '%s hostname %s\\n' '${mark}' "$(IFS= read -r h </proc/sys/kernel/hostname 2>/dev/null && printf '%s' "$h")"`,
		`printf '%s end\\n' '${mark}'`
	].join("\n");
}
/** Anchored marker: a metric line's content can never forge or split a marker. */
const LINE_RE = new RegExp(`^${METRICS_MARK} ([a-z]+)(?: (.*))?$`);
const EMPTY = {
	kernel: null,
	cpuCores: null,
	cpuModel: null,
	ip: null,
	distro: null,
	hostname: null,
	uptimeSeconds: null,
	load: null,
	cpu: null,
	memTotalBytes: null,
	memUsedBytes: null,
	swapTotalBytes: null,
	swapUsedBytes: null,
	diskTotalBytes: null,
	diskUsedBytes: null,
	temperatureC: null,
	net: null,
	procCount: null,
	threadCount: null,
	tcpCount: null,
	udpCount: null
};
function unavailable(reason) {
	return {
		state: "unknown",
		reason,
		...EMPTY
	};
}
function numberFrom(text) {
	if (text === void 0 || text.trim() === "") return null;
	const value = Number(text.trim());
	return Number.isFinite(value) ? value : null;
}
function intFrom(text) {
	const value = numberFrom(text);
	return value === null ? null : Math.trunc(value);
}
function tokensOf(detail) {
	return detail === void 0 ? [] : detail.trim().split(/\s+/).filter((token) => token !== "");
}
function textOf(facts, key) {
	const value = facts.get(key);
	if (value === void 0) return null;
	const trimmed = value.trim();
	return trimmed === "" ? null : trimmed;
}
/**
* Parse the probe's stdout.
*
* Exit-code/timed-out/transport outcomes are answered BEFORE the markers so a
* half-written probe can never be reported as a complete sample.
*/
function parseMetrics(stdout, options) {
	if (options.error !== void 0 && options.error !== "") return unavailable(options.error);
	if (options.timedOut === true) return unavailable(`probe timed out after ${METRICS_TIMEOUT_MS / 1e3}s`);
	if (options.exitCode === null) return unavailable("the SSH channel closed before the probe exited");
	if (options.exitCode !== 0) {
		const first = (options.stderr ?? "").trim().split(/\r?\n/)[0] ?? "";
		return unavailable(`probe exited with code ${options.exitCode}${first === "" ? "" : `: ${first}`}`);
	}
	const facts = /* @__PURE__ */ new Map();
	let sawBegin = false;
	let sawEnd = false;
	for (const raw of stdout.split(/\r?\n/)) {
		const match = LINE_RE.exec(raw.trim());
		if (match === null) continue;
		const key = match[1];
		const detail = match[2] ?? "";
		if (key === void 0) continue;
		if (key === "begin") {
			sawBegin = true;
			continue;
		}
		if (key === "end") {
			sawEnd = true;
			continue;
		}
		facts.set(key, detail);
	}
	if (!sawBegin) return unavailable("the probe did not start (no begin marker)");
	if (!sawEnd) return unavailable("the probe did not finish (no end marker)");
	const cpuTokens = tokensOf(facts.get("cpu"));
	const cpu = cpuTokens.length >= 8 ? {
		total: cpuTokens.slice(0, 8).reduce((sum, token) => sum + (Number(token) || 0), 0),
		idle: (Number(cpuTokens[3]) || 0) + (Number(cpuTokens[4]) || 0)
	} : null;
	const memTokens = tokensOf(facts.get("mem"));
	const memTotalKb = memTokens.length >= 2 ? numberFrom(memTokens[0]) : null;
	const memAvailableKb = memTokens.length >= 2 ? numberFrom(memTokens[1]) : null;
	const memTotalBytes = memTotalKb === null ? null : memTotalKb * 1024;
	const memUsedBytes = memTotalBytes === null || memAvailableKb === null ? null : Math.max(0, memTotalBytes - memAvailableKb * 1024);
	const swapTokens = tokensOf(facts.get("swap"));
	const swapTotalKb = swapTokens.length >= 2 ? numberFrom(swapTokens[0]) : null;
	const swapFreeKb = swapTokens.length >= 2 ? numberFrom(swapTokens[1]) : null;
	const swapTotalBytes = swapTotalKb === null ? null : swapTotalKb * 1024;
	const swapUsedBytes = swapTotalBytes === null || swapFreeKb === null ? null : Math.max(0, swapTotalBytes - swapFreeKb * 1024);
	const diskTokens = tokensOf(facts.get("disk"));
	const diskTotalKb = diskTokens.length >= 2 ? numberFrom(diskTokens[0]) : null;
	const diskUsedKb = diskTokens.length >= 2 ? numberFrom(diskTokens[1]) : null;
	const diskTotalBytes = diskTotalKb === null ? null : diskTotalKb * 1024;
	const diskUsedBytes = diskUsedKb === null ? null : diskUsedKb * 1024;
	const loadTokens = tokensOf(facts.get("load"));
	const load = loadTokens.length >= 3 ? [
		Number(loadTokens[0]) || 0,
		Number(loadTokens[1]) || 0,
		Number(loadTokens[2]) || 0
	] : null;
	const netTokens = tokensOf(facts.get("net"));
	const net = netTokens.length >= 2 ? {
		rx: Number(netTokens[0]) || 0,
		tx: Number(netTokens[1]) || 0
	} : null;
	const sockTokens = tokensOf(facts.get("socks"));
	const tcpCount = sockTokens.length >= 2 ? intFrom(sockTokens[0]) : null;
	const udpCount = sockTokens.length >= 2 ? intFrom(sockTokens[1]) : null;
	const temperatureMilli = intFrom(facts.get("temp"));
	const temperatureC = temperatureMilli === null ? null : temperatureMilli / 1e3;
	if (cpu === null && memTotalBytes === null) return unavailable("the probe answered without /proc CPU or memory (not a Linux host?)");
	return {
		state: "ok",
		kernel: textOf(facts, "kernel"),
		cpuCores: intFrom(facts.get("cores")),
		cpuModel: textOf(facts, "model"),
		ip: tokensOf(facts.get("ip"))[0] ?? null,
		distro: textOf(facts, "distro"),
		hostname: textOf(facts, "hostname"),
		uptimeSeconds: numberFrom(facts.get("uptime")),
		load,
		cpu,
		memTotalBytes,
		memUsedBytes,
		swapTotalBytes,
		swapUsedBytes,
		diskTotalBytes,
		diskUsedBytes,
		temperatureC,
		net,
		procCount: intFrom(facts.get("procs")),
		threadCount: intFrom(facts.get("threads")),
		tcpCount,
		udpCount
	};
}
/**
* CPU busy percentage between two counter samples.
*
* Null when a counter is missing, the sum did not advance, or the counters
* went backwards (a reboot between the two samples): all three mean "unknown",
* not "0%".
*/
function cpuPercent(previous, next) {
	if (previous === null || previous === void 0 || next === null || next === void 0) return null;
	const total = next.total - previous.total;
	const idle = next.idle - previous.idle;
	if (total <= 0 || idle < 0 || idle > total) return null;
	return Math.min(100, Math.max(0, (1 - idle / total) * 100));
}
/**
* Network bytes-per-second between two counter samples.
*
* Null when either counter is missing, the interval is not positive, or a
* counter went backwards (a reboot): a rate computed from a reset counter is
* noise, and showing it as a huge spike would be worse than "unknown".
*/
function netRateBps(previous, next, elapsedMs) {
	if (previous === null || previous === void 0 || next === null || next === void 0) return null;
	if (elapsedMs === null || elapsedMs === void 0 || !Number.isFinite(elapsedMs) || elapsedMs <= 0) return null;
	const rx = next.rx - previous.rx;
	const tx = next.tx - previous.tx;
	if (rx < 0 || tx < 0) return null;
	const seconds = elapsedMs / 1e3;
	return {
		rx: rx / seconds,
		tx: tx / seconds
	};
}
/** Bytes as a percentage of a total; null when either side is unknown. */
function usedPercent(used, total) {
	if (used === null || total === null || total <= 0) return null;
	return Math.min(100, Math.max(0, used / total * 100));
}
function messageOf$2(error) {
	return error instanceof Error ? error.message : String(error);
}
/** Every field null: an honest "we did not get an answer". */
function emptyMetrics(alias, state, reason, sampledAt) {
	return {
		alias,
		state,
		reason,
		sampledAt,
		kernel: null,
		cpuCores: null,
		cpuModel: null,
		ip: null,
		distro: null,
		hostname: null,
		uptimeSeconds: null,
		load1: null,
		load5: null,
		load15: null,
		cpuPercent: null,
		memUsedBytes: null,
		memTotalBytes: null,
		memPercent: null,
		swapUsedBytes: null,
		swapTotalBytes: null,
		swapPercent: null,
		diskUsedBytes: null,
		diskTotalBytes: null,
		diskPercent: null,
		temperatureC: null,
		netRxBps: null,
		netTxBps: null,
		netRxBytes: null,
		netTxBytes: null,
		procCount: null,
		threadCount: null,
		tcpCount: null,
		udpCount: null
	};
}
var HostMonitor = class {
	pool;
	now;
	freshMs;
	cache = /* @__PURE__ */ new Map();
	inflight = /* @__PURE__ */ new Map();
	/**
	* Bumped by `forget`. A probe that started before a host edit/delete must not
	* write its answer into the cache afterwards — the counters belong to the old
	* connection, and a re-created host with the same alias would briefly read a
	* stale sample.
	*/
	generations = /* @__PURE__ */ new Map();
	constructor(pool, options = {}) {
		this.pool = pool;
		this.now = options.now ?? (() => Date.now());
		this.freshMs = options.freshMs ?? 1e3;
	}
	/** One sample for one alias; `force` bypasses the reuse window (manual refresh). */
	async sample(alias, force = false) {
		const cached = this.cache.get(alias);
		if (!force && cached !== void 0 && this.now() - cached.snapshot.sampledAt < this.freshMs) return cached.snapshot;
		const running = this.inflight.get(alias);
		if (running !== void 0) return running;
		const task = this.probe(alias).finally(() => {
			if (this.inflight.get(alias) === task) this.inflight.delete(alias);
		});
		this.inflight.set(alias, task);
		return task;
	}
	/** Drop everything known about one alias (host edited or deleted). */
	forget(alias) {
		this.cache.delete(alias);
		this.inflight.delete(alias);
		this.generations.set(alias, (this.generations.get(alias) ?? 0) + 1);
	}
	/**
	* Snapshots already in the cache, without dialing anything.
	*
	* A GET must not have a dial side effect: listing what the Host knows is the
	* read-only shape, and only an explicit per-host request (or the opt-in batch
	* flag) may wake a sleeping host.
	*/
	cached() {
		return [...this.cache.values()].map((entry) => entry.snapshot).sort((left, right) => left.alias < right.alias ? -1 : left.alias > right.alias ? 1 : 0);
	}
	async probe(alias) {
		const generation = this.generations.get(alias) ?? 0;
		const startedAt = this.now();
		let result;
		try {
			result = await this.pool.exec(alias, metricsCommand(), {
				timeoutMs: METRICS_TIMEOUT_MS,
				lane: "monitor"
			});
		} catch (error) {
			return emptyMetrics(alias, "error", messageOf$2(error), startedAt);
		}
		if (result.error !== void 0 && result.error !== "") return emptyMetrics(alias, "error", result.error, startedAt);
		const parsed = parseMetrics(result.stdout, {
			exitCode: result.exitCode,
			timedOut: result.timedOut,
			stderr: result.stderr
		});
		const sampledAt = this.now();
		const previous = this.cache.get(alias);
		const elapsedMs = previous?.counterAt === null || previous?.counterAt === void 0 ? null : Math.max(0, sampledAt - previous.counterAt);
		const cpu = cpuPercent(previous?.cpu ?? null, parsed.cpu);
		const rate = netRateBps(previous?.net ?? null, parsed.net, elapsedMs);
		const snapshot = {
			alias,
			state: parsed.state === "ok" ? "ok" : "unknown",
			...parsed.reason === void 0 ? {} : { reason: parsed.reason },
			sampledAt,
			kernel: parsed.kernel,
			cpuCores: parsed.cpuCores,
			cpuModel: parsed.cpuModel,
			ip: parsed.ip,
			distro: parsed.distro,
			hostname: parsed.hostname,
			uptimeSeconds: parsed.uptimeSeconds,
			load1: parsed.load?.[0] ?? null,
			load5: parsed.load?.[1] ?? null,
			load15: parsed.load?.[2] ?? null,
			cpuPercent: cpu,
			memUsedBytes: parsed.memUsedBytes,
			memTotalBytes: parsed.memTotalBytes,
			memPercent: usedPercent(parsed.memUsedBytes, parsed.memTotalBytes),
			swapUsedBytes: parsed.swapUsedBytes,
			swapTotalBytes: parsed.swapTotalBytes,
			swapPercent: usedPercent(parsed.swapUsedBytes, parsed.swapTotalBytes),
			diskUsedBytes: parsed.diskUsedBytes,
			diskTotalBytes: parsed.diskTotalBytes,
			diskPercent: usedPercent(parsed.diskUsedBytes, parsed.diskTotalBytes),
			temperatureC: parsed.temperatureC,
			netRxBps: rate?.rx ?? null,
			netTxBps: rate?.tx ?? null,
			netRxBytes: parsed.net?.rx ?? null,
			netTxBytes: parsed.net?.tx ?? null,
			procCount: parsed.procCount,
			threadCount: parsed.threadCount,
			tcpCount: parsed.tcpCount,
			udpCount: parsed.udpCount
		};
		const counters = parsed.cpu ?? previous?.cpu ?? null;
		const countersAt = parsed.cpu === null ? previous?.counterAt ?? null : sampledAt;
		const net = parsed.net ?? previous?.net ?? null;
		if ((this.generations.get(alias) ?? 0) === generation) this.cache.set(alias, {
			snapshot,
			cpu: counters,
			net,
			counterAt: countersAt
		});
		return snapshot;
	}
};
//#endregion
//#region src/processes.ts
/** Marker proving which probe branch actually ran. */
const PROCESSES_MARK = "@@RVS-PROCS";
/** Budget for the whole probe; a stuck process table must not pin a channel. */
const PROCESSES_TIMEOUT_MS = 15e3;
/**
* One bounded probe.
*
* GNU first (`--sort` + `etimes`), then the portable `ps aux` table for BSD /
* old systems (`ppid` and elapsed time are unknown there). The marker
* line is printed BEFORE the table so an interrupted probe is distinguishable
* from a genuinely empty one; the final marker lets the parser reject a
* truncated run.
*/
function processesCommand(max = 500) {
	const cap = Math.max(1, Math.min(500, Math.floor(max)));
	const gnu = `ps -eo pid=,ppid=,user:20=,pcpu=,pmem=,etimes=,args= --sort=-pcpu 2>/dev/null`;
	return [
		"export LC_ALL=C",
		`if ${gnu} >/dev/null 2>&1; then`,
		`  echo "${PROCESSES_MARK} gnu"`,
		`  ${gnu} | head -n ${cap + 1}`,
		"elif ps aux >/dev/null 2>&1; then",
		`  echo "${PROCESSES_MARK} bsd"`,
		`  ps aux | tail -n +2 | sort -k3 -rn | head -n ${cap + 1}`,
		"else",
		`  echo "${PROCESSES_MARK} none"`,
		"fi",
		`echo "${PROCESSES_MARK} end"`
	].join("\n");
}
function isKillSignal(value) {
	return value === "TERM" || value === "KILL";
}
/** Assert a PID a process snapshot may contain (1 is the remote init). */
function assertProcessPid(value) {
	const pid = typeof value === "number" ? value : Number(value);
	if (!Number.isInteger(pid) || pid <= 1 || pid > 2147483647) throw new Error("invalid process id");
	return pid;
}
/**
* Build the one kill command. The PID has already passed the snapshot check;
* single-quoting it keeps the command shape uniform with every other builder.
*/
function killCommand(pid, signal) {
	return `kill -s ${signal} ${shQuote(String(assertProcessPid(pid)))}`;
}
function numberOr(value) {
	if (!/^[0-9]+(?:\.[0-9]+)?$/.test(value)) return null;
	const number = Number(value);
	return Number.isFinite(number) ? number : null;
}
/** Bound one argv line before it is serialized into the JSON response. */
function trimCommand(command) {
	return command.length <= 300 ? command : `${command.slice(0, 299)}…`;
}
/** GNU row: pid ppid user pcpu pmem etimes args. */
function parseGnuRow(line) {
	const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+([0-9.]+)\s+([0-9.]+)\s+(\d+)\s+(.*)$/.exec(line);
	if (match === null) return void 0;
	const pid = match[1];
	const ppid = match[2];
	const user = match[3];
	const cpu = match[4];
	const mem = match[5];
	const elapsed = match[6];
	const command = match[7];
	return {
		pid: Number(pid),
		ppid: Number(ppid),
		user,
		cpuPercent: numberOr(cpu) ?? 0,
		memPercent: numberOr(mem) ?? 0,
		elapsedSeconds: numberOr(elapsed) ?? null,
		command: trimCommand(command.trim())
	};
}
/** BSD `ps aux` row: user pid %cpu %mem vsz rss tt stat started time command. */
function parseBsdRow(line) {
	const match = /^\s*(\S+)\s+(\d+)\s+([0-9.]+)\s+([0-9.]+)\s+\S+\s+\S+\s+\S+\s+\S+\s+(\S+)\s+\S+\s+(.*)$/.exec(line);
	if (match === null) return void 0;
	const user = match[1];
	const pid = match[2];
	const cpu = match[3];
	const mem = match[4];
	const command = match[6];
	return {
		pid: Number(pid),
		ppid: 0,
		user,
		cpuPercent: numberOr(cpu) ?? 0,
		memPercent: numberOr(mem) ?? 0,
		elapsedSeconds: null,
		command: trimCommand(command.trim())
	};
}
/**
* Parse one probe. `exitCode === null` (channel died) or a missing end marker
* means `unknown`, never an empty process table.
*/
function parseProcesses(stdout, exitCode) {
	const lines = stdout.split("\n").map((line) => line.endsWith("\r") ? line.slice(0, -1) : line);
	const markerAt = lines.findIndex((line) => line.trim() === `@@RVS-PROCS gnu` || line.trim() === `@@RVS-PROCS bsd` || line.trim() === `@@RVS-PROCS none`);
	if (exitCode === null || markerAt < 0) return {
		tool: "unknown",
		processes: [],
		truncated: false,
		error: "the remote process probe ended without a complete answer"
	};
	const marker = lines[markerAt]?.trim() ?? "";
	let endAt = -1;
	for (let index = lines.length - 1; index > markerAt; index -= 1) if (lines[index].trim() === `@@RVS-PROCS end`) {
		endAt = index;
		break;
	}
	if (endAt < 0) return {
		tool: "unknown",
		processes: [],
		truncated: false,
		error: "the remote process probe was interrupted"
	};
	if (marker.endsWith("none")) return {
		tool: "none",
		processes: [],
		truncated: false
	};
	const gnu = marker.endsWith("gnu");
	const parsedProcesses = [];
	for (const line of lines.slice(markerAt + 1, endAt)) {
		if (line.trim() === "") continue;
		const row = gnu ? parseGnuRow(line) : parseBsdRow(line);
		if (row !== void 0 && !row.command.includes("@@RVS-PROCS")) parsedProcesses.push(row);
	}
	if (parsedProcesses.length === 0) return {
		tool: "unknown",
		processes: [],
		truncated: false,
		error: "the remote ps output could not be parsed"
	};
	const truncated = parsedProcesses.length > 500;
	return {
		tool: gnu ? "gnu" : "bsd",
		processes: parsedProcesses.slice(0, 500),
		truncated
	};
}
//#endregion
//#region src/compress.ts
/**
* Remote archive/extract commands: `tar.gz` produced and consumed ON the remote
* host.
*
* Why this module exists
* ----------------------
* Every string here becomes a remote shell command, and the interesting failures
* are all silent:
*
*  - **A path that escapes the command's quoting.** A directory called
*    `my stuff; rm -rf ~` must be one argument, not two statements. Everything
*    goes through `shQuote`.
*  - **A tar member read as an OPTION.** A name starting with `-` is archived as
*    `./-name` (member prefix), never as a bare `-name`.
*  - **An extraction that writes OUTSIDE its target.** A `tar.gz` is not
*    trusted input: it can hold `../../etc/...` or an absolute path, and plain
*    `tar -xpzf` would happily write it there. Extraction is therefore done with
*    `--no-same-owner` and, on GNU tar, a filter that refuses absolute/`..`
*    members — the guard the download side never needed because it only ever
*    READ.
*  - **An archive of `/`.** Refused: nobody archives the remote root, and it
*    would run for hours.
*
* Pure (no fs, no ssh), so a gate can drive every branch.
*/
/**
* Normalize one remote path for the command builder.
*
* `/a/b/..` legitimately means `/a`, and `files.stat()` already normalizes — but
* the command must be derived from the SAME value the guard checked, or a raw
* `/..` passes the check and then archives the whole root.
*
* POSIX filenames may contain a literal `\`, which is an ordinary character
* there (audit C-8/S-22). Rewriting it to `/` made this builder name a
* DIFFERENT path than the one listed and removed; only `/` separates segments.
*/
function archiveTarget(raw) {
	const path = posix.normalize(String(raw)).replace(/\/+$/, "");
	if (path === "" || path === "/") throw new Error("refusing to archive the remote root");
	if (!path.startsWith("/")) throw new Error("remote path must be absolute");
	if (path.split("/").includes("..")) throw new Error("path must not contain ..");
	return path;
}
/**
* Command substitution that expands to `--no-unquote` only where `tar --help`
* advertises it (GNU tar), and to nothing on tars that take names literally
* (busybox/BSD, which reject the option). It is a single word inside one simple
* `tar …` command, so `timeout -k 3 600 <command>` wrappers and `pool.exec`
* keep working.
*/
const NO_UNQUOTE = "$(tar --help 2>&1 | grep -q no-unquote && printf '%s' --no-unquote) ";
/**
* Build a `tar -c` invocation that can address a MEMBER name containing `\`.
*
* GNU tar UNQUOTES backslashes in command-line member names: `./a\b.txt` is
* looked up as `a\b.txt` (or `ab.txt`) and the archive fails with "Cannot
* stat". `--no-unquote` turns that off; a name without a backslash keeps
* exactly the old command, so no existing host pays for the probe.
*/
function tarCreate(members, build) {
	if (!members.some((member) => member.includes("\\"))) return build("");
	return build(NO_UNQUOTE);
}
/**
* One command that creates `archivePath` from ONE file or directory.
*
* The member is stored as `./name` (not `name`) so a name starting with `-`
* cannot be read as an option; `-C` names the parent instead of relying on a
* shell `cd`, so the surrounding directory is never touched.
*
* @param sourcePath - absolute remote path of the entry.
* @param archivePath - absolute remote path of the `.tar.gz` to create.
*/
function compressCommand(sourcePath, archivePath) {
	const source = archiveTarget(sourcePath);
	const target = archivePath.replace(/\/+$/, "");
	if (!target.startsWith("/")) throw new Error("archive path must be absolute");
	if (target === source) throw new Error("the archive cannot replace its own input");
	const parent = posix.dirname(source);
	const member = `./${posix.basename(source)}`;
	return tarCreate([member], (options) => `tar ${options}-czf ${shQuote(target)} -C ${shQuote(parent)} ${shQuote(member)}`);
}
/**
* One command that creates `archivePath` from SEVERAL entries.
*
* GNU tar takes one `-C` before each member, so a selection spanning several
* directories keeps each entry's real parent while storing every member under
* its own bare name. Two entries with the same basename collide inside the
* archive by design — the alternative is a synthetic tree the remote never had,
* and the caller has already refused duplicates.
*/
function compressSelectionCommand(paths, archivePath) {
	if (paths.length === 0) throw new Error("refusing to archive an empty selection");
	const target = archivePath.replace(/\/+$/, "");
	if (!target.startsWith("/")) throw new Error("archive path must be absolute");
	const entries = [];
	for (const raw of paths) {
		const path = archiveTarget(raw);
		entries.push({
			parent: posix.dirname(path),
			member: `./${posix.basename(path)}`
		});
	}
	return tarCreate(entries.map((entry) => entry.member), (options) => {
		let command = `tar ${options}-czf ${shQuote(target)}`;
		for (const entry of entries) command += ` -C ${shQuote(entry.parent)} ${shQuote(entry.member)}`;
		return command;
	});
}
/** The directory an archive extracts INTO (its own basename, minus the suffix). */
function extractDirOf(archivePath) {
	const path = posix.normalize(String(archivePath)).replace(/\/+$/, "");
	if (path === "" || path === "/") throw new Error("refusing to extract into the remote root");
	if (!path.startsWith("/")) throw new Error("archive path must be absolute");
	const parent = posix.dirname(path);
	const stem = posix.basename(path).replace(/\.(?:tar\.gz|tar\.bz2|tar\.xz|tgz|tbz2|txz|tar|gz|bz2|xz|zip)$/i, "").replace(/\.(?:tar|gz|zip)$/i, "");
	/**
	* A stem of `.`/`..` must never become the extraction directory.
	*
	* `..tar.gz` reduces to `.` and `...tar.gz` to `..`, so joining them onto the
	* parent yields `/home/me/.` and `/home/me/..` — the folder itself and its
	* PARENT. Both start with `/`, so an absolute-path check passes them, and the
	* archive would unpack one level above the directory the user pointed at
	* (2026-12-02 review, MUST). A stem with a separator cannot come from
	* `basename` today; it is refused here rather than trusted.
	*/
	const name = stem === "" || stem === "." || stem === ".." || stem.includes("/") ? "extracted" : stem;
	return parent === "/" ? `/${name}` : `${parent}/${name}`;
}
/**
* The extraction command for one `.tar.gz`.
*
* An archive is UNTRUSTED input — it may come from another machine, another
* user, or a build artifact nobody inspected. A plain `tar -xzf` honours members
* named `../../etc/passwd` and follows symlink members out of the target, so the
* command has to bound what it is willing to write:
*
*  - the archive is first PROVEN READABLE, and then the member list is checked in
*    two passes, because neither listing alone answers the question:
*      0. `tar -tPzf … >/dev/null` must succeed on its own. This is not
*         belt-and-braces: `! tar … | grep …` takes its status from `grep`, so
*         an unreadable archive (missing file, corrupt gzip, a tar that rejects
*         `-P`) left `grep` with empty input, which it reports as "no match" —
*         the guard then PASSED and the extraction ran anyway. Measured on GNU
*         tar 1.34: missing and corrupt archives both yielded guard status 0
*         (2026-12-02 review, MUST).
*      1. `tar -tPzf` prints bare member names. `-P` (keep absolute names) is
*         REQUIRED: without it tar strips the leading `/` before printing and
*         says so only on stderr, so an absolute member would look like a
*         harmless relative one and sail through. A name that is absolute or
*         carries a `..` segment aborts the chain.
*      2. `tar -tvPzf` prints the type letter AND, for a link, its destination
*         (`name -> target`). A link is refused when its target, resolved
*         AGAINST THE LINK'S OWN DIRECTORY, leaves the archive root. Testing
*         the target STRING instead (`-> ../…` is bad) is wrong: npm writes
*         `node_modules/.bin/mime -> ../mime/cli.js`, which climbs out of
*         `.bin` and lands back inside `node_modules`. Judging by the string
*         made every real-world Node project unextractable (2026-12-02: the
*         user's own `online-apk-signer.tar.gz` was refused for exactly this).
*         Hardlink members are still refused outright: their target is an
*         archive PATH and they are never produced by a normal tree walk.
*    Neither pass needs GNU extensions, so busybox tar hosts are covered too;
*  - `--no-same-owner`: an archive made by another user must not try to chown on
*    extract (it fails as a non-root user, sometimes AFTER writing the files);
*  - `--no-overwrite-dir`: do not re-permission the destination directory.
*
* Deliberately NOT passed: `--no-absolute-names`. GNU tar 1.34 answers
* `unrecognized option` and exits 64, i.e. the whole extraction failed on every
* GNU host (2026-12-02 review, MUST). Stripping a leading `/` is tar's DEFAULT,
* and that default is what actually keeps an absolute member inside the target
* once the guard above has had its say — this command relies on it rather than
* re-stating it, which is why the guard must never fail open.
*
* The scan runs BEFORE `mkdir`, so a refused archive does not leave an empty
* tree behind on every retry.
*
* The archive is copied ONCE into a fresh private (`mktemp -d`, 0700) directory
* and every guard and the final `tar -xzf` address that ONE copy (audit
* SEC-S-8/S-08). Reopening `archivePath` for each step was a TOCTOU: a rewrite
* of the archive after the last listing let `tar -xzf` read bytes the guards
* never saw. The trap removes the private directory on every exit path; every
* `exit $?` keeps the real failure status.
*
* The destination itself is checked with `-L` before `mkdir` and again before
* `tar`: an existing symlink at `into` makes `mkdir -p` succeed (through the
* link) and `tar -C` chdir into the link's target, overwriting files there.
* Only the final component is tested; ancestors may legitimately be links
* (e.g. `/tmp` on macOS), so the route's destination inspection covers the
* parent separately.
*
* GNU tar also UNQUOTES the `-C` directory argument: `-C 'n\ntdir'` chdirs into
* a directory whose name contains a newline, not the literal one `mkdir`/`-L`
* just checked. An existing sibling at that escaped name would receive the
* files — and a symlink there is one the literal `-L` guard never saw. When
* `into` contains `\`, the extraction therefore uses the same `--no-unquote`
* probe as archiving, keeping `-C` the exact literal path. The `-f` argument is
* the private copy and member names come from the archive, so neither is
* affected by the probe (and a plain `into` keeps the old command shape).
*
* @param archivePath - absolute remote path of the archive.
* @param intoDir - absolute remote directory to extract into (created first).
*/
function extractCommand(archivePath, intoDir) {
	if (intoDir.replace(/\/+$/, "") === "") throw new Error("refusing to extract into the remote root");
	const archive = archivePath.replace(/\/+$/, "");
	const into = intoDir.replace(/\/+$/, "");
	if (!archive.startsWith("/")) throw new Error("archive path must be absolute");
	if (!into.startsWith("/")) throw new Error("extraction directory must be absolute");
	const archiveQ = shQuote(archive);
	/**
	* One private copy of the archive, addressed by `__rvs_archive` in every
	* later step.
	*
	* The three listings and `tar -xzf` used to reopen `archivePath` separately,
	* so the guard's verdict described bytes the extraction never read if the
	* path was replaced in between. `mktemp -d` gives a unique 0700 directory;
	* `cp -L` dereferences a symlinked archive the way `tar` read it before, and
	* copies the bytes exactly once. All paths are absolute (checked above), so
	* no operand can be mistaken for an option; `-L` is POSIX (GNU, busybox and
	* BSD cp all accept it), so no non-portable long option is used here.
	*
	* `trap … 0 1 2 15` covers success, every explicit `exit`, and HUP/INT/TERM.
	* `exit $?` (not a bare `exit 1`) passes the copy's real failure status
	* through; the trap's own `rm` does not replace the exit status.
	*/
	const tmpDir = `__rvs_tmp=$(mktemp -d /tmp/dsh-rvs-extract.XXXXXXXXXX) || exit $?`;
	const cleanup = `trap 'rm -rf -- "$__rvs_tmp"' 0 1 2 15`;
	const copyVar = `__rvs_archive="$__rvs_tmp/archive"`;
	const copy = `cp -L ${archiveQ} "$__rvs_archive" || exit $?`;
	const archiveC = `"$__rvs_archive"`;
	const readable = `( tar -tPzf ${archiveC} >/dev/null 2>&1 ) || exit 1`;
	const paths = `tar -tPzf ${archiveC} | grep -Eq '(^/|(^|/)\\.\\.(/|$))' && exit 1`;
	/**
	* 2. Links that actually ESCAPE.
	*
	* `-v` is the only form that prints `name -> target`, so this cannot be done
	* on the bare listing. The verdict is NOT a regex over the target string:
	* `node_modules/.bin/mime -> ../mime/cli.js` climbs out of `.bin` and lands
	* back inside `node_modules`, so a `^l.* -> (/\|\.\./)` test rejects every
	* real npm tree (measured: the user's `online-apk-signer.tar.gz` has exactly
	* these five links and was refused). What matters is where the target lands
	* once resolved against the LINK's own directory: it must stay inside the
	* archive root.
	*
	* The depth walk below is POSIX and needs no `realpath`/`readlink -f`, which
	* busybox provides only in some builds. `depth` counts the link's own
	* directory first, then every target segment adjusts it; going below zero
	* means the target left the archive. An ABSOLUTE target always leaves.
	*
	* Hardlink members (`h`) are refused outright: their `-> target` is an
	* archive PATH, and a hardlink can name a file the archive never wrote.
	*/
	const links = `tar -tvPzf ${archiveC} | awk '{ if (substr($1,1,1) == "h") { print "escape"; exit } if (substr($1,1,1) != "l") next; at = 0; for (i = 1; i <= NF; i++) if ($i == "->") { at = i; break } if (at == 0) next; name = $(at - 1); tgt = ""; for (i = at + 1; i <= NF; i++) tgt = tgt (i > at + 1 ? " " : "") $i; if (substr(tgt,1,1) == "/") { print "escape"; exit } sub(/^\\.\\//, "", name); d = name; sub(/\\/[^\\/]*$/, "", d); depth = (d == name) ? 0 : split(d, seg, "/"); n = split(tgt, part, "/"); for (i = 1; i <= n; i++) { if (part[i] == "" || part[i] == ".") continue; if (part[i] == "..") { depth--; if (depth < 0) { print "escape"; exit } } else depth++ } }' | grep -q escape && exit 1`;
	/**
	* Refuse a symlink at the destination in the command itself, so an old
	* client bundle or a direct caller cannot rely on the route's inspection
	* alone. `[ -L ]` is false for an absent path (the normal "create it" case)
	* and for a real directory. The check is repeated after `mkdir -p` because
	* the path can be replaced between the guard and `tar -C`.
	*/
	const intoQ = shQuote(into);
	const notSymlink = `[ -L ${intoQ} ] && { echo ${shQuote(`refusing to extract into a symbolic link: ${into}`)} >&2; exit 1; }`;
	const intoIsDir = `[ -d ${intoQ} ] || exit 1`;
	const noUnquote = into.includes("\\") ? NO_UNQUOTE : "";
	return [
		tmpDir,
		cleanup,
		copyVar,
		copy,
		readable,
		paths,
		links,
		notSymlink,
		`mkdir -p ${intoQ}`,
		notSymlink,
		intoIsDir,
		`tar ${noUnquote}-xzf ${archiveC} -C ${intoQ} --no-same-owner --no-overwrite-dir`
	].join("; ");
}
/**
* Whether a name looks like an archive this plugin can extract.
*
* Used by the menu to decide whether to OFFER "Extract here…": showing it on a
* `.txt` would let the user start a command that can only fail.
*/
function isExtractableArchive(name) {
	return /\.(?:tar\.gz|tgz|tar\.bz2|tbz2|tar\.xz|txz)$/i.test(name);
}
/**
* A free archive name in `dir`, probing each candidate.
*
* The probe is a CALLBACK, not a directory listing, on purpose: a listing is
* capped at `LIST_ENTRY_CAP` entries with no truncation flag, so a directory big
* enough to be capped could hide an existing archive — and this function would
* hand back a taken name, after which `tar` overwrites it silently. Overwriting
* is data loss, and this search is the ONLY thing preventing it (2026-12-02
* review, SHOULD). A `stat` per candidate cannot be silently incomplete, and
* there is normally exactly one candidate.
*
* @param dir - absolute parent directory.
* @param base - desired base name (usually the entry's own name).
* @param taken - answers whether a name already exists in `dir`.
*/
async function freeArchiveName(dir, base, taken) {
	const parent = dir.replace(/\/+$/, "");
	const join = (name) => parent === "" ? `/${name}` : `${parent}/${name}`;
	const wanted = `${base}.tar.gz`;
	if (!await taken(wanted)) return join(wanted);
	for (let index = 1; index < 1e3; index += 1) {
		const candidate = `${base} (${index}).tar.gz`;
		if (!await taken(candidate)) return join(candidate);
	}
	throw new Error(`no free archive name for ${base} in ${dir}`);
}
//#endregion
//#region src/workbench/errors.ts
/**
* Error vocabulary shared by the workbench services and the route that serves
* them.
*
* The route family answers HTTP codes, the services answer domain outcomes, and
* the mapping between them has to live somewhere both can import. `routes.ts`
* keeps its own `BadRequestError` for the host-facing routes (it is local to
* that file and its callers are all remote-host operations); these two are the
* SESSION-domain equivalents, so a caller mistake and a stale lookup stay
* distinguishable at the status line instead of collapsing into 502.
*/
/**
* The request itself was wrong (a missing field, an unknown method).
*
* `code` is a stable machine string the client may branch on; it is not the
* same thing as the HTTP status, which is always 400 here.
*/
var WorkbenchBadRequest = class extends Error {
	code;
	constructor(message, code = "bad-request") {
		super(message);
		this.name = "WorkbenchBadRequest";
		this.code = code;
	}
};
/**
* The request was well-formed but named something that is no longer there.
*
* A cross-agent message row rotates out of the log window; a background job
* settles and leaves the registry. Both are normal endings, so the client keeps
* what it already renders and shows a hint — collapsing them into a failure
* would report a transport error for something that simply aged out.
*/
var WorkbenchNotFound = class extends Error {
	constructor(message) {
		super(message);
		this.name = "WorkbenchNotFound";
	}
};
/**
* The feature is not composed on this host (no workbench services mounted).
*
* NOT a caller mistake and not a failure of anything the caller asked for: the
* page simply is not installed. Answers 503 so the panel can say "not available
* in this deployment" instead of blaming the request (400) or the host (502).
*/
var WorkbenchUnavailable = class extends Error {
	constructor(message) {
		super(message);
		this.name = "WorkbenchUnavailable";
	}
};
//#endregion
//#region src/routes.ts
function queryParam(url, name) {
	const value = url.searchParams.get(name);
	return value === null ? void 0 : value;
}
/**
* Host alias a request URL names (`?alias=`), or `null` when it names none.
*
* Only the routes know what a request is about; the response writer needs that
* in order to attach only THIS host's notices (see `scopeHostNotices`).
*/
function urlAliasOf(req) {
	const alias = new URL(req.url ?? "/", "http://localhost").searchParams.get("alias");
	return alias === null || alias === "" ? null : alias;
}
/** Host alias a parsed JSON body names, or `null` when it names none. */
function bodyAliasOf(value) {
	if (typeof value !== "object" || value === null) return null;
	const alias = value.alias;
	return typeof alias === "string" && alias !== "" ? alias : null;
}
/**
* Which channel budget an exec request asks for, from the two accepted spellings.
*
* `lane` is the current field (`'network'` for fetch/pull/push, `'git'` for git
* commands — reads and local writes alike) and `network: true` is the flag from
* before the git budget existed — kept because a browser tab can run an OLD client
* bundle against this host. An explicit `lane` wins when both are sent, and
* anything else (a typo, `'exec'`, a number) is IGNORED so a bad value can never
* move traffic onto a smaller budget than the caller meant.
*
* An empty object means "no lane": the command spends the shared exec budget,
* which is what every caller that predates the lanes gets.
*/
function execLaneOf(body) {
	if (body.lane === "network" || body.lane === "git") return { lane: body.lane };
	if (body.network === true) return { lane: "network" };
	return {};
}
/**
* A caller mistake the route can name: well-formed HTTP, unusable payload.
*
* `/files` used to throw plain Errors for missing fields and map EVERY failure
* to 502, so "your request had no path" was reported as "the remote host
* failed". The class keeps that distinction at the HTTP status.
*/
var BadRequestError = class extends Error {
	constructor(message) {
		super(message);
		this.name = "BadRequestError";
	}
};
/**
* One required string field of a workbench request body.
*
* Throws the WORKBENCH class, not the host-side `BadRequestError`: a missing or
* empty field is the caller's mistake, and the workbench handler's catch maps
* only `Workbench*` onto its four statuses — anything else falls through to 502.
* Using the host class here was the same defect as the unknown-method branch
* above (one caller error reported as "the host is broken"), just on the
* parameter path.
*/
function requireWorkbenchString(params, name) {
	const value = params[name];
	if (typeof value !== "string" || value === "") throw new WorkbenchBadRequest(`${name} is required`);
	return value;
}
/**
* Reject an oversized JSON body BEFORE reading it.
*
* A known Content-Length lets the route answer 413 without draining the body at
* all (the GUI always sends one). A chunked body without the header is caught by
* `readJsonBodyResult` after the read and answered with the same 413, so this
* preflight is only the cheap path — not the only one.
*/
function bodyTooLarge(req, maxBytes) {
	const raw = req.headers["content-length"];
	if (typeof raw !== "string") return false;
	const length = Number(raw);
	return Number.isFinite(length) && length > maxBytes;
}
/** Answer 413 and drain the rest of the body so the socket is not reset mid-response. */
function writePayloadTooLarge(req, res, maxBytes) {
	writeJson(res, 413, { error: `request body exceeds ${maxBytes} bytes` }, { connection: "close" });
	req.resume();
}
/**
* Read one JSON request body, answering the outcomes every route shares the same
* way: an oversized body is a 413 (the connection closes), malformed JSON is a
* 400. `{ ok: false }` means a response was already written — the handler returns.
*
* An EMPTY body still arrives as `null`, so each route keeps its own "missing
* object" answer, and `objectOnly` is passed through unchanged.
*/
async function readBodyOrError(req, res, opts = {}) {
	const result = await readJsonBodyResult(req, opts);
	if (result.kind === "too-large") {
		writeJson(res, 413, { error: `request body exceeds ${result.maxBytes} bytes` }, { connection: "close" });
		return { ok: false };
	}
	if (result.kind === "invalid") {
		writeJson(res, 400, { error: "invalid JSON body" });
		return { ok: false };
	}
	if (result.kind === "ok") {
		const alias = bodyAliasOf(result.value);
		if (alias !== null) scopeHostNotices(res, alias);
	}
	return {
		ok: true,
		body: result.kind === "ok" ? result.value : null
	};
}
/** Body cap of the /files route (base64/UTF-8 file content). */
const FILES_BODY_LIMIT = 10 * 1024 * 1024;
/**
* Body cap of the multi-selection download route (audit S-13).
*
* The paths ride in the POST body now, so the REQUEST LINE stays bare; this
* cap is what bounds the request instead. 100 entries at PATH_MAX (4096 B)
* each are ~0.4 MiB as JSON — even pessimistic escaping stays well under
* 4 MiB, and anything past it is a 413, not a read of an unbounded body.
*/
const DOWNLOAD_MANY_BODY_LIMIT = 4 * 1024 * 1024;
/**
* Short-lived ticket that lets a multi-selection archive be fetched with a
* short GET URL (overall audit follow-up N2).
*
* Without a save-file picker the browser must own large downloads through an
* anchor click, which can only issue a GET. The selection itself stays in the
* POST body (S-13) and only an opaque token rides in that GET URL. Tickets are
* loopback-only like every route, unguessable (192 random bits), bounded in
* number, expire quickly and allow a few redemptions. A ticket only has to
* cover the short window until its GET starts: when the fallback's 64 MiB
* probe crosses the buffer cap it cancels that read and mints a FRESH ticket
* for the browser handoff (F1, `handoffLink` in download.ts), so a slow probe
* can never outlive the link the browser is given. Nothing is written to disk;
* a Host restart simply invalidates outstanding links.
*
* Capacity/lifetime (F4-R): an UNUSED link lives {@link SELECTION_TICKET_TTL_MS}
* and is protected from eviction for {@link SELECTION_TICKET_UNUSED_GRACE_MS};
* a link whose GET has started is kept only for a short idle window
* ({@link SELECTION_TICKET_IDLE_MS}) so a legacy page can still anchor with
* the same URL after its probe. Completed small selections and fresh-ticket
* handoffs therefore do not occupy slots for the full TTL. At capacity only an
* abandoned unused ticket older than the grace is evicted; otherwise the new
* request gets 503 (never silently displacing a pending link).
*/
const SELECTION_TICKET_TTL_MS = 5 * 6e4;
const SELECTION_TICKET_IDLE_MS = 3e4;
const SELECTION_TICKET_UNUSED_GRACE_MS = 6e4;
const SELECTION_TICKET_MAX_USES = 3;
const SELECTION_TICKET_CAP = 32;
/** Body cap of the ssh_config import route (pasted config text). */
const SSH_CONFIG_BODY_LIMIT = 1024 * 1024;
/**
* Total budget for one archive stream (directory or multi-selection download).
*
* A hung remote `tar` (a stalled mount, a failing disk, a huge tree) otherwise
* pins the Host channel until the CLIENT disconnects, and `channel.close()`
* alone cannot stop a tar that is blocked on a read. Enforced on the remote side
* so it survives a dead HTTP socket too.
*/
const ARCHIVE_TIMEOUT_SECONDS = 600;
/**
* Wrap one archive command in a remote-side deadline.
*
* The command is a single `tar` invocation with already-quoted operands
* (`archive.ts` builders), so prefixing is syntactically safe and makes tar the
* direct child of `timeout` — TERM (then KILL after 3 s) reaches tar itself, no
* process-group id is needed (2026-10 audit, A16-1). Hosts without GNU `timeout`
* (BSD/macOS) fall back to today's behaviour instead of failing the download.
*/
function archiveCommandWithDeadline(command) {
	return `if command -v timeout >/dev/null 2>&1; then timeout -k 3 ${ARCHIVE_TIMEOUT_SECONDS} ${command}; else ${command}; fi`;
}
/**
* Error for a failed archive stream.
*
* GNU `timeout` reports 124 when TERM sufficed and 137 when KILL was needed;
* both mean "the remote budget ran out", which is more actionable than
* `tar failed (124): no stderr`.
*/
function archiveFailureMessage(exitCode, stderr) {
	if (exitCode === 124 || exitCode === 137) return new DeadlineError(`archive timed out after ${ARCHIVE_TIMEOUT_SECONDS}s`);
	const detail = stderr.trim() === "" ? "no stderr" : stderr.trim().slice(0, 400);
	return /* @__PURE__ */ new Error(`tar failed (${exitCode === null || exitCode === void 0 ? "signal" : exitCode}): ${detail}`);
}
/**
* The message for a finished compress/extract run, or undefined on success.
*
* These runs go through `pool.exec`, which enforces the budget ITSELF: on a
* timeout it closes the channel and reports `timedOut: true` with a null exit
* code. Feeding that into {@link archiveFailureMessage} would print
* `tar failed (signal)` — the one reading that is both wrong and unactionable,
* since the user's real problem is that the operation did not finish in time
* (2026-12-02 review, SHOULD).
*/
function archiveRunFailure(result) {
	if (result.success) return void 0;
	if (result.timedOut) return `archive timed out after ${ARCHIVE_TIMEOUT_SECONDS}s`;
	if (result.error !== void 0) return result.error;
	return archiveFailureMessage(result.exitCode, result.stderr).message;
}
/**
* The typed form of {@link archiveRunFailure}, for the wire.
*
* The string mapper cannot carry the one distinction the client is built
* on: a budget that ran out (`timedOut`, or GNU `timeout`'s 124/137) must
* answer `code: 'deadline'` so the browser keeps the chip green and the
* editor editable, while every other tar failure stays a plain failure
* (S-06). Routing through the string mapper first keeps the two forms'
* wording in ONE place; the timeout shapes are exactly the ones that
* mapper already renders as `archive timed out ...`.
*/
function archiveRunError(result) {
	const failure = archiveRunFailure(result);
	if (failure === void 0) return void 0;
	if (result.timedOut || result.exitCode === 124 || result.exitCode === 137) return new DeadlineError(failure);
	return new Error(failure);
}
/** SFTP status code for "no such file or directory" (ssh2 sets `error.code`). */
const SFTP_NO_SUCH_FILE = 2;
function errorText(error) {
	return error instanceof Error ? error.message : String(error);
}
/**
* Whether a failed `files.stat` is the server's definitive "nothing here".
*
* Only that answer may be read as "the destination does not exist yet". A
* timeout, a dead link or a permission failure says nothing about the path —
* treating it as absent would skip the type check and the confirmation below.
*/
function isMissingSftpError(error) {
	if (error?.code === SFTP_NO_SUCH_FILE) return true;
	return error instanceof Error && /no such file/i.test(error.message);
}
/**
* Inspect the derived extraction destination before ANY command runs.
*
* `into` is the one path the whole operation writes through, and `tar -C`
* follows a symlink there (its `--no-overwrite-dir` only protects directory
* permissions). So the final component is accepted in exactly two states:
* absent, or a REAL directory. A symlink — dangling or not — and every other
* existing type is refused.
*
* When `into` is absent its parent must resolve to a directory: `mkdir -p`
* would otherwise create the tree somewhere unexpected. Ancestor symlinks are
* legitimate (e.g. `/tmp` on macOS), so a symlinked parent is followed by
* listing it (readdir succeeds only when the link resolves to a directory).
* Races between this inspection and `tar` remain (the command re-checks `-L`
* before `mkdir` and again before `tar`; a full TOCTOU close is separate work).
*/
async function inspectExtractDestination(files, alias, into) {
	let entry;
	try {
		entry = await files.stat(alias, into);
	} catch (error) {
		if (!isMissingSftpError(error)) return {
			kind: "refused",
			status: 502,
			message: `cannot verify extraction destination ${into}: ${errorText(error)}`
		};
	}
	if (entry !== void 0) {
		if (entry.isSymlink) return {
			kind: "refused",
			status: 409,
			message: `refusing to extract into a symbolic link: ${into}`
		};
		if (!entry.isDir) return {
			kind: "refused",
			status: 409,
			message: `extraction destination is not a directory: ${into}`
		};
		return { kind: "directory" };
	}
	const parent = posix.dirname(into);
	let parentEntry;
	try {
		parentEntry = await files.stat(alias, parent);
	} catch (error) {
		if (isMissingSftpError(error)) return {
			kind: "refused",
			status: 409,
			message: `extraction destination parent does not exist: ${parent}`
		};
		return {
			kind: "refused",
			status: 502,
			message: `cannot verify extraction destination parent ${parent}: ${errorText(error)}`
		};
	}
	if (parentEntry.isDir) return { kind: "missing" };
	if (parentEntry.isSymlink) try {
		await files.list(alias, parent);
		return { kind: "missing" };
	} catch {
		return {
			kind: "refused",
			status: 409,
			message: `extraction destination parent is not a directory: ${parent}`
		};
	}
	return {
		kind: "refused",
		status: 409,
		message: `extraction destination parent is not a directory: ${parent}`
	};
}
/** This plugin's version from the shipped package.json (Settings display). */
let cachedVersion;
function pluginVersion() {
	if (cachedVersion !== void 0) return cachedVersion;
	try {
		let dir = dirname(fileURLToPath(import.meta.url));
		for (let depth = 0; depth < 4; depth += 1) {
			const pkg = join(dir, "package.json");
			try {
				if (existsSync(pkg)) {
					const raw = JSON.parse(readFileSync(pkg, "utf8"));
					if (raw.name === "dsh-remote-vs" && typeof raw.version === "string" && raw.version !== "") {
						cachedVersion = raw.version;
						return cachedVersion;
					}
				}
			} catch {}
			dir = dirname(dir);
		}
	} catch {}
	cachedVersion = "unknown";
	return cachedVersion;
}
/** Package name our loader row is mounted from (ns discovery key). */
const REMOTE_PACKAGE_NAME = "dsh-remote-vs";
/**
* The working directory of one LIVE session, or undefined.
*
* Soft reads only: a composition without `agents`/`workingDirectory` answers
* undefined instead of throwing, and the callers treat that as "unknown".
*
* A session with no live agent — a FINISHED subagent the user just opened,
* whose agent was disposed at settlement — falls back to its attached
* session header's cwd. That is the session's ORIGINAL directory: for a
* remote binding session it is the alias dir (the plugin's own invariant),
* which is exactly the binding evidence the callers need. A session that is
* not attached at all has no Session object yet and still answers undefined;
* the client retries once it attaches.
*/
function liveSessionCwd(ctx, sessionId) {
	try {
		const agents = ctx.get("agents");
		const workingDirectory = ctx.get("workingDirectory");
		const agent = agents?.get?.(sessionId);
		if (agent?.session !== void 0 && typeof workingDirectory?.get === "function") {
			const value = workingDirectory.get(agent.session);
			if (typeof value === "string" && value !== "") return value;
		}
	} catch {}
	try {
		const header = (ctx.get("sessions")?.get?.(sessionId))?.header;
		if (typeof header?.cwd === "string" && header.cwd !== "") return header.cwd;
	} catch {}
}
/**
* This plugin's own loader entry id (the settings-form namespace).
*
* Settings are addressed by profile entry id, which is a mount choice, not
* a package property — an aggregate bundle may mount this package under any
* id. So the row is identified by package name plus fiber identity, with an
* enabled same-name row as fallback (the dsh-better-sidebar pattern). All
* reads are soft: unknown compositions answer undefined instead of throwing.
*/
function ownSettingsNs(ctx) {
	let fallback;
	try {
		const loader = ctx.get("loader");
		if (typeof loader?.entries !== "function") return void 0;
		const self = ctx.fiber;
		for (const entry of loader.entries()) {
			const id = entry.options.id;
			if (entry.options.name !== REMOTE_PACKAGE_NAME || typeof id !== "string" || id === "") continue;
			if (self !== void 0 && entry.fiber === self) return id;
			if (entry.disabled !== true && fallback === void 0) fallback = id;
		}
	} catch {
		return;
	}
	return fallback;
}
function makeRoutes(deps) {
	const { store, pool, worlds, ctx } = deps;
	/** Timeouts for this request (a volatile config edit must apply live). */
	const timeouts = () => deps.timeouts?.() ?? DEFAULT_TIMEOUTS;
	const files = new RemoteFiles(pool, { readTimeoutMs: () => timeouts().readMs });
	const terminalSessions = new TerminalSessionRegistry(pool);
	/**
	* Session-domain workbench services (the「Agent 看板」/「事件检查」/「后台任务」
	* page), taken from the caller rather than constructed here.
	*
	* That split is load-bearing for `FleetService`: it subscribes to
	* `session/event` and keeps incremental folds, so a SECOND instance would
	* double the event handling and split the cache. `index.ts` therefore owns
	* exactly one of each (behind a fiber effect that disposes them) and passes
	* them in. A route-only probe passes nothing and the page answers 503.
	*/
	const workbenchFleet = deps.workbench?.fleet;
	const workbenchJobs = deps.workbench?.jobs;
	/**
	* Answer one workbench method.
	*
	* Split out of the route handler so the dispatch table reads as a table and
	* the HTTP concerns (fence, method, body) stay in one place above it.
	*/
	const dispatchWorkbench = async (method, sessionId, params) => {
		switch (method) {
			case "workbench.fleet":
				if (workbenchFleet === void 0) throw new WorkbenchUnavailable("the workbench is not mounted");
				return await workbenchFleet.fleet(sessionId);
			case "workbench.message": {
				if (workbenchFleet === void 0) throw new WorkbenchUnavailable("the workbench is not mounted");
				const key = requireWorkbenchString(params, "key");
				const found = await workbenchFleet.message(sessionId, key);
				if (found === void 0) throw new WorkbenchNotFound("that message is no longer readable");
				return found;
			}
			case "workbench.jobs":
				if (workbenchJobs === void 0) throw new WorkbenchUnavailable("the job list is not mounted");
				return await workbenchJobs.list(sessionId);
			case "workbench.jobsOutput":
				if (workbenchJobs === void 0) throw new WorkbenchUnavailable("the job list is not mounted");
				return await workbenchJobs.output(sessionId, requireWorkbenchString(params, "id"));
			case "workbench.jobsKill":
				if (workbenchJobs === void 0) throw new WorkbenchUnavailable("the job list is not mounted");
				return {
					ok: true,
					outcome: await workbenchJobs.kill(sessionId, requireWorkbenchString(params, "id"))
				};
			default: throw new WorkbenchBadRequest(`unknown workbench method: ${method}`);
		}
	};
	const monitor = new HostMonitor(pool);
	/**
	* Last process snapshot per alias. The kill route validates against this
	* table, so a browser cannot construct a `kill` for an arbitrary PID; a stale
	* entry is refreshed before validation rather than trusted indefinitely.
	*/
	const processSnapshots = /* @__PURE__ */ new Map();
	/** One probe per alias at a time; a second reader joins the in-flight one. */
	const processInflight = /* @__PURE__ */ new Map();
	/**
	* Bumped by `forgetProcesses`. A probe that started before a host edit/delete
	* must not write its answer into the snapshot afterwards — the table belongs
	* to the old host, and for the next seconds a GET would serve it as current
	* (audit S-21; the same guard `HostMonitor` carries for its samples).
	*/
	const processGenerations = /* @__PURE__ */ new Map();
	const forgetProcesses = (alias) => {
		processSnapshots.delete(alias);
		processInflight.delete(alias);
		processGenerations.set(alias, (processGenerations.get(alias) ?? 0) + 1);
	};
	const readProcesses = async (alias, maxAgeMs) => {
		const cached = processSnapshots.get(alias);
		if (maxAgeMs > 0 && cached !== void 0 && Date.now() - cached.at < maxAgeMs) return cached.result;
		const joined = processInflight.get(alias);
		if (joined !== void 0) return joined;
		const task = (async () => {
			const generation = processGenerations.get(alias) ?? 0;
			const result = await pool.exec(alias, processesCommand(), { timeoutMs: PROCESSES_TIMEOUT_MS });
			let parsed;
			if (result.error !== void 0) parsed = {
				tool: "unknown",
				processes: [],
				truncated: false,
				error: result.error
			};
			else if (result.timedOut) parsed = {
				tool: "unknown",
				processes: [],
				truncated: false,
				error: `the process probe did not finish within ${PROCESSES_TIMEOUT_MS / 1e3}s`
			};
			else if (result.exitCode === null) parsed = {
				tool: "unknown",
				processes: [],
				truncated: false,
				error: "the process probe ended without an exit status"
			};
			else parsed = parseProcesses(result.stdout, result.exitCode);
			if ((processGenerations.get(alias) ?? 0) === generation) if (parsed.tool === "gnu" || parsed.tool === "bsd") processSnapshots.set(alias, {
				at: Date.now(),
				result: parsed
			});
			else processSnapshots.delete(alias);
			return parsed;
		})();
		processInflight.set(alias, task);
		task.then(() => {
			if (processInflight.get(alias) === task) processInflight.delete(alias);
		}, () => {
			if (processInflight.get(alias) === task) processInflight.delete(alias);
		});
		return task;
	};
	const forwards = deps.forwards;
	const viewSettings = deps.viewSettings ?? new RemoteViewSettingsStore();
	/**
	* One noServer WebSocket server for terminal upgrades (RFC 6455).
	*
	* `maxPayload` is the authoritative frame bound: without it ws buffers up to
	* its 100 MiB default before the handler ever sees the message, in the
	* process that also runs the agent. Terminal frames are small JSON control
	* messages.
	*
	* It belongs to the route set, not to the module: as a module-level singleton
	* a plugin unload (and every later reload with a fresh module instance) left
	* the old server object alive forever. It must NOT close per route rebuild —
	* live PTYs survive a settings edit, and ws answers an upgrade on a closed
	* server with 503 — so teardown is bound to the fiber (the unload boundary);
	* a later load builds a fresh instance.
	*/
	const terminalWss = new WebSocketServer({
		noServer: true,
		maxPayload: TERMINAL_MAX_FRAME_BYTES
	});
	/** Idempotent teardown of the terminal upgrade server (plugin unload). */
	const close = () => {
		try {
			terminalWss.close();
		} catch {}
	};
	if (typeof ctx.effect === "function") ctx.effect(() => close, "dsh-remote-vs: terminal websocket server");
	/**
	* A corrupt store is a service-side failure with a path the user can repair.
	*
	* `store.list()`/`listWorkspaces()` re-read the JSON file, and a bad file
	* threw straight out of the route: the host webserver answered a bare 400
	* with no body, so the GUI could only report "request failed" and the path
	* that needs fixing never reached the person who could fix it.
	*/
	const writeStoreError = (res, error) => {
		writeJson(res, 503, {
			code: "store-corrupt",
			error: error instanceof Error ? error.message : String(error),
			path: store.filePath
		});
	};
	/** Did the store's own JSON parse/validate fail? (`store.filePath` names it.) */
	const isStoreError = (error) => error instanceof Error && error.message.includes(store.filePath);
	/** Outstanding multi-selection download links (bounded; see SELECTION_TICKET_*). */
	const selectionTickets = /* @__PURE__ */ new Map();
	/** Validate one multi-selection POST body; answers 4xx itself and returns undefined. */
	const readSelectionBody = async (req, res) => {
		const read = await readBodyOrError(req, res, {
			objectOnly: true,
			maxBytes: DOWNLOAD_MANY_BODY_LIMIT
		});
		if (!read.ok) return void 0;
		const body = read.body;
		if (body === null || typeof body.alias !== "string" || body.alias === "" || !Array.isArray(body.paths) || body.paths.length === 0) {
			writeJson(res, 400, { error: "alias and at least one path are required" });
			return;
		}
		if (!body.paths.every((path) => typeof path === "string" && path !== "")) {
			writeJson(res, 400, { error: "each path must be a non-empty string" });
			return;
		}
		const paths = body.paths;
		if (paths.length > 100) {
			writeJson(res, 400, { error: `too many entries: ${paths.length} (max 100)` });
			return;
		}
		for (const path of paths) {
			if (!path.startsWith("/")) {
				writeJson(res, 400, { error: `path must be absolute: ${path}` });
				return;
			}
			if (path.length > 4096) {
				writeJson(res, 400, { error: `path too long: ${path.length} UTF-16 units (max 4096)` });
				return;
			}
		}
		return {
			alias: body.alias,
			paths
		};
	};
	/** Stat every selected entry before archiving; reports the Host error itself. */
	const statSelection = async (alias, paths, res) => {
		try {
			for (const path of paths) await files.stat(alias, path);
			return true;
		} catch (error) {
			writeRouteError(res, error);
			return false;
		}
	};
	/**
	* Stream one remote `tar -czf -` command into a `.tar.gz` download response.
	*
	* Shared by the directory and multi-selection routes (they differ only in the
	* command and the attachment name). The archive is produced remotely; the
	* response has no length, backpressure pauses the channel, and a non-zero tar
	* exit destroys the response with the stderr tail.
	*/
	const streamArchive = async (alias, command, res, downloadName) => {
		let channel;
		try {
			channel = await pool.execChannel(alias, archiveCommandWithDeadline(command));
		} catch (error) {
			writeRouteError(res, error);
			return;
		}
		res.writeHead(200, {
			"content-type": "application/gzip",
			"content-disposition": attachmentHeader(downloadName),
			"cache-control": "no-store",
			"x-content-type-options": "nosniff"
		});
		res.flushHeaders();
		let closed = false;
		/** `undefined` until the remote process reports one. */
		let exitCode;
		let stderr = "";
		/** Finish once: end on success, destroy on failure, close the remote channel either way. */
		const stop = (error) => {
			if (closed) return;
			closed = true;
			try {
				channel.close();
			} catch {}
			if (error === void 0) {
				try {
					res.end();
				} catch {}
				return;
			}
			res.destroy(error);
		};
		channel.stdout.on("data", (chunk) => {
			if (closed) return;
			try {
				if (!res.write(chunk)) channel.stdout.pause();
			} catch (error) {
				stop(error instanceof Error ? error : new Error(String(error)));
			}
		});
		res.on("drain", () => {
			if (!closed) try {
				channel.stdout.resume();
			} catch {}
		});
		channel.stderr.on("data", (chunk) => {
			if (stderr.length < 16384) stderr += chunk.toString("utf8");
		});
		channel.on("error", (error) => stop(error));
		channel.on("exit", (code) => {
			exitCode = code;
		});
		channel.on("close", () => {
			if (closed) return;
			if (exitCode !== 0) {
				stop(archiveFailureMessage(exitCode, stderr));
				return;
			}
			stop();
		});
		res.on("close", () => stop());
	};
	/**
	* Apply parsed import payloads; per-entry errors become skips.
	*
	* Two rounds, jump rows LAST, because a `jump` decision names ANOTHER host and
	* `store.create` refuses a `viaAlias` that is not stored yet. Payload order is
	* the order of the source file, which is not a dependency order: a config that
	* writes `Host target` (`ProxyJump bastion`) before `Host bastion` used to
	* import the bastion and silently drop the host that needs it, reported only as
	* `proxy.jump.viaAlias: unknown host alias bastion`. One hop is the supported
	* shape (a jump host is never itself a jump host), so two rounds always
	* suffice; whatever is still unknown in round two is a host this import did
	* not create (it was skipped for its own reason, which the report already
	* carries), and stays a skip with the store's own wording.
	*/
	const applyImport = (parsed) => {
		const imported = [];
		const skipped = [...parsed.skipped];
		const create = (payload) => {
			if (store.get(payload.alias) !== void 0) {
				skipped.push({
					alias: payload.alias,
					reason: "alias already exists"
				});
				return;
			}
			try {
				store.create(payload);
				imported.push(payload.alias);
			} catch (error) {
				skipped.push({
					alias: payload.alias,
					reason: error instanceof Error ? error.message : String(error)
				});
			}
		};
		for (const payload of parsed.payloads.filter((entry) => entry.proxy?.mode !== "jump")) create(payload);
		for (const payload of parsed.payloads.filter((entry) => entry.proxy?.mode === "jump")) create(payload);
		return {
			imported,
			skipped
		};
	};
	const routes = [
		{
			kind: "exact",
			path: REMOTE_API.hosts,
			handler: async (req, res) => {
				if (!isLoopbackRequest(req)) {
					writeJson(res, 403, { error: "forbidden: loopback-only" });
					return;
				}
				const method = req.method ?? "GET";
				const url = new URL(req.url ?? "/", "http://localhost");
				if (method === "GET") {
					try {
						writeJson(res, 200, { hosts: store.list().map((h) => {
							const summary = store.summarize(h);
							const issue = typeof pool.hostKeyIssue === "function" ? pool.hostKeyIssue(h.alias) : void 0;
							return issue === void 0 ? summary : {
								...summary,
								hostKeyIssue: issue
							};
						}) });
					} catch (error) {
						writeStoreError(res, error);
					}
					return;
				}
				if (method === "POST") {
					const read = await readBodyOrError(req, res, { objectOnly: true });
					if (!read.ok) return;
					const body = read.body;
					if (body === null) {
						writeJson(res, 400, { error: "invalid JSON body" });
						return;
					}
					try {
						const entry = store.create(body);
						writeJson(res, 201, { host: store.summarize(entry) });
					} catch (error) {
						if (isStoreError(error)) writeStoreError(res, error);
						else writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
					}
					return;
				}
				if (method !== "PATCH" && method !== "DELETE") {
					writeJson(res, 405, { error: `method not allowed: ${method}` });
					return;
				}
				const alias = queryParam(url, "alias");
				if (alias === void 0 || alias === "") {
					writeJson(res, 400, { error: "alias query parameter is required" });
					return;
				}
				if (method === "DELETE") {
					forwards?.stopAlias(alias);
					pool.forget(alias);
					monitor.forget(alias);
					forgetProcesses(alias);
					worlds.dropHost(alias).catch(() => void 0);
					let removed;
					try {
						removed = store.remove(alias);
					} catch (error) {
						if (isStoreError(error)) writeStoreError(res, error);
						else writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
						return;
					}
					if (!removed) {
						writeJson(res, 404, { error: `unknown host alias: ${alias}` });
						return;
					}
					await worlds.syncWorkspaces().catch(() => void 0);
					writeJson(res, 200, { ok: true });
					return;
				}
				const read = await readBodyOrError(req, res, { objectOnly: true });
				if (!read.ok) return;
				const body = read.body;
				if (body === null) {
					writeJson(res, 400, { error: "invalid JSON body" });
					return;
				}
				try {
					const entry = store.update(alias, body);
					pool.forget(alias);
					monitor.forget(alias);
					forgetProcesses(alias);
					worlds.dropHost(alias).catch(() => void 0);
					writeJson(res, 200, { host: store.summarize(entry) });
				} catch (error) {
					if (isStoreError(error)) writeStoreError(res, error);
					else writeJson(res, (error instanceof Error ? error.message : "").startsWith("unknown host alias") ? 404 : 400, { error: error instanceof Error ? error.message : String(error) });
				}
			}
		},
		{
			kind: "exact",
			path: REMOTE_API.hostKey,
			handler: async (req, res) => {
				if (!isLoopbackRequest(req)) {
					writeJson(res, 403, { error: "forbidden: loopback-only" });
					return;
				}
				if (req.method !== "POST") {
					writeJson(res, 405, { error: `method not allowed: ${req.method}` });
					return;
				}
				const read = await readBodyOrError(req, res, { objectOnly: true });
				if (!read.ok) return;
				const body = read.body;
				if (body === null) {
					writeJson(res, 400, { error: "invalid JSON body" });
					return;
				}
				const alias = body.alias;
				if (typeof alias !== "string" || alias === "") {
					writeJson(res, 400, { error: "alias is required" });
					return;
				}
				if (body.accept !== true) {
					writeJson(res, 400, { error: "accept: true is required to trust a changed host key" });
					return;
				}
				const fingerprint = body.fingerprint;
				if (typeof fingerprint !== "string" || fingerprint === "") {
					writeJson(res, 400, { error: "fingerprint is required" });
					return;
				}
				try {
					const issue = typeof pool.hostKeyIssue === "function" ? pool.hostKeyIssue(alias) : void 0;
					if (store.get(alias) === void 0) {
						writeJson(res, 404, { error: `unknown host alias: ${alias}` });
						return;
					}
					if (issue === void 0) {
						writeJson(res, 409, {
							code: "no-host-key-issue",
							error: "no host key issue is pending for this host"
						});
						return;
					}
					if (issue.kind !== "changed") {
						writeJson(res, 409, {
							code: `host-key-${issue.kind}`,
							error: `the pinned host key is ${issue.kind}; repair the stored fingerprint instead of trusting a key`
						});
						return;
					}
					if (fingerprint !== issue.now) {
						writeJson(res, 400, {
							code: "host-key-fingerprint-mismatch",
							error: "fingerprint does not match the changed key that was refused"
						});
						return;
					}
					if (store.hostFingerprint(alias) !== issue.was) {
						writeJson(res, 409, {
							code: "host-key-issue-stale",
							error: "the pinned host key changed since this refusal was recorded; refresh the host list and retry"
						});
						return;
					}
					const currentHost = store.get(alias);
					if (currentHost === void 0 || currentHost.host !== issue.endpoint.host || currentHost.port !== issue.endpoint.port) {
						writeJson(res, 409, {
							code: "host-key-issue-stale",
							error: "the host destination changed since this refusal was recorded; refresh the host list and retry"
						});
						return;
					}
					store.setHostFingerprint(alias, issue.now);
					pool.forget(alias);
					writeJson(res, 200, { ok: true });
				} catch (error) {
					const issue = typeof pool.hostKeyIssue === "function" ? pool.hostKeyIssue(alias) : void 0;
					if (issue !== void 0 && issue.kind === "unreadable") {
						writeJson(res, 409, {
							code: "host-key-unreadable",
							error: "the pinned host key cannot be read; repair the stored fingerprint instead of trusting a key"
						});
						return;
					}
					if (isStoreError(error)) writeStoreError(res, error);
					else writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
				}
			}
		},
		{
			kind: "exact",
			path: REMOTE_API.status,
			handler: (req, res) => {
				if (!isLoopbackRequest(req)) {
					writeJson(res, 403, { error: "forbidden: loopback-only" });
					return;
				}
				if (req.method !== "GET") {
					writeJson(res, 405, { error: `method not allowed: ${req.method}` });
					return;
				}
				writeJson(res, 200, { connections: pool.status() });
			}
		},
		{
			kind: "exact",
			path: REMOTE_API.connections,
			handler: async (req, res) => {
				if (!isLoopbackRequest(req)) {
					writeJson(res, 403, { error: "forbidden: loopback-only" });
					return;
				}
				if (req.method !== "GET") {
					writeJson(res, 405, { error: `method not allowed: ${req.method}` });
					return;
				}
				try {
					const hosts = pool.stats();
					await Promise.all(hosts.map(async (host) => {
						const lane = await worlds.helperLane(host.alias).catch(() => void 0);
						if (lane !== void 0) host.connections.helper = lane;
					}));
					writeJson(res, 200, { hosts });
				} catch (error) {
					writeRouteError(res, error);
				}
			}
		},
		{
			kind: "exact",
			path: REMOTE_API.test,
			handler: async (req, res) => {
				if (!isLoopbackRequest(req)) {
					writeJson(res, 403, { error: "forbidden: loopback-only" });
					return;
				}
				if (req.method !== "POST") {
					writeJson(res, 405, { error: `method not allowed: ${req.method}` });
					return;
				}
				const read = await readBodyOrError(req, res, { objectOnly: true });
				if (!read.ok) return;
				const body = read.body;
				if (body === null || typeof body.alias !== "string") {
					writeJson(res, 400, { error: "alias is required" });
					return;
				}
				writeJson(res, 200, await pool.test(body.alias));
			}
		},
		{
			kind: "exact",
			path: REMOTE_API.keygen,
			handler: async (req, res) => {
				if (!isLoopbackRequest(req)) {
					writeJson(res, 403, { error: "forbidden: loopback-only" });
					return;
				}
				if (req.method !== "POST") {
					writeJson(res, 405, { error: `method not allowed: ${req.method}` });
					return;
				}
				const read = await readBodyOrError(req, res, { objectOnly: true });
				if (!read.ok) return;
				const body = read.body;
				if (body === null || typeof body.alias !== "string") {
					writeJson(res, 400, { error: "alias is required" });
					return;
				}
				try {
					writeJson(res, 200, await bootstrap(pool, store, body.alias));
				} catch (error) {
					if (isStoreError(error)) writeStoreError(res, error);
					else {
						const message = error instanceof Error ? error.message : String(error);
						writeJson(res, message.startsWith("unknown host alias") ? 404 : 502, { error: message });
					}
				}
			}
		},
		{
			kind: "exact",
			path: REMOTE_API.exec,
			handler: async (req, res) => {
				if (!isLoopbackRequest(req)) {
					writeJson(res, 403, { error: "forbidden: loopback-only" });
					return;
				}
				if (req.method !== "POST") {
					writeJson(res, 405, { error: `method not allowed: ${req.method}` });
					return;
				}
				const read = await readBodyOrError(req, res, { objectOnly: true });
				if (!read.ok) return;
				const body = read.body;
				if (body === null || typeof body.alias !== "string" || typeof body.command !== "string" || body.command === "") {
					writeJson(res, 400, { error: "alias and a non-empty command are required" });
					return;
				}
				const timeoutMs = clampExecTimeout(body.timeoutMs);
				const lane = execLaneOf(body);
				/** The client closed the request: its response is never read. */
				let clientGone = false;
				/** The client asked to stop: kill the remote even if the read is still opening. */
				let cancelRequested = false;
				/** The cancel handle was invoked (only once). */
				let cancelSent = false;
				let cancel;
				/**
				* Stop the remote process group exactly once.
				*
				* Same latch as the streaming route: the disconnect may land while
				* `pool.exec` is still acquiring the channel (slot queue, setsid probe,
				* connect), where no handle exists yet — the request is remembered and
				* fired the moment `onCancel` supplies one. Without this the command kept
				* running to its timeout after a page refresh, holding a channel slot and
				* remote CPU for nobody.
				*/
				const abortRemote = () => {
					cancelRequested = true;
					if (cancel === void 0 || cancelSent) return;
					cancelSent = true;
					cancel();
				};
				res.on("close", () => {
					clientGone = true;
					abortRemote();
				});
				try {
					const result = await pool.exec(body.alias, body.command, {
						...timeoutMs === void 0 ? {} : { timeoutMs },
						...lane,
						onCancel: (handle) => {
							cancel = handle;
							if (cancelRequested && !cancelSent) {
								cancelSent = true;
								handle();
							}
						}
					});
					if (!clientGone) writeJson(res, 200, result);
				} catch (error) {
					if (!clientGone) writeJson(res, 502, { error: error instanceof Error ? error.message : String(error) });
				}
			}
		},
		{
			kind: "exact",
			path: REMOTE_API.execStream,
			handler: async (req, res) => {
				if (!isLoopbackRequest(req)) {
					writeJson(res, 403, { error: "forbidden: loopback-only" });
					return;
				}
				if (req.method !== "POST") {
					writeJson(res, 405, { error: `method not allowed: ${req.method}` });
					return;
				}
				const read = await readBodyOrError(req, res, { objectOnly: true });
				if (!read.ok) return;
				const body = read.body;
				if (body === null || typeof body.alias !== "string" || typeof body.command !== "string" || body.command === "") {
					writeJson(res, 400, { error: "alias and a non-empty command are required" });
					return;
				}
				const timeoutMs = clampExecTimeout(body.timeoutMs);
				const lane = execLaneOf(body);
				res.writeHead(200, {
					"Content-Type": "text/event-stream; charset=utf-8",
					"Cache-Control": "no-cache, no-transform",
					Connection: "keep-alive",
					"X-Accel-Buffering": "no"
				});
				res.flushHeaders();
				/** No more events to the client (finished, or the socket broke). */
				let outputClosed = false;
				/** `res.end` already called. */
				let ended = false;
				/** The client asked to stop: kill the remote even if the read is still opening. */
				let cancelRequested = false;
				/** The cancel handle was invoked (only once). */
				let cancelSent = false;
				let cancel;
				/** Server-side forward cap: the client shows a scrolling tail anyway. */
				let sent = 0;
				const FORWARD_CAP = 4 * 1024 * 1024;
				/**
				* Set once output was dropped past the cap (D3-08): the exit frame
				* carries truncated:true and one truncated frame announces it live,
				* so the client's tail is honestly labelled as the FIRST
				* FORWARD_CAP bytes rather than passed off as the real tail. The
				* extra wire fields ride outside the ExecStreamEvent union
				* (protocol.ts is outside this change's write scope); older clients
				* ignore unknown frame types and fields.
				*/
				let truncated = false;
				let truncationNoted = false;
				const noteTruncated = () => {
					truncated = true;
					if (truncationNoted) return;
					truncationNoted = true;
					send({
						t: "truncated",
						truncated: true
					});
				};
				/**
				* Stop the remote process group exactly once.
				*
				* The disconnect may happen while `pool.exec` is still acquiring the
				* channel (slot queue, setsid probe, connect) — the handle does not exist
				* yet then, so the request is latched and fired the moment `onCancel`
				* arrives; otherwise a push would finish unseen and uncancellable.
				*/
				const abortRemote = () => {
					cancelRequested = true;
					if (cancel === void 0 || cancelSent) return;
					cancelSent = true;
					cancel();
				};
				const send = (event) => {
					if (outputClosed) return;
					try {
						res.write(`data: ${JSON.stringify(event)}\n\n`);
					} catch {
						outputClosed = true;
						abortRemote();
					}
				};
				const heartbeat = setInterval(() => {
					if (outputClosed) return;
					try {
						res.write(": ping\n\n");
					} catch {
						outputClosed = true;
						abortRemote();
					}
				}, 15e3);
				heartbeat.unref?.();
				const stop = () => {
					if (ended) return;
					ended = true;
					outputClosed = true;
					clearInterval(heartbeat);
					try {
						res.end();
					} catch {}
				};
				res.on("close", () => {
					abortRemote();
					stop();
				});
				try {
					const result = await pool.exec(body.alias, body.command, {
						...timeoutMs === void 0 ? {} : { timeoutMs },
						...lane,
						onData: (stream, text) => {
							if (outputClosed) return;
							if (sent >= FORWARD_CAP) {
								noteTruncated();
								return;
							}
							sent += Buffer.byteLength(text, "utf8");
							send({
								t: stream,
								d: text
							});
							if (sent > FORWARD_CAP) noteTruncated();
						},
						onCancel: (handle) => {
							cancel = handle;
							if (cancelRequested && !cancelSent) {
								cancelSent = true;
								handle();
							}
						}
					});
					if (outputClosed) return;
					send({
						t: "exit",
						success: result.success,
						exitCode: result.exitCode,
						timedOut: result.timedOut,
						durationMs: result.durationMs,
						...truncated ? { truncated: true } : {},
						...result.error === void 0 ? {} : { error: result.error }
					});
				} catch (error) {
					send({
						t: "exit",
						success: false,
						exitCode: null,
						timedOut: false,
						durationMs: 0,
						error: error instanceof Error ? error.message : String(error)
					});
				} finally {
					stop();
				}
			}
		},
		{
			kind: "exact",
			path: REMOTE_API.files,
			handler: async (req, res) => {
				if (!isLoopbackRequest(req)) {
					writeJson(res, 403, { error: "forbidden: loopback-only" });
					return;
				}
				if (req.method !== "POST") {
					writeJson(res, 405, { error: `method not allowed: ${req.method}` });
					return;
				}
				if (bodyTooLarge(req, FILES_BODY_LIMIT)) {
					writePayloadTooLarge(req, res, FILES_BODY_LIMIT);
					return;
				}
				const read = await readBodyOrError(req, res, {
					objectOnly: true,
					maxBytes: FILES_BODY_LIMIT
				});
				if (!read.ok) return;
				const body = read.body;
				if (body === null || typeof body.op !== "string" || typeof body.alias !== "string") {
					writeJson(res, 400, { error: "op and alias are required" });
					return;
				}
				const alias = body.alias;
				try {
					switch (body.op) {
						case "list":
							if (typeof body.path !== "string") throw new BadRequestError("path is required");
							writeJson(res, 200, { entries: await files.list(alias, body.path) });
							return;
						case "stat":
							if (typeof body.path !== "string") throw new BadRequestError("path is required");
							writeJson(res, 200, { entry: await files.stat(alias, body.path) });
							return;
						case "read":
							if (typeof body.path !== "string") throw new BadRequestError("path is required");
							writeJson(res, 200, await files.read(alias, body.path));
							return;
						case "write": {
							if (typeof body.path !== "string" || typeof body.content !== "string") throw new BadRequestError("path and content are required");
							const encoding = body.encoding === "base64" ? "base64" : "utf8";
							/**
							* Optional optimistic lock. `expectMtime` is the version the client
							* loaded; when present the Host refuses a file that changed since.
							* Requests without it (helpers, deploy, the agent's write tool)
							* keep the old unconditional semantics — the guard protects a
							* human's buffer, it must not make programmatic writes fail.
							*/
							const expectMtime = body.expectMtime;
							const expectSize = body.expectSize;
							/**
							* A malformed baseline is a CALLER mistake, not "no baseline".
							*
							* Silently dropping it would turn `{expectMtime: "123"}` (a client
							* bug, a serializer change) into an UNGUARDED write — the exact
							* overwrite the caller was asking to be protected from, reported as
							* a success.
							*/
							if (expectMtime !== void 0 && (typeof expectMtime !== "number" || !Number.isFinite(expectMtime))) throw new BadRequestError("expectMtime must be a finite number");
							if (expectSize !== void 0 && (typeof expectSize !== "number" || !Number.isFinite(expectSize))) throw new BadRequestError("expectSize must be a finite number");
							if (expectSize !== void 0 && expectMtime === void 0) throw new BadRequestError("expectSize requires expectMtime: a size-only guard would be silently dropped");
							const guard = typeof expectMtime === "number" ? {
								expectMtime,
								...typeof expectSize === "number" ? { expectSize } : {}
							} : void 0;
							writeJson(res, 200, await files.write(alias, body.path, body.content, encoding, guard));
							return;
						}
						case "mkdir":
							if (typeof body.path !== "string") throw new BadRequestError("path is required");
							await files.mkdir(alias, body.path);
							writeJson(res, 200, { ok: true });
							return;
						case "rm":
							if (typeof body.path !== "string") throw new BadRequestError("path is required");
							await files.remove(alias, body.path, body.recursive === true);
							writeJson(res, 200, { ok: true });
							return;
						case "rename":
							if (typeof body.from !== "string" || typeof body.to !== "string") throw new BadRequestError("from and to are required");
							await files.rename(alias, body.from, body.to);
							writeJson(res, 200, { ok: true });
							return;
						default: writeJson(res, 400, { error: `unknown op: ${body.op}` });
					}
				} catch (error) {
					/**
					* A save the remote side refused because the file moved on.
					*
					* 409, not 502: the operation did not fail, it was DECLINED — and the
					* client needs the current version to offer overwrite / reload / see
					* the difference. Collapsing this into the generic remote-error path
					* is how a silent overwrite becomes a red toast nobody can act on.
					*/
					if (error instanceof WriteConflictError) {
						writeJson(res, 409, {
							error: error.message,
							code: "conflict",
							conflict: error.conflict
						});
						return;
					}
					if (error instanceof BadRequestError) {
						writeJson(res, 400, { error: error.message });
						return;
					}
					writeRouteError(res, error);
				}
			}
		},
		{
			kind: "exact",
			path: REMOTE_API.upload,
			handler: async (req, res) => {
				if (!isLoopbackRequest(req)) {
					writeJson(res, 403, { error: "forbidden: loopback-only" });
					return;
				}
				if (req.method !== "POST") {
					writeJson(res, 405, { error: `method not allowed: ${req.method}` });
					return;
				}
				const url = new URL(req.url ?? "/", "http://localhost");
				const alias = url.searchParams.get("alias") ?? "";
				const path = url.searchParams.get("path") ?? "";
				const overwrite = url.searchParams.get("overwrite") === "1";
				if (alias === "" || path === "") {
					writeJson(res, 400, { error: "alias and path query parameters are required" });
					return;
				}
				if (!path.startsWith("/")) {
					writeJson(res, 400, { error: `path must be absolute: ${path}` });
					return;
				}
				try {
					if (!overwrite) {
						if (await files.stat(alias, path).then(() => true, () => false)) {
							writeJson(res, 409, {
								error: `${path} already exists`,
								exists: true
							});
							return;
						}
					}
					writeJson(res, 200, {
						ok: true,
						size: (await files.upload(alias, path, req, void 0, overwrite)).size
					});
				} catch (error) {
					writeRouteError(res, error);
				}
			}
		},
		{
			kind: "exact",
			path: REMOTE_API.download,
			handler: async (req, res) => {
				if (!isLoopbackRequest(req)) {
					writeJson(res, 403, { error: "forbidden: loopback-only" });
					return;
				}
				if (req.method !== "GET") {
					writeJson(res, 405, { error: `method not allowed: ${req.method}` });
					return;
				}
				const url = new URL(req.url ?? "/", "http://localhost");
				const alias = url.searchParams.get("alias") ?? "";
				const path = url.searchParams.get("path") ?? "";
				if (alias === "" || path === "") {
					writeJson(res, 400, { error: "alias and path query parameters are required" });
					return;
				}
				if (!path.startsWith("/")) {
					writeJson(res, 400, { error: `path must be absolute: ${path}` });
					return;
				}
				try {
					await files.download(alias, path, res);
				} catch (error) {
					if (!res.headersSent && !res.destroyed) writeRouteError(res, error);
					else res.destroy(error instanceof Error ? error : void 0);
				}
			}
		},
		{
			kind: "exact",
			path: REMOTE_API.downloadDir,
			handler: async (req, res) => {
				if (!isLoopbackRequest(req)) {
					writeJson(res, 403, { error: "forbidden: loopback-only" });
					return;
				}
				if (req.method !== "GET") {
					writeJson(res, 405, { error: `method not allowed: ${req.method}` });
					return;
				}
				const url = new URL(req.url ?? "/", "http://localhost");
				const alias = url.searchParams.get("alias") ?? "";
				const path = url.searchParams.get("path") ?? "";
				if (alias === "" || path === "") {
					writeJson(res, 400, { error: "alias and path query parameters are required" });
					return;
				}
				if (!path.startsWith("/")) {
					writeJson(res, 400, { error: `path must be absolute: ${path}` });
					return;
				}
				let command;
				try {
					if (!(await files.stat(alias, path)).isDir) {
						writeJson(res, 400, { error: `not a directory: ${path}` });
						return;
					}
					command = directoryArchiveCommand(path);
				} catch (error) {
					writeRouteError(res, error);
					return;
				}
				await streamArchive(alias, command, res, directoryArchiveName(path));
			}
		},
		{
			kind: "exact",
			path: REMOTE_API.downloadMany,
			handler: async (req, res) => {
				if (!isLoopbackRequest(req)) {
					writeJson(res, 403, { error: "forbidden: loopback-only" });
					return;
				}
				if (req.method !== "POST") {
					writeJson(res, 405, { error: `method not allowed: ${req.method}` });
					return;
				}
				const selection = await readSelectionBody(req, res);
				if (selection === void 0) return;
				const { alias, paths } = selection;
				if (!await statSelection(alias, paths, res)) return;
				let command;
				try {
					command = selectionArchiveCommand(paths);
				} catch (error) {
					writeRouteError(res, error);
					return;
				}
				await streamArchive(alias, command, res, selectionDownloadName(paths.length));
			}
		},
		{
			kind: "exact",
			path: REMOTE_API.downloadManyTicket,
			handler: async (req, res) => {
				if (!isLoopbackRequest(req)) {
					writeJson(res, 403, { error: "forbidden: loopback-only" });
					return;
				}
				if (req.method === "GET") {
					const token = new URL(req.url ?? "", "http://localhost").searchParams.get("ticket") ?? "";
					if (token === "") {
						writeJson(res, 400, { error: "ticket is required" });
						return;
					}
					const now = Date.now();
					for (const [key, entry] of selectionTickets) if (entry.expiresAt <= now || entry.usesLeft <= 0) selectionTickets.delete(key);
					const ticket = selectionTickets.get(token);
					if (ticket === void 0) {
						writeJson(res, 410, { error: "download link expired; start the selection download again" });
						return;
					}
					let command;
					try {
						command = selectionArchiveCommand(ticket.paths);
					} catch (error) {
						writeRouteError(res, error);
						return;
					}
					ticket.usesLeft -= 1;
					if (ticket.usesLeft <= 0) selectionTickets.delete(token);
					else ticket.expiresAt = now + SELECTION_TICKET_IDLE_MS;
					await streamArchive(ticket.alias, command, res, ticket.name);
					return;
				}
				if (req.method !== "POST") {
					writeJson(res, 405, { error: `method not allowed: ${req.method}` });
					return;
				}
				const selection = await readSelectionBody(req, res);
				if (selection === void 0) return;
				if (!await statSelection(selection.alias, selection.paths, res)) return;
				try {
					selectionArchiveCommand(selection.paths);
				} catch (error) {
					writeRouteError(res, error);
					return;
				}
				const now = Date.now();
				for (const [key, entry] of selectionTickets) if (entry.expiresAt <= now || entry.usesLeft <= 0) selectionTickets.delete(key);
				if (selectionTickets.size >= SELECTION_TICKET_CAP) {
					let evicted = false;
					for (const [key, entry] of selectionTickets) if (entry.usesLeft === SELECTION_TICKET_MAX_USES && now - entry.createdAt >= SELECTION_TICKET_UNUSED_GRACE_MS) {
						selectionTickets.delete(key);
						evicted = true;
						break;
					}
					if (!evicted) {
						writeJson(res, 503, { error: "too many recent selection downloads; retry in a few seconds" });
						return;
					}
				}
				const token = randomBytes(24).toString("base64url");
				selectionTickets.set(token, {
					alias: selection.alias,
					paths: selection.paths,
					name: selectionDownloadName(selection.paths.length),
					createdAt: now,
					expiresAt: now + SELECTION_TICKET_TTL_MS,
					usesLeft: SELECTION_TICKET_MAX_USES
				});
				writeJson(res, 200, {
					ticket: token,
					url: `${REMOTE_API.downloadManyTicket}?ticket=${encodeURIComponent(token)}`,
					expiresInMs: SELECTION_TICKET_TTL_MS
				});
			}
		},
		{
			kind: "exact",
			path: REMOTE_API.transfer,
			handler: async (req, res) => {
				if (!isLoopbackRequest(req)) {
					writeJson(res, 403, { error: "forbidden: loopback-only" });
					return;
				}
				if (req.method !== "POST") {
					writeJson(res, 405, { error: `method not allowed: ${req.method}` });
					return;
				}
				const read = await readBodyOrError(req, res, { objectOnly: true });
				if (!read.ok) return;
				const body = read.body;
				if (body === null || typeof body.sourceAlias !== "string" || body.sourceAlias === "" || typeof body.targetAlias !== "string" || body.targetAlias === "" || typeof body.into !== "string" || body.into === "" || !Array.isArray(body.sources)) {
					writeJson(res, 400, { error: "sourceAlias, targetAlias, into and sources are required" });
					return;
				}
				if (!body.into.startsWith("/")) {
					writeJson(res, 400, { error: `into must be absolute: ${body.into}` });
					return;
				}
				const sources = [];
				for (const raw of body.sources) {
					if (typeof raw !== "object" || raw === null) {
						writeJson(res, 400, { error: "each source must be an object with path and isDir" });
						return;
					}
					const entry = raw;
					if (typeof entry.path !== "string" || entry.path === "" || typeof entry.isDir !== "boolean") {
						writeJson(res, 400, { error: "each source needs a non-empty path and a boolean isDir" });
						return;
					}
					sources.push({
						path: entry.path,
						isDir: entry.isDir
					});
				}
				try {
					res.writeHead(200, {
						"Content-Type": "text/event-stream; charset=utf-8",
						"Cache-Control": "no-cache, no-transform",
						Connection: "keep-alive",
						"X-Accel-Buffering": "no"
					});
					res.flushHeaders();
					let closed = false;
					let ended = false;
					/** Set when the client went away: the copy must stop, not run blind. */
					let cancelled = false;
					const send = (event) => {
						if (closed) return;
						try {
							res.write(`data: ${JSON.stringify(event)}\n\n`);
						} catch {
							closed = true;
							cancelled = true;
						}
					};
					const heartbeat = setInterval(() => {
						if (closed) return;
						try {
							res.write(": ping\n\n");
						} catch {
							closed = true;
							cancelled = true;
						}
					}, 15e3);
					heartbeat.unref?.();
					const stop = () => {
						if (ended) return;
						ended = true;
						closed = true;
						clearInterval(heartbeat);
						try {
							res.end();
						} catch {}
					};
					res.on("close", () => {
						cancelled = true;
						stop();
					});
					const meter = new RateMeter();
					let lastSent = 0;
					try {
						const result = await files.transferBetween(body.sourceAlias, body.targetAlias, sources, body.into, {
							overwrite: body.overwrite === true,
							cancelled: () => cancelled,
							onProgress: (progress) => {
								const now = Date.now();
								if (now - lastSent < 100) return;
								lastSent = now;
								send({
									t: "progress",
									...progress,
									rate: meter.record(progress.bytes)
								});
							}
						});
						send({
							t: "done",
							ok: result.failed.length === 0,
							...result
						});
					} catch (error) {
						if (error instanceof TransferCancelled || cancelled) send({ t: "cancelled" });
						else send({
							t: "error",
							error: error instanceof Error ? error.message : String(error)
						});
					} finally {
						stop();
					}
				} catch (error) {
					writeRouteError(res, error);
				}
			}
		},
		{
			kind: "exact",
			path: REMOTE_API.archive,
			handler: async (req, res) => {
				if (!isLoopbackRequest(req)) {
					writeJson(res, 403, { error: "forbidden: loopback-only" });
					return;
				}
				if (req.method !== "POST") {
					writeJson(res, 405, { error: `method not allowed: ${req.method}` });
					return;
				}
				const read = await readBodyOrError(req, res, { objectOnly: true });
				if (!read.ok) return;
				const body = read.body;
				if (body === null || typeof body.alias !== "string" || body.alias === "") {
					writeJson(res, 400, { error: "alias is required" });
					return;
				}
				const archiveAlias = body.alias;
				try {
					if (body.op === "compress") {
						const raw = body.paths !== void 0 ? body.paths : typeof body.path === "string" ? [body.path] : void 0;
						if (!Array.isArray(raw) || raw.length === 0 || !raw.every((entry) => typeof entry === "string" && entry !== "")) {
							writeJson(res, 400, { error: "path (or a non-empty paths array) is required" });
							return;
						}
						const sources = raw;
						for (const source of sources) await files.stat(archiveAlias, source);
						const first = sources[0];
						const parent = first.replace(/\/+$/, "").split("/").slice(0, -1).join("/") || "/";
						const base = sources.length === 1 ? first.replace(/\/+$/, "").split("/").slice(-1)[0] || "archive" : "archive";
						const at = (name) => parent === "/" ? `/${name}` : `${parent}/${name}`;
						const target = await freeArchiveName(parent, base, async (name) => {
							return files.stat(archiveAlias, at(name)).then(() => true, () => false);
						});
						const command = sources.length === 1 ? compressCommand(first, target) : compressSelectionCommand(sources, target);
						const failure = archiveRunError(await pool.exec(archiveAlias, command, { timeoutMs: ARCHIVE_TIMEOUT_SECONDS * 1e3 }));
						if (failure !== void 0) {
							if (failure instanceof DeadlineError) writeRouteError(res, failure);
							else writeJson(res, 500, { error: failure.message });
							return;
						}
						writeJson(res, 200, {
							ok: true,
							archive: target
						});
						return;
					}
					if (body.op === "extract") {
						if (typeof body.path !== "string" || body.path === "") {
							writeJson(res, 400, { error: "path is required" });
							return;
						}
						const archivePath = body.path;
						if (!isExtractableArchive(archivePath)) {
							writeJson(res, 400, { error: `not a supported archive: ${archivePath}` });
							return;
						}
						if ((await files.stat(archiveAlias, archivePath)).isDir) {
							writeJson(res, 400, { error: `not an archive: ${archivePath} is a directory` });
							return;
						}
						/**
						* The destination is ALWAYS derived here.
						*
						* `body.into` used to be accepted from the caller, which made a
						* second, unvalidated entry point for the one value the safety of the
						* whole operation rests on — and no client ever sent it. The client
						* asks `extractTarget` for the derivation instead, so there is exactly
						* one rule in exactly one place (2026-12-02 review, SHOULD).
						*/
						const into = extractDirOf(archivePath);
						/**
						* The destination is inspected BEFORE anything runs, on the
						* confirmed request as well: `confirm` never skips this check, it
						* only says the user agreed to write into an existing real
						* directory. A symlink at `into` made `mkdir -p` succeed through
						* the link and `tar -C` chdir into its target, overwriting files
						* there without any confirmation box (2026-12-15 review, MUST).
						*/
						const destination = await inspectExtractDestination(files, archiveAlias, into);
						if (destination.kind === "refused") {
							writeJson(res, destination.status, { error: destination.message });
							return;
						}
						if (destination.kind === "directory" && body.confirm !== true) {
							writeJson(res, 409, {
								error: `extraction destination already exists; confirmation required: ${into}`,
								code: EXTRACT_CONFIRM_REQUIRED
							});
							return;
						}
						const command = extractCommand(archivePath, into);
						const failure = archiveRunError(await pool.exec(archiveAlias, command, { timeoutMs: ARCHIVE_TIMEOUT_SECONDS * 1e3 }));
						if (failure !== void 0) {
							if (failure instanceof DeadlineError) writeRouteError(res, failure);
							else writeJson(res, 500, { error: failure.message });
							return;
						}
						writeJson(res, 200, {
							ok: true,
							into
						});
						return;
					}
					if (body.op === "extractTarget") {
						if (typeof body.path !== "string" || body.path === "") {
							writeJson(res, 400, { error: "path is required" });
							return;
						}
						if (!isExtractableArchive(body.path)) {
							writeJson(res, 400, { error: `not a supported archive: ${body.path}` });
							return;
						}
						writeJson(res, 200, {
							ok: true,
							into: extractDirOf(body.path)
						});
						return;
					}
					writeJson(res, 400, { error: `unknown op: ${String(body.op)}` });
				} catch (error) {
					writeRouteError(res, error);
				}
			}
		},
		{
			kind: "exact",
			path: REMOTE_API.workspaces,
			handler: async (req, res) => {
				if (!isLoopbackRequest(req)) {
					writeJson(res, 403, { error: "forbidden: loopback-only" });
					return;
				}
				const method = req.method ?? "GET";
				const url = new URL(req.url ?? "/", "http://localhost");
				if (method === "GET") {
					try {
						const bindings = store.listWorkspaces();
						const aliasPaths = {};
						const aliasRoots = {};
						for (const b of bindings) {
							aliasPaths[b.id] = worlds.aliasPathFor(b.id);
							aliasRoots[b.id] = Object.fromEntries(worlds.rootsOf(b).map((root) => [root.id, root.aliasPath]));
						}
						worlds.syncWorkspaces().catch(() => void 0);
						writeJson(res, 200, {
							workspaces: bindings,
							mode: worlds.mode,
							aliasPaths,
							aliasRoots,
							tombstones: store.listTombstones(),
							version: pluginVersion(),
							timeouts: timeouts()
						});
					} catch (error) {
						writeStoreError(res, error);
					}
					return;
				}
				if (method === "POST") {
					const read = await readBodyOrError(req, res, { objectOnly: true });
					if (!read.ok) return;
					const body = read.body;
					if (body === null) {
						writeJson(res, 400, { error: "invalid JSON body" });
						return;
					}
					try {
						const binding = store.createWorkspace(body);
						const aliasPath = worlds.aliasPathFor(binding.id);
						try {
							for (const root of worlds.rootsOf(binding)) mkdirSync(root.aliasPath, { recursive: true });
						} catch (error) {
							throw new Error(`cannot materialize alias dir ${aliasPath}: ${error instanceof Error ? error.message : String(error)}`);
						}
						await worlds.syncWorkspaces().catch(() => void 0);
						writeJson(res, 201, {
							workspace: binding,
							aliasPath,
							aliasRoots: Object.fromEntries(worlds.rootsOf(binding).map((root) => [root.id, root.aliasPath]))
						});
					} catch (error) {
						if (isStoreError(error)) writeStoreError(res, error);
						else writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
					}
					return;
				}
				if (method === "PATCH") {
					const read = await readBodyOrError(req, res, { objectOnly: true });
					if (!read.ok) return;
					const body = read.body;
					const id = typeof body?.id === "string" ? body.id : "";
					const roots = Array.isArray(body?.roots) && body.roots.every((r) => typeof r === "string") ? body.roots : void 0;
					if (id === "" || roots === void 0 || roots.length === 0) {
						writeJson(res, 400, { error: "PATCH workspaces requires { id, roots: string[] }" });
						return;
					}
					try {
						const binding = store.setWorkspaceRoots(id, roots);
						let warning;
						try {
							for (const root of worlds.rootsOf(binding)) mkdirSync(root.aliasPath, { recursive: true });
						} catch (error) {
							warning = `roots saved but an alias dir could not be created yet: ${error instanceof Error ? error.message : String(error)}`;
						}
						await worlds.syncWorkspaces().catch(() => void 0);
						writeJson(res, 200, {
							workspace: binding,
							aliasRoots: Object.fromEntries(worlds.rootsOf(binding).map((root) => [root.id, root.aliasPath])),
							...warning === void 0 ? {} : { warning }
						});
					} catch (error) {
						if (isStoreError(error)) writeStoreError(res, error);
						else writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
					}
					return;
				}
				if (method !== "DELETE") {
					writeJson(res, 405, { error: `method not allowed: ${method}` });
					return;
				}
				const id = queryParam(url, "id");
				if (id === void 0 || id === "") {
					writeJson(res, 400, { error: "id query parameter is required" });
					return;
				}
				let removed;
				try {
					removed = store.removeWorkspace(id);
				} catch (error) {
					if (isStoreError(error)) writeStoreError(res, error);
					else writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
					return;
				}
				if (!removed) {
					writeJson(res, 404, { error: `unknown workspace id: ${id}` });
					return;
				}
				await worlds.syncWorkspaces().catch(() => void 0);
				writeJson(res, 200, { ok: true });
			}
		},
		{
			kind: "exact",
			path: REMOTE_API.sessionCwd,
			handler: async (req, res) => {
				if (!isLoopbackRequest(req)) {
					writeJson(res, 403, { error: "forbidden: loopback-only" });
					return;
				}
				if ((req.method ?? "GET") !== "POST") {
					writeJson(res, 405, { error: `method not allowed: ${req.method ?? "GET"}` });
					return;
				}
				const read = await readBodyOrError(req, res, { objectOnly: true });
				if (!read.ok) return;
				const body = read.body;
				const sessionId = typeof body?.sessionId === "string" ? body.sessionId : "";
				if (sessionId === "") {
					writeJson(res, 400, { error: "sessionId must be a non-empty string" });
					return;
				}
				writeJson(res, 200, { cwd: liveSessionCwd(ctx, sessionId) });
			}
		},
		{
			kind: "exact",
			path: REMOTE_API.changes,
			handler: async (req, res) => {
				if (!isLoopbackRequest(req)) {
					writeJson(res, 403, { error: "forbidden: loopback-only" });
					return;
				}
				if ((req.method ?? "GET") !== "POST") {
					writeJson(res, 405, { error: `method not allowed: ${req.method ?? "GET"}` });
					return;
				}
				const read = await readBodyOrError(req, res, { objectOnly: true });
				if (!read.ok) return;
				const body = read.body;
				const sessionId = typeof body?.sessionId === "string" ? body.sessionId : "";
				const op = typeof body?.op === "string" ? body.op : "";
				if (sessionId === "" || op !== "list" && op !== "diff" && op !== "turnDiff") {
					writeJson(res, 400, { error: "op (list|diff|turnDiff) and a non-empty sessionId are required" });
					return;
				}
				const ledger = deps.changes;
				if (ledger === void 0) {
					writeJson(res, 200, {
						summary: null,
						diff: null
					});
					return;
				}
				if (typeof body?.repoSubdir === "string" || body?.repoSubdir === null) ledger.useRepoSubdir(sessionId, typeof body.repoSubdir === "string" ? body.repoSubdir : void 0);
				if (op === "list") {
					if (ledger.summary(sessionId) === null) {
						const cwd = liveSessionCwd(ctx, sessionId);
						if (cwd !== void 0) ledger.beginTurn({
							sessionId,
							cwd
						});
					}
					if (body?.force === true) ledger.rescan(sessionId);
					else if (body?.trackedOnly === true) ledger.touch(sessionId, 0);
					else ledger.touch(sessionId);
					writeJson(res, 200, { summary: ledger.summary(sessionId) });
					return;
				}
				const path = typeof body?.path === "string" ? body.path : "";
				if (path === "") {
					writeJson(res, 400, { error: `path is required for op=${op}` });
					return;
				}
				try {
					const turn = typeof body?.turn === "number" && Number.isFinite(body.turn) ? body.turn : void 0;
					writeJson(res, 200, { diff: op === "turnDiff" ? await ledger.turnDiff(sessionId, path, turn) : await ledger.diff(sessionId, path) });
				} catch (error) {
					writeRouteError(res, error);
				}
			}
		},
		{
			kind: "exact",
			path: REMOTE_API.routing,
			handler: async (req, res) => {
				if (!isLoopbackRequest(req)) {
					writeJson(res, 403, { error: "forbidden: loopback-only" });
					return;
				}
				if ((req.method ?? "GET") !== "POST") {
					writeJson(res, 405, { error: `method not allowed: ${req.method ?? "GET"}` });
					return;
				}
				const read = await readBodyOrError(req, res, { objectOnly: true });
				if (!read.ok) return;
				const mode = read.body?.mode;
				if (mode !== "off" && mode !== "shadow" && mode !== "enforce") {
					writeJson(res, 400, { error: `mode must be one of off/shadow/enforce (got ${JSON.stringify(mode) ?? "missing"})` });
					return;
				}
				try {
					const settings = ctx.get("settings");
					if (typeof settings?.update !== "function") {
						writeJson(res, 503, { error: "settings service unavailable (cannot persist routing mode)" });
						return;
					}
					const ns = ownSettingsNs(ctx) ?? "remote-vs";
					await settings.update(ns, { routingMode: mode });
					writeJson(res, 200, { mode: worlds.mode });
				} catch (error) {
					writeRouteError(res, error);
				}
			}
		},
		{
			kind: "exact",
			path: REMOTE_API.viewSettings,
			handler: async (req, res) => {
				if (!isLoopbackRequest(req)) {
					writeJson(res, 403, { error: "forbidden: loopback-only" });
					return;
				}
				const method = req.method ?? "GET";
				if (method === "GET") {
					try {
						writeJson(res, 200, { settings: viewSettings.get() });
					} catch (error) {
						writeRouteError(res, error);
					}
					return;
				}
				if (method !== "POST") {
					writeJson(res, 405, { error: `method not allowed: ${method}` });
					return;
				}
				const read = await readBodyOrError(req, res, { objectOnly: true });
				if (!read.ok) return;
				try {
					writeJson(res, 200, { settings: viewSettings.patch(read.body ?? {}) });
				} catch (error) {
					writeRouteError(res, error);
				}
			}
		},
		{
			kind: "exact",
			path: REMOTE_API.proxySettings,
			handler: async (req, res) => {
				if (!isLoopbackRequest(req)) {
					writeJson(res, 403, { error: "forbidden: loopback-only" });
					return;
				}
				const method = req.method ?? "GET";
				if (method === "GET") {
					try {
						writeJson(res, 200, { settings: store.getDefaultProxy() });
					} catch (error) {
						writeStoreError(res, error);
					}
					return;
				}
				if (method !== "POST" && method !== "PATCH") {
					writeJson(res, 405, { error: `method not allowed: ${method}` });
					return;
				}
				const read = await readBodyOrError(req, res, { objectOnly: true });
				if (!read.ok) return;
				try {
					writeJson(res, 200, { settings: store.patchDefaultProxy(read.body ?? {}) });
				} catch (error) {
					if (isStoreError(error)) {
						writeStoreError(res, error);
						return;
					}
					writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
				}
			}
		},
		{
			kind: "exact",
			path: REMOTE_API.deploy,
			handler: async (req, res) => {
				if (!isLoopbackRequest(req)) {
					writeJson(res, 403, { error: "forbidden: loopback-only" });
					return;
				}
				const method = req.method ?? "GET";
				const url = new URL(req.url ?? "/", "http://localhost");
				if (method === "GET") {
					const alias = queryParam(url, "alias");
					const view = queryParam(url, "view") ?? "status";
					if (alias === void 0 || alias === "") {
						writeJson(res, 400, { error: "alias query parameter is required" });
						return;
					}
					if (view === "probe") {
						try {
							writeJson(res, 200, await probe(pool, alias));
						} catch (error) {
							writeRouteError(res, error);
						}
						return;
					}
					if (view === "status") {
						try {
							writeJson(res, 200, {
								deploy: store.require(alias).deploy ?? { status: "not-deployed" },
								helpers: helperAvailability()
							});
						} catch (error) {
							if (isStoreError(error)) writeStoreError(res, error);
							else writeJson(res, 404, { error: error instanceof Error ? error.message : String(error) });
						}
						return;
					}
					writeJson(res, 400, { error: `unknown view: ${view}` });
					return;
				}
				if (method !== "POST") {
					writeJson(res, 405, { error: `method not allowed: ${method}` });
					return;
				}
				const read = await readBodyOrError(req, res, { objectOnly: true });
				if (!read.ok) return;
				const body = read.body;
				if (body === null || typeof body.alias !== "string") {
					writeJson(res, 400, { error: "alias is required" });
					return;
				}
				try {
					writeJson(res, 200, await pushPipeline(pool, store, body.alias, typeof body.version === "string" ? { version: body.version } : {}));
				} catch (error) {
					writeRouteError(res, error);
				}
			}
		},
		{
			kind: "exact",
			path: REMOTE_API.importSshConfig,
			handler: async (req, res) => {
				if (!isLoopbackRequest(req)) {
					writeJson(res, 403, { error: "forbidden: loopback-only" });
					return;
				}
				if (req.method !== "POST") {
					writeJson(res, 405, { error: `method not allowed: ${req.method}` });
					return;
				}
				if (bodyTooLarge(req, SSH_CONFIG_BODY_LIMIT)) {
					writePayloadTooLarge(req, res, SSH_CONFIG_BODY_LIMIT);
					return;
				}
				const read = await readBodyOrError(req, res, { maxBytes: SSH_CONFIG_BODY_LIMIT });
				if (!read.ok) return;
				const body = read.body;
				try {
					const text = body !== null && typeof body.text === "string" ? body.text : readDefaultSshConfig();
					writeJson(res, 200, applyImport(parseSshConfig(text)));
				} catch (error) {
					if (isStoreError(error)) {
						writeStoreError(res, error);
						return;
					}
					writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
				}
			}
		},
		{
			kind: "exact",
			path: REMOTE_API.importDshSsh,
			handler: async (req, res) => {
				if (!isLoopbackRequest(req)) {
					writeJson(res, 403, { error: "forbidden: loopback-only" });
					return;
				}
				if (req.method !== "POST") {
					writeJson(res, 405, { error: `method not allowed: ${req.method}` });
					return;
				}
				try {
					writeJson(res, 200, applyImport(migrateDshSsh()));
				} catch (error) {
					if (isStoreError(error)) {
						writeStoreError(res, error);
						return;
					}
					writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
				}
			}
		},
		{
			kind: "exact",
			path: REMOTE_API.terminalClose,
			handler: async (req, res) => {
				if (!isLoopbackRequest(req)) {
					writeJson(res, 403, { error: "forbidden: loopback-only" });
					return;
				}
				if (req.method !== "POST") {
					writeJson(res, 405, { error: `method not allowed: ${req.method}` });
					return;
				}
				const read = await readBodyOrError(req, res, { objectOnly: true });
				if (!read.ok) return;
				const body = read.body;
				if (body === null || typeof body.id !== "string" || body.id === "") {
					writeJson(res, 400, { error: "id is required" });
					return;
				}
				writeJson(res, 200, { ok: terminalSessions.close(body.id) });
			}
		},
		{
			kind: "exact",
			path: REMOTE_API.forwards,
			handler: async (req, res) => {
				if (!isLoopbackRequest(req)) {
					writeJson(res, 403, { error: "forbidden: loopback-only" });
					return;
				}
				if (forwards === void 0) {
					writeJson(res, 503, { error: "port forwarding is not available in this composition" });
					return;
				}
				const url = new URL(req.url ?? "/", "http://localhost");
				if (req.method === "GET") {
					const alias = queryParam(url, "alias");
					writeJson(res, 200, { forwards: forwards.list(alias === void 0 || alias === "" ? void 0 : alias) });
					return;
				}
				if (req.method === "DELETE") {
					const id = queryParam(url, "id");
					if (id === void 0 || id === "") {
						writeJson(res, 400, { error: "id query parameter is required" });
						return;
					}
					writeJson(res, 200, { ok: forwards.stop(id) });
					return;
				}
				if (req.method !== "POST") {
					writeJson(res, 405, { error: `method not allowed: ${req.method}` });
					return;
				}
				const read = await readBodyOrError(req, res, { objectOnly: true });
				if (!read.ok) return;
				const validated = validateForwardRequest(read.body);
				if (!validated.ok) {
					writeJson(res, 400, { error: validated.error });
					return;
				}
				try {
					writeJson(res, 200, { forward: await forwards.start(validated.value) });
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					writeJson(res, /EADDRINUSE|EACCES|already in use|already has \d+ local forwards|permission denied|not permitted/i.test(message) ? 409 : 502, { error: message });
				}
			}
		},
		{
			kind: "exact",
			path: REMOTE_API.listenPorts,
			handler: async (req, res) => {
				if (!isLoopbackRequest(req)) {
					writeJson(res, 403, { error: "forbidden: loopback-only" });
					return;
				}
				if (req.method !== "GET") {
					writeJson(res, 405, { error: `method not allowed: ${req.method}` });
					return;
				}
				const alias = queryParam(new URL(req.url ?? "/", "http://localhost"), "alias");
				if (alias === void 0 || alias === "") {
					writeJson(res, 400, { error: "alias query parameter is required" });
					return;
				}
				try {
					const result = await pool.exec(alias, listenPortsCommand(), { timeoutMs: LISTEN_PORTS_TIMEOUT_MS });
					if (result.error !== void 0) {
						writeJson(res, 502, { error: result.error });
						return;
					}
					if (result.timedOut) {
						writeJson(res, 200, {
							tool: "unknown",
							ports: [],
							error: `the remote probe did not finish within ${LISTEN_PORTS_TIMEOUT_MS / 1e3}s`
						});
						return;
					}
					if (result.exitCode === null) {
						writeJson(res, 200, {
							tool: "unknown",
							ports: [],
							error: "the remote probe ended without an exit status (the SSH channel closed)"
						});
						return;
					}
					writeJson(res, 200, parseListenPorts(result.stdout, result.exitCode));
				} catch (error) {
					if (isStoreError(error)) writeStoreError(res, error);
					else writeJson(res, 502, { error: error instanceof Error ? error.message : String(error) });
				}
			}
		},
		{
			kind: "exact",
			path: REMOTE_API.processes,
			handler: async (req, res) => {
				if (!isLoopbackRequest(req)) {
					writeJson(res, 403, { error: "forbidden: loopback-only" });
					return;
				}
				const method = req.method ?? "GET";
				if (method !== "GET" && method !== "POST") {
					writeJson(res, 405, { error: `method not allowed: ${method}` });
					return;
				}
				try {
					if (method === "GET") {
						const url = new URL(req.url ?? "/", "http://localhost");
						const alias = queryParam(url, "alias");
						if (alias === void 0 || alias === "") {
							writeJson(res, 400, { error: "alias query parameter is required" });
							return;
						}
						if (store.get(alias) === void 0) {
							writeJson(res, 404, { error: `unknown host alias: ${alias}` });
							return;
						}
						writeJson(res, 200, await readProcesses(alias, queryParam(url, "refresh") === "1" ? 0 : 3e3));
						return;
					}
					const read = await readBodyOrError(req, res, { objectOnly: true });
					if (!read.ok) return;
					const body = read.body ?? {};
					const alias = typeof body.alias === "string" ? body.alias : "";
					if (alias === "") {
						writeJson(res, 400, { error: "alias is required" });
						return;
					}
					let pid;
					try {
						pid = assertProcessPid(body.pid);
					} catch (error) {
						writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
						return;
					}
					if (!isKillSignal(body.signal)) {
						writeJson(res, 400, { error: "signal must be TERM or KILL" });
						return;
					}
					if ((await readProcesses(alias, 0)).processes.find((process) => process.pid === pid) === void 0) {
						writeJson(res, 400, { error: `process ${pid} is not in the current remote snapshot` });
						return;
					}
					const result = await pool.exec(alias, killCommand(pid, body.signal), { timeoutMs: 1e4 });
					if (result.error !== void 0 || result.exitCode !== 0) {
						const message = result.error ?? result.stderr.trim() ?? "";
						writeJson(res, 502, { error: message === "" ? `kill failed [exit code: ${result.exitCode ?? "?"}]` : message });
						return;
					}
					forgetProcesses(alias);
					writeJson(res, 200, {
						ok: true,
						pid,
						signal: body.signal
					});
				} catch (error) {
					if (isStoreError(error)) writeStoreError(res, error);
					else writeJson(res, 502, { error: error instanceof Error ? error.message : String(error) });
				}
			}
		},
		{
			kind: "exact",
			path: REMOTE_API.metrics,
			handler: async (req, res) => {
				if (!isLoopbackRequest(req)) {
					writeJson(res, 403, { error: "forbidden: loopback-only" });
					return;
				}
				if (req.method !== "GET") {
					writeJson(res, 405, { error: `method not allowed: ${req.method}` });
					return;
				}
				const url = new URL(req.url ?? "/", "http://localhost");
				const alias = queryParam(url, "alias");
				const refresh = queryParam(url, "refresh") === "1";
				/** Explicit opt-in to sampling every configured host (tooling/debug). */
				const all = queryParam(url, "all") === "1";
				try {
					let hosts;
					if (alias !== void 0 && alias !== "") {
						if (store.get(alias) === void 0) {
							writeJson(res, 404, { error: `unknown host alias: ${alias}` });
							return;
						}
						hosts = [await monitor.sample(alias, refresh)];
					} else if (all) {
						const aliases = store.list().map((host) => host.alias);
						hosts = await Promise.all(aliases.map((host) => monitor.sample(host, refresh)));
					} else hosts = monitor.cached();
					writeJson(res, 200, { hosts });
				} catch (error) {
					if (isStoreError(error)) writeStoreError(res, error);
					else writeJson(res, 502, { error: error instanceof Error ? error.message : String(error) });
				}
			}
		},
		{
			kind: "exact",
			path: REMOTE_API.workbench,
			handler: async (req, res) => {
				if (!isLoopbackRequest(req)) {
					writeJson(res, 403, { error: "forbidden: loopback-only" });
					return;
				}
				if (req.method !== "POST") {
					writeJson(res, 405, { error: `method not allowed: ${req.method}` });
					return;
				}
				const read = await readBodyOrError(req, res, { objectOnly: true });
				if (!read.ok) return;
				const body = read.body;
				if (body === null || typeof body.method !== "string") {
					writeJson(res, 400, { error: "method is required" });
					return;
				}
				const sessionId = typeof body.sessionId === "string" && body.sessionId !== "" ? body.sessionId : void 0;
				const params = typeof body.params === "object" && body.params !== null ? body.params : {};
				try {
					writeJson(res, 200, {
						ok: true,
						result: await dispatchWorkbench(body.method, sessionId, params)
					});
				} catch (error) {
					if (error instanceof WorkbenchNotFound) {
						writeJson(res, 404, {
							error: error.message,
							code: "not-found"
						});
						return;
					}
					if (error instanceof WorkbenchUnavailable) {
						writeJson(res, 503, {
							error: error.message,
							code: "unavailable"
						});
						return;
					}
					if (error instanceof WorkbenchBadRequest) {
						writeJson(res, 400, {
							error: error.message,
							code: error.code
						});
						return;
					}
					writeJson(res, 502, { error: error instanceof Error ? error.message : String(error) });
				}
			}
		}
	];
	const upgrade = {
		path: REMOTE_API.terminal,
		handler: (req, socket, head) => {
			if (!isLoopbackRequest(req)) {
				socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
				socket.destroy();
				return;
			}
			const url = new URL(req.url ?? "/", "http://localhost");
			const alias = queryParam(url, "alias");
			const sessionId = queryParam(url, "session");
			if (alias === void 0 && sessionId === void 0) {
				socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
				socket.destroy();
				return;
			}
			const cols = Number.parseInt(queryParam(url, "cols") ?? "80", 10);
			const rows = Number.parseInt(queryParam(url, "rows") ?? "24", 10);
			const size = {
				cols: Number.isFinite(cols) && cols > 0 ? Math.min(cols, 500) : 80,
				rows: Number.isFinite(rows) && rows > 0 ? Math.min(rows, 200) : 24
			};
			terminalWss.handleUpgrade(req, socket, head, (ws) => {
				if (sessionId !== void 0) {
					if (terminalSessions.attach(ws, sessionId, size.cols, size.rows)) return;
					try {
						ws.send(JSON.stringify({
							t: "error",
							message: "terminal session expired"
						}));
					} catch {}
					try {
						ws.close(1e3);
					} catch {}
					return;
				}
				terminalSessions.open(ws, alias, size.cols, size.rows).then(() => void 0, () => void 0);
			});
		}
	};
	return {
		routes: routes.map((route) => ({
			...route,
			handler: (req, res) => {
				scopeHostNotices(res, urlAliasOf(req));
				return route.handler(req, res);
			}
		})),
		upgrade,
		terminalSessions,
		close
	};
}
//#endregion
//#region src/workbench/fleet.ts
/** How long one assembled snapshot is served from memory. */
const SNAPSHOT_TTL_MS = 1500;
/** Hard caps: the panel renders a bounded family, not an unbounded dump. */
const MAX_AGENTS = 40;
const MAX_MESSAGES = 400;
const MAX_TASKS = 200;
const MAX_MESSAGES_PER_SESSION = 60;
/**
* How many sessions' event folds are retained.
*
* Same ceiling as the cold-facts cache: a long-lived host meets one session per
* conversation, and every fold holds up to {@link MAX_MESSAGES_PER_SESSION}
* message excerpts, so an uncapped map grows with the user's history. An evicted
* fold is simply re-seeded from its log on next use (see `foldFor`).
*/
const MAX_FOLDS = 64;
/**
* Hard ceiling of an ON-DEMAND full message read.
*
* The snapshot excerpt is {@link FLEET_MESSAGE_TEXT_MAX} (800) because a family
* poll must stay light; this ceiling only bounds one body the user explicitly
* opened. Measured 2026-12-03: the longest recorded cross-agent message is
* 36 196 chars, so 48 K clears every real message while still refusing a
* pathological one.
*/
const MESSAGE_FULL_TEXT_MAX = 48e3;
/** Budget for one cold session read (the route awaits it). */
const COLD_READ_TIMEOUT_MS = 5e3;
/** Deadline for the descendant catalog read. */
const CATALOG_TIMEOUT_MS = 4e3;
/** How long a failed cold session read is skipped before it is retried. */
const COLD_FAILURE_BACKOFF_MS = 6e4;
/**
* Lifetime of one descendant-catalog read.
*
* `subagents.listDescendants` walks the catalog (one observation per child),
* which measured several hundred milliseconds — too much for a 3 s poll. The
* family only changes when a child is spawned, and that event clears the cache.
*
* A FAILED read is cached for this same window (with its warning), because the
* read sits on the request path: without it, a catalog that keeps timing out
* would burn its whole 4 s deadline on every poll and delay every snapshot.
*/
const CATALOG_CACHE_MS = 5e3;
/** Projection keys this service reads; absent keys simply yield no value. */
const PROJECTION_KEYS = [
	"tokenUsage",
	"contextPressure",
	"contextBreakdown",
	"sessionStats",
	"modelSelection",
	"title",
	"agentTeam",
	"subagentCatalog",
	"contextTimeline"
];
/** Narrow one object-shaped value. */
function asRecord$1(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? value : void 0;
}
/** Narrow one non-empty string. */
function asString$1(value) {
	return typeof value === "string" && value !== "" ? value : void 0;
}
/** Narrow one finite number. */
function asFiniteNumber$1(value) {
	return typeof value === "number" && Number.isFinite(value) ? value : void 0;
}
/** Soft-read one host service. */
function readService$1(ctx, name) {
	try {
		const value = ctx.get(name);
		return value === void 0 || value === null ? void 0 : value;
	} catch {
		return;
	}
}
/** Concatenate the text blocks of an event content array. */
function textOfContent(content) {
	if (!Array.isArray(content)) return "";
	let out = "";
	for (const block of content) {
		const text = asRecord$1(block)?.text;
		if (typeof text === "string") out += text;
	}
	return out;
}
/** Text blocks of one content array, kept separate (a settled notice has four roles). */
function textBlocksOfContent(content) {
	if (!Array.isArray(content)) return [];
	const blocks = [];
	for (const block of content) {
		const text = asRecord$1(block)?.text;
		if (typeof text === "string" && text !== "") blocks.push(text);
	}
	return blocks;
}
/** Run one cold read under a hard wall-clock deadline. */
function withDeadline(run, ms) {
	const controller = new AbortController();
	let timer;
	const timeout = new Promise((_resolve, reject) => {
		timer = setTimeout(() => {
			controller.abort();
			reject(/* @__PURE__ */ new Error(`cold read timed out after ${ms}ms`));
		}, ms);
	});
	const call = Promise.resolve().then(() => run(controller.signal));
	return Promise.race([call, timeout]).finally(() => {
		if (timer !== void 0) clearTimeout(timer);
	});
}
/** Envelope prefix of a relayed agent message. */
const RELAY_PREFIX = /^(?:Agent \S+ sent a message: |Team message from ([^:\n]{1,64}):\s*)/;
/** Envelope prefix of a team mailbox message. */
const MAILBOX_PREFIX = /^Team message \S+ from ([^:]{1,64}):\s*/;
/** Clip with an ellipsis, reporting whether it cut. */
function clip(text, max) {
	return text.length > max ? {
		text: text.slice(0, max) + "…",
		cut: true
	} : {
		text,
		cut: false
	};
}
/**
* Role markers of the runtime-owned `subagent-settled` notice.
*
* `dsh-subagent/src/continuation-messages.ts` writes the summary first, then
* either `Its closing message:` + the child's final text blocks, or one of two
* fixed sentences, then `Structured result: <json>`, then the diagnostic. The
* host used to concatenate them into one string, so the closing text was only
* visible through the 800-char excerpt path — and not at all for a short notice
* (`summary` existed, so the inspector blanked the body).
*/
const SETTLED_CLOSING_MARKER = "Its closing message:";
const SETTLED_NO_CLOSING = "It left no closing message.";
const SETTLED_OMITTED = "It sent you a message just before finishing, so its closing message is omitted.";
const SETTLED_STRUCTURED_PREFIX = "Structured result: ";
/** The two diagnostic tails the runtime appends after a settled child's output. */
function isSettledDiagnostic(text) {
	return text.startsWith("Subagent failure (code:") || text === "The user stopped this subagent.";
}
/**
* Split one settled notice into summary / closing report / structured / diagnostic.
*
* `report` is the closing message (or the runtime's "no closing message" /
* "closing message is omitted" sentence); it is what the inspector renders as
* the body and what the excerpt/full-read path carries. Unrecognised content
* (older hosts, hand-built notices) falls back to every non-summary text block
* so nothing is lost.
*/
function settledFieldsOf(source, content) {
	const summary = typeof source?.summary === "string" ? source.summary.trim() : "";
	const blocks = textBlocksOfContent(content);
	let rest = blocks.slice();
	if (rest.length > 0 && summary !== "") {
		const head = summary.endsWith("…") ? summary.slice(0, -1) : summary;
		const first = rest[0].trim();
		if (first === summary || head !== "" && first.startsWith(head)) rest.shift();
	}
	let structured;
	let diagnostic;
	const structuredAt = rest.findIndex((block) => block.startsWith(SETTLED_STRUCTURED_PREFIX));
	if (structuredAt >= 0) {
		const raw = rest[structuredAt].slice(19).trim();
		if (raw !== "") structured = raw;
		const trailing = rest.slice(structuredAt + 1).join("\n").trim();
		if (trailing !== "") diagnostic = trailing;
		rest = rest.slice(0, structuredAt);
	}
	let report;
	if (rest.length > 0) {
		const first = rest[0].trim();
		if (first === SETTLED_CLOSING_MARKER) {
			let body = rest.slice(1);
			if (structured === void 0 && body.length > 1 && isSettledDiagnostic(body[body.length - 1].trim())) {
				diagnostic = body[body.length - 1].trim();
				body = body.slice(0, -1);
			}
			const joined = body.join("\n").trim();
			if (joined !== "") report = joined;
		} else if (first === SETTLED_NO_CLOSING || first === SETTLED_OMITTED) {
			report = first;
			if (structured === void 0 && rest.length > 1) {
				const trailing = rest.slice(1).join("\n").trim();
				if (trailing !== "") diagnostic = trailing;
			}
		} else {
			const joined = rest.join("\n").trim();
			if (joined !== "") report = joined;
		}
	}
	if (report === void 0) {
		const fallback = blocks.join("\n").trim();
		if (fallback !== "") report = fallback;
	}
	return {
		...summary !== "" ? { summary } : {},
		...report !== void 0 ? { report } : {},
		...structured !== void 0 ? { structured } : {},
		...diagnostic !== void 0 ? { diagnostic } : {},
		text: report ?? summary
	};
}
/**
* Split a row key back into the parts {@link messageOf} composed it from.
*
* The key is `<to>:<seq>:<time>:<kind>`. Session ids carry no colon, and the
* last three segments are fixed-shape numbers plus a kind, so parsing from the
* RIGHT keeps an id with an unexpected separator intact.
*/
function partsOfKey(key) {
	const segments = key.split(":");
	if (segments.length < 4) return void 0;
	const kind = segments[segments.length - 1];
	const time = Number(segments[segments.length - 2]);
	const seq = Number(segments[segments.length - 3]);
	const to = segments.slice(0, segments.length - 3).join(":");
	if (to === "" || !Number.isFinite(seq) || !Number.isFinite(time) || kind === void 0) return void 0;
	return {
		to,
		seq,
		time,
		kind
	};
}
/** Newest-first ordering used by the merged message list. */
function compareMessages(a, b) {
	return b.time - a.time || (a.key < b.key ? -1 : 1);
}
/** One `user/message` event's comms row, when it is cross-agent traffic. */
function messageOf$1(seq, time, data, to) {
	const source = asRecord$1(data.source);
	const kind = source?.kind;
	let row = null;
	if (kind === "agent-message" || kind === "team-message") {
		const raw = textOfContent(data.content);
		const prefix = kind === "team-message" ? MAILBOX_PREFIX : RELAY_PREFIX;
		const framed = prefix.exec(raw);
		const text = raw.replace(prefix, "");
		if (text.trim() === "") return null;
		row = {
			key: `${to}:${seq}:${time}:${kind === "agent-message" ? "relay" : "mailbox"}`,
			to,
			seq,
			time,
			kind: kind === "agent-message" ? "relay" : "mailbox",
			text
		};
		const from = kind === "agent-message" ? source?.senderSessionId : source?.senderId;
		if (typeof from === "string" && from !== "") row.from = from;
		const fromName = typeof source?.senderName === "string" && source.senderName !== "" ? source.senderName : framed?.[1];
		if (fromName !== void 0 && fromName !== "") row.fromName = fromName;
	} else if (kind === "subagent-settled") {
		const fields = settledFieldsOf(source, data.content);
		if (fields.text.trim() === "") return null;
		row = {
			key: `${to}:${seq}:${time}:settled`,
			to,
			seq,
			time,
			kind: "settled",
			text: fields.text,
			...fields.summary !== void 0 ? { summary: fields.summary } : {},
			...fields.report !== void 0 ? { report: fields.report } : {},
			...fields.structured !== void 0 ? { structured: fields.structured } : {},
			...fields.diagnostic !== void 0 ? { diagnostic: fields.diagnostic } : {}
		};
		const from = source?.senderSessionId;
		if (typeof from === "string" && from !== "") row.from = from;
	}
	if (row === null) return null;
	return row;
}
/** One delegation fact from a `subagent/catalog` event. */
function delegationOf(seq, from, data) {
	const childId = asString$1(data.childId);
	const childCreatedAt = asFiniteNumber$1(data.childCreatedAt);
	if (childId === void 0 || childCreatedAt === void 0) return null;
	const mode = data.mode;
	if (mode !== "one-shot" && mode !== "continuable" && mode !== "external" && mode !== "unknown") return null;
	if (mode === "continuable" && asString$1(data.label) === void 0) return null;
	const label = asString$1(data.label);
	return {
		key: `${from}:${seq}:${childId}`,
		from,
		to: childId,
		seq,
		time: childCreatedAt,
		mode,
		...label !== void 0 ? { label } : {}
	};
}
/** An empty fold for one session. */
function emptyFold() {
	return {
		count: 0,
		cursor: -1,
		messages: [],
		droppedMessages: 0,
		delegations: [],
		memberNames: /* @__PURE__ */ new Map(),
		memberDescriptions: /* @__PURE__ */ new Map()
	};
}
/**
* Fold ONE session event into its fold.
*
* Only facts the panels render are extracted: cross-agent messages, delegation
* edges, member names, the newest route, and the first/last event time.
*/
function foldEvent(fold, entry, sessionId) {
	const event = asRecord$1(entry);
	if (event === void 0) return;
	const type = event.type;
	if (typeof type !== "string") return;
	const seq = asFiniteNumber$1(event.seq) ?? 0;
	const time = asFiniteNumber$1(event.time) ?? 0;
	fold.cursor = seq;
	if (time > 0) {
		if (fold.firstTime === void 0 || time < fold.firstTime) fold.firstTime = time;
		if (fold.lastTime === void 0 || time > fold.lastTime) fold.lastTime = time;
	}
	const data = asRecord$1(event.data);
	if (data === void 0) return;
	switch (type) {
		case "user/message": {
			const row = messageOf$1(seq, time, data, sessionId);
			if (row !== null) {
				const cut = clip(row.text, 800);
				row.text = cut.text;
				if (cut.cut) row.clipped = true;
				for (const field of [
					"report",
					"structured",
					"diagnostic"
				]) {
					const value = row[field];
					if (value === void 0) continue;
					const clipped = clip(value, 800);
					row[field] = clipped.text;
					if (clipped.cut) row.clipped = true;
				}
				fold.messages.push(row);
				if (fold.messages.length > MAX_MESSAGES_PER_SESSION) {
					fold.messages.shift();
					fold.droppedMessages += 1;
				}
			}
			return;
		}
		case "subagent/catalog": {
			const row = delegationOf(seq, sessionId, data);
			if (row !== null && !fold.delegations.some((existing) => existing.to === row.to)) fold.delegations.push(row);
			return;
		}
		case "subagent/descriptor":
			fold.descriptorLabel = asString$1(data.label) ?? fold.descriptorLabel;
			fold.descriptorDescription = asString$1(data.description) ?? fold.descriptorDescription;
			fold.descriptorProvider = asString$1(data.agentProvider) ?? asString$1(data.provider) ?? fold.descriptorProvider;
			fold.descriptorModel = asString$1(data.agentModel) ?? fold.descriptorModel;
			fold.descriptorEffort = asString$1(data.agentReasoningEffort) ?? fold.descriptorEffort;
			return;
		case "team/member": {
			const member = asRecord$1(data.member);
			const id = asString$1(member?.id);
			const name = asString$1(member?.name);
			if (id === void 0 || name === void 0) return;
			fold.memberNames.set(id, name);
			const description = asString$1(member?.description);
			if (description !== void 0) fold.memberDescriptions.set(id, description);
			if (member?.phase === "active" && id !== asString$1(data.teamId) && !fold.delegations.some((row) => row.to === id)) fold.delegations.push({
				key: `${sessionId}:${seq}:${id}`,
				from: sessionId,
				to: id,
				seq,
				time,
				mode: "continuable",
				...description !== void 0 ? { label: description } : {}
			});
			return;
		}
		case "request/header": {
			const config = asRecord$1(asRecord$1(data.header)?.config);
			fold.modelProvider = asString$1(config?.provider) ?? fold.modelProvider;
			fold.model = asString$1(config?.model) ?? fold.model;
			fold.effort = asString$1(config?.reasoningEffort) ?? fold.effort;
			return;
		}
		case "model/selection":
			fold.modelProvider = asString$1(data.provider) ?? fold.modelProvider;
			fold.model = asString$1(data.model) ?? fold.model;
			fold.effort = asString$1(data.reasoningEffort) ?? fold.effort;
			return;
		default: return;
	}
}
/** Apply a batch of events to one session's fold. */
function foldEvents(fold, events, sessionId, from = 0) {
	const start = Math.min(Math.max(0, from), events.length);
	for (let index = start; index < events.length; index += 1) foldEvent(fold, events[index], sessionId);
	fold.count = events.length - start;
}
/** Read one projection value out of a snapshot. */
function projectionValue(snapshot, key) {
	return asRecord$1(asRecord$1(snapshot)?.values)?.[key];
}
/** Token usage of one session. */
function usageOf(value) {
	const record = asRecord$1(value);
	const uncached = asFiniteNumber$1(record?.uncachedInputTokens) ?? 0;
	const output = asFiniteNumber$1(record?.outputTokens) ?? 0;
	const cacheRead = asFiniteNumber$1(record?.cacheReadTokens) ?? 0;
	const cacheWrite = asFiniteNumber$1(record?.cacheWriteTokens) ?? 0;
	return {
		uncachedInputTokens: uncached,
		outputTokens: output,
		cacheReadTokens: cacheRead,
		cacheWriteTokens: cacheWrite,
		total: uncached + output + cacheRead + cacheWrite
	};
}
/**
* Context occupancy of one session.
* @param pressureValue - `contextPressure` projection value.
* @param parts - composition buckets, already resolved (reference fold or meter).
* @param windowHint - context window from the reference fold, when it reported one.
*/
function contextOf(pressureValue, parts, windowHint) {
	const pressure = asRecord$1(pressureValue);
	const projected = asFiniteNumber$1(pressure?.projectedTokens);
	const sampled = asFiniteNumber$1(pressure?.pressureTokens);
	const used = projected ?? sampled ?? 0;
	const window = asFiniteNumber$1(pressure?.contextWindow) ?? windowHint;
	const pct = window !== void 0 && window > 0 ? Math.min(100, Math.round(used / window * 1e3) / 10) : null;
	return {
		used,
		...window !== void 0 ? { window } : {},
		pct,
		parts
	};
}
/** `modelSelection` → `{ provider, model, effort }`. */
function selectionOf(value) {
	const record = asRecord$1(value);
	const face = asRecord$1(record?.next) ?? asRecord$1(record?.lastUsed) ?? asRecord$1(record?.pending);
	if (face === void 0) return {};
	return {
		...asString$1(face.provider) !== void 0 ? { provider: asString$1(face.provider) } : {},
		...asString$1(face.model) !== void 0 ? { model: asString$1(face.model) } : {},
		...asString$1(face.reasoningEffort) !== void 0 ? { effort: asString$1(face.reasoningEffort) } : {}
	};
}
/** `sessionStats` → steps/turns/busy time. */
function statsOf(value) {
	const record = asRecord$1(value);
	const steps = asFiniteNumber$1(record?.steps) ?? 0;
	const turns = asFiniteNumber$1(record?.turns) ?? 0;
	const llmMs = asFiniteNumber$1(record?.llmMs) ?? 0;
	const toolMs = asFiniteNumber$1(record?.toolMs) ?? 0;
	return {
		steps,
		turns,
		...llmMs + toolMs > 0 ? { busyMs: llmMs + toolMs } : {}
	};
}
/** `agentTeam` projection → the task board rows. */
function tasksOf(value) {
	const record = asRecord$1(value);
	if (record === void 0) return {
		enabled: false,
		tasks: []
	};
	const enabled = record.enabled !== false;
	const failure = asString$1(record.failure);
	const tasks = [];
	if (Array.isArray(record.tasks)) for (const entry of record.tasks) {
		const task = asRecord$1(entry);
		if (task === void 0) continue;
		const id = asString$1(task.id);
		const subject = asString$1(task.subject);
		const status = task.status;
		if (id === void 0 || subject === void 0) continue;
		if (status !== "pending" && status !== "in_progress" && status !== "completed") continue;
		const strings = (raw) => Array.isArray(raw) ? raw.filter((item) => typeof item === "string" && item !== "") : [];
		tasks.push({
			id,
			revision: asFiniteNumber$1(task.revision) ?? 0,
			subject,
			description: asString$1(task.description) ?? "",
			status,
			...asString$1(task.ownerId) !== void 0 ? { ownerId: asString$1(task.ownerId) } : {},
			...asString$1(task.ownerName) !== void 0 ? { ownerName: asString$1(task.ownerName) } : {},
			blockedBy: strings(task.blockedBy),
			writeScopes: strings(task.writeScopes),
			ready: task.ready === true,
			warnings: strings(task.writeScopeWarnings)
		});
	}
	return {
		enabled,
		tasks,
		...failure !== void 0 ? { failure } : {}
	};
}
/** `contextTimeline` (reference fold) → the head fields this service uses. */
function timelineHeadOf(value) {
	const head = asRecord$1(value);
	if (head === void 0) return null;
	const current = asRecord$1(head.current);
	return {
		...current === void 0 ? {} : { current },
		...asFiniteNumber$1(head.contextWindow) !== void 0 ? { contextWindow: asFiniteNumber$1(head.contextWindow) } : {},
		...asString$1(head.model) !== void 0 ? { model: asString$1(head.model) } : {},
		...asString$1(head.provider) !== void 0 ? { provider: asString$1(head.provider) } : {},
		...asString$1(head.reasoningEffort) !== void 0 ? { reasoningEffort: asString$1(head.reasoningEffort) } : {}
	};
}
/** Composition buckets from the reference fold's `current` record. */
function partsOfHead(head) {
	const current = head?.current;
	if (current === void 0) return null;
	const bucket = (key) => {
		const value = current[key];
		return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
	};
	return {
		system: bucket("system"),
		tools: bucket("tools"),
		user: bucket("user"),
		inject: bucket("inject"),
		skill: bucket("skill"),
		assistant: bucket("assistant"),
		tool: bucket("tool")
	};
}
/** Validated fork-inherited event count of a live session (0 when unknown). */
function inheritedEventCountOf(face) {
	const value = asFiniteNumber$1(face.inheritedEventCount);
	return value !== void 0 && value >= 0 ? Math.floor(value) : 0;
}
/**
* This session's OWN committed events (the fork-inherited prefix removed).
*
* A `subagent_fork` child's log starts with the parent's events (`snapshotEvents()`
* includes them, and `SessionObservation.events` is the whole log too). Folding
* that prefix under the CHILD's id used to duplicate the parent's cross-agent
* messages and catalog events as if the child had sent them. `Session.ownEvents()`
* is the host's cut (it delegates to `snapshotEvents(inheritedEventCount)`); when
* a host/plain fake has no `ownEvents`, slice by `inheritedEventCount` instead.
*/
function eventsOfSession(session) {
	const face = session;
	if (face === null || face === void 0) return void 0;
	try {
		if (typeof face.ownEvents === "function") {
			const own = face.ownEvents();
			if (Array.isArray(own)) return own;
		}
	} catch {}
	const inherited = inheritedEventCountOf(face);
	try {
		if (typeof face.snapshotEvents === "function") {
			const all = face.snapshotEvents();
			return Array.isArray(all) ? all.slice(inherited) : void 0;
		}
	} catch {
		return;
	}
	return Array.isArray(face.events) ? face.events.slice(inherited) : void 0;
}
/**
* The WHOLE committed log of one live session (fork prefix included).
*
* Only context pricing reads this: a fork child's token-meter surface includes
* the inherited events, so their `seq → kind` lookup must see the full log even
* though the comms fold only sees own events.
*/
function fullEventsOfSession(session) {
	const face = session;
	if (face === null || face === void 0) return void 0;
	try {
		if (typeof face.snapshotEvents === "function") {
			const all = face.snapshotEvents();
			if (Array.isArray(all)) return all;
		}
	} catch {
		return;
	}
	return Array.isArray(face.events) ? face.events : void 0;
}
function distillObservation(value) {
	const record = asRecord$1(value);
	if (record === void 0) return null;
	const header = asRecord$1(record.header);
	const events = Array.isArray(record.events) ? record.events : void 0;
	const headerId = asString$1(header?.id);
	if (header === void 0 || headerId === void 0 || events === void 0) return null;
	const inheritedRaw = asFiniteNumber$1(record.inheritedEventCount);
	return {
		header: narrowHeader(header, headerId),
		events,
		inheritedEventCount: inheritedRaw !== void 0 && inheritedRaw >= 0 ? Math.min(Math.floor(inheritedRaw), events.length) : 0,
		snapshot: record.projections
	};
}
/** Narrow one `SessionHeader` to the identity fields this service reads. */
function narrowHeader(header, id) {
	const parentSession = asString$1(header.parentSession);
	const origin = asString$1(header.origin);
	const createdAt = asFiniteNumber$1(header.createdAt);
	const cwd = asString$1(header.cwd);
	return {
		id,
		...parentSession === void 0 ? {} : { parentSession },
		...origin === void 0 ? {} : { origin },
		...createdAt === void 0 ? {} : { createdAt },
		...cwd === void 0 ? {} : { cwd }
	};
}
/**
* Release one observation lease.
*
* `SessionObservation` is disposable through `Symbol.dispose`; a lease is
* otherwise pinned in the query cache for the process life. Releasing must never
* turn a readable snapshot into a failure, so every shape and throw is swallowed.
*/
function releaseObservation(value) {
	if (value === null || value === void 0) return;
	try {
		const release = value[Symbol.dispose];
		if (typeof release === "function") release.call(value);
	} catch {}
}
/**
* Fleet snapshot facade (host singleton, created once per plugin mount).
*
* The service keeps three caches, each bounded:
* - `folds` — one incremental event fold per family session (seeded from the
*   live log once, then grown by `session/event`);
* - `cold` — derived results for sessions that are no longer attached, read
*   once through `sessionQuery.observeSession`;
* - `snapshots` — the assembled answer, served for {@link SNAPSHOT_TTL_MS}.
*/
var FleetService = class {
	ctx;
	folds = /* @__PURE__ */ new Map();
	/** Detached sessions' observed facts, keyed by session id (never by role). */
	coldFacts = /* @__PURE__ */ new Map();
	/** Detached members whose read is in flight (dedupes concurrent polls). */
	coldInflight = /* @__PURE__ */ new Map();
	/** Detached members whose read failed, with the retry backoff window. */
	coldFailures = /* @__PURE__ */ new Map();
	/**
	* Warnings produced by BACKGROUND cold reads, waiting for the next snapshot.
	*
	* A cold read finishes after the request that started it answered, so it
	* cannot report into that request's `warnings` (already serialized). Stashing
	* them here and draining on the next assemble() reports each failure exactly
	* once, in a snapshot a client actually receives.
	*/
	coldWarnings = /* @__PURE__ */ new Map();
	/** Descendant-catalog reads, every root recent enough to matter. */
	catalogCache = /* @__PURE__ */ new Map();
	snapshots = /* @__PURE__ */ new Map();
	inflight = /* @__PURE__ */ new Map();
	/**
	* Per-session seq → event KIND table, for pricing the context-composition bar.
	*
	* Cached separately from {@link folds} because it answers a different question
	* (which event owns a surface node's seq) and is keyed by the log length, so it
	* can never serve a stale table: a grown log rebuilds it.
	*/
	seqKinds = /* @__PURE__ */ new Map();
	disposers = [];
	disposed = false;
	/**
	* @param ctx - host plugin context.
	*/
	constructor(ctx) {
		this.ctx = ctx;
		const on = this.ctx.on;
		if (typeof on === "function") try {
			const disposer = on.call(this.ctx, "session/event", (session, event) => {
				this.rememberEvent(session, event);
			});
			if (typeof disposer === "function") this.disposers.push(disposer);
		} catch {}
	}
	/** Drop every cache/subscription on plugin unload. */
	dispose() {
		this.disposed = true;
		for (const dispose of this.disposers.splice(0)) try {
			dispose();
		} catch {}
		this.folds.clear();
		this.coldFacts.clear();
		this.coldInflight.clear();
		this.coldFailures.clear();
		this.coldWarnings.clear();
		this.catalogCache.clear();
		this.snapshots.clear();
		this.inflight.clear();
		this.seqKinds.clear();
	}
	/** The whole family of one session, ready for the formation view. */
	async fleet(sessionId) {
		const started = Date.now();
		const empty = {
			rootId: sessionId ?? "",
			generatedAt: started,
			agents: [],
			messages: [],
			delegations: [],
			tasks: [],
			teamEnabled: false,
			truncated: false,
			warnings: [],
			readMs: 0
		};
		if (this.disposed || sessionId === void 0 || sessionId === "") return empty;
		const cached = this.snapshots.get(sessionId);
		if (cached !== void 0 && started - cached.at < SNAPSHOT_TTL_MS) return cached.value;
		const running = this.inflight.get(sessionId);
		if (running !== void 0) return running;
		const pending = this.assemble(sessionId, started).finally(() => {
			if (this.inflight.get(sessionId) === pending) this.inflight.delete(sessionId);
		});
		this.inflight.set(sessionId, pending);
		return pending;
	}
	/**
	* The FULL text of one cross-agent message the family snapshot excerpted.
	*
	* The snapshot ships {@link FLEET_MESSAGE_TEXT_MAX} chars per row (a family's
	* whole traffic is ~215 KB in the worst measured case, which must not ride
	* along with a 3 s poll), so the event inspector asks for the one body the
	* user opened. The row key names the RECEIVING session, so the log that holds
	* the message is known without searching the family.
	*
	* @param sessionId - the viewed (lead) session; the family scope.
	* @param key - the `FleetMessageRow.key` to expand.
	* @returns the full body, or undefined when the row cannot be re-read.
	*/
	async message(sessionId, key) {
		if (this.disposed) return void 0;
		const parts = partsOfKey(key);
		if (parts === void 0) return void 0;
		if (!(await this.familyOf(sessionId ?? "", [])).some((member) => member.id === parts.to)) return void 0;
		const events = await this.eventsOf(parts.to);
		if (events === void 0) return void 0;
		for (const entry of events) {
			const event = asRecord$1(entry);
			if (event === void 0 || event.type !== "user/message") continue;
			if (asFiniteNumber$1(event.seq) !== parts.seq) continue;
			const data = asRecord$1(event.data);
			if (data === void 0) continue;
			const row = messageOf$1(parts.seq, asFiniteNumber$1(event.time) ?? parts.time, data, parts.to);
			if (row === null || row.key !== key) continue;
			const cut = clip(row.text, MESSAGE_FULL_TEXT_MAX);
			return {
				key,
				text: cut.text,
				truncated: cut.cut
			};
		}
	}
	/**
	* Every committed event OWNED by one family member, live or cold.
	*
	* A live session answers from its in-memory log. A detached one is observed
	* afresh (`projectionMode: 'none'`: the snapshot already carries projections,
	* this read only needs the log) — the cached {@link ColdFacts} keeps the
	* FOLDED result, not the raw events, so it cannot answer this question.
	* A fork child's inherited prefix is excluded on both paths (it belongs to
	* the parent): `message()` must only resolve rows of the child's own fold.
	*/
	async eventsOf(sessionId) {
		const live = this.liveSession(sessionId);
		if (live !== null) {
			const events = eventsOfSession(live);
			if (events !== void 0) return events;
		}
		const query = readService$1(this.ctx, "sessionQuery");
		const observe = query?.observeSession;
		if (typeof observe !== "function") return void 0;
		let observation;
		try {
			observation = await withDeadline((signal) => observe.call(query, sessionId, {
				signal,
				projectionMode: "none"
			}), COLD_READ_TIMEOUT_MS);
			const read = distillObservation(observation);
			return read === null ? void 0 : read.events.slice(read.inheritedEventCount);
		} catch {
			return;
		} finally {
			releaseObservation(observation);
		}
	}
	/** Assemble one snapshot (no cache reads; the caller owns them). */
	async assemble(sessionId, started) {
		const warnings = [];
		const members = await this.familyOf(sessionId, warnings);
		const agents = [];
		const messages = [];
		let droppedMessages = 0;
		const delegations = [];
		/** Session id → display name proven by team members or catalog. */
		const names = /* @__PURE__ */ new Map();
		const descriptions = /* @__PURE__ */ new Map();
		let teamEnabled = false;
		let tasks = [];
		let teamFailure;
		for (const member of members.slice(0, MAX_AGENTS)) {
			if (this.disposed) break;
			const read = await this.readMember(member);
			if (read === null) continue;
			agents.push(read.agent);
			for (const message of read.messages) messages.push(message);
			droppedMessages += read.droppedMessages;
			for (const delegation of read.delegations) if (!delegations.some((existing) => existing.key === delegation.key)) delegations.push(delegation);
			for (const [id, name] of read.memberNames) names.set(id, name);
			for (const [id, description] of read.memberDescriptions) descriptions.set(id, description);
			if (member.isRoot) {
				teamEnabled = read.teamEnabled;
				tasks = read.tasks;
				teamFailure = read.teamFailure;
			}
			if (member.name !== void 0 && !names.has(member.id)) names.set(member.id, member.name);
			if (member.label !== void 0 && !descriptions.has(member.id)) descriptions.set(member.id, member.label);
		}
		const loadedMessages = messages.length;
		const messageTotal = loadedMessages + droppedMessages;
		const taskTotal = tasks.length;
		const truncatedGlobalMessages = loadedMessages > MAX_MESSAGES;
		const truncatedMessages = truncatedGlobalMessages || droppedMessages > 0;
		const truncatedTasks = taskTotal > MAX_TASKS;
		const truncatedAgents = members.length > MAX_AGENTS;
		if (truncatedAgents) warnings.push(`family truncated to ${MAX_AGENTS} agents`);
		if (droppedMessages > 0) warnings.push(`messages truncated by per-session cap: ${droppedMessages} dropped (${loadedMessages} loaded of ${messageTotal})`);
		if (truncatedGlobalMessages) warnings.push(`messages truncated to ${MAX_MESSAGES} of ${messageTotal}`);
		if (truncatedTasks) warnings.push(`tasks truncated to ${MAX_TASKS} of ${taskTotal}`);
		if (teamFailure !== void 0) warnings.push(`team board: ${teamFailure}`);
		this.drainColdWarnings(warnings);
		for (const agent of agents) {
			const name = names.get(agent.id);
			if (name !== void 0) {
				agent.label = name;
				agent.labelSource = "name";
			}
			const description = descriptions.get(agent.id);
			if (description !== void 0 && description !== name) agent.description = description;
		}
		messages.sort(compareMessages);
		delegations.sort((a, b) => a.time - b.time);
		for (const agent of agents) {
			let messageCount = 0;
			for (const row of messages) if (row.from === agent.id || row.to === agent.id) messageCount += 1;
			let delegationCount = 0;
			for (const row of delegations) if (row.from === agent.id || row.to === agent.id) delegationCount += 1;
			let taskCount = 0;
			for (const task of tasks) if (task.ownerId === agent.id) taskCount += 1;
			agent.counts = {
				messages: messageCount,
				delegations: delegationCount,
				tasks: taskCount
			};
		}
		const snapshot = {
			rootId: sessionId,
			generatedAt: Date.now(),
			agents,
			messages: truncatedMessages ? messages.slice(0, MAX_MESSAGES) : messages,
			delegations,
			tasks: truncatedTasks ? tasks.slice(0, MAX_TASKS) : tasks,
			teamEnabled,
			truncated: truncatedMessages || truncatedTasks || truncatedAgents,
			warnings,
			messageTotal,
			taskTotal,
			readMs: Date.now() - started
		};
		this.snapshots.set(sessionId, {
			at: Date.now(),
			value: snapshot
		});
		this.boundSnapshots();
		return snapshot;
	}
	/** Keep the snapshot cache bounded (one entry per recently viewed session). */
	boundSnapshots() {
		while (this.snapshots.size > 8) {
			const oldest = this.snapshots.keys().next();
			if (oldest.done === true) return;
			this.snapshots.delete(oldest.value);
		}
	}
	/** Discover the session family: the root plus its whole subagent catalog. */
	async familyOf(rootId, warnings) {
		const members = /* @__PURE__ */ new Map();
		const root = this.liveSession(rootId);
		members.set(rootId, {
			id: rootId,
			depth: 0,
			isRoot: true,
			...root?.header.createdAt !== void 0 ? { createdAt: root.header.createdAt } : {}
		});
		for (const entry of await this.catalogDescendants(rootId, warnings)) {
			if (members.get(entry.id) !== void 0) continue;
			members.set(entry.id, {
				id: entry.id,
				parentId: entry.parentId,
				depth: entry.depth,
				isRoot: false,
				...entry.mode !== void 0 ? { mode: entry.mode } : {},
				...entry.label !== void 0 ? { label: entry.label } : {},
				...entry.name !== void 0 ? { name: entry.name } : {}
			});
		}
		return [...members.values()].sort((a, b) => a.depth - b.depth || a.id.localeCompare(b.id));
	}
	/**
	* Read one family member.
	*
	* A live session is read from the projection snapshot (cheap, incremental)
	* plus its retained event fold; a detached one is read once through the cold
	* session query and cached for the process life.
	*
	* A detached member whose read has not finished yet is SKIPPED for this
	* snapshot and filled in by a later poll: preparing a cold session is the
	* expensive part (log read + replay, ~1 s each), and blocking the first paint
	* on a six-child family measured 6 s (2026-11-20). The read starts in the
	* background here, so the next 3 s poll already carries the row.
	*/
	async readMember(member) {
		const live = this.liveSession(member.id);
		if (live !== null) {
			this.coldFacts.delete(member.id);
			return this.readLive(member, live);
		}
		const facts = this.coldFacts.get(member.id);
		if (facts !== void 0) return {
			...this.coldRead(member, facts),
			teamEnabled: false,
			tasks: []
		};
		this.startColdRead(member);
		return null;
	}
	/** Kick one detached member's read (deduplicated) and cache its result. */
	startColdRead(member) {
		if (this.coldInflight.has(member.id)) return;
		const failedAt = this.coldFailures.get(member.id);
		if (failedAt !== void 0) {
			if (Date.now() - failedAt < COLD_FAILURE_BACKOFF_MS) return;
			this.coldFailures.delete(member.id);
		}
		const collected = [];
		const pending = this.readCold(member, collected).then((facts) => {
			if (facts === null) {
				this.coldFailures.set(member.id, Date.now());
				this.stashColdWarnings(member.id, collected);
				return;
			}
			this.coldFacts.set(member.id, facts);
			this.coldFailures.delete(member.id);
			while (this.coldFacts.size > 64) {
				const oldest = this.coldFacts.keys().next();
				if (oldest.done === true) break;
				this.coldFacts.delete(oldest.value);
			}
		}).catch(() => {
			this.coldFailures.set(member.id, Date.now());
			this.stashColdWarnings(member.id, collected);
		}).finally(() => {
			this.coldInflight.delete(member.id);
		});
		this.coldInflight.set(member.id, pending);
	}
	/** Hold one background read's warnings until a snapshot can report them. */
	stashColdWarnings(memberId, warnings) {
		if (warnings.length === 0) return;
		const known = this.coldWarnings.get(memberId) ?? [];
		this.coldWarnings.set(memberId, [...known, ...warnings]);
		while (this.coldWarnings.size > 64) {
			const oldest = this.coldWarnings.keys().next();
			if (oldest.done === true) break;
			this.coldWarnings.delete(oldest.value);
		}
	}
	/**
	* Move every stashed background warning into this snapshot's list.
	*
	* Draining (not reading) is what makes it appear exactly once: a background
	* read reports one failure, and repeating it on every 3 s poll would turn one
	* unreadable child into permanent noise.
	*/
	drainColdWarnings(warnings) {
		if (this.coldWarnings.size === 0) return;
		for (const [memberId, rows] of this.coldWarnings) for (const row of rows) warnings.push(`${shortId(memberId)}: ${row}`);
		this.coldWarnings.clear();
	}
	/** Read a live family member. */
	readLive(member, session) {
		const projections = readService$1(this.ctx, "sessionProjections");
		const snapshot = projections?.getProjections?.(session, PROJECTION_KEYS) ?? projections?.snapshot?.(session, PROJECTION_KEYS);
		const usage = usageOf(projectionValue(snapshot, "tokenUsage"));
		const stats = statsOf(projectionValue(snapshot, "sessionStats"));
		const selection = selectionOf(projectionValue(snapshot, "modelSelection"));
		const title = asString$1(projectionValue(snapshot, "title"));
		const head = timelineHeadOf(projectionValue(snapshot, "contextTimeline"));
		const fold = this.foldFor(member.id, session);
		const parts = partsOfHead(head) ?? this.partsOf(member.id, session, projectionValue(snapshot, "contextBreakdown"));
		const context = contextOf(projectionValue(snapshot, "contextPressure"), parts, head?.contextWindow);
		const provider = selection.provider ?? head?.provider ?? fold.modelProvider;
		const model = selection.model ?? head?.model ?? fold.model;
		const effort = selection.effort ?? head?.reasoningEffort ?? fold.effort;
		const team = member.isRoot ? tasksOf(projectionValue(snapshot, "agentTeam")) : {
			enabled: false,
			tasks: []
		};
		const running = this.agentRunning(member.id);
		const created = session.header.createdAt ?? member.createdAt;
		const updatedAt = fold.lastTime ?? created ?? Date.now();
		const label = member.name ?? member.label ?? title ?? shortId(member.id);
		const labelSource = member.name !== void 0 ? "name" : member.label !== void 0 ? "label" : title !== void 0 ? "title" : "id";
		return {
			agent: {
				id: member.id,
				...member.parentId !== void 0 ? { parentId: member.parentId } : {},
				depth: member.depth,
				label,
				labelSource,
				role: member.isRoot ? "lead" : "teammate",
				isSelf: member.isRoot,
				subagent: !member.isRoot,
				running,
				completed: !running && !member.isRoot,
				...member.mode !== void 0 ? { mode: member.mode } : {},
				...provider !== void 0 ? {
					provider,
					modelProvider: provider
				} : {},
				...model !== void 0 ? { model } : {},
				...effort !== void 0 ? { reasoningEffort: effort } : {},
				...created !== void 0 ? { createdAt: created } : {},
				updatedAt,
				usage,
				steps: stats.steps,
				turns: stats.turns,
				...stats.busyMs !== void 0 ? { busyMs: stats.busyMs } : {},
				...fold.firstTime !== void 0 && fold.lastTime !== void 0 ? { durationMs: Math.max(0, fold.lastTime - fold.firstTime) } : {},
				context,
				counts: {
					messages: 0,
					delegations: 0,
					tasks: 0
				}
			},
			messages: fold.messages.slice(),
			droppedMessages: fold.droppedMessages,
			delegations: fold.delegations.slice(),
			memberNames: fold.memberNames,
			memberDescriptions: fold.memberDescriptions,
			teamEnabled: team.enabled,
			tasks: team.tasks,
			...team.failure !== void 0 ? { teamFailure: team.failure } : {}
		};
	}
	/**
	* Observe a detached session once and cache what is role-independent about it.
	*
	* Uses `sessionQuery.observeSession(id, {projectionMode:'all'})`: the ONE cold
	* read DSH still offers (the narrower `inspectSession` that computed only the
	* projections this service reads was removed in dsh 0.2.3-alpha.1). `'all'`
	* folds every registered client-visible unit, so this read is the expensive
	* part of a family snapshot — the caller starts it in the background and only
	* a later poll carries the row. The log is folded here as well, so neither the
	* events nor the expensive projections are read again; only {@link coldRead}
	* turns the facts into a row. A failure is retried after
	* {@link COLD_FAILURE_BACKOFF_MS}, and the observation lease is always
	* released, even when narrowing it fails.
	*/
	async readCold(member, warnings) {
		const query = readService$1(this.ctx, "sessionQuery");
		const observe = query?.observeSession;
		if (typeof observe !== "function") {
			warnings.push(`no session query: ${shortId(member.id)} unreadable`);
			return null;
		}
		let read = null;
		let observation;
		try {
			observation = await withDeadline((signal) => observe.call(query, member.id, {
				signal,
				projectionMode: "all"
			}), COLD_READ_TIMEOUT_MS);
			read = distillObservation(observation);
		} catch (error) {
			warnings.push(`cold read failed for ${shortId(member.id)}: ${error instanceof Error ? error.message : String(error)}`);
			return null;
		} finally {
			releaseObservation(observation);
		}
		if (read === null) return null;
		const fold = emptyFold();
		foldEvents(fold, read.events, member.id, read.inheritedEventCount);
		return {
			...read.header === void 0 ? {} : { header: read.header },
			snapshot: read.snapshot,
			fold
		};
	}
	/**
	* Turn one detached member's cached facts into its row.
	*
	* The identity fields (`depth`, `parentId`, `isRoot`, `role`, `completed`) come
	* from the member — never from the cached facts — so the same session can be
	* the fleet root on its own conversation and a child member of the lead's.
	*/
	coldRead(member, facts) {
		const { snapshot, fold } = facts;
		const usage = usageOf(projectionValue(snapshot, "tokenUsage"));
		const stats = statsOf(projectionValue(snapshot, "sessionStats"));
		const selection = selectionOf(projectionValue(snapshot, "modelSelection"));
		const title = asString$1(projectionValue(snapshot, "title"));
		const breakdown = projectionValue(snapshot, "contextBreakdown");
		const head = timelineHeadOf(projectionValue(snapshot, "contextTimeline"));
		const parts = partsOfHead(head) ?? this.partsOfFromBreakdown(breakdown);
		const context = contextOf(projectionValue(snapshot, "contextPressure"), parts, head?.contextWindow);
		const provider = selection.provider ?? head?.provider ?? fold.descriptorProvider ?? fold.modelProvider;
		const model = selection.model ?? head?.model ?? fold.descriptorModel ?? fold.model;
		const effort = selection.effort ?? head?.reasoningEffort ?? fold.descriptorEffort ?? fold.effort;
		const created = facts.header?.createdAt ?? member.createdAt;
		const label = member.name ?? fold.descriptorLabel ?? member.label ?? title ?? shortId(member.id);
		const labelSource = member.name !== void 0 ? "name" : fold.descriptorLabel !== void 0 ? "label" : member.label !== void 0 ? "label" : title !== void 0 ? "title" : "id";
		return {
			agent: {
				id: member.id,
				...member.parentId !== void 0 ? { parentId: member.parentId } : {},
				depth: member.depth,
				label,
				labelSource,
				role: member.isRoot ? "lead" : "teammate",
				isSelf: member.isRoot,
				subagent: !member.isRoot,
				running: false,
				completed: !member.isRoot,
				...member.mode !== void 0 ? { mode: member.mode } : {},
				...provider !== void 0 ? {
					provider,
					modelProvider: provider
				} : {},
				...model !== void 0 ? { model } : {},
				...effort !== void 0 ? { reasoningEffort: effort } : {},
				...created !== void 0 ? { createdAt: created } : {},
				updatedAt: fold.lastTime ?? created ?? 0,
				usage,
				steps: stats.steps,
				turns: stats.turns,
				...stats.busyMs !== void 0 ? { busyMs: stats.busyMs } : {},
				...fold.firstTime !== void 0 && fold.lastTime !== void 0 ? { durationMs: Math.max(0, fold.lastTime - fold.firstTime) } : {},
				context,
				counts: {
					messages: 0,
					delegations: 0,
					tasks: 0
				}
			},
			messages: fold.messages.slice(),
			droppedMessages: fold.droppedMessages,
			delegations: fold.delegations.slice(),
			memberNames: fold.memberNames,
			memberDescriptions: fold.memberDescriptions
		};
	}
	/**
	* The retained fold of one live session, re-seeded from its log when stale.
	*
	* A fold is seeded once and then grown by `session/event`, which is what keeps
	* a 3 s poll from re-reading a whole log every tick. That optimisation has two
	* ways to go wrong, and this method answers both:
	*
	* 1. **The feed can drop an event.** `session/event` dispatch has per-listener
	*    containment: one throwing handler silently loses that event for this
	*    listener, and a fold that never re-reads would then be short forever. So
	*    the retained fold is CHECKED against the live log (length + last seq) and
	*    re-seeded when they disagree — which is what `count`/`cursor` are for.
	* 2. **The map can grow without bound.** A long-lived host sees one session per
	*    conversation, and each fold holds up to 60 excerpts. The cap matches the
	*    cold-facts cache; the oldest fold simply gets re-seeded on its next use.
	*/
	foldFor(sessionId, session) {
		const events = eventsOfSession(session);
		const known = this.folds.get(sessionId);
		if (known !== void 0 && events !== void 0) {
			const cursor = asFiniteNumber$1(asRecord$1(events[events.length - 1])?.seq) ?? -1;
			if (known.count === events.length && known.cursor === cursor) return known;
		}
		const fold = emptyFold();
		if (Array.isArray(events)) foldEvents(fold, events, sessionId);
		this.folds.delete(sessionId);
		this.folds.set(sessionId, fold);
		while (this.folds.size > MAX_FOLDS) {
			const oldest = this.folds.keys().next();
			if (oldest.done === true) break;
			this.folds.delete(oldest.value);
		}
		return fold;
	}
	/** Extend a cached fold with one committed event (`session/event`). */
	rememberEvent(session, event) {
		if (this.disposed) return;
		const sessionId = asString$1(asRecord$1(session)?.header === void 0 ? asRecord$1(session)?.id : asRecord$1(asRecord$1(session)?.header)?.id) ?? asString$1(asRecord$1(event)?.sessionId);
		if (sessionId === void 0) return;
		if (asString$1(asRecord$1(event)?.type) === "subagent/catalog") this.catalogCache.clear();
		const fold = this.folds.get(sessionId);
		if (fold === void 0) return;
		foldEvent(fold, event, sessionId);
		fold.count += 1;
	}
	/**
	* Price one live session's surface into the seven composition buckets.
	*
	* `contextBreakdown` owns the system/tools figures; the five message buckets
	* come from the token-meter surface, classified by the event each surface node
	* refers to. When the meter is unavailable the message total falls back to the
	* breakdown projection unchanged.
	*/
	partsOf(sessionId, session, breakdownValue) {
		const empty = emptyParts();
		const breakdown = asRecord$1(breakdownValue);
		if (breakdown !== void 0) {
			empty.system = asFiniteNumber$1(breakdown.systemTokens) ?? 0;
			empty.tools = asFiniteNumber$1(breakdown.toolsTokens) ?? 0;
		}
		const meter = readService$1(this.ctx, "tokenMeter");
		const measure = meter?.measure;
		if (typeof measure !== "function") return empty;
		let measured;
		try {
			measured = measure.call(meter, session);
		} catch {
			return empty;
		}
		const nodes = asRecord$1(measured)?.nodes;
		if (!Array.isArray(nodes)) return empty;
		const buckets = emptyParts();
		buckets.system = empty.system;
		buckets.tools = empty.tools;
		let messageTotal = 0;
		const messageBuckets = {
			user: 0,
			inject: 0,
			skill: 0,
			assistant: 0,
			tool: 0
		};
		for (const node of nodes) {
			const record = asRecord$1(node);
			const tokens = asFiniteNumber$1(record?.tokens) ?? 0;
			if (tokens <= 0) continue;
			const seq = asFiniteNumber$1(record?.seq);
			const category = categoryOf(seq === void 0 ? void 0 : this.eventAt(session, sessionId, seq));
			if (category === "system" || category === "tools") continue;
			messageBuckets[category] += tokens;
			messageTotal += tokens;
		}
		const breakdownMessage = asFiniteNumber$1(breakdown?.messageTokens);
		if (breakdownMessage !== void 0 && messageTotal > 0) {
			const scale = breakdownMessage / messageTotal;
			for (const key of Object.keys(messageBuckets)) buckets[key] = Math.round(messageBuckets[key] * scale);
		} else for (const key of Object.keys(messageBuckets)) buckets[key] = messageBuckets[key];
		return buckets;
	}
	/**
	* The event behind one durable seq, for pricing its surface node.
	*
	* The seq → kind table is cached per session (keyed by the log LENGTH, so a
	* grown log rebuilds it and an unchanged one is free). Without the cache this
	* walked the whole log once per agent per snapshot, which on a 40-agent family
	* is tens of thousands of map writes every tick — and the 1.5 s snapshot TTL
	* guarantees the client's 3 s poll always recomputes.
	*
	* Only the KIND is retained, not the event: that is all `categoryOf` reads, and
	* keeping the events themselves would defeat the point of the cache.
	*/
	eventAt(session, sessionId, seq) {
		const events = fullEventsOfSession(session);
		if (!Array.isArray(events)) return void 0;
		const cached = this.seqKinds.get(sessionId);
		let kinds;
		if (cached !== void 0 && cached.length === events.length) kinds = cached.kinds;
		else {
			kinds = /* @__PURE__ */ new Map();
			for (const event of events) {
				const record = asRecord$1(event);
				const eventSeq = asFiniteNumber$1(record?.seq);
				const type = asString$1(record?.type);
				if (eventSeq === void 0 || type === void 0) continue;
				kinds.set(eventSeq, {
					type,
					data: record?.data
				});
			}
			this.seqKinds.delete(sessionId);
			this.seqKinds.set(sessionId, {
				length: events.length,
				kinds
			});
			while (this.seqKinds.size > MAX_FOLDS) {
				const oldest = this.seqKinds.keys().next();
				if (oldest.done === true) break;
				this.seqKinds.delete(oldest.value);
			}
		}
		return kinds.get(seq);
	}
	/**
	* Composition of a detached session when the reference fold is unavailable.
	*
	* Without `contextTimeline` a prepared session can still report DSH's own
	* `contextBreakdown`, which covers system and tool-definition tokens; the
	* message buckets cannot be priced without the surface, so they stay empty and
	* the bar shows the two prompt-side segments only.
	*/
	partsOfFromBreakdown(breakdownValue) {
		const buckets = emptyParts();
		const breakdown = asRecord$1(breakdownValue);
		if (breakdown === void 0) return buckets;
		buckets.system = asFiniteNumber$1(breakdown.systemTokens) ?? 0;
		buckets.tools = asFiniteNumber$1(breakdown.toolsTokens) ?? 0;
		return buckets;
	}
	/** Narrowed live `Session` face for one id. */
	liveSession(id) {
		const sessions = readService$1(this.ctx, "sessions");
		const get = sessions?.get;
		if (typeof get !== "function") return null;
		try {
			const value = get.call(sessions, id);
			const record = asRecord$1(value);
			if (record === void 0) return null;
			if (asString$1(asRecord$1(record.header)?.id) === void 0) return null;
			return value;
		} catch {
			return null;
		}
	}
	/** True when DSH reports a live turn for this session. */
	agentRunning(id) {
		const agents = readService$1(this.ctx, "agents");
		const get = agents?.get;
		if (typeof get !== "function") return false;
		try {
			const face = asRecord$1(get.call(agents, id));
			if (face === void 0) return false;
			if (asString$1(face.status) === "running") return true;
			const session = asRecord$1(face.session);
			const runtime = asRecord$1(face.runtime);
			return asString$1(session?.status) === "running" || asString$1(runtime?.status) === "running";
		} catch {
			return false;
		}
	}
	/** Durable catalog of one session's whole subagent family. */
	async catalogDescendants(rootId, warnings) {
		const cached = this.catalogCache.get(rootId);
		if (cached !== void 0 && Date.now() - cached.at < CATALOG_CACHE_MS) {
			if (cached.failure !== void 0) warnings.push(cached.failure);
			return cached.rows;
		}
		const service = readService$1(this.ctx, "subagents");
		const list = service?.listDescendants;
		if (service === void 0 || typeof list !== "function") return [];
		try {
			const value = await withDeadline((signal) => list.call(service, rootId, signal), CATALOG_TIMEOUT_MS);
			if (!Array.isArray(value)) return [];
			const rows = [];
			for (const entry of value) {
				const record = asRecord$1(entry);
				if (record === void 0) continue;
				if (record.kind !== "child") {
					const reason = asString$1(record.reason) ?? asString$1(record.message) ?? asString$1(record.kind);
					if (reason !== void 0) warnings.push(`subagent catalog: ${reason}`);
					continue;
				}
				const id = asString$1(record.id);
				const parentId = asString$1(record.parentId);
				if (id === void 0 || parentId === void 0) continue;
				const mode = record.mode;
				rows.push({
					id,
					parentId,
					depth: asFiniteNumber$1(record.depth) ?? 1,
					...mode === "one-shot" || mode === "continuable" || mode === "external" || mode === "unknown" ? { mode } : {},
					...asString$1(record.label) !== void 0 ? { label: asString$1(record.label) } : {},
					...asString$1(record.name) !== void 0 ? { name: asString$1(record.name) } : {},
					running: asString$1(record.activity) === "running"
				});
			}
			this.rememberCatalog(rootId, {
				at: Date.now(),
				rows
			});
			return rows;
		} catch (error) {
			const failure = `subagent catalog unavailable: ${error instanceof Error ? error.message : String(error)}`;
			warnings.push(failure);
			this.rememberCatalog(rootId, {
				at: Date.now(),
				rows: [],
				failure
			});
			return [];
		}
	}
	/**
	* Store one catalog answer (rows or a cached failure), keeping the map bounded.
	*
	* Delete-then-set so re-reading a family moves it to the end: the cache is a
	* plain FIFO, and without the delete a re-read root stays in its original slot
	* and gets evicted while stale entries survive.
	*/
	rememberCatalog(rootId, value) {
		this.catalogCache.delete(rootId);
		this.catalogCache.set(rootId, value);
		while (this.catalogCache.size > 8) {
			const oldest = this.catalogCache.keys().next();
			if (oldest.done === true) break;
			this.catalogCache.delete(oldest.value);
		}
	}
};
/** An empty composition record. */
function emptyParts() {
	return {
		system: 0,
		tools: 0,
		user: 0,
		inject: 0,
		skill: 0,
		assistant: 0,
		tool: 0
	};
}
/** Classify one surface event into the composition buckets. */
function categoryOf(event) {
	const record = asRecord$1(event);
	const type = asString$1(record?.type);
	if (type === "system/message") return "system";
	if (type === "assistant/message" || type === "assistant/attempt") return "assistant";
	if (type === "tool/result" || type === "tool/call") return "tool";
	if (type === "developer/message") return "inject";
	if (type === "user/message") {
		const kind = asString$1(asRecord$1(asRecord$1(record?.data)?.source)?.kind);
		if (kind === "skill-invocation" || kind === "skill-catalog") return "skill";
		if (kind === "user" || kind === "retry") return "user";
		return "inject";
	}
	if (type === "request/header") return "tools";
	return "inject";
}
/** Short session id for a label fallback. */
function shortId(id) {
	return id.length > 12 ? id.slice(0, 8) + "…" : id;
}
//#endregion
//#region src/workbench/tasks.ts
/** Characters of a job's output returned by `tasks.output`. */
const OUTPUT_MAX_CHARS = 64 * 1024;
/** Worst-case UTF-8 bytes per character, used to over-read before trimming. */
const BYTES_PER_CHAR = 4;
/** Row cap: the sidebar renders a bounded list, not an unbounded dump. */
const MAX_JOB_ROWS = 200;
/** Narrow one object-shaped value. */
function asRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? value : void 0;
}
/** Narrow one non-empty string. */
function asString(value) {
	return typeof value === "string" && value !== "" ? value : void 0;
}
/** Narrow one finite number. */
function asFiniteNumber(value) {
	return typeof value === "number" && Number.isFinite(value) ? value : void 0;
}
/** Soft-read one host service: missing, throwing, or absent service -> undefined. */
function readService(ctx, name) {
	try {
		const value = ctx.get(name);
		return value === void 0 || value === null ? void 0 : value;
	} catch {
		return;
	}
}
/** Keep the tail of `text` at most `max` characters long. */
function tailChars(text, max) {
	return text.length <= max ? text : text.slice(text.length - max);
}
/** Concatenate the text of a `JobOutputRead` / `JobRead` chunk list. */
function chunksText(value) {
	const chunks = asRecord(value)?.chunks;
	if (!Array.isArray(chunks)) return "";
	const parts = [];
	for (const chunk of chunks) {
		const text = asRecord(chunk)?.text;
		if (typeof text === "string" && text !== "") parts.push(text);
	}
	return parts.join("");
}
/** True when a raw output read reported lossy retention. */
function isLossyRead(value) {
	return asRecord(value)?.lossy === true;
}
/** Narrow `JobRegistry.list()` into projections, dropping junk rows. */
function jobViewsOf(value) {
	if (!Array.isArray(value)) {
		const single = asRecord(value);
		if (single === void 0) return [];
		const view = jobViewOf(single);
		return view === void 0 ? [] : [view];
	}
	const views = [];
	for (const item of value) {
		const record = asRecord(item);
		if (record === void 0) continue;
		const view = jobViewOf(record);
		if (view !== void 0) views.push(view);
	}
	return views;
}
/** Narrow one raw job projection. */
function jobViewOf(record) {
	const id = asString(record.id);
	if (id === void 0) return void 0;
	return {
		id,
		kind: asString(record.kind) ?? "",
		label: asString(record.label) ?? "",
		status: asString(record.status) ?? "",
		detail: asString(record.detail),
		owner: asString(record.owner),
		startedAt: asFiniteNumber(record.startedAt),
		finishedAt: asFiniteNumber(record.finishedAt),
		exitCode: asFiniteNumber(record.exitCode),
		outputTotal: asFiniteNumber(asRecord(record.output)?.total) ?? 0
	};
}
/** Map DSH's five-value job lifecycle onto the sidebar's four. */
function jobStatusOf(status) {
	if (status === "running" || status === "stopping") return "running";
	if (status === "completed") return "done";
	if (status === "killed") return "killed";
	if (status === "failed") return "failed";
	return "unknown";
}
/**
* Exit code of one job: the STRUCTURED field first, the rendered detail second.
*
* `JobView.exitCode` is the authoritative number. The old form only scraped
* `detail`, which is documented as a status line rendered for humans
* (`exit code: 3`, but also `max-tokens`) — so a producer that words it
* differently silently reported "no exit code". The scrape stays as a fallback
* for a host generation that predates the structured field.
*/
function exitCodeOf(record, detail) {
	const structured = asFiniteNumber(record.exitCode);
	if (structured !== void 0) return structured;
	if (detail === void 0) return null;
	const match = /exit code:\s*(-?\d+)/i.exec(detail);
	if (match === null) return null;
	const code = Number(match[1]);
	return Number.isFinite(code) ? code : null;
}
/**
* Classify a failure that happened AFTER a job was successfully resolved.
*
* The job registry resolves a job and then acts on it in two steps, so a job can
* settle and leave the registry in between. That is an ordinary ending, not a
* caller mistake and not a broken host: it answers 404 `not-found` so the panel
* keeps what it already shows. Anything with a recognisable "not found" shape
* maps there; the rest is re-thrown for the route to report as 502.
*/
function jobRacedOut(error, message) {
	const text = error instanceof Error ? error.message : String(error);
	if (/not.?found|unknown|no longer|missing|already/i.test(text)) throw new WorkbenchNotFound(message);
	throw error;
}
/** Sort a job list: running work first, then newest first. */
function compareJobs(a, b) {
	const rankA = a.status === "running" ? 0 : 1;
	const rankB = b.status === "running" ? 0 : 1;
	if (rankA !== rankB) return rankA - rankB;
	return (b.startedAt ?? 0) - (a.startedAt ?? 0);
}
/**
* Task-manager facade (host singleton, created once per plugin mount).
*
* Header-only rows on purpose: reading one tail per row on every poll was pure
* waste while no view rendered a per-row preview (removed 2026-11-04). Full
* output stays on demand through {@link output}.
*/
var TaskService = class {
	ctx;
	constructor(ctx) {
		this.ctx = ctx;
	}
	/** Drop caches on plugin unload (the registry itself owns no state here). */
	dispose() {}
	/** Current background jobs visible to a session (or every live session). */
	async list(sessionId) {
		return this.listJobs(sessionId);
	}
	/** Bounded output tail of one job (non-consuming; the model cursor is untouched). */
	async output(sessionId, id) {
		const service = readService(this.ctx, "jobs");
		const readAt = service?.readAt;
		if (service === void 0 || typeof readAt !== "function") throw new WorkbenchUnavailable("background job output is not available in this deployment");
		const view = this.visibleJob(service, sessionId, id);
		const from = Math.max(0, view.outputTotal - OUTPUT_MAX_CHARS * BYTES_PER_CHAR);
		let raw;
		try {
			raw = this.readOutput(service, view, from, sessionId);
		} catch (error) {
			throw jobRacedOut(error, "background job output is no longer readable");
		}
		const text = chunksText(raw);
		const truncated = from > 0 || isLossyRead(raw) || text.length > OUTPUT_MAX_CHARS;
		return {
			text: tailChars(text, OUTPUT_MAX_CHARS),
			truncated
		};
	}
	/**
	* Terminate one background job (the registry owns the actual cancellation).
	*
	* Idempotent: the registry answers `already-finished` for a job that settled
	* first, which is a normal outcome here — the caller asked for the end state
	* and the end state already holds.
	*/
	async kill(sessionId, id) {
		const service = readService(this.ctx, "jobs");
		const kill = service?.kill;
		if (service === void 0 || typeof kill !== "function") throw new WorkbenchUnavailable("background job termination is not available in this deployment");
		const view = this.visibleJob(service, sessionId, id);
		try {
			return kill.call(service, view.id, sessionId, "cancelled from the sidebar task manager") === "already-finished" ? "already-finished" : "requested";
		} catch (error) {
			throw jobRacedOut(error, "background job is no longer stoppable");
		}
	}
	/**
	* Background jobs visible to a session (or every live session when unscoped).
	*
	* The row cap is applied AFTER sorting — capping first could drop a running job
	* sitting behind hundreds of settled registry records.
	*/
	listJobs(sessionId) {
		const service = readService(this.ctx, "jobs");
		const list = service?.list;
		if (service === void 0 || typeof list !== "function") return {
			jobs: [],
			truncated: false
		};
		const collected = /* @__PURE__ */ new Map();
		const collect = (caller) => {
			for (const view of jobViewsOf(this.safeListJobs(service, caller))) if (!collected.has(view.id)) collected.set(view.id, view);
		};
		if (sessionId !== void 0) collect(sessionId);
		else return {
			jobs: [],
			truncated: false
		};
		const rows = [];
		for (const view of collected.values()) rows.push({
			id: view.id,
			kind: view.kind,
			title: view.label,
			status: jobStatusOf(view.status),
			exitCode: exitCodeOf({ exitCode: view.exitCode }, view.detail),
			...view.startedAt === void 0 ? {} : { startedAt: view.startedAt },
			...view.finishedAt === void 0 ? {} : { endedAt: view.finishedAt }
		});
		rows.sort(compareJobs);
		const truncated = rows.length > MAX_JOB_ROWS;
		return {
			jobs: truncated ? rows.slice(0, MAX_JOB_ROWS) : rows,
			truncated
		};
	}
	/**
	* Read the output ring at an absolute offset.
	*
	* `readAt` fences owned jobs by caller; an unowned job has no owner to fence,
	* so a session caller is legal there — but a stricter implementation may still
	* refuse a caller it cannot match. Retry without one for unowned jobs only.
	*/
	readOutput(service, view, from, caller) {
		const readAt = service.readAt;
		if (readAt === void 0) throw new Error("the job service exposes no output reader");
		try {
			return readAt.call(service, view.id, from, caller);
		} catch (error) {
			if (view.owner !== void 0 || caller === void 0) throw error;
			return readAt.call(service, view.id, from, void 0);
		}
	}
	/** `JobRegistry.list` with the caller fence translated into "no rows". */
	safeListJobs(service, caller) {
		const list = service.list;
		if (typeof list !== "function") return [];
		try {
			return list.call(service, caller);
		} catch {
			return [];
		}
	}
	/** Resolve a job the given session can see, or fail with a stable code. */
	visibleJob(service, sessionId, id) {
		for (const view of jobViewsOf(this.safeListJobs(service, sessionId))) if (view.id === id) return view;
		throw new WorkbenchNotFound(`unknown background job: ${id}`);
	}
};
//#endregion
//#region src/preset-switch.ts
/**
* Auto-switch decision for a new session born in a remote workspace.
*
* Why this module is pure
* -----------------------
* The 2026-11-10 bug was "sometimes no preset switch about 3 s after creating a
* session". Two independent causes had to be found by reading the Host:
*
* 1. **The switch only listened to `source === 'startup'`.** The Web client does
*    not always mint a session: `session.create` accepts a named BLANK session
*    and reuses it (`createInWorkspace` passes the first listed blank id), which
*    the Host answers through `agents.resume` → `agent/created` with source
*    `'resume'`. Those sessions never even armed the timer.
* 2. **A single 2.5 s shot lost every transient state.** At fire time the preset
*    may not be composed yet, the working directory may be unreadable, or the
*    workspace binding may not be listed; each guard returned silently, and the
*    one chance was spent.
*
* The fix keeps the "never block session creation" contract and turns the
* decision into a pure function plus a bounded retry loop, so every branch is
* covered by a gate instead of being inferred from a silent return.
*
* Blankness — no turn started — is the real precondition (`presets.select`
* enforces exactly that), and it is also what excludes resumed sessions with
* history. The event source only told us how the session came to be.
*/
/** Preset id auto-switch targets for a remote session (see `cordis.patch.yml`). */
const REMOTE_PRESET_ID = "remote";
/** The PTC-capable remote variant (manually selectable, and the auto-switch target when the local default is the stock PTC preset). */
const REMOTE_PTC_PRESET_ID = "remote-ptc";
/**
* Presets that already target the remote workspace. A session already on one
* of these is left alone (never re-selected or downgraded), so a manual
* Remote-PTC pick survives even when the local default is standard.
*/
const REMOTE_PRESET_IDS = [REMOTE_PRESET_ID, REMOTE_PTC_PRESET_ID];
/**
* Which remote preset a NEW remote session starts on, following the local
* default preset the user actually works in: a PTC-mode default maps to the
* remote PTC variant, everything else (standard, chat, minimal, ...) maps to
* plain Remote. Only consulted for sessions still on their local default
* (see the custom-preset guard in decidePresetSwitch). An absent default
* never reaches the switch end-to-end (no preset composed yet retries; an
* explicit pick stops as custom); the undefined -> Remote mapping here is
* just the function's total fallback, not a session outcome.
*/
function remotePresetTargetFor(defaultPreset) {
	return defaultPreset === "ptc" ? REMOTE_PTC_PRESET_ID : REMOTE_PRESET_ID;
}
/** Delay before each attempt, in order. The first attempt keeps the old 2.5 s. */
const PRESET_SWITCH_DELAYS_MS = [
	2500,
	1e3,
	1500,
	2e3,
	3e3
];
/**
* Decide one attempt.
*
* Order matters: the terminal reasons come first (config, history, user choice),
* then the transient ones (composed preset, cwd, route), then the switch.
*/
function decidePresetSwitch(facts) {
	if (facts.mode !== "enforce") return {
		action: "stop",
		reason: "routing-off"
	};
	if (!facts.hasPresets) return {
		action: "stop",
		reason: "presets-absent"
	};
	if (!facts.blank) return {
		action: "stop",
		reason: "not-blank"
	};
	if (facts.currentPreset !== void 0 && REMOTE_PRESET_IDS.includes(facts.currentPreset)) return {
		action: "stop",
		reason: "already-remote"
	};
	if (facts.currentPreset === void 0) return {
		action: "retry",
		reason: "preset-unbound"
	};
	if (facts.currentPreset !== facts.defaultPreset) return {
		action: "stop",
		reason: "custom-preset"
	};
	if (facts.cwd.trim() === "") return {
		action: "retry",
		reason: "cwd-unavailable"
	};
	if (facts.tombstoned) return {
		action: "stop",
		reason: "tombstoned"
	};
	if (facts.remote === void 0) return {
		action: "retry",
		reason: "route-unknown"
	};
	if (!facts.remote) return {
		action: "stop",
		reason: "local-session"
	};
	return {
		action: "switch",
		target: remotePresetTargetFor(facts.defaultPreset)
	};
}
/** Wait for `ms`, unref'd so a pending switch never keeps the Host alive. */
function defaultSleep(ms) {
	return new Promise((resolve) => {
		setTimeout(resolve, ms).unref?.();
	});
}
/**
* Run attempts with the given delays until one stops or switches.
*
* A retry is only worth spending for the transient reasons the planner names;
* the loop itself does not re-classify, so a future terminal reason added to the
* planner stays terminal automatically.
*
* @returns the last attempt and how many attempts were used (1-based).
*/
async function runPresetSwitchAttempts(attempt, sleep = defaultSleep, delays = PRESET_SWITCH_DELAYS_MS) {
	let last;
	let attempts = 0;
	for (const delay of delays) {
		attempts += 1;
		await sleep(delay);
		last = await attempt();
		if (last.step.action !== "retry") return {
			step: last.step,
			facts: last.facts,
			attempts
		};
	}
	return {
		step: last === void 0 ? {
			action: "stop",
			reason: "services-absent"
		} : last.step,
		facts: last?.facts,
		attempts
	};
}
//#endregion
//#region src/changes/status.ts
/** Exit statuses of the read commands (git's own statuses pass through as-is). */
const READ_EXIT = {
	/** The reported root does not exist on the host (stale alias). */
	noRoot: 90,
	/**
	* No `base64` on the host. Probed up front because without it every read
	* would come back empty and look like "this file has no content", which is a
	* far worse failure than a clear refusal.
	*/
	noBase64: 92
};
/** Marker that starts one file block in a read reply. */
const FILE_MARKER = "@@RVS-FILE ";
/**
* Strict UTF-8 decoder — one instance, reused.
*
* A file's bytes are only "text" if they decode as UTF-8; anything else used to be
* decoded lossily into U+FFFD, which made the panel show mojibake with counts that
* were pure fiction AND made every revert fail (the patch's context lines could
* never match the real bytes). "Not decodable" is reported as binary instead — the
* one honest answer, and the one the undo path already refuses to touch.
*
* `ignoreBOM: true` is required, despite the confusing name: with the default
* (false) the decoder CONSUMES a leading UTF-8 BOM, while the editor's read path
* (`sftp.ts` → `Buffer.toString('utf8')`) keeps it. Stripping it here would make
* the ledger's text one code point shorter than the file on disk; the patch the
* undo path builds from that text then lacks the BOM on the first line and
* `git apply -R` rejects it (fail-closed, but the revert is unusable), and the
* first-line inline marks shift by one column.
*/
const strictUtf8 = new TextDecoder("utf-8", {
	fatal: true,
	ignoreBOM: true
});
/** Decode strict UTF-8, or undefined when the bytes are not valid UTF-8. */
function decodeUtf8Strict(bytes) {
	try {
		return strictUtf8.decode(bytes);
	} catch {
		return;
	}
}
/** POSIX single-quote one shell word. Throws on NUL, which no shell can carry. */
function shq(word) {
	if (word.includes("\0")) throw new Error("NUL byte in shell word");
	return `'${word.replace(/'/g, `'\\''`)}'`;
}
/** `base64` of a UTF-8 string, for the marker's path field. */
function pathToken(path) {
	return Buffer.from(path, "utf8").toString("base64");
}
/** `cd` into the root, or exit with {@link READ_EXIT.noRoot}. */
function cdLine(root) {
	return `cd ${shq(root)} || exit ${READ_EXIT.noRoot}`;
}
/** A cap is a byte count: non-negative, integral, and never NaN. */
function capOf(value) {
	if (!Number.isFinite(value)) return 0;
	return Math.max(0, Math.floor(value));
}
/**
* Tracked paths that changed, HEAD/index vs worktree, staged changes included.
*
* `-uno` is what keeps this cheap: untracked detection is the expensive half
* (11s above) and it is answered by {@link untrackedCommand} instead. `-- .`
* scopes the walk to the session root, so a session sitting in one package of
* a monorepo does not pay for the rest.
*
* @param root - remote absolute POSIX directory (the session cwd).
* @returns a `sh` script printing NUL-separated porcelain v1 records.
*/
function trackedStatusCommand(root) {
	return [cdLine(root), "git --no-pager status --porcelain -z -uno -- ."].join("\n");
}
/**
* The path of `root` inside its repository (`''` at the top, `sub/` below it).
*
* `git status --porcelain` prints REPOSITORY-relative paths even from a
* subdirectory, while every other command here (`ls-files`, the worktree
* reads) speaks cwd-relative paths. The recorder re-relativizes the tracked
* entries by this prefix so `entry.path` is always relative to the ledger
* root; {@link readHeadCommand} likewise needs it because `HEAD:<path>` is
* resolved from the repository top, not from the cwd.
*/
function repoPrefixCommand(root) {
	return [cdLine(root), "git rev-parse --show-prefix"].join("\n");
}
/** Whether an absolute directory exists on the host (`test -d`). */
function directoryExistsCommand(path) {
	return `test -d ${shq(path)}`;
}
/**
* Directory names the ledger does not count as session changes.
*
* Build output and dependency caches are the two things a build leaves behind,
* and neither is this session's work. `--exclude-standard` only covers what the
* repository's own ignore rules name, so a checkout whose build directory is NOT
* ignored pays twice: thousands of paths fill the 500-row list (sorted, and
* `build/`/`out/` sort BEFORE `src/`, so the real changes get truncated away) and
* every listed path costs a read out of the 8 MiB transfer budget.
*
* The names mirror the three lists the plugin already prunes by elsewhere
* (`client/quickopen-model.ts` `EXCLUDED_DIRECTORIES`, `p2/file-refs.ts`
* `REMOTE_FILE_SEARCH_EXCLUDED_DIRECTORIES`, `search-ops.ts` `PRUNE_DIRS`). One
* vocabulary, four consumers: fold them into a shared module when one of those
* surfaces is next touched, instead of adding a fifth spelling here.
*/
const UNTRACKED_EXCLUDED_DIRECTORIES = [
	".git",
	"node_modules",
	"dist",
	"build",
	"out",
	"coverage",
	"target",
	".next",
	".nuxt",
	".turbo",
	".venv",
	"__pycache__",
	".pytest_cache",
	".mypy_cache",
	".gradle"
];
/** Ceiling on the pathspecs one command carries (a cap, not a policy). */
const MAX_EXCLUDE_DIRS = 32;
/**
* Keep only directory names a pathspec may name safely.
*
* A value that is absolute, carries a separator, walks up or looks like a flag
* is DROPPED rather than rejected: the list is configuration, and one bad entry
* must not stop the scan — the scan's job is to say what changed, not to police
* a setting. Dropping is also the conservative direction: a name that is not
* excluded is merely visible, while a malformed pathspec would hide paths the
* user never asked to hide (or turn `--exclude` into another flag).
*
* @param dirs - candidate names (undefined = none).
* @returns the usable names, deduplicated, in the given order.
*/
function excludeDirNames(dirs) {
	const kept = [];
	for (const raw of dirs ?? []) {
		const name = raw.trim();
		if (name === "" || name === "." || name === "..") continue;
		if (name.includes("/") || name.includes("\\") || name.includes("\0")) continue;
		if (/[*?[\]]/.test(name)) continue;
		if (name.startsWith("-")) continue;
		if (kept.includes(name)) continue;
		if (kept.length >= MAX_EXCLUDE_DIRS) break;
		kept.push(name);
	}
	return kept;
}
/**
* New files git is not tracking yet (the ones a session usually creates).
*
* `--directory` is the load-bearing flag. Without it git descends into every
* untracked directory and prints one path per FILE: measured on the reference
* monorepo that is 11.25s warm, and on a cold AOSP checkout past a minute. With
* it, an untracked directory is reported ONCE as `dir/` (trailing slash) and git
* stops descending — a build tree or an un-ignored dependency tree costs one
* record instead of thousands of `stat`s. The scan still has to walk the tracked
* part of the tree, but the expensive half is exactly the part that is skipped.
*
* The semantic cost is that the answer now names directories; the caller expands
* the ones it still wants files for with {@link untrackedExpandCommand}, within
* bounds of its own (see `UNTRACKED_EXPAND_DIRS` in `recorder.ts`). A file that
* git reports directly is already the final answer.
*
* The exclusions are pushed down as pathspecs (`:(exclude)out`) rather than
* filtered after the fact, so those paths never cross the wire and never enter
* the 500-row cap. Measured on a tree with 3000 build outputs + 300 sources:
* 3300 records / 61.5 KB unfiltered versus 300 records / 6.8 KB with two
* exclusions.
*
* @param root - remote absolute POSIX directory (the session cwd).
* @param excludeDirs - directory names to leave out (see {@link excludeDirNames}).
* @returns a `sh` script printing NUL-separated paths.
*/
function untrackedCommand(root, excludeDirs = []) {
	const pathspec = [
		"--",
		".",
		...excludeDirNames(excludeDirs).map((name) => shq(`:(exclude)${name}`))
	].join(" ");
	return [cdLine(root), `git ls-files --others --exclude-standard -z --directory ${pathspec}`].join("\n");
}
/**
* Whether a `--directory` record names a collapsed DIRECTORY.
*
* git marks one with a trailing slash; a record without it is a file, which is
* already the final answer and must not be expanded again.
*/
function isUntrackedDirectoryPath(path) {
	return path.endsWith("/");
}
/**
* List the files inside EVERY directory a {@link untrackedCommand} walk
* collapsed, in ONE command.
*
* Same walk, same exclusions, minus `--directory`: the caller gets file paths
* again. One command for all of them on purpose — git also collapses directories
* that hold nothing but IGNORED files (`build/` full of gitignored output) and
* empty ones, so a per-directory loop would spend a whole round trip (and one of
* the expansion slots) proving that such a directory has no visible file inside.
* Batched, an empty directory costs nothing and cannot push a real one out of
* the slot budget.
*
* Every directory comes from git's own output, but each still crosses a shell, so
* each goes through {@link shq} — a directory named `it's a 目录` is one quoted
* argument, never a second command or a flag.
*
* The trailing slash the fast walk adds is dropped: the pathspec names the
* directory either way, and a bare path keeps this builder from ever emitting
* `-- ''` (which would mean "the whole repository").
*
* M-01 follow-up (audit N-1 / NB-1): a collapsed directory name is repository
* content and may literally be a pathspec magic signature (`:(glob)*`,
* `:(exclude)x`). Each target therefore carries the per-pathspec `:(literal)`
* magic so git matches the name literally. A global `--literal-pathspecs`
* would also turn the `:(exclude)` entries below into literal names, so the
* per-pathspec prefix is the form that keeps those exclusions working.
*
* @param root - remote absolute POSIX directory (the session cwd).
* @param dirs - collapsed directories from {@link untrackedCommand}, with or
*   without their trailing slashes.
* @param excludeDirs - the same exclusions the fast walk used (nested build
*   output inside a collapsed directory must stay out too).
*/
function untrackedExpandCommand(root, dirs, excludeDirs = []) {
	const targets = dirs.map((dir) => dir.replace(/\/+$/, "")).filter((dir) => dir !== "");
	if (targets.length === 0) throw new Error("untracked expand needs at least one directory path");
	const excludes = excludeDirNames(excludeDirs).map((name) => shq(`:(exclude)${name}`));
	const pathspec = [...targets.map((dir) => shq(`:(literal)${dir}`)), ...excludes].join(" ");
	return [cdLine(root), `git ls-files --others --exclude-standard -z -- ${pathspec}`].join("\n");
}
/**
* Parse `git status --porcelain -z -uno` output.
*
* Porcelain v1 with `-z` writes `XY <path>\0`, and for a rename or copy the
* source path follows as its own record: `R  <new>\0<old>\0` (verified against
* git 2.x: the NEW path comes first). The source record is consumed as the
* entry's {@link StatusEntry.oldPath}, not parsed as its own entry; the new
* path stays `path` — the only path the editor can open.
*
* The two status columns mean "index vs HEAD" (X) and "worktree vs index" (Y);
* one letter is reported, chosen for how the file reads in a session review:
* conflict > deleted > renamed > copied > added > typechange > modified.
*
* @param stdout - raw reply of {@link trackedStatusCommand}.
*/
function parseStatusZ(stdout) {
	const entries = [];
	const records = stdout.split("\0");
	for (let index = 0; index < records.length; index += 1) {
		const record = records[index];
		if (record === void 0 || record.length < 4) continue;
		const x = record.charAt(0);
		const y = record.charAt(1);
		if (record.charAt(2) !== " ") continue;
		const path = record.slice(3);
		if (path === "") continue;
		let oldPath;
		if (x === "R" || y === "R" || x === "C" || y === "C") {
			index += 1;
			const source = records[index];
			if (source !== void 0 && source !== "") oldPath = source;
		}
		entries.push(oldPath === void 0 ? {
			path,
			status: statusOf(x, y)
		} : {
			path,
			status: statusOf(x, y),
			oldPath
		});
	}
	return entries;
}
/** Collapse porcelain's two columns into the one letter a review panel shows. */
function statusOf(x, y) {
	const both = `${x}${y}`;
	if (x === "?" || y === "?") return "?";
	if (x === "U" || y === "U" || both === "AA" || both === "DD") return "U";
	if (x === "D" || y === "D") return "D";
	if (x === "R" || y === "R") return "R";
	if (x === "C" || y === "C") return "C";
	if (x === "A" || y === "A") return "A";
	if (x === "T" || y === "T") return "T";
	return "M";
}
/**
* Parse `git ls-files --others --exclude-standard -z` output into untracked
* entries. Git already filtered ignored files out, and its paths are never
* quoted in `-z` mode.
*/
function parseUntrackedZ(stdout) {
	const entries = [];
	for (const record of stdout.split("\0")) {
		if (record === "") continue;
		entries.push({
			path: record,
			status: "?"
		});
	}
	return entries;
}
/**
* Read several worktree files in one remote run.
*
* One `sh` script walks the paths in order and emits a {@link ReadResult} block
* per path. Sizes come from `wc -c` before anything is transferred, so a 4GB
* build artifact costs one `stat` instead of 5GB of base64; the running total
* stops the reply from growing past `totalCapBytes`, after which the remaining
* paths are reported `big` without being read.
*
* A symlink reports its target as content, because that is what git stores for
* mode 120000 — catting the link's target file would diff the wrong bytes.
*
* @param root - remote absolute POSIX directory (the session cwd).
* @param paths - paths relative to `root`.
* @param capBytes - per-file cap; larger files are reported `big`.
* @param totalCapBytes - cap on the sum of transferred content bytes.
*/
function readWorktreeCommand(root, paths, capBytes, totalCapBytes) {
	return [
		"set -u",
		`command -v base64 >/dev/null 2>&1 || exit ${READ_EXIT.noBase64}`,
		cdLine(root),
		`rvs_cap=${capOf(capBytes)}`,
		`rvs_ttl=${capOf(totalCapBytes)}`,
		"rvs_total=0",
		"# rvs_one <base64(path)> <path>: emit one @@RVS-FILE block.",
		"rvs_one() {",
		"  rvs_b=$1",
		"  rvs_p=$2",
		"  rvs_src=missing",
		"  rvs_n=0",
		"  if [ -L \"$rvs_p\" ]; then",
		"    if rvs_v=$(readlink -- \"$rvs_p\" 2>/dev/null); then",
		"      rvs_src=symlink",
		"      # Bytes, not characters: the caps below are byte budgets.",
		"      rvs_n=$(printf \"%s\" \"$rvs_v\" | wc -c | tr -d \" \")",
		"    fi",
		"  elif [ -f \"$rvs_p\" ] && [ -r \"$rvs_p\" ]; then",
		"    rvs_n=$(wc -c < \"$rvs_p\" 2>/dev/null | tr -d \" \")",
		"    case $rvs_n in",
		"      \"\"|*[!0-9]*) rvs_n=0 ;;",
		"      *) rvs_src=file ;;",
		"    esac",
		"  fi",
		"  if [ \"$rvs_src\" = missing ]; then",
		"    printf '@@RVS-FILE %s %s 0 0@@\\n' \"$rvs_b\" absent",
		"    return 0",
		"  fi",
		"  # mtime is what lets a caller rule out \"unchanged\" for a file whose bytes",
		"  # were withheld by the caps below.",
		"  rvs_m=$(stat -c %Y -- \"$rvs_p\" 2>/dev/null || echo 0)",
		"  case $rvs_m in \"\"|*[!0-9]*) rvs_m=0 ;; esac",
		"  if [ \"$rvs_n\" -gt \"$rvs_cap\" ] || [ \"$((rvs_total + rvs_n))\" -gt \"$rvs_ttl\" ]; then",
		"    printf '@@RVS-FILE %s %s %s %s@@\\n' \"$rvs_b\" big \"$rvs_m\" \"$rvs_n\"",
		"    return 0",
		"  fi",
		"  if [ \"$rvs_src\" = symlink ]; then",
		"    rvs_e=$(printf \"%s\" \"$rvs_v\" | base64 | tr -d \"\\n\")",
		"  else",
		"    rvs_e=$(base64 < \"$rvs_p\" 2>/dev/null | tr -d \"\\n\")",
		"    # A non-empty file that produced no bytes vanished under us.",
		"    if [ -z \"$rvs_e\" ] && [ \"$rvs_n\" -gt 0 ]; then",
		"      printf '@@RVS-FILE %s %s 0 0@@\\n' \"$rvs_b\" absent",
		"      return 0",
		"    fi",
		"  fi",
		"  printf '@@RVS-FILE %s %s %s %s@@\\n%s\\n' \"$rvs_b\" ok \"$rvs_m\" \"$rvs_n\" \"$rvs_e\"",
		"  rvs_total=$((rvs_total + rvs_n))",
		"  return 0",
		"}",
		...paths.map((path) => `rvs_one ${shq(pathToken(path))} ${shq(path)}`)
	].join("\n");
}
/**
* Read several `HEAD:<path>` blobs in one remote run — the "before" side of a
* file that was already committed and clean when the session started.
*
* `git cat-file -s` answers existence *and* size before any bytes move, so the
* caps are exact, and a path that is not in `HEAD` (a new file, a repository
* with no commit yet, a submodule gitlink) is reported `absent` rather than
* failing the whole read. `cat-file blob` is used instead of `show` on purpose:
* no textconv, no filters, no pager — the bytes git will diff.
*
* @param root - remote absolute POSIX directory (the session cwd).
* @param paths - paths relative to `root`.
* @param capBytes - per-file cap; larger blobs are reported `big`.
* @param totalCapBytes - cap on the sum of transferred content bytes.
* @param repoPrefix - `root`'s path inside the repository (see
*   {@link repoPrefixCommand}); `''` when `root` IS the top, which is the
*   common case and keeps the command byte-identical to the unprefixed form.
*/
function readHeadCommand(root, paths, capBytes, totalCapBytes, repoPrefix = "") {
	const blobSpec = repoPrefix === "" ? "HEAD:$rvs_p" : "HEAD:${rvs_pre}$rvs_p";
	return [
		"set -u",
		`command -v base64 >/dev/null 2>&1 || exit ${READ_EXIT.noBase64}`,
		cdLine(root),
		...repoPrefix === "" ? [] : [`rvs_pre=${shq(repoPrefix)}`],
		`rvs_cap=${capOf(capBytes)}`,
		`rvs_ttl=${capOf(totalCapBytes)}`,
		"rvs_total=0",
		"# rvs_one <base64(path)> <path>: emit one @@RVS-FILE block.",
		"rvs_one() {",
		"  rvs_b=$1",
		"  rvs_p=$2",
		"  rvs_n=",
		`  if ! rvs_n=$(git cat-file -s "${blobSpec}" 2>/dev/null); then`,
		"    printf '@@RVS-FILE %s absent 0 0@@\\n' \"$rvs_b\"",
		"    return 0",
		"  fi",
		"  rvs_n=$(printf \"%s\" \"$rvs_n\" | tr -d \" \")",
		"  case $rvs_n in",
		"    \"\"|*[!0-9]*)",
		"      printf '@@RVS-FILE %s absent 0 0@@\\n' \"$rvs_b\"",
		"      return 0",
		"      ;;",
		"  esac",
		"  if [ \"$rvs_n\" -gt \"$rvs_cap\" ] || [ \"$((rvs_total + rvs_n))\" -gt \"$rvs_ttl\" ]; then",
		"    printf '@@RVS-FILE %s big 0 %s@@\\n' \"$rvs_b\" \"$rvs_n\"",
		"    return 0",
		"  fi",
		`  rvs_e=$(git cat-file blob "${blobSpec}" 2>/dev/null | base64 | tr -d "\\n")`,
		"  # Non-empty blob but no bytes decoded: not a blob (a tree or a gitlink).",
		"  if [ -z \"$rvs_e\" ] && [ \"$rvs_n\" -gt 0 ]; then",
		"    printf '@@RVS-FILE %s absent 0 0@@\\n' \"$rvs_b\"",
		"    return 0",
		"  fi",
		"  printf '@@RVS-FILE %s ok 0 %s@@\\n%s\\n' \"$rvs_b\" \"$rvs_n\" \"$rvs_e\"",
		"  rvs_total=$((rvs_total + rvs_n))",
		"  return 0",
		"}",
		...paths.map((path) => `rvs_one ${shq(pathToken(path))} ${shq(path)}`)
	].join("\n");
}
/**
* Name every immediate subdirectory that is a git repository.
*
* A session working directory is often a CONTAINER for repositories (a root
* that holds another repository inside it), and
* `git status` at the container answers 128. This is a one-level `ls`-style
* probe — bounded work, no `find` — so it can never become the expensive part
* of a scan.
*
* It prints ALL matches on purpose: a workspace with several repositories has no
* single right answer, and the caller must refuse to guess rather than pick the
* first one. The SCM panel's explicit repository directory is the real answer.
*
* @param root - remote absolute POSIX directory (the session cwd).
*/
function reposBelowCommand(root) {
	return [
		"set -u",
		`cd ${shq(root)} || exit ${READ_EXIT.noRoot}`,
		"for rvs_d in */; do",
		"  [ -d \"$rvs_d/.git\" ] || continue",
		"  printf '%s\\n' \"${rvs_d%/}\"",
		"done"
	].join("\n");
}
/**
* Wording of the marker the pool appends when a command's stdout passes its
* output cap (`appendCapped` in `pool.ts`). The limit in the middle is part of
* the text (`2 MiB`, `9 MiB`, `120 KiB`, `512 bytes`), so this matches the
* sentence and its closing bracket rather than the default size. Base64 and
* the `@@RVS-FILE` framing cannot contain `[`, `]` or spaces, so a real block
* can never trip this by accident.
*/
const OUTPUT_TRUNCATED_RE = /\[\.\.\. truncated: output exceeded [^\]\n]*\]/;
/**
* Parse a {@link readWorktreeCommand} / {@link readHeadCommand} reply.
*
* Keys are the decoded paths, exactly as requested. A marker without its
* content line can only mean the reply was cut short (a timeout killing the
* pipe); such a path is reported truncated rather than as an empty file, so an
* aborted read never masquerades as "the file is empty".
*
* The reply also carries the pool's output-cap marker when the exec hit its
* stdout limit (`appendCapped`). That marker, and any requested path that has
* no block, make the reply **incomplete** (`complete:false`) — half a base64
* line is never decoded into a shorter "complete" text, and the caller is told
* the map is not a snapshot. An `ok` block also has to account for exactly the
* `size` bytes its header announced; a line that does not add up is reported
* truncated (protection for a reply cut without a marker, e.g. a dead pipe).
*
* @param stdout - raw reply of either read command.
* @param expectedPaths - the paths the command was asked for. Any one of them
*   missing from the reply sets `complete:false`; omit only for a standalone
*   parse with no expectation (marker detection still applies).
*/
function parseReads(stdout, expectedPaths = []) {
	const results = /* @__PURE__ */ new Map();
	/** A block was cut / failed its size check: the reply is not a whole answer. */
	let cutBlock = false;
	const marker = OUTPUT_TRUNCATED_RE.exec(stdout);
	const cutAt = marker === null ? -1 : marker.index;
	const lines = (cutAt < 0 ? stdout : stdout.slice(0, cutAt > 0 && stdout[cutAt - 1] === "\n" ? cutAt - 1 : cutAt)).split("\n");
	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index];
		if (line === void 0 || !line.startsWith(FILE_MARKER)) continue;
		const fields = line.slice(11);
		if (!fields.endsWith("@@")) continue;
		const parts = fields.slice(0, -2).split(" ");
		if (parts.length < 2) continue;
		const token = parts[0] ?? "";
		const flags = parts[1] ?? "";
		const path = Buffer.from(token, "base64").toString("utf8");
		if (path === "") continue;
		const mtime = parts.length > 3 ? Number.parseInt(parts[2] ?? "", 10) : NaN;
		const size = parts.length > 3 ? Number.parseInt(parts[3] ?? "", 10) : NaN;
		const stats = {
			...Number.isSafeInteger(mtime) && mtime > 0 ? { mtime } : {},
			...Number.isSafeInteger(size) && size >= 0 ? { size } : {}
		};
		if (flags !== "ok") {
			results.set(path, flags === "big" ? {
				text: null,
				truncated: true,
				binary: false,
				absent: false,
				...stats
			} : {
				text: null,
				truncated: false,
				binary: false,
				absent: true,
				...stats
			});
			continue;
		}
		const encoded = lines[index + 1];
		if (encoded === void 0 || index + 1 === lines.length - 1) {
			cutBlock = true;
			results.set(path, {
				text: null,
				truncated: true,
				binary: false,
				absent: false,
				...stats
			});
			break;
		}
		index += 1;
		const bytes = Buffer.from(encoded, "base64");
		if (stats.size !== void 0 && (encoded.length !== 4 * Math.ceil(stats.size / 3) || bytes.length !== stats.size)) {
			cutBlock = true;
			results.set(path, {
				text: null,
				truncated: true,
				binary: false,
				absent: false,
				...stats
			});
			continue;
		}
		if (bytes.includes(0)) {
			results.set(path, {
				text: null,
				truncated: false,
				binary: true,
				absent: false,
				...stats
			});
			continue;
		}
		const text = decodeUtf8Strict(bytes);
		if (text === void 0) {
			results.set(path, {
				text: null,
				truncated: false,
				binary: true,
				absent: false,
				...stats
			});
			continue;
		}
		results.set(path, {
			text,
			truncated: false,
			binary: false,
			absent: false,
			...stats
		});
	}
	const missing = expectedPaths.filter((path) => !results.has(path));
	return {
		reads: results,
		complete: cutAt < 0 && !cutBlock && missing.length === 0,
		missing
	};
}
//#endregion
//#region src/changes/text-diff.ts
/** How far Myers may wander before the middle is split at anchor lines instead (see `anchoredScript`). */
const MAX_EDIT_DISTANCE = 2e3;
/**
* Split text into lines the way git does: `\n` is the separator, the last one
* does not create an empty line, and `\r` stays part of the line.
*/
function splitLines(text) {
	if (text === "") return [];
	const lines = text.split("\n");
	if (lines[lines.length - 1] === "") lines.pop();
	return lines;
}
/** Diff two line arrays into an edit script; `undefined` when the cap was hit. */
function editScript(before, after) {
	const prefix = [];
	let start = 0;
	const shortest = Math.min(before.length, after.length);
	while (start < shortest && before[start] === after[start]) {
		prefix.push({
			kind: "=",
			text: before[start] ?? ""
		});
		start += 1;
	}
	const suffix = [];
	let beforeEnd = before.length - 1;
	let afterEnd = after.length - 1;
	while (beforeEnd >= start && afterEnd >= start && before[beforeEnd] === after[afterEnd]) {
		suffix.push({
			kind: "=",
			text: before[beforeEnd] ?? ""
		});
		beforeEnd -= 1;
		afterEnd -= 1;
	}
	suffix.reverse();
	const middle = myers(before.slice(start, beforeEnd + 1), after.slice(start, afterEnd + 1));
	if (middle === void 0) return void 0;
	return [
		...prefix,
		...middle,
		...suffix
	];
}
/**
* Myers' greedy algorithm with a per-level trace, so the path can be walked back.
*
* `trace[d]` holds the furthest x per diagonal after `d - 1` steps, which is
* exactly what the backtrack at distance `d` reads (`prevK` is always a
* diagonal reachable in `d - 1` steps). Only the diagonals a level touches are
* copied, which keeps the trace at O(d²) instead of O(d · (n + m)).
*/
function myers(before, after) {
	const n = before.length;
	const m = after.length;
	if (n === 0) return after.map((text) => ({
		kind: "+",
		text
	}));
	if (m === 0) return before.map((text) => ({
		kind: "-",
		text
	}));
	const limit = Math.min(n + m, MAX_EDIT_DISTANCE);
	const offset = limit + 2;
	const furthest = new Int32Array(2 * offset + 5).fill(-1);
	furthest[1 + offset] = 0;
	const trace = [];
	let distance = -1;
	for (let d = 0; d <= limit && distance < 0; d += 1) {
		const base = -(d + 1);
		const snapshot = new Int32Array(2 * d + 3);
		for (let k = base; k <= d + 1; k += 1) snapshot[k - base] = furthest[k + offset] ?? -1;
		trace.push(snapshot);
		for (let k = -d; k <= d; k += 2) {
			let x;
			if (k === -d || k !== d && (furthest[k - 1 + offset] ?? -1) < (furthest[k + 1 + offset] ?? -1)) x = furthest[k + 1 + offset] ?? -1;
			else x = (furthest[k - 1 + offset] ?? -1) + 1;
			let y = x - k;
			while (x < n && y < m && before[x] === after[y]) {
				x += 1;
				y += 1;
			}
			furthest[k + offset] = x;
			if (x >= n && y >= m) {
				distance = d;
				break;
			}
		}
	}
	if (distance < 0) return void 0;
	return backtrack(trace, before, after, distance);
}
/**
* Split an over-cap region at anchor lines instead of replacing it wholesale.
*
* An anchor is a line that occurs exactly once on each side; anchors taken in
* both-sided order (a longest increasing subsequence over the after-side
* positions) are unchanged lines by construction, so each one is emitted as
* context and the spans between anchors are re-diffed on their own — usually
* one rewritten line, well inside the Myers cap. Scattered large edits (the
* D7-03 case: over a thousand rewritten lines in a few thousand) therefore
* keep exact counts and never report an unchanged line as deleted+added.
* Returns `undefined` when the region shares no unique line in order; only
* then does the caller fall back to replacing that region alone, whose
* counts are the patch's counts: every line of the region is emitted as a
* `-`/`+` line, so a line present on both sides counts on both sides even
* when a shorter edit exists — patch counts, not a minimal edit size.
*/
function anchoredScript(before, after) {
	const uniqueIndexOf = (input) => {
		const index = /* @__PURE__ */ new Map();
		const seen = /* @__PURE__ */ new Set();
		input.forEach((line, at) => {
			if (seen.has(line)) index.delete(line);
			else {
				seen.add(line);
				index.set(line, at);
			}
		});
		return index;
	};
	const beforeIndex = uniqueIndexOf(before);
	const afterIndex = uniqueIndexOf(after);
	const candidates = [];
	before.forEach((line, at) => {
		const other = afterIndex.get(line);
		if (beforeIndex.has(line) && other !== void 0) candidates.push([at, other]);
	});
	if (candidates.length === 0) return void 0;
	const tails = [];
	const prev = candidates.map(() => -1);
	for (let at = 0; at < candidates.length; at += 1) {
		const value = candidates[at]?.[1] ?? -1;
		let lo = 0;
		let hi = tails.length;
		while (lo < hi) {
			const mid = lo + hi >> 1;
			if ((candidates[tails[mid] ?? 0]?.[1] ?? -1) < value) lo = mid + 1;
			else hi = mid;
		}
		if (lo > 0) prev[at] = tails[lo - 1] ?? -1;
		if (lo === tails.length) tails.push(at);
		else tails[lo] = at;
	}
	const anchors = [];
	for (let at = tails[tails.length - 1] ?? -1; at >= 0; at = prev[at] ?? -1) {
		const anchor = candidates[at];
		if (anchor !== void 0) anchors.push(anchor);
	}
	anchors.reverse();
	if (anchors.length === 0) return void 0;
	const ops = [];
	let beforeAt = 0;
	let afterAt = 0;
	for (const [anchorBefore, anchorAfter] of anchors) {
		ops.push(...editScriptOrFallback(before.slice(beforeAt, anchorBefore), after.slice(afterAt, anchorAfter)));
		ops.push({
			kind: "=",
			text: before[anchorBefore] ?? ""
		});
		beforeAt = anchorBefore + 1;
		afterAt = anchorAfter + 1;
	}
	ops.push(...editScriptOrFallback(before.slice(beforeAt), after.slice(afterAt)));
	return ops;
}
/**
* {@link editScript}, or — when Myers hit the cap — the anchored split, or
* (only when the region shares no unique line in order) a wholesale replace
* of that region. Every `=` op is a line equal on both sides at that
* position, so the counts derived from these ops stay exact.
*/
function editScriptOrFallback(before, after) {
	const script = editScript(before, after);
	if (script !== void 0) return script;
	return anchoredScript(before, after) ?? [...before.map((text) => ({
		kind: "-",
		text
	})), ...after.map((text) => ({
		kind: "+",
		text
	}))];
}
/** Walk a completed Myers trace back into an edit script, in file order. */
function backtrack(trace, before, after, distance) {
	const ops = [];
	let x = before.length;
	let y = after.length;
	for (let d = distance; d > 0; d -= 1) {
		const snapshot = trace[d];
		if (snapshot === void 0) break;
		const base = -(d + 1);
		const at = (k) => snapshot[k - base] ?? -1;
		const k = x - y;
		const prevK = k === -d || k !== d && at(k - 1) < at(k + 1) ? k + 1 : k - 1;
		const prevX = at(prevK);
		const prevY = prevX - prevK;
		while (x > prevX && y > prevY) {
			ops.push({
				kind: "=",
				text: before[x - 1] ?? ""
			});
			x -= 1;
			y -= 1;
		}
		if (x === prevX) {
			ops.push({
				kind: "+",
				text: after[y - 1] ?? ""
			});
			y -= 1;
		} else {
			ops.push({
				kind: "-",
				text: before[x - 1] ?? ""
			});
			x -= 1;
		}
	}
	while (x > 0 && y > 0) {
		ops.push({
			kind: "=",
			text: before[x - 1] ?? ""
		});
		x -= 1;
		y -= 1;
	}
	while (x > 0) {
		ops.push({
			kind: "-",
			text: before[x - 1] ?? ""
		});
		x -= 1;
	}
	while (y > 0) {
		ops.push({
			kind: "+",
			text: after[y - 1] ?? ""
		});
		y -= 1;
	}
	ops.reverse();
	return ops;
}
/** Compare two texts into git-shaped hunks (default 3 lines of context). */
function diffText(before, after, context = 3) {
	const span = Number.isFinite(context) ? Math.max(0, Math.floor(context)) : 3;
	if (before === after) return {
		hunks: [],
		added: 0,
		deleted: 0
	};
	const oldLines = splitLines(before);
	const newLines = splitLines(after);
	const beforeNoEol = before !== "" && !before.endsWith("\n");
	const afterNoEol = after !== "" && !after.endsWith("\n");
	const ops = editScriptOrFallback(oldLines, newLines);
	markTrailingNewline(ops, beforeNoEol, afterNoEol);
	return buildHunks(ops, span, beforeNoEol, afterNoEol);
}
/**
* Make "this line's final newline changed" visible to the diff.
*
* `splitLines` drops the terminator, so a line without one is indistinguishable
* from the same line with one — yet to git they are different lines, and it
* prints such a pair once removed (with the marker) and once added:
*
* ```
* before "a"          after "a\nb\n"      =>  -a (no eol),  +a, +b
* before "a\nb\n"     after "a\nb"        =>   a,  -b, +b (no eol)
* ```
*
* The old file's final line can only be byte-equal to a new-side line when that
* line is the new file's final line too *and* both sides agree about the EOL, so
* any other match against it must be broken into a removal plus an addition.
*/
function markTrailingNewline(ops, beforeNoEol, afterNoEol) {
	if (!beforeNoEol && !afterNoEol) return;
	const oldLast = lastIndexOfKind(ops, (kind) => kind !== "+");
	const newLast = lastIndexOfKind(ops, (kind) => kind !== "-");
	const oldOp = ops[oldLast];
	if (oldOp !== void 0 && oldOp.kind === "=" && beforeNoEol && !(oldLast === newLast && afterNoEol)) {
		ops.splice(oldLast, 1, {
			kind: "-",
			text: oldOp.text
		}, {
			kind: "+",
			text: oldOp.text
		});
		return;
	}
	const newOp = ops[newLast];
	if (newOp !== void 0 && newOp.kind === "=" && afterNoEol && !(newLast === oldLast && beforeNoEol)) ops.splice(newLast, 1, {
		kind: "-",
		text: newOp.text
	}, {
		kind: "+",
		text: newOp.text
	});
}
/** Group an edit script into hunks of `context` lines around each change. */
function buildHunks(ops, context, beforeNoEol, afterNoEol) {
	/** Old-side line number just before op `i`. */
	const oldBefore = new Array(ops.length + 1).fill(0);
	/** New-side line number just before op `i`. */
	const newBefore = new Array(ops.length + 1).fill(0);
	let oldCount = 0;
	let newCount = 0;
	for (let index = 0; index < ops.length; index += 1) {
		oldBefore[index] = oldCount;
		newBefore[index] = newCount;
		const kind = ops[index]?.kind;
		if (kind !== "+") oldCount += 1;
		if (kind !== "-") newCount += 1;
	}
	oldBefore[ops.length] = oldCount;
	newBefore[ops.length] = newCount;
	const changes = [];
	for (let index = 0; index < ops.length; index += 1) if (ops[index]?.kind !== "=") changes.push(index);
	if (changes.length === 0) return {
		hunks: [],
		added: 0,
		deleted: 0
	};
	const groups = [];
	let groupStart = changes[0] ?? 0;
	let groupEnd = groupStart;
	for (let index = 1; index < changes.length; index += 1) {
		const next = changes[index] ?? groupEnd;
		if (next - groupEnd - 1 <= 2 * context) {
			groupEnd = next;
			continue;
		}
		groups.push([groupStart, groupEnd]);
		groupStart = next;
		groupEnd = next;
	}
	groups.push([groupStart, groupEnd]);
	const lastOldOp = lastIndexOfKind(ops, (kind) => kind !== "+");
	const lastNewOp = lastIndexOfKind(ops, (kind) => kind !== "-");
	const hunks = [];
	let added = 0;
	let deleted = 0;
	for (const [from, to] of groups) {
		const start = Math.max(0, from - context);
		const end = Math.min(ops.length - 1, to + context);
		const oldStartIndex = oldBefore[start] ?? 0;
		const newStartIndex = newBefore[start] ?? 0;
		const oldLines = (oldBefore[end + 1] ?? 0) - oldStartIndex;
		const newLines = (newBefore[end + 1] ?? 0) - newStartIndex;
		const lines = [];
		for (let index = start; index <= end; index += 1) {
			const op = ops[index];
			if (op === void 0) continue;
			lines.push((op.kind === "=" ? " " : op.kind) + op.text);
			if (op.kind === "+") added += 1;
			if (op.kind === "-") deleted += 1;
		}
		const hunk = {
			oldStart: oldLines === 0 ? oldStartIndex : oldStartIndex + 1,
			oldLines,
			newStart: newLines === 0 ? newStartIndex : newStartIndex + 1,
			newLines,
			lines
		};
		if (beforeNoEol && lastOldOp >= start && lastOldOp <= end) hunk.oldNoEol = true;
		if (afterNoEol && lastNewOp >= start && lastNewOp <= end) hunk.newNoEol = true;
		hunks.push(hunk);
	}
	return {
		hunks,
		added,
		deleted
	};
}
/** Index of the last op satisfying `predicate`, or -1. */
function lastIndexOfKind(ops, predicate) {
	for (let index = ops.length - 1; index >= 0; index -= 1) {
		const kind = ops[index]?.kind;
		if (kind !== void 0 && predicate(kind)) return index;
	}
	return -1;
}
/**
* Quote one whole `a/<path>` / `b/<path>` token for a `---`/`+++` patch header.
*
* `git apply` reads an UNQUOTED header path literally up to the first TAB/CR
* and to the end of the line at LF: a repo path like `a\tb.txt` would name
* `a` (a DIFFERENT file — and `git apply -R` would happily rewrite it), and a
* path with LF would end the header line early. Git's own `quote_c_style`
* wraps such a name in double quotes and escapes the bytes; `git apply`
* unquotes it back to the exact path. Ordinary UTF-8 names (CJK, spaces) keep
* their old, unquoted spelling, so existing patches stay byte-identical.
*
* Escapes mirror git's unquote table: `\t`, `\n`, `\r`, `\"`, `\\`, and a
* three-digit octal for every other C0 control byte / DEL.
*
* @param prefix - `'a'` for the old side, `'b'` for the new side.
* @param displayPath - repo-relative path, as the panel shows it.
*/
function cQuotePatchPath(prefix, displayPath) {
	const token = `${prefix}/${displayPath}`;
	let quote = false;
	for (let index = 0; index < token.length; index += 1) {
		const code = token.charCodeAt(index);
		if (code < 32 || code === 127 || code === 34 || code === 92) {
			quote = true;
			break;
		}
	}
	if (!quote) return token;
	let escaped = "\"";
	for (let index = 0; index < token.length; index += 1) {
		const code = token.charCodeAt(index);
		escaped += code === 9 ? "\\t" : code === 10 ? "\\n" : code === 13 ? "\\r" : code === 34 ? "\\\"" : code === 92 ? "\\\\" : code < 32 || code === 127 ? `\\${code.toString(8).padStart(3, "0")}` : token.charAt(index);
	}
	return `${escaped}"`;
}
/**
* Serialize one hunk as a patch `git apply` accepts (and `git apply -R` undoes).
*
* The `@@ -a,b +c,d @@` counts are always written out — git accepts the elided
* `,1` and `,-0` spellings, but a reviewer reading a log is better served by the
* explicit form, and one spelling means one code path to test.
*
* @param displayPath - repo-relative path, as the panel shows it.
* @param hunk - one hunk of {@link diffText}.
*/
function hunkPatch(displayPath, hunk) {
	const out = [
		`--- ${cQuotePatchPath("a", displayPath)}`,
		`+++ ${cQuotePatchPath("b", displayPath)}`,
		`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`
	];
	const markers = /* @__PURE__ */ new Set();
	if (hunk.oldNoEol === true) {
		const at = lastLineOfSide(hunk.lines, "-");
		if (at >= 0) markers.add(at);
	}
	if (hunk.newNoEol === true) {
		const at = lastLineOfSide(hunk.lines, "+");
		if (at >= 0) markers.add(at);
	}
	for (let index = 0; index < hunk.lines.length; index += 1) {
		out.push(hunk.lines[index] ?? "");
		if (markers.has(index)) out.push("\\ No newline at end of file");
	}
	return `${out.join("\n")}\n`;
}
/**
* Index of the last line in `lines` that belongs to the old side (`tag` is `'-'`)
* or the new side (`tag` is `'+'`); context lines belong to both.
*/
function lastLineOfSide(lines, tag) {
	for (let index = lines.length - 1; index >= 0; index -= 1) {
		const head = lines[index]?.charAt(0);
		if (head === " " || head === tag) return index;
	}
	return -1;
}
/**
* Serialize a WHOLE file comparison as ONE patch (one header, every hunk).
*
* "Revert everything this session did to this file" is `git apply -R` of the
* file's complete diff, and that is a single write instead of one write per
* hunk. Concatenating `hunkPatch` output would also apply (git tolerates the
* repeated headers and re-anchors each block by offset), but it says the same
* file begins twice and depends on offset guessing — a real unified diff names
* the file once and lets git place every hunk against one picture.
*
* Verified against git 2.x: the result reverse-applies to a file whose content
* is `hunks`' new side, and leaves it byte-identical to the old side.
*
* @param displayPath - repo-relative path, as the panel shows it.
* @param hunks - every hunk of the comparison, in ascending order.
* @returns the patch, or '' when there is nothing to write (no hunks).
*/
function filePatch(displayPath, hunks) {
	if (hunks.length === 0) return "";
	const out = [`--- ${cQuotePatchPath("a", displayPath)}`, `+++ ${cQuotePatchPath("b", displayPath)}`];
	for (const hunk of hunks) {
		out.push(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`);
		const markers = /* @__PURE__ */ new Set();
		if (hunk.oldNoEol === true) {
			const at = lastLineOfSide(hunk.lines, "-");
			if (at >= 0) markers.add(at);
		}
		if (hunk.newNoEol === true) {
			const at = lastLineOfSide(hunk.lines, "+");
			if (at >= 0) markers.add(at);
		}
		for (let index = 0; index < hunk.lines.length; index += 1) {
			out.push(hunk.lines[index] ?? "");
			if (markers.has(index)) out.push("\\ No newline at end of file");
		}
	}
	return `${out.join("\n")}\n`;
}
/**
* Map a scan entry onto the panel's vocabulary.
*
* `?` means "git does not track this path yet", which for a review panel is
* exactly a new file — the same thing `A` says for a staged addition.
*/
function panelStatus(status) {
	return status === "?" ? "A" : status;
}
/** The wire summary of one retained turn (see {@link SessionTurnSummary}). */
function turnSummaryOf(delta) {
	return {
		turn: delta.turn,
		endedAt: delta.at,
		fileCount: delta.files.length,
		files: delta.files,
		added: delta.added,
		deleted: delta.deleted,
		cached: delta.cached,
		...delta.reason === void 0 ? {} : { reason: delta.reason },
		...delta.truncated === true ? { truncated: true } : {}
	};
}
/** Why a coalesced close has no rows (see `closeTurn`, review S-23). */
function coalescedTurnReason(turns) {
	return `turn boundaries ${turns.join(", ")} coalesced before a scan could attribute them separately; their changes are not assigned to any one turn`;
}
/** Text of one read result, with "nothing usable transferred" folded into null. */
function turnSideOf(read) {
	const binary = read.binary === true;
	const truncated = read.truncated === true;
	return {
		text: read.absent || binary || truncated ? null : read.text,
		binary,
		truncated,
		known: !binary && !truncated
	};
}
/** Grace added to an exec budget before the watchdog gives up on it. */
const WATCHDOG_GRACE_MS = 5e3;
/** Sentinel for "the host call never came back". */
const WATCHDOG_FIRED = "watchdog-fired";
/**
* Per-file budget for the ONE read a click asks for (`diff`).
*
* A scan compares hundreds of paths and stays at 256 KiB; a single file the user
* asked to review is a different trade — 2 MiB is enough for the large sources
* a monorepo carries. Its base64 reply is ≈2.7 MB, so `readPaths` raises this
* call's exec output cap to cover it (see `readOutputCap`); a reply that is cut
* anyway is reported as `truncated`, never diffed from half its bytes.
*/
const DIFF_MAX_FILE_BYTES = 2 * 1024 * 1024;
/** The single-file read budget, as `readPaths` wants it. */
const DIFF_LIMITS = {
	perFile: DIFF_MAX_FILE_BYTES,
	total: DIFF_MAX_FILE_BYTES
};
/**
* Budget for ONE completed turn's **per-file hunks and reverse patches**.
*
* What it counts (and what it deliberately does NOT): the sum of every served
* file patch plus the hunk line bodies. The two FULL texts per record (`before`
* and `after`) and the `turnAfter` snapshot are not counted — they are what the
* staleness proof compares against, and they are already bounded by the scan
* caps (≲256 KiB/file, 8 MiB/turn for `after` plus the same order for `before`
* and the snapshot). So the real resident cost is this budget PLUS those texts
* (bounded per turn by the scan caps; retained turns share most strings by
* reference, so true residency sits well below the nominal sum, and patch
* text across the whole retained history is separately capped at
* {@link MAX_TURN_HISTORY_BYTES}), which is why the copy says
* "patches and hunk text" rather than "the turn's contents".
*
* The turn view keeps a comparison per changed file for each RETAINED turn
* (that is what `turnDiff` serves without re-reading the remote); how many
* turns are retained is bounded separately (see
* {@link MAX_TURN_HISTORY_TURNS}). 4 MiB fits a large refactor's patches;
* crossing it disables per-turn hunks for the rest of the session (see
* {@link Ledger.turnDisabled}) rather than thrashing the budget.
*/
const MAX_TURN_PATCH_BYTES = 4 * 1024 * 1024;
/**
* Patch-byte budget across ALL retained turns (current delta included).
*
* Counted in the same unit the per-turn budget uses — each delta's patch plus
* hunk-line bytes ({@link TurnDelta.bytes}) — so the resident patch text of
* the whole history stays near 24 MiB worst case. Eviction runs only at
* rotation (a new turn closing) and always drops the OLDEST turn first; the
* current (latest) turn is never evicted by this budget, however large it is.
*/
const MAX_TURN_HISTORY_BYTES = 24 * 1024 * 1024;
/**
* Trim a newest-first turn history to the retention budgets.
*
* Pure so the gates can pin the eviction rule without a host: the history is
* cut from its OLDEST end (the tail) until both the turn count (current turn
* included) and the byte total (current turn's bytes included) fit. The
* current turn itself is never in the list being trimmed, so it cannot be
* evicted here — even when it alone exceeds the byte budget.
*
* @param history - previous turns' deltas, newest first.
* @param currentBytes - patch bytes of the current (latest) delta.
* @param maxTurns - retained turns in total, current included.
* @param maxBytes - patch-byte budget across all retained turns.
* @returns the surviving history, still newest first (a fresh array).
*/
function trimTurnHistory(history, currentBytes, maxTurns = 5, maxBytes = MAX_TURN_HISTORY_BYTES) {
	const kept = [...history];
	let total = currentBytes;
	for (const delta of kept) total += delta.bytes;
	const maxHistory = Math.max(0, maxTurns - 1);
	while (kept.length > 0 && (kept.length > maxHistory || total > maxBytes)) {
		const dropped = kept.pop();
		if (dropped === void 0) break;
		total -= dropped.bytes;
	}
	return kept;
}
/**
* Bounds of the self-heal window (see {@link selfHealMaxAge}).
*
* The floor is a measured small repository: `git status -uno` answers in ~0.1s
* there, so 5s of staleness is already a large win over the old flat 30s — and
* the probe has been observed to take 30–60s to surface a manual edit when only
* the turn boundary and the 3/15/30s client polls apply.
*
* The ceiling is the OLD fixed value on purpose: it is what keeps the panel from
* turning into a status loop on a huge checkout (the reference monorepo answers
* in ~1.7s, i.e. a 6.8s window — still 4x its own cost, never lower for bigger
* trees).
*/
const SELF_HEAL_MIN_MS = 5e3;
const SELF_HEAL_MAX_MS = 3e4;
/**
* How many scan durations the panel may wait before re-scanning.
*
* Self-heal is a POLL backstop, not a live watch: waiting the cost of about four
* `git status -uno` runs keeps the added load proportional to what the probe can
* afford, instead of one scan per client poll.
*/
const SELF_HEAL_FACTOR = 4;
/**
* How stale the ledger may get before a *poll* re-scans it.
*
* Self-tuning: the host has no idea whether this session sits in a 50-file
* repository or a monorepo, and the same 30s window is either 300x the scan cost
* (small tree: the user waits half a minute to see a manual edit) or about right
* (AOSP: still 17x). Four times the LAST tracked scan, clamped to
* [{@link SELF_HEAL_MIN_MS}, {@link SELF_HEAL_MAX_MS}].
*
* An unknown / failed measurement falls back to the old ceiling, so a Host that
* has not scanned anything yet behaves exactly as before.
*
* @param scanMs - Duration of the last successful tracked scan, in ms.
*/
function selfHealMaxAge(scanMs) {
	if (scanMs === void 0 || !Number.isFinite(scanMs) || scanMs < 0) return SELF_HEAL_MAX_MS;
	const scaled = Math.round(scanMs * SELF_HEAL_FACTOR);
	return Math.min(SELF_HEAL_MAX_MS, Math.max(SELF_HEAL_MIN_MS, scaled));
}
/** POSIX join — `node:path` would apply Windows semantics on the host. */
function posixJoin(base, rel) {
	if (rel.startsWith("/")) return rel;
	const left = base.endsWith("/") ? base.slice(0, -1) : base;
	const right = rel.startsWith("./") ? rel.slice(2) : rel;
	return right === "" ? left : `${left}/${right}`;
}
/** The inverse of {@link posixJoin} for a path under `root`; '' when it is not. */
function displayUnder(root, path) {
	const base = root.endsWith("/") ? root : `${root}/`;
	return path.startsWith(base) ? path.slice(base.length) : "";
}
/**
* Whether two reads prove the file did not move between them.
*
* The last resort for a path whose bytes never crossed the wire (over the size
* cap, or binary): mtime and size are all that is left, and requiring BOTH keeps
* the claim honest. mtime has one-second resolution, so an edit inside the same
* second as the read is invisible here — which is why this is only ever used
* where a content comparison is impossible.
*/
function sameStat(before, after) {
	if (before === void 0 || after === void 0) return false;
	if (before.mtime === void 0 || after.mtime === void 0) return false;
	if (before.size === void 0 || after.size === void 0) return false;
	return before.mtime === after.mtime && before.size === after.size;
}
/**
* Output cap a read reply needs, in characters, for its raw-content budget.
*
* `readWorktreeCommand`/`readHeadCommand` ship content as base64 (4/3 the raw
* bytes) after one `@@RVS-FILE` header per requested path, and the pool's
* default stdout cap is 2 MiB. A scan's raw budget is 8 MiB — about 10.7 MB of
* base64 — so a read MUST raise the per-call cap to cover its own worst case,
* or the pool silently cuts the tail (review M-01). The bound below: base64 of
* `total` bytes (with padding per block), a generous per-path header budget
* (token + flag + mtime/size digits + newline) and the wrapper's `RV_PID=`
* line. Overestimating only lets the pool accumulate more; underestimating is
* what let the truncation happen.
*/
function readOutputCap(paths, total) {
	let pathBytes = 0;
	for (const path of paths) pathBytes += Buffer.byteLength(path, "utf8");
	return Math.ceil(total * 4 / 3) + 128 * paths.length + 2 * pathBytes + 4096;
}
var SessionChanges = class {
	ledgers = /* @__PURE__ */ new Map();
	deps;
	disposed = false;
	constructor(deps) {
		this.deps = deps;
	}
	/** Open (or reuse) the ledger for one session at the start of a turn. */
	beginTurn(target) {
		if (this.disposed) return;
		const ledger = this.ensure(target);
		if (ledger === void 0) return;
		if (!ledger.baselineTaken) this.schedule(ledger);
	}
	/** Refresh the ledger at the end of a turn. */
	endTurn(target, turn) {
		if (this.disposed) return;
		const ledger = this.ensure(target);
		if (ledger === void 0) return;
		const advanced = turn > ledger.turn;
		ledger.turn = Math.max(ledger.turn, turn);
		if (advanced) ledger.pendingClose.push(turn);
		this.schedule(ledger);
	}
	/** The current summary for one session, or null when it has no ledger. */
	summary(sessionId) {
		const ledger = this.ledgers.get(sessionId);
		if (ledger === void 0) return null;
		const unavailable = ledger.unavailable ?? (ledger.untrackedFailure === void 0 ? void 0 : `new-file scan unavailable: ${ledger.untrackedFailure} (use the refresh button to retry)`);
		const excludedDirs = this.excludedDirs();
		return {
			alias: ledger.alias,
			root: ledger.root,
			turn: ledger.turn,
			files: ledger.files,
			added: ledger.added,
			deleted: ledger.deleted,
			at: ledger.at,
			...excludedDirs.length === 0 ? {} : { excludedDirs },
			pending: ledger.untrackedJob !== void 0 || ledger.pending && ledger.files.length > 0,
			...ledger.truncated === true ? { truncated: true } : {},
			...unavailable === void 0 ? {} : { unavailable },
			...ledger.turnDelta === void 0 ? {} : { turnView: {
				turn: ledger.turnDelta.turn,
				files: ledger.turnDelta.files,
				added: ledger.turnDelta.added,
				deleted: ledger.turnDelta.deleted,
				at: ledger.turnDelta.at,
				cached: ledger.turnDelta.cached,
				...ledger.turnDelta.reason === void 0 ? {} : { reason: ledger.turnDelta.reason },
				...ledger.turnDelta.truncated === true ? { truncated: true } : {},
				...ledger.turnDelta.provisional && !ledger.untrackedGivenUp ? { pending: true } : {}
			} },
			...ledger.turnDelta === void 0 ? {} : { turns: [turnSummaryOf(ledger.turnDelta), ...ledger.turnHistory.map(turnSummaryOf)] }
		};
	}
	/**
	* Compare one listed file across the whole session.
	*
	* The `before` side comes from the session baseline, which never moves. The
	* `after` side is read from the host on every call rather than replayed from
	* the last scan: a revert, a save from the editor or a shell command all
	* change the file between scans, and replaying a cached copy against a fresh
	* buffer is exactly how the painted lines end up at the wrong places.
	*
	* This is the ONE read a user asks for by clicking a row, so it is allowed a
	* larger per-file budget than a scan (`DIFF_MAX_FILE_BYTES`): a file the list
	* had to withhold as "too large" can still be reviewed and reverted here,
	* while a scan stays cheap. A withheld HEAD side is retaken at that budget
	* (git has the bytes); a withheld BASELINE side is not — that snapshot
	* described the session's own starting point and cannot be reconstructed, so
	* the file stays display-only rather than guessing a wrong reverse.
	*
	* @param sessionId - live session owning the ledger.
	* @param path - the file's remote absolute path (as listed in the summary).
	* @returns hunks for decorations, or null when the session/file is unknown.
	*/
	async diff(sessionId, path) {
		const ledger = this.ledgers.get(sessionId);
		if (ledger === void 0) return null;
		const record = ledger.records.get(path);
		if (record === void 0) return null;
		const status = record.status;
		let afterText = record.after;
		let binary = record.binary;
		let truncated = record.truncated;
		const fresh = await this.readPaths(ledger, [record.display], "worktree", DIFF_LIMITS);
		if (ledger.disposed) return null;
		if (!fresh.complete) {
			if (binary) return {
				kind: "binary",
				path,
				display: record.display,
				hunks: [],
				...status === void 0 ? {} : { status }
			};
			return {
				kind: "text",
				path,
				display: record.display,
				hunks: [],
				truncated: true,
				...status === void 0 ? {} : { status }
			};
		}
		const side = fresh.reads.get(record.display);
		let afterWithheld = false;
		if (side !== void 0) {
			binary = side.binary;
			truncated = side.truncated;
			afterText = side.absent ? null : side.text;
			if (afterText === null && !side.absent && !side.binary) afterText = record.after;
			afterWithheld = side.truncated === true;
		}
		if (binary) return {
			kind: "binary",
			path,
			display: record.display,
			hunks: [],
			...status === void 0 ? {} : { status }
		};
		let beforeText = record.before;
		let beforeWithheld = record.beforeWithheld;
		if (beforeText === null && record.beforeFrom === "head") {
			const headPath = record.oldPath ?? record.display;
			const head = await this.readPaths(ledger, [headPath], "head", DIFF_LIMITS);
			if (ledger.disposed) return null;
			const headSide = head.complete ? head.reads.get(headPath) : void 0;
			beforeText = headSide?.text ?? null;
			beforeWithheld = headSide === void 0 || headSide.truncated === true || headSide.binary === true;
		}
		if (beforeWithheld) return afterText === null ? {
			kind: "missing",
			path,
			display: record.display,
			hunks: [],
			truncated: true,
			...status === void 0 ? {} : { status }
		} : {
			kind: "text",
			path,
			display: record.display,
			hunks: [],
			truncated: true,
			...status === void 0 ? {} : { status }
		};
		if (afterWithheld) return {
			kind: "text",
			path,
			display: record.display,
			hunks: [],
			truncated: true,
			...status === void 0 ? {} : { status }
		};
		const result = diffText(beforeText ?? "", afterText ?? "");
		/**
		* The reverse patch exists only when the comparison is complete and has an
		* old side. A whole-file creation has no old side: its reverse is "delete the
		* file", which a patch cannot express (the client uses
		* `RemoteChangedFile.revert` for that case instead). Withheld bytes are not
		* evidence either, so a truncated after side gets no patch — the client's
		* undo path then refuses (`changes.undoMissing`) instead of guessing.
		*/
		const reverse = beforeText !== null && !truncated ? filePatch(record.display, result.hunks) : "";
		const hunks = result.hunks.map((hunk) => ({
			oldStart: hunk.oldStart,
			oldCount: hunk.oldLines,
			newStart: hunk.newStart,
			newCount: hunk.newLines,
			heading: "",
			lines: hunk.lines,
			patch: reverse === "" ? "" : hunkPatch(record.display, hunk)
		}));
		if (hunks.length === 0) {
			/**
			* Both sides were READ and compared, so "no hunks" means the file is back
			* at its session baseline (the change was reverted, or an identical byte
			* round-trip). That is NOT "missing": the panel shows `missing` as "the
			* remote cannot read this file", and saying that about a file the host
			* just read is a lie that also hides "your change is gone". A withheld
			* side (null) keeps `missing` — there is genuinely nothing to compare.
			*/
			/**
			* 判定只看**改后那一侧读到了**：新建的空文件 before 是 null（不存在），after
			* 读到 `''`，零 hunk 是"读到了、只是没有内容"，不是"读不到"。老条件要求两侧
			* 都非 null，于是会话新建的空文件被报成 `missing`，面板显示「远端读不到」
			* （审核 NIT-1）。
			*/
			if (afterText !== null) return {
				kind: "text",
				path,
				display: record.display,
				hunks: [],
				...status === void 0 ? {} : { status }
			};
			return {
				kind: "missing",
				path,
				display: record.display,
				hunks: [],
				...status === void 0 ? {} : { status }
			};
		}
		return {
			kind: "text",
			path,
			display: record.display,
			hunks,
			...reverse === "" ? {} : { patch: reverse },
			...status === void 0 ? {} : { status },
			...truncated ? { truncated: true } : {}
		};
	}
	/**
	* One file's comparison for one COMPLETED turn — the most recent one by
	* default, or the retained turn a `turn` argument names.
	*
	* Same shape as {@link diff} (the editor paints both the same way), but the
	* "before" side is the previous turn's close instead of the session baseline.
	* The hunks are served from the turn delta's cache, so this call costs NO
	* remote work in the common case — but a cached comparison is only worth
	* showing while it still describes the disk. That is why the `after` side is
	* read back here and compared with the cached text FIRST: if the file moved on
	* after the turn closed (a later save, a terminal command, an agent), the
	* answer is `stale` and the client falls back to the session view instead of
	* painting line numbers that no longer exist.
	*
	* @param sessionId - live session owning the ledger.
	* @param path - the file's remote absolute path (as listed in `turnView.files`).
	* @param turn - absolute turn number to serve; omitted = the latest completed
	*   turn (the only behaviour an older client knows). A turn that is no longer
	*   retained answers `unavailable`, never a neighbouring turn's comparison.
	* @returns hunks for decorations, `unavailable`/`stale` with a reason, or null
	*   when the session itself is unknown.
	*/
	async turnDiff(sessionId, path, turn) {
		const ledger = this.ledgers.get(sessionId);
		if (ledger === void 0) return null;
		const delta = turn === void 0 ? ledger.turnDelta : [ledger.turnDelta, ...ledger.turnHistory].find((candidate) => candidate?.turn === turn);
		const display = delta?.records.get(path)?.display ?? displayUnder(ledger.root, path);
		if (delta === void 0) return {
			kind: "unavailable",
			path,
			display,
			hunks: [],
			reason: turn === void 0 ? "no turn has closed since this session started" : `turn ${turn} is not retained (only the most recent 5 completed turns are kept)`
		};
		if (!delta.cached) return {
			kind: "unavailable",
			path,
			display,
			hunks: [],
			reason: delta.reason ?? "per-turn change contents are not cached for this session"
		};
		const record = delta.records.get(path);
		if (record === void 0) return {
			kind: "unavailable",
			path,
			display,
			hunks: [],
			reason: `this file is not part of turn ${delta.turn}'s change set`
		};
		const status = record.status;
		if (record.binary) return {
			kind: "binary",
			path,
			display: record.display,
			hunks: [],
			...status === void 0 ? {} : { status }
		};
		if (record.oversized) return {
			kind: "unavailable",
			path,
			display: record.display,
			hunks: [],
			reason: "the bytes of this file were withheld by the size cap, so there is no line-level comparison",
			...status === void 0 ? {} : { status }
		};
		/**
		* Verify the cache against the disk before serving it.
		*
		* A failed read is NOT "unchanged": without evidence the honest answer is
		* `unavailable` (no palatable guess). A binary or cap-truncated read proves
		* the bytes moved on after the turn closed, which is exactly `stale`.
		*/
		const fresh = await this.readPaths(ledger, [record.display], "worktree", DIFF_LIMITS);
		if (ledger.disposed) return null;
		const side = fresh.complete ? fresh.reads.get(record.display) : void 0;
		if (side === void 0) return {
			kind: "unavailable",
			path,
			display: record.display,
			hunks: [],
			reason: "the file could not be read back from the host, so the turn comparison cannot be verified",
			...status === void 0 ? {} : { status }
		};
		const current = turnSideOf(side);
		if (current.binary || current.truncated) return {
			kind: "stale",
			path,
			display: record.display,
			hunks: [],
			reason: current.binary ? "the file has become binary since the turn closed" : "the file has grown past the read budget since the turn closed",
			...status === void 0 ? {} : { status }
		};
		if (current.text !== record.after) return {
			kind: "stale",
			path,
			display: record.display,
			hunks: [],
			reason: "the file was modified after the turn closed",
			...status === void 0 ? {} : { status }
		};
		const hunks = record.hunks.map((hunk) => ({
			oldStart: hunk.oldStart,
			oldCount: hunk.oldLines,
			newStart: hunk.newStart,
			newCount: hunk.newLines,
			heading: "",
			lines: hunk.lines,
			patch: record.filePatch === "" ? "" : hunkPatch(record.display, hunk)
		}));
		return {
			kind: "text",
			path,
			display: record.display,
			hunks,
			...record.filePatch === "" ? {} : { patch: record.filePatch },
			...status === void 0 ? {} : { status }
		};
	}
	/** Resolve once every queued refresh has settled, including coalesced work. */
	async settled() {
		for (let guard = 0; guard < 100; guard += 1) {
			await Promise.all([...this.ledgers.values()].map((ledger) => ledger.queue));
			const jobs = [...this.ledgers.values()].map((ledger) => ledger.untrackedJob).filter((job) => job !== void 0);
			if (jobs.length > 0) await Promise.all(jobs);
			if (![...this.ledgers.values()].some((ledger) => ledger.pending || ledger.untrackedJob !== void 0)) return;
		}
	}
	/** Drop one session's ledger. */
	forget(sessionId) {
		const ledger = this.ledgers.get(sessionId);
		if (ledger === void 0) return;
		this.ledgers.delete(sessionId);
		ledger.disposed = true;
	}
	/** Release every ledger (plugin unmount). */
	dispose() {
		this.disposed = true;
		for (const sessionId of [...this.ledgers.keys()]) this.forget(sessionId);
	}
	/**
	* Force a fresh pass, ignoring the untracked cadence.
	*
	* The panel's refresh button calls this: the cadence exists so a slow scan
	* does not run on every turn, but "I clicked refresh" means the user wants
	* the truth now — including files that appeared seconds ago.
	*/
	rescan(sessionId) {
		const ledger = this.ledgers.get(sessionId);
		if (ledger === void 0 || ledger.disposed) return;
		if (ledger.untrackedGivenUp) {
			ledger.untrackedGivenUp = false;
			this.warn("manual refresh re-arms the untracked scan for this session");
		}
		ledger.untrackedAt = 0;
		ledger.untrackedMs = void 0;
		this.schedule(ledger);
	}
	/**
	* Self-heal a ledger whose data has gone stale.
	*
	* The panel polls `list`, and a poll is the one moment we know a human is
	* looking at the answer. If the data is older than the window, re-scan — so a
	* turn boundary this Host never delivered costs a few seconds of staleness
	* instead of a manual refresh.
	*
	* The window is ADAPTIVE ({@link selfHealMaxAge}): four times the last tracked
	* scan, clamped to 5–30s. A small repository therefore surfaces a manual edit
	* (one with no turn event behind it) within seconds instead of the old fixed
	* half minute, while a monorepo keeps the old ceiling. The two `false` paths —
	* a scan already running, and data that is still fresh — are unchanged.
	*
	* @param maxAgeMs - explicit window; callers that know better (and the checks)
	*   override the adaptive default and keep the old semantics exactly.
	* @returns whether a refresh was queued.
	*/
	touch(sessionId, maxAgeMs) {
		const ledger = this.ledgers.get(sessionId);
		if (ledger === void 0 || ledger.disposed || ledger.pending) return false;
		const windowMs = maxAgeMs ?? selfHealMaxAge(ledger.scanMs);
		if (ledger.at > 0 && Date.now() - ledger.at < windowMs) return false;
		this.schedule(ledger);
		return true;
	}
	/**
	* Point one ledger at a subdirectory of the session root.
	*
	* This is the Source Control panel's "repository directory": an explicit
	* choice by the user, and therefore the authority whenever it is set. The
	* automatic one-level probe is only a fallback for a container workspace that
	* holds exactly one repository.
	*
	* @param subdir - workspace-relative directory, or undefined for the session
	*   root itself. Absolute paths and `..` are refused: they would move the
	*   ledger outside the workspace it was created for.
	*/
	useRepoSubdir(sessionId, subdir) {
		const ledger = this.ledgers.get(sessionId);
		if (ledger === void 0 || ledger.disposed) return;
		const clean = normalizeRepoSubdir(subdir);
		if (clean === ledger.subdir) return;
		if (clean !== "" && clean === ledger.missingSubdir) return;
		ledger.subdir = clean;
		ledger.root = clean === "" ? ledger.baseRoot : `${ledger.baseRoot}/${clean}`;
		this.resetObservation(ledger);
		this.schedule(ledger);
	}
	/**
	* Forget everything observed against the ledger's previous root.
	*
	* The root is the subject of every fact this ledger holds: the baseline
	* describes that tree, both scans name paths relative to it, and the flags
	* that gate them (`absorbed`, `untrackedGivenUp`) are verdicts about that
	* repository. Moving the root therefore makes the whole observation set
	* meaningless at once — resetting only the ones a caller happened to remember
	* is how the first cut of `useRepoSubdir` forgot `untracked` and `absorbed`,
	* which announced the newly selected repository's PRE-EXISTING untracked
	* files as this session's work (full-file additions, revertible — and a
	* revert of an untracked file destroys a copy git never had).
	*
	* One entry point on purpose: a field added later belongs here by default,
	* instead of needing every root-move path to be found again.
	*/
	resetObservation(ledger) {
		ledger.baseline = void 0;
		ledger.baselineTaken = false;
		ledger.absorbed = false;
		ledger.adoptedSubdir = false;
		ledger.belowCandidatesUnavailable = void 0;
		ledger.repoPrefix = "";
		ledger.missingSubdir = void 0;
		ledger.tracked = [];
		ledger.untracked = void 0;
		ledger.untrackedTruncated = false;
		ledger.untrackedAt = 0;
		ledger.untrackedMs = void 0;
		ledger.scanMs = void 0;
		ledger.untrackedGivenUp = false;
		ledger.untrackedFailure = void 0;
		ledger.files = [];
		ledger.records = /* @__PURE__ */ new Map();
		ledger.added = 0;
		ledger.deleted = 0;
		ledger.truncated = void 0;
		ledger.at = 0;
		ledger.unavailable = void 0;
		ledger.startedAt = Date.now();
		ledger.pendingClose = [];
		ledger.turnAfter = void 0;
		ledger.turnAfterTruncated = false;
		ledger.turnDelta = void 0;
		ledger.turnHistory = [];
		ledger.turnBefore = void 0;
		ledger.turnBeforeTruncated = false;
		ledger.turnProvisional = false;
	}
	/**
	* Resolve (or rebind) the ledger for one session from its CURRENT cwd.
	*
	* The cwd is re-resolved on every turn boundary instead of once per session: a
	* session can change its working directory mid-conversation (a workspace
	* switch, `working-directory.set`), and a ledger pinned to the first binding
	* then keeps answering "what did this session change" about a tree the session
	* is no longer working in — and points file-open and undo at it.
	*
	* Rebinding happens IN PLACE rather than forget+create: the panel keeps its
	* identity and `turn` counter (no null-summary flicker) and one
	* `resetObservation()` drops every fact that belonged to the previous root, so
	* the field list stays in that one method. C1's root-snapshot guards in
	* `refresh`/`publish`/`kickUntracked`/`absorbPreExisting` are exactly what makes
	* this safe while a scan of the old root is still in flight.
	*/
	ensure(target) {
		if (target.cwd.trim() === "") return void 0;
		let route;
		try {
			route = this.deps.worlds.routeDir(target.cwd);
		} catch {
			this.forget(target.sessionId);
			return;
		}
		if (route.kind !== "remote") {
			this.forget(target.sessionId);
			return;
		}
		const root = route.remotePath.length > 1 && route.remotePath.endsWith("/") ? route.remotePath.replace(/\/+$/, "") : route.remotePath;
		const existing = this.ledgers.get(target.sessionId);
		if (existing !== void 0 && !existing.disposed && existing.root !== "") {
			existing.cwd = target.cwd;
			if (existing.routeId === route.id && existing.baseRoot === root && existing.alias === route.alias) return existing;
			this.warn(`session working directory moved to ${route.alias}:${root}; re-observing the new binding`);
			existing.routeId = route.id;
			existing.alias = route.alias;
			existing.baseRoot = root;
			existing.subdir = "";
			existing.root = root;
			this.resetObservation(existing);
			return existing;
		}
		const ledger = {
			sessionId: target.sessionId,
			cwd: target.cwd,
			routeId: route.id,
			alias: route.alias,
			root,
			baseline: void 0,
			baselineTaken: false,
			untrackedGivenUp: false,
			untrackedFailure: void 0,
			startedAt: Date.now(),
			absorbed: false,
			adoptedSubdir: false,
			belowCandidatesUnavailable: void 0,
			baseRoot: root,
			subdir: "",
			repoPrefix: "",
			missingSubdir: void 0,
			tracked: [],
			untracked: void 0,
			untrackedTruncated: false,
			untrackedAt: 0,
			untrackedMs: void 0,
			scanMs: void 0,
			untrackedJob: void 0,
			turn: 0,
			files: [],
			records: /* @__PURE__ */ new Map(),
			added: 0,
			deleted: 0,
			truncated: void 0,
			at: 0,
			unavailable: void 0,
			pending: false,
			queue: Promise.resolve(),
			dirty: false,
			pendingClose: [],
			turnAfter: void 0,
			turnAfterTruncated: false,
			turnDelta: void 0,
			turnHistory: [],
			turnBefore: void 0,
			turnBeforeTruncated: false,
			turnProvisional: false,
			turnDisabled: void 0,
			publishSeq: 0,
			disposed: false
		};
		this.ledgers.set(target.sessionId, ledger);
		return ledger;
	}
	/** Queue a refresh, coalescing bursts (a turn can end while one is running). */
	schedule(ledger) {
		if (ledger.disposed) return;
		if (ledger.pending) {
			ledger.dirty = true;
			return;
		}
		ledger.pending = true;
		ledger.queue = ledger.queue.then(() => this.refresh(ledger)).catch((error) => this.warn(`refresh failed: ${messageOf(error)}`)).finally(() => {
			ledger.pending = false;
			if (ledger.dirty && !ledger.disposed) {
				ledger.dirty = false;
				this.schedule(ledger);
			}
		});
	}
	/**
	* One refresh: the cheap scan first, then the slow one in the background.
	*
	* The split is not cosmetic. On the reference monorepo `git status -uno`
	* answers in ~3s while `git ls-files --others` needs over a minute, so a
	* single sequential refresh would leave the panel empty for that whole
	* minute even though the tracked changes were known after three seconds.
	* Phase one publishes, phase two adds the new files when (and if) it lands.
	*/
	async refresh(ledger) {
		if (ledger.disposed || ledger.root === "") return;
		const scanStartedAt = Date.now();
		const rootAtScan = ledger.root;
		const scanned = await this.scanTracked(ledger);
		if (ledger.disposed) return;
		if (scanned === void 0) {
			if (ledger.root === rootAtScan) ledger.at = Date.now();
			return;
		}
		if (ledger.root !== scanned.root) return;
		ledger.scanMs = Math.max(0, Date.now() - scanStartedAt);
		ledger.tracked = scanned.entries;
		await this.publish(ledger);
		this.kickUntracked(ledger);
	}
	/**
	* Recompute the panel's list from the scans currently known.
	*
	* @param fromSlowScan - this publish was triggered by the `git ls-files
	*   --others` walk. A turn delta closed before that walk landed is still
	*   provisional: this flag is what lets it be re-derived once the turn's new
	*   files are known (see `correctTurn`).
	*/
	async publish(ledger, fromSlowScan = false) {
		if (ledger.disposed) return;
		const seq = ++ledger.publishSeq;
		const root = ledger.root;
		const merged = /* @__PURE__ */ new Map();
		for (const entry of ledger.tracked) merged.set(entry.path, entry);
		for (const entry of ledger.untracked ?? []) if (!merged.has(entry.path)) merged.set(entry.path, entry);
		const entries = [...merged.values()].sort((left, right) => left.path.localeCompare(right.path));
		const cap = this.deps.maxFiles ?? 500;
		const listed = entries.slice(0, cap);
		const truncated = entries.length > cap || ledger.untrackedTruncated;
		if (!ledger.baselineTaken) {
			const first = await this.readPaths(ledger, listed.map((entry) => entry.path), "worktree");
			if (ledger.disposed || ledger.root !== root) return;
			if (ledger.publishSeq !== seq) return;
			if (!first.complete || listed.length > 0 && listed.some((entry) => !first.reads.has(entry.path))) {
				ledger.unavailable = "file contents could not be read from the host";
				ledger.files = [];
				ledger.records = /* @__PURE__ */ new Map();
				ledger.added = 0;
				ledger.deleted = 0;
				ledger.truncated = truncated ? true : void 0;
				ledger.at = Date.now();
				return;
			}
			ledger.baseline = first.reads;
			ledger.baselineTaken = true;
			ledger.unavailable = void 0;
			ledger.files = [];
			ledger.records = /* @__PURE__ */ new Map();
			ledger.added = 0;
			ledger.deleted = 0;
			ledger.truncated = truncated ? true : void 0;
			ledger.at = Date.now();
			return;
		}
		const baseline = ledger.baseline ?? /* @__PURE__ */ new Map();
		const headPathOf = (entry) => entry.oldPath ?? entry.path;
		const fromHead = listed.filter((entry) => !baseline.has(entry.path) && (entry.oldPath === void 0 || !baseline.has(entry.oldPath))).map((entry) => headPathOf(entry));
		const head = fromHead.length === 0 ? {
			reads: /* @__PURE__ */ new Map(),
			complete: true
		} : await this.readPaths(ledger, fromHead, "head");
		const after = await this.readPaths(ledger, listed.map((entry) => entry.path), "worktree");
		if (ledger.disposed || ledger.root !== root) return;
		if (!head.complete || !after.complete) {
			if (ledger.publishSeq !== seq) return;
			ledger.unavailable = "file contents could not be read from the host";
			ledger.at = Date.now();
			return;
		}
		const records = /* @__PURE__ */ new Map();
		const files = [];
		let added = 0;
		let deleted = 0;
		for (const entry of listed) {
			const fromBaseline = baseline.get(entry.path) ?? (entry.oldPath === void 0 ? void 0 : baseline.get(entry.oldPath));
			const fromHead = head.reads.get(entry.path) ?? (entry.oldPath === void 0 ? void 0 : head.reads.get(entry.oldPath));
			const beforeSide = fromBaseline ?? fromHead;
			const afterSide = after.reads.get(entry.path);
			const before = beforeSide?.text ?? null;
			const afterText = afterSide?.text ?? null;
			const binary = beforeSide?.binary === true || afterSide?.binary === true;
			const fileTruncated = beforeSide?.truncated === true || afterSide?.truncated === true;
			if (beforeSide?.absent === true && afterSide?.absent === true) continue;
			if (!binary && !fileTruncated && before === afterText) continue;
			if ((binary || fileTruncated) && sameStat(beforeSide, afterSide)) continue;
			const oversized = fileTruncated && !binary;
			const revert = !binary && !oversized && beforeSide !== void 0 && !(before === null) ? "patch" : entry.status === "A" ? "delete" : void 0;
			const diff = binary || oversized ? {
				added: 0,
				deleted: 0
			} : diffText(before ?? "", afterText ?? "");
			const status = panelStatus(entry.status);
			const absolute = posixJoin(ledger.root, entry.path);
			records.set(absolute, {
				display: entry.path,
				...entry.oldPath === void 0 ? {} : { oldPath: entry.oldPath },
				path: absolute,
				status,
				before,
				after: afterText,
				binary,
				truncated: fileTruncated,
				beforeWithheld: beforeSide?.truncated === true,
				beforeFrom: fromBaseline !== void 0 ? "baseline" : fromHead !== void 0 ? "head" : "none"
			});
			added += diff.added;
			deleted += diff.deleted;
			files.push({
				path: absolute,
				display: entry.path,
				added: diff.added,
				deleted: diff.deleted,
				...binary ? { binary: true } : {},
				...oversized ? { oversized: true } : {},
				...status === void 0 ? {} : { status },
				...revert === void 0 ? {} : { revert }
			});
		}
		files.sort((left, right) => left.display.localeCompare(right.display));
		if (ledger.root !== root) return;
		if (ledger.publishSeq !== seq) return;
		ledger.records = records;
		ledger.files = files;
		ledger.added = added;
		ledger.deleted = deleted;
		ledger.truncated = truncated ? true : void 0;
		ledger.unavailable = listed.length > 0 && after.reads.size === 0 ? "file contents could not be read from the host" : void 0;
		ledger.at = Date.now();
		if (ledger.pendingClose.length > 0) await this.closeTurn(ledger, root, seq, entries, listed, after.reads, records, truncated);
		else if (fromSlowScan) await this.correctTurn(ledger, root, seq, entries, listed, after.reads, records, truncated);
	}
	/**
	* Close one turn: compute "what did it change" and remember this close as the
	* next turn's starting point.
	*
	* The delta is defined against the PREVIOUS close, not the session baseline, so
	* a file the session changed in turn 1 and left alone in turn 2 must not appear
	* in turn 2's list — otherwise the view says the same work happened twice.
	* That is what `turnAfter` is for: it holds every listed path's text at the
	* moment the previous turn closed, and it is replaced (never merged) here.
	*
	* A failed `after` read leaves the boundary unconsumed, so the next publish
	* retries instead of recording a turn against "nothing".
	*/
	async closeTurn(ledger, root, seq, entries, listed, after, records, truncated) {
		const consumed = ledger.pendingClose.slice();
		if (consumed.length === 0 || ledger.disposed) return;
		if (ledger.turnDisabled !== void 0) {
			ledger.pendingClose = ledger.pendingClose.slice(consumed.length);
			return;
		}
		/**
		* More than one boundary piled up before a publish could look: the state at
		* each intermediate boundary was never observed, so the merged span cannot
		* be attributed to ANY one turn (review S-23). Instead of charging the
		* earlier turn's files to the latest turn, close the latest boundary as an
		* explicitly empty + `truncated` view whose `reason` names the coalesced
		* boundaries. The snapshot still advances, so the next turn is unaffected.
		*/
		const coalesced = consumed.length > 1;
		const turn = consumed[consumed.length - 1];
		const known = ledger.turnAfter;
		const collected = await this.collectTurnSides(ledger, root, seq, listed, after, known);
		if (collected.kind === "retry") return;
		if (collected.kind === "superseded") return;
		/**
		* A previous snapshot cut by the file cap cannot prove that a path MISSING
		* from it was clean — it may simply have been past the cap. Entries that were
		* listed then are still exact, so only the "newcomer = changed this turn"
		* inference is dropped, and the view says it is partial (`truncated`).
		*/
		const partial = ledger.turnAfterTruncated;
		const previousUncorrected = ledger.turnProvisional;
		const capTruncated = truncated || ledger.untrackedGivenUp;
		const built = coalesced ? {
			turn,
			files: [],
			added: 0,
			deleted: 0,
			records: /* @__PURE__ */ new Map(),
			bytes: 0,
			overflow: false,
			incomplete: true
		} : this.buildTurnDelta(root, turn, collected.now, entries, records, known, partial, capTruncated);
		const previous = ledger.turnDelta;
		this.storeTurnDelta(ledger, built, previousUncorrected);
		if (coalesced) {
			const stored = ledger.turnDelta;
			if (stored !== void 0) {
				stored.truncated = true;
				stored.coalesced = true;
				stored.reason = coalescedTurnReason(consumed);
			}
		}
		if (previous !== void 0 && previous.turn !== built.turn) {
			if (previous.provisional) {
				previous.provisional = false;
				previous.truncated = true;
			}
			const current = ledger.turnDelta;
			ledger.turnHistory = trimTurnHistory([previous, ...ledger.turnHistory], current?.cached === true ? current.bytes : 0);
		}
		if (built.overflow) return;
		ledger.turnBefore = known;
		ledger.turnBeforeTruncated = partial;
		ledger.turnProvisional = true;
		/**
		* This close becomes the next turn's starting point. Built from `listed`
		* ONLY: a path that left the dirty list is at its baseline, and the session
		* baseline is exactly what a re-appearance will be compared against — keeping
		* it here would cost a full re-read of every reverted file on every later
		* turn.
		*/
		ledger.turnAfter = this.turnSnapshotOf(listed, collected.now);
		ledger.turnAfterTruncated = coalesced ? true : capTruncated;
		/**
		* Consume exactly the boundaries this close represented. Ones that arrived
		* while `collectTurnSides` was awaiting remain queued for the next publish.
		*/
		ledger.pendingClose = ledger.pendingClose.slice(consumed.length);
	}
	/**
	* Re-derive the CURRENT turn's delta once the slow scan behind it has landed.
	*
	* A turn's new files are discovered by `git ls-files --others`, which runs
	* after the tracked scan by design and can land seconds later. Rebuilding the
	* same turn from the SAME "before" snapshot (kept in `turnBefore`) is what
	* makes those files appear in the turn they belong to instead of in the next
	* one. Guarded against the two ways this could lie: a newer turn boundary
	* (which supersedes this delta) and a root move.
	*/
	async correctTurn(ledger, root, seq, entries, listed, after, records, truncated) {
		const delta = ledger.turnDelta;
		const before = ledger.turnBefore;
		if (!ledger.turnProvisional || delta === void 0) return;
		if (ledger.turnDisabled !== void 0 || ledger.turn !== delta.turn) return;
		const collected = await this.collectTurnSides(ledger, root, seq, listed, after, before);
		if (collected.kind !== "ok") return;
		if (delta.coalesced === true) {
			ledger.turnAfter = this.turnSnapshotOf(listed, collected.now);
			ledger.turnAfterTruncated = truncated;
			ledger.turnProvisional = false;
			delta.provisional = false;
			delta.truncated = true;
			return;
		}
		const partial = ledger.turnBeforeTruncated;
		const built = this.buildTurnDelta(root, delta.turn, collected.now, entries, records, before, partial, truncated);
		this.storeTurnDelta(ledger, built, false);
		ledger.turnProvisional = false;
		if (built.overflow) return;
		const stored = ledger.turnDelta;
		if (stored !== void 0) stored.provisional = false;
		ledger.turnHistory = trimTurnHistory(ledger.turnHistory, ledger.turnDelta?.cached === true ? ledger.turnDelta.bytes : 0);
		ledger.turnAfter = this.turnSnapshotOf(listed, collected.now);
		ledger.turnAfterTruncated = truncated;
	}
	/** Remember one close's sides for the next boundary (see `TurnSideText`). */
	turnSnapshotOf(listed, now) {
		const snapshot = /* @__PURE__ */ new Map();
		for (const entry of listed) {
			const side = now.get(entry.path);
			snapshot.set(entry.path, {
				text: side?.text ?? null,
				known: side?.known ?? false
			});
		}
		return snapshot;
	}
	/**
	* The "after" side of one turn close, in `display` space.
	*
	* Starts from the publish's own reads (every listed path), then reads the paths
	* the PREVIOUS close listed but this publish does not: those left the dirty
	* list (reverted to their baseline, deleted, restored), and without reading
	* them now the revert would be attributed to nobody — "the turn put the file
	* back" would look like "the turn changed nothing".
	*
	* @returns `ok` with the sides; `retry` when a read failed (the caller keeps
	*   the turn boundary for the next publish); `superseded` when a root move or
	*   a newer publish already owns the observation.
	*/
	async collectTurnSides(ledger, root, seq, listed, after, known) {
		if (listed.length > 0 && after.size === 0) return { kind: "retry" };
		const now = /* @__PURE__ */ new Map();
		for (const entry of listed) {
			const side = after.get(entry.path);
			if (side === void 0) return { kind: "retry" };
			now.set(entry.path, turnSideOf(side));
		}
		const vanished = known === void 0 ? [] : [...known.keys()].filter((display) => !now.has(display));
		if (vanished.length === 0) return {
			kind: "ok",
			now
		};
		const reads = await this.readPaths(ledger, vanished, "worktree");
		if (ledger.disposed) return { kind: "superseded" };
		if (ledger.root !== root || ledger.publishSeq !== seq) return { kind: "superseded" };
		if (!reads.complete || reads.reads.size === 0) return { kind: "retry" };
		for (const display of vanished) {
			const side = reads.reads.get(display);
			if (side === void 0) return { kind: "retry" };
			now.set(display, turnSideOf(side));
		}
		return {
			kind: "ok",
			now
		};
	}
	/**
	* Compare one turn's before/after sides into panel rows plus cached hunks.
	*
	* The comparison rules are the ones the whole-session `publish` uses (binary
	* and cap-withheld bytes carry 0/0 counts, a creation has no reverse patch,
	* hunks come from the same Myers implementation), so a row means the same
	* thing in both views.
	*/
	buildTurnDelta(root, turn, now, entries, records, known, partial, capTruncated) {
		const statusOf = /* @__PURE__ */ new Map();
		for (const entry of entries) statusOf.set(entry.path, panelStatus(entry.status));
		const entriesByPath = new Map(entries.map((entry) => [entry.path, entry]));
		const listedPaths = new Set(entries.map((entry) => entry.path));
		const renamedAway = /* @__PURE__ */ new Set();
		for (const entry of entries) if (entry.oldPath !== void 0 && entry.oldPath !== entry.path && !listedPaths.has(entry.oldPath)) renamedAway.add(entry.oldPath);
		const budget = this.deps.turnPatchBytes ?? MAX_TURN_PATCH_BYTES;
		const files = [];
		const turnRecords = /* @__PURE__ */ new Map();
		let added = 0;
		let deleted = 0;
		let bytes = 0;
		let incomplete = partial || capTruncated;
		for (const [display, side] of now) {
			if (renamedAway.has(display)) continue;
			const absolute = posixJoin(root, display);
			const record = records.get(absolute);
			const had = known !== void 0 && known.has(display);
			if (!had && (record === void 0 || partial)) continue;
			const previous = had ? known.get(display) : void 0;
			if (had && previous !== void 0 && previous.known === false) {
				incomplete = true;
				continue;
			}
			const entry = entriesByPath.get(display);
			const prevDisplay = had ? display : entry?.oldPath !== void 0 && known?.has(entry.oldPath) ? entry.oldPath : void 0;
			const prevSide = prevDisplay !== void 0 && prevDisplay !== display ? known?.get(prevDisplay) : previous;
			if (prevDisplay !== void 0 && prevDisplay !== display && prevSide !== void 0 && prevSide.known === false) {
				incomplete = true;
				continue;
			}
			const before = prevDisplay !== void 0 ? prevSide?.text ?? null : record?.before ?? null;
			if (prevDisplay !== void 0 && before === side.text) continue;
			const binary = side.binary || record?.binary === true;
			const oversized = !binary && (side.truncated || record?.truncated === true);
			let fileAdded = 0;
			let fileDeleted = 0;
			let hunks = [];
			let patch = "";
			if (!binary && !oversized) {
				const result = diffText(before ?? "", side.text ?? "");
				fileAdded = result.added;
				fileDeleted = result.deleted;
				hunks = result.hunks;
				patch = before !== null && hunks.length > 0 ? filePatch(display, hunks) : "";
				if (patch !== "") bytes += Buffer.byteLength(patch, "utf8");
				for (const hunk of hunks) for (const line of hunk.lines) bytes += Buffer.byteLength(line, "utf8") + 1;
			}
			added += fileAdded;
			deleted += fileDeleted;
			const status = statusOf.get(display);
			const revert = patch === "" ? void 0 : "patch";
			files.push({
				path: absolute,
				display,
				added: fileAdded,
				deleted: fileDeleted,
				...binary ? { binary: true } : {},
				...oversized ? { oversized: true } : {},
				...status === void 0 ? {} : { status },
				...revert === void 0 ? {} : { revert }
			});
			turnRecords.set(absolute, {
				display,
				path: absolute,
				status,
				binary,
				oversized,
				hunks,
				before,
				after: side.text,
				filePatch: patch
			});
		}
		files.sort((left, right) => left.display.localeCompare(right.display));
		return {
			turn,
			files,
			added,
			deleted,
			records: turnRecords,
			bytes,
			overflow: bytes > budget,
			incomplete
		};
	}
	/**
	* Commit one built delta, degrading honestly when it blew the memory budget.
	*
	* Over budget the statistics are already computed and stay usable, but the
	* per-file hunks and patches are dropped and this session stops computing turn
	* views: keeping a half-filled snapshot would make the NEXT turn compare
	* against texts that belong to an older boundary.
	*/
	storeTurnDelta(ledger, built, uncorrectedPrevious) {
		const truncated = built.incomplete || uncorrectedPrevious;
		if (!built.overflow) {
			ledger.turnDelta = {
				turn: built.turn,
				files: built.files,
				added: built.added,
				deleted: built.deleted,
				at: Date.now(),
				cached: true,
				reason: void 0,
				truncated: truncated ? true : void 0,
				provisional: true,
				records: built.records,
				bytes: built.bytes
			};
			return;
		}
		const reason = `the per-turn patches and hunk text exceed the ${this.deps.turnPatchBytes ?? MAX_TURN_PATCH_BYTES} byte memory budget; turn totals stay available without per-file hunks`;
		ledger.turnDelta = {
			turn: built.turn,
			files: built.files.map((file) => {
				const { revert: _revert, ...rest } = file;
				return rest;
			}),
			added: built.added,
			deleted: built.deleted,
			at: Date.now(),
			cached: false,
			reason,
			truncated: truncated ? true : void 0,
			provisional: false,
			records: /* @__PURE__ */ new Map(),
			bytes: built.bytes
		};
		this.disableTurn(ledger, reason);
	}
	/** Stop computing turn views for this session, saying why (sticky). */
	disableTurn(ledger, reason) {
		if (ledger.turnDisabled !== void 0) return;
		ledger.turnDisabled = reason;
		ledger.turnAfter = void 0;
		ledger.turnAfterTruncated = false;
		ledger.turnBefore = void 0;
		ledger.turnBeforeTruncated = false;
		ledger.turnProvisional = false;
		this.warn(`per-turn view disabled: ${reason}`);
	}
	/**
	* The cheap scan: tracked files whose working-tree bytes differ from the
	* index (1.4s measured on the reference monorepo).
	*
	* A session working directory is often a CONTAINER for repositories rather
	* than one itself (a session root that holds another repository inside it),
	* and `git status` there answers exit 128 — "not a git
	* repository (or any parent up to mount point /)". When that happens the
	* ledger looks one level down once and adopts the repository it finds, which
	* is the same idea the SCM panel's `repoSubdir` expresses by hand.
	*
	* @returns the entries and the root they are relative to, or undefined when no
	*   repository could be found (the ledger then reports why).
	*/
	async scanTracked(ledger) {
		let root = ledger.root;
		const tracked = await this.run(ledger.alias, trackedStatusCommand(root));
		if (ledger.root !== root) return void 0;
		if (tracked.ok) {
			ledger.unavailable = void 0;
			ledger.belowCandidatesUnavailable = void 0;
			return {
				root,
				entries: await this.trackedEntries(ledger, root, tracked.stdout)
			};
		}
		if (tracked.code === 90 && ledger.subdir !== "") {
			const gone = ledger.subdir;
			this.warn(`repository directory "${ledger.subdir}" is missing on the host; falling back to the session root`);
			ledger.subdir = "";
			ledger.root = ledger.baseRoot;
			this.resetObservation(ledger);
			ledger.missingSubdir = gone;
			root = ledger.root;
			const retry = await this.run(ledger.alias, trackedStatusCommand(root));
			if (retry.ok) {
				ledger.unavailable = void 0;
				ledger.belowCandidatesUnavailable = void 0;
				return {
					root,
					entries: await this.trackedEntries(ledger, root, retry.stdout)
				};
			}
			ledger.unavailable = retry.reason;
			return;
		}
		if (!ledger.adoptedSubdir) {
			if (await this.adoptRepositoryBelow(ledger) !== void 0) {
				root = ledger.root;
				const retry = await this.run(ledger.alias, trackedStatusCommand(root));
				if (retry.ok) {
					ledger.unavailable = void 0;
					ledger.belowCandidatesUnavailable = void 0;
					return {
						root,
						entries: await this.trackedEntries(ledger, root, retry.stdout)
					};
				}
				ledger.unavailable = retry.reason;
				return;
			}
		}
		ledger.unavailable = ledger.belowCandidatesUnavailable ?? tracked.reason;
	}
	/**
	* Tracked entries for `root`, re-relativized to the ledger root.
	*
	* `git status --porcelain` from a subdirectory prints REPOSITORY-relative
	* paths (`sub/g.txt`) while the untracked walk and the worktree reads are
	* cwd-relative (`new.txt`, the preview of the same layout) — joining a
	* repository-relative entry onto a subdirectory root double-prints the
	* prefix (`sub/sub/g.txt`, review SHOULD-1). The prefix comes from
	* `git rev-parse --show-prefix` (`''` at the top, where this is a no-op
	* and every command stays byte-identical); entries outside the prefix are
	* dropped rather than mis-joined, and a rename source outside it is
	* dropped with them (its bytes cannot be named ledger-relative).
	*
	* A successful scan is also the moment a remembered missing subdir gets
	* re-checked: if the directory exists again the memory is cleared and the
	* client's next poll re-applies it through the normal path.
	*/
	async trackedEntries(ledger, root, stdout) {
		const prefix = await this.repoPrefixOf(ledger, root);
		ledger.repoPrefix = prefix;
		if (ledger.missingSubdir !== void 0) {
			if ((await this.run(ledger.alias, directoryExistsCommand(posixJoin(root, ledger.missingSubdir)))).ok && ledger.root === root && !ledger.disposed) ledger.missingSubdir = void 0;
		}
		const entries = parseStatusZ(stdout);
		if (prefix === "") return entries;
		const relativized = [];
		for (const entry of entries) {
			if (!entry.path.startsWith(prefix)) continue;
			const oldPath = entry.oldPath !== void 0 && entry.oldPath.startsWith(prefix) ? entry.oldPath.slice(prefix.length) : void 0;
			relativized.push({
				path: entry.path.slice(prefix.length),
				status: entry.status,
				...oldPath === void 0 ? {} : { oldPath }
			});
		}
		return relativized;
	}
	/** `root`'s path inside its repository, or `''` when it cannot be asked. */
	async repoPrefixOf(ledger, root) {
		const result = await this.run(ledger.alias, repoPrefixCommand(root));
		if (!result.ok || ledger.disposed || ledger.root !== root) return "";
		return result.stdout.replace(/\n$/, "");
	}
	/**
	* Look for a repository in the session root's immediate subdirectories.
	*
	* **Only an unambiguous answer is adopted.** A workspace that holds several
	* repositories has no single right one, and silently picking the first would
	* report changes from a project the session never touched — worse than saying
	* "I don't know". The explicit repository directory the Source Control panel
	* stores is the real answer, and this fallback exists only to spare the user
	* from setting it when there is exactly one candidate.
	*
	* @returns the adopted root, or undefined when nothing (or too much) was found.
	*/
	async adoptRepositoryBelow(ledger) {
		ledger.adoptedSubdir = true;
		const probe = await this.run(ledger.alias, reposBelowCommand(ledger.root));
		if (!probe.ok) return void 0;
		const found = probe.stdout.split("\n").map((line) => line.trim()).filter((line) => line !== "" && !line.includes("/") && line !== ".");
		if (found.length === 0) return void 0;
		if (found.length > 1) {
			ledger.belowCandidatesUnavailable = `no git repository at the workspace root, and ${found.length} candidates below it — set the repository directory in Source Control`;
			ledger.unavailable = ledger.belowCandidatesUnavailable;
			return;
		}
		const adopted = `${ledger.root}/${found[0]}`;
		this.resetObservation(ledger);
		ledger.root = adopted;
		ledger.adoptedSubdir = true;
		this.warn(`no repository at the session root; using ${ledger.root}`);
		return ledger.root;
	}
	/**
	* The slow scan: new files, in the background.
	*
	* The same command costs ~11s on a warm tree and over a minute on a cold one,
	* and on the reference AOSP monorepo it has been measured past 60s with no
	* answer at all. It therefore never runs inline with the tracked scan, never
	* runs twice at once, and only runs again after {@link untrackedCadence}. A
	* repository that cannot answer inside {@link untrackedBudget} is written off
	* for the session (`untrackedGivenUp`) rather than retried every turn.
	*
	* Two phases since the scan learned `--directory`: one fast walk that collapses
	* untracked directories (`build/` instead of 3000 paths) and then a BOUNDED
	* expansion of the collapsed entries, because the panel's contract is a list of
	* FILES. A walk that already answered with files expands nothing at all.
	*/
	async kickUntracked(ledger) {
		if (ledger.disposed || ledger.untrackedGivenUp || ledger.untrackedJob !== void 0) return;
		if (ledger.untracked !== void 0 && Date.now() - ledger.untrackedAt < this.untrackedCadence(ledger)) return;
		const root = ledger.root;
		ledger.untrackedAt = Date.now();
		const deadline = ledger.untrackedAt + this.untrackedBudget();
		ledger.untrackedJob = (async () => {
			const started = Date.now();
			const excluded = this.excludedDirs();
			const scan = await this.run(ledger.alias, untrackedCommand(root, excluded), Math.max(1, deadline - Date.now()));
			if (ledger.disposed) return;
			if (ledger.root !== root) return;
			if (!scan.ok) {
				ledger.untrackedMs = Date.now() - started;
				ledger.untrackedGivenUp = true;
				ledger.untrackedTruncated = false;
				ledger.untrackedFailure = scan.reason;
				this.finalizeProvisional(ledger);
				this.warn(`untracked scan unusable (${scan.reason}); new files will not be listed`);
				return;
			}
			ledger.untrackedFailure = void 0;
			const expanded = await this.expandUntracked(ledger, root, parseUntrackedZ(scan.stdout), excluded, deadline);
			if (ledger.disposed) return;
			if (ledger.root !== root) return;
			ledger.untrackedMs = Date.now() - started;
			ledger.untracked = expanded.entries;
			ledger.untrackedTruncated = expanded.truncated;
			await this.absorbPreExisting(ledger);
			await this.publish(ledger, true);
		})().catch((error) => this.warn(`untracked scan failed: ${messageOf(error)}`)).finally(() => {
			ledger.untrackedJob = void 0;
		});
	}
	/**
	* The slow walk is dead: a turn delta still waiting for it can never be
	* corrected by it. Declare the gap (`truncated`) so the panel stops saying
	* "still filling in" forever (review S-27).
	*
	* The close that is waiting ALSO kept a snapshot without any new files: the
	* flag moves with it, or the next turn would treat the files a manual rescan
	* finally lists as its own newcomers (review F2, the S-27/S-24 interaction).
	*
	* `turnProvisional` is deliberately KEPT: a later manual refresh clears
	* `untrackedGivenUp`, and a successful walk may still rebuild the same turn.
	* Until then, `summary()` hides `pending` because the walk is written off and
	* a new turn closing in between still sees `previousUncorrected`.
	*/
	finalizeProvisional(ledger) {
		if (!ledger.turnProvisional) return;
		const delta = ledger.turnDelta;
		if (delta !== void 0) delta.truncated = true;
		ledger.turnAfterTruncated = true;
	}
	/**
	* Turn the fast walk's collapsed directories back into files, within bounds.
	*
	* Bounded THREE ways, because every expansion is another `git ls-files` on the
	* same shared connection and the scan runs in the background where nobody is
	* watching:
	*
	*  - at most {@link UNTRACKED_EXPAND_DIRS} directories, sorted first so the
	*    choice is deterministic (a rescan of an unchanged tree expands the same
	*    ones, and the gate can pin exactly which);
	*  - the same file cap the panel lists (`maxFiles`, 500 by default), so one
	*    huge directory cannot push the list past what is displayable;
	*  - the fast walk's own deadline: when it runs out the phase stops.
	*
	* Hitting any of them — or an expansion that fails — marks the result
	* `truncated` instead of returning a short list silently. A failed expansion is
	* NOT `untrackedGivenUp`: the fast walk answered, so new-file detection still
	* works; only part of it is missing.
	*
	* @returns the file entries (walk files + expanded ones) and whether the list
	*   is incomplete.
	*/
	async expandUntracked(ledger, root, walked, excludeDirs, deadline) {
		const entries = walked.filter((entry) => !isUntrackedDirectoryPath(entry.path));
		const dirs = walked.filter((entry) => isUntrackedDirectoryPath(entry.path)).map((entry) => entry.path.replace(/\/+$/, "")).filter((path) => path !== "").sort();
		if (dirs.length === 0) return {
			entries,
			truncated: false
		};
		const cap = this.deps.maxFiles ?? 500;
		let truncated = dirs.length > 20;
		const pending = dirs.slice(0, 20);
		const remaining = deadline - Date.now();
		if (remaining <= 0) {
			this.warn(`untracked expansion ran out of its budget before asking about ${pending.length} directories`);
			return {
				entries,
				truncated: true
			};
		}
		const result = await this.run(ledger.alias, untrackedExpandCommand(root, pending, excludeDirs), remaining);
		if (ledger.disposed || ledger.root !== root) return {
			entries,
			truncated: true
		};
		if (!result.ok) {
			this.warn(`expanding ${pending.length} untracked directories failed (${result.reason}); new files under them are not listed`);
			return {
				entries,
				truncated: true
			};
		}
		const seen = new Set(entries.map((entry) => entry.path));
		for (const entry of parseUntrackedZ(result.stdout)) {
			if (seen.has(entry.path)) continue;
			seen.add(entry.path);
			entries.push(entry);
			if (entries.length >= cap) {
				truncated = true;
				break;
			}
		}
		return {
			entries,
			truncated
		};
	}
	/**
	* How long before the untracked scan may run again.
	*
	* Self-tuning on purpose: the same command costs ~0.2s in a small repository
	* and over a minute in a monorepo, so a fixed cadence is either wasteful or
	* useless. Backing off to four times the last duration keeps small projects
	* near-real-time while a big one settles into a scan every couple of minutes
	* instead of one per turn.
	*/
	untrackedCadence(ledger) {
		const configured = this.deps.untrackedRefreshMs;
		if (configured !== void 0) return configured;
		const last = ledger.untrackedMs;
		if (last === void 0) return 0;
		return Math.max(5e3, Math.min(last * 2, 6e5));
	}
	/**
	* Fold files that already existed when the session began into the baseline.
	*
	* The untracked walk is slow enough (a minute on a monorepo) that the baseline
	* refresh publishes before it lands, so its first result arrives without a
	* "before" side. Without this, every file the checkout already had — the
	* user's own scratch files, a build's leftovers — would be announced as this
	* session's work, complete with a full-file addition count.
	*
	* mtime decides: strictly older than the ledger's own start means the session
	* cannot have created it, and its present content is therefore its baseline.
	*
	* Only a COMPLETE landing may latch `absorbed` (S-28): a truncated one
	* (failed/bounded expansion) judged only the paths it listed, so latching
	* there would permanently shield the unlisted pre-existing files from the
	* recovery scan — they would surface as creations, delete-revertible once
	* staged. Visible files still fold per-file on a truncated landing (the
	* mtime evidence is per-file); the latch waits for a complete list.
	*/
	async absorbPreExisting(ledger) {
		if (ledger.untracked === void 0 || ledger.absorbed) return;
		const root = ledger.root;
		const complete = !ledger.untrackedTruncated;
		const baseline = ledger.baseline ?? /* @__PURE__ */ new Map();
		ledger.baseline = baseline;
		const unknown = ledger.untracked.map((entry) => entry.path).filter((path) => !baseline.has(path));
		if (unknown.length === 0) {
			if (complete) ledger.absorbed = true;
			return;
		}
		const reads = await this.readPaths(ledger, unknown, "worktree");
		if (ledger.disposed || ledger.root !== root) return;
		if (!reads.complete) return;
		for (const [path, read] of reads.reads) {
			if (read.mtime === void 0) continue;
			if (read.mtime * 1e3 < ledger.startedAt) baseline.set(path, read);
		}
		if (complete && unknown.every((path) => reads.reads.has(path))) ledger.absorbed = true;
	}
	/**
	* Race one host call against its own budget.
	*
	* A budget handed to `exec` is a request, not a guarantee: the transport may
	* keep the promise open long after the command should have been killed (the
	* remote process can even be gone while the channel stays). Awaiting such a
	* promise blocks the ledger's whole queue, so the panel shows "computing…"
	* for as long as the user is willing to stare at it. This bounds that wait.
	*/
	async withWatchdog(call, ms) {
		let timer;
		try {
			return await Promise.race([call, new Promise((resolve) => {
				timer = setTimeout(() => resolve(WATCHDOG_FIRED), ms);
			})]);
		} finally {
			if (timer !== void 0) clearTimeout(timer);
			call.catch(() => void 0);
		}
	}
	/**
	* Read a batch of files, capped per file and in total.
	*
	* The reply is base64 (4/3 of the raw budget) plus per-path headers, so the
	* call asks the pool for an output cap that covers that worst case
	* (`readOutputCap`) instead of letting the default 2 MiB stdout cap cut it.
	* If the reply is STILL incomplete — a cap marker, a missing requested path,
	* or a transport failure — the result says `complete:false`; every caller
	* treats that as a failed read, never as "the omitted file is absent".
	*/
	async readPaths(ledger, paths, side, limits) {
		if (paths.length === 0) return {
			reads: /* @__PURE__ */ new Map(),
			complete: true
		};
		const perFile = limits?.perFile ?? this.deps.maxFileBytes ?? 256 * 1024;
		const total = limits?.total ?? this.deps.maxTotalBytes ?? 8 * 1024 * 1024;
		const command = side === "worktree" ? readWorktreeCommand(ledger.root, paths, perFile, total) : readHeadCommand(ledger.root, paths, perFile, total, ledger.repoPrefix);
		const result = await this.run(ledger.alias, command, this.execBudget(), readOutputCap(paths, total));
		if (!result.ok) {
			this.warn(`read failed (${side}): ${result.reason}`);
			return {
				reads: /* @__PURE__ */ new Map(),
				complete: false
			};
		}
		const reply = parseReads(result.stdout, paths);
		if (!reply.complete) {
			const why = reply.missing.length > 0 ? `${reply.missing.length} path(s) missing` : "reply cut before every block completed";
			this.warn(`read reply was cut or incomplete (${side}): ${why}`);
			return {
				reads: /* @__PURE__ */ new Map(),
				complete: false
			};
		}
		return {
			reads: reply.reads,
			complete: true
		};
	}
	/**
	* Run one command on the host, normalizing failure into a reason string.
	*
	* Every command this ledger issues is a git command (a repository read: `git
	* status`, the untracked walk, its expansion, the file-content reads — the
	* recorder never mutates). So they all spend the host's git-command budget
	* (`lane: 'git'`) instead of a shared exec slot: these scans run in the HOST
	* process while the user is working, and a 300-second `git status` must not be
	* the reason a monitor sample, the process panel or an agent tool answers
	* "host is busy".
	*/
	async run(alias, command, budget = this.execBudget(), maxOutputBytes) {
		try {
			const call = this.deps.pool.exec(alias, command, {
				timeoutMs: budget,
				lane: "git",
				...maxOutputBytes === void 0 ? {} : { maxOutputBytes }
			});
			const result = await this.withWatchdog(call, budget + Math.min(WATCHDOG_GRACE_MS, budget));
			if (result === WATCHDOG_FIRED) return {
				ok: false,
				reason: "git did not answer in time"
			};
			const stdout = typeof result.stdout === "string" ? result.stdout : "";
			if (result.success) return {
				ok: true,
				stdout
			};
			const stderr = typeof result.stderr === "string" ? result.stderr : "";
			return {
				ok: false,
				reason: this.reasonOf(result.exitCode, stderr),
				code: result.exitCode
			};
		} catch (error) {
			return {
				ok: false,
				reason: `host unreachable: ${messageOf(error)}`
			};
		}
	}
	/** Turn a failed scan into something a user can act on. */
	reasonOf(exitCode, stderr) {
		if (exitCode === 93 || exitCode === 128) return "not a git repository (change tracking needs git)";
		if (exitCode === 90) return "session directory is missing on the host";
		if (exitCode === 124 || exitCode === null || exitCode === void 0) return `git did not answer in time${stderr === "" ? "" : ` (${firstLine(stderr)})`}`;
		return `git failed (exit ${exitCode})${stderr === "" ? "" : ` (${firstLine(stderr)})`}`;
	}
	/** One exec's budget: the git setting, clamped so a hung host cannot pile up work. */
	execBudget() {
		const override = this.deps.execBudgetMs;
		if (override !== void 0 && Number.isFinite(override) && override > 0) return override;
		return this.budget(this.deps.timeouts().gitMs, 5e3, 6e4);
	}
	/**
	* The untracked scan gets its own, more generous budget — one minute.
	*
	* The walk is proportional to the whole checkout, not to the session, so it
	* cannot use the ordinary git budget. It used to be three minutes; that ceiling
	* was set before the scan learned `--directory`, when a monorepo's answer really
	* could take that long. Now the fast walk collapses whole directories, so a
	* minute is already several times the useful wait, and every second past it is
	* spent holding an exec channel on the SHARED connection while the tree is
	* still being walked for nothing. Past a minute the honest answer is "this host
	* cannot enumerate new files quickly enough" — `untrackedFailure` says so and the
	* panel offers a retry, which is the same contract as before, just cut shorter.
	*
	* The floor (10s) is untouched: a small repository must never be cut off by a
	* tiny configured `gitMs`.
	*/
	untrackedBudget() {
		return this.deps.untrackedBudgetMs ?? this.budget(this.deps.timeouts().gitMs, 1e4, 6e4);
	}
	/**
	* The exclusions this ledger scans with, normalized once per call.
	*
	* `??` and not `||`: an explicit empty array is a caller saying "count
	* everything", which must stay distinguishable from "not configured".
	*/
	excludedDirs() {
		return excludeDirNames(this.deps.excludeDirs ?? UNTRACKED_EXCLUDED_DIRECTORIES);
	}
	budget(configured, floor, ceiling) {
		return Math.max(floor, Math.min(Number.isFinite(configured) && configured > 0 ? configured : 3e4, ceiling));
	}
	warn(message) {
		try {
			this.deps.log?.("warn", message);
		} catch {}
	}
};
function firstLine(text) {
	return (text.split("\n").find((candidate) => candidate.trim() !== "") ?? "").trim().slice(0, 160);
}
/** Workspace-relative repository directory, or '' when the value is unusable. */
function normalizeRepoSubdir(value) {
	if (value === void 0) return "";
	const trimmed = value.trim().replace(/^\.\/+/, "").replace(/\/+$/, "");
	if (trimmed === "" || trimmed === ".") return "";
	if (trimmed.startsWith("/") || trimmed.includes("..")) return "";
	return trimmed;
}
function messageOf(error) {
	return error instanceof Error ? error.message : String(error);
}
//#endregion
//#region src/tools.ts
/**
* Agent tools: the model-facing counterpart of the remote GUI. Every tool
* talks to the same pool/files the web UI uses. Hosts must be configured in
* the GUI first (agents cannot create hosts).
*/
function text(value) {
	return [{
		type: "text",
		text: value
	}];
}
/**
* Cancellation for tools whose callee has no cancel port (S-08). The DSH
* contract requires `execute` to observe `exec.signal`; `pool.exec` accepts
* that via `onCancel` (handled in `remoteExecTool`), but the SFTP surface
* (`RemoteFiles.list/read/write`) cannot interrupt an in-flight request.
* So these tools race the underlying promise against the signal: an abort
* settles the caller promptly and no later step in the tool runs, while the
* already-sent SFTP request continues in the background to its own deadline
* — we do not pretend it was interrupted. A pre-aborted signal throws before
* any underlying work starts.
*/
function abortError(toolName) {
	const error = /* @__PURE__ */ new Error(`${toolName} cancelled: exec.signal aborted`);
	error.name = "AbortError";
	return error;
}
function throwIfAborted(signal, toolName) {
	if (signal?.aborted === true) throw abortError(toolName);
}
async function awaitWithAbort(work, signal, toolName) {
	if (signal === void 0) return work;
	throwIfAborted(signal, toolName);
	let onAbort;
	const aborted = new Promise((_resolve, reject) => {
		onAbort = () => reject(abortError(toolName));
		signal.addEventListener("abort", onAbort, { once: true });
	});
	try {
		return await Promise.race([work, aborted]);
	} finally {
		if (onAbort !== void 0) signal.removeEventListener("abort", onAbort);
	}
}
function toAgentHostRow(host) {
	return {
		alias: host.alias,
		host: host.host,
		port: host.port,
		user: host.user,
		auth: host.auth,
		keyReady: host.keyReady,
		managedKey: host.managedKey,
		...host.description !== void 0 ? { description: host.description } : {},
		tags: [...host.tags],
		proxy: host.proxy,
		createdAt: host.createdAt,
		updatedAt: host.updatedAt
	};
}
/**
* One-line description of a host's effective route, for the agent table.
*
* `problem` is part of the value (not a separate column): a host whose jump target
* was deleted is still listed, and the caller must see why it would fail.
*/
function proxyLabel(proxy) {
	const target = proxy.target === void 0 ? "" : ` ${proxy.target.host}:${proxy.target.port}`;
	const route = proxy.mode === "proxy" ? `proxy${target}` : proxy.mode === "jump" ? `jump ${proxy.jumpVia ?? "?"}` : proxy.mode;
	return proxy.problem === void 0 ? route : `${route} (problem: ${proxy.problem})`;
}
/**
* Render the host table.
*
* An empty list has TWO very different causes and they used to share one
* message: nothing is configured, or a query filtered everything out. The
* second one claimed "no remote hosts configured" while five were sitting
* there, which reads as "stop looking" to a caller that just searched.
*/
function renderHosts(hosts, query) {
	if (hosts.length === 0) return query === void 0 || query.trim() === "" ? "no remote hosts configured (add one in the Remote sidebar tab first)" : `no remote host matches "${query}" — hosts are configured, the query just filtered them all out`;
	return [
		"alias | host | port | user | auth | key | proxy | tags | description",
		"--- | --- | --- | --- | --- | --- | --- | --- | ---",
		...hosts.map((h) => [
			h.alias,
			h.host,
			String(h.port),
			h.user,
			h.auth,
			h.auth === "key" ? h.keyReady ? "key-ok" : "key-missing" : "password",
			proxyLabel(h.proxy),
			h.tags.length > 0 ? h.tags.join(",") : "-",
			h.description ?? ""
		].join(" | "))
	].join("\n");
}
/**
* `ls -l`-style type letter for one entry.
*
* A symlink is NOT a regular file, and rendering it as one made the two
* indistinguishable: `/bin`, `/lib`, `/lib64` and `/sbin` on an ordinary host
* are symlinks to directories, and they came out as `- 7 bin`, which reads as a
* seven-byte file. `isSymlink` is already in the entry, so the render simply has
* to use it. `.spike/tool-schema-check.mjs` now renders every tool and fails if
* these three kinds stop being distinguishable.
*/
function entryKind(entry) {
	if (entry.isDir) return "d";
	if (entry.isSymlink) return "l";
	return "-";
}
function renderExec(result) {
	const parts = [result.timedOut ? "[timed out]" : `[exit code: ${result.exitCode ?? "null"}]`];
	if (result.stdout !== "") parts.push("stdout:\n" + result.stdout);
	if (result.stderr !== "") parts.push("stderr:\n" + result.stderr);
	if (result.error !== void 0) parts.push("error: " + result.error);
	parts.push(`duration: ${result.durationMs} ms`);
	return parts.join("\n");
}
function remoteHostsTool(deps) {
	return defineTool({
		name: "remote_hosts",
		description: "List configured remote SSH hosts (alias, host, user, auth). Use remote_exec/remote_read/remote_write/remote_ls with the alias.",
		parameters: { query: {
			type: "string",
			description: "Optional fuzzy match against alias, host, and description."
		} },
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: { hosts: {
					type: "array",
					required: true,
					items: {
						type: "object",
						additionalProperties: false,
						properties: {
							alias: {
								type: "string",
								required: true
							},
							host: {
								type: "string",
								required: true
							},
							port: {
								type: "integer",
								required: true
							},
							user: {
								type: "string",
								required: true
							},
							auth: {
								type: "string",
								enum: ["key", "password"],
								required: true
							},
							keyReady: {
								type: "boolean",
								required: true
							},
							managedKey: {
								type: "boolean",
								required: true
							},
							description: { type: "string" },
							tags: {
								type: "array",
								items: { type: "string" },
								required: true
							},
							proxy: {
								type: "object",
								additionalProperties: false,
								required: true,
								properties: {
									mode: {
										type: "string",
										enum: [
											"inherit",
											"direct",
											"proxy",
											"jump"
										],
										required: true
									},
									target: {
										type: "object",
										additionalProperties: false,
										properties: {
											kind: {
												type: "string",
												enum: ["http", "socks5"],
												required: true
											},
											host: {
												type: "string",
												required: true
											},
											port: {
												type: "integer",
												required: true
											},
											username: { type: "string" },
											hasPassword: {
												type: "boolean",
												required: true
											}
										}
									},
									jumpVia: { type: "string" },
									problem: { type: "string" }
								}
							},
							createdAt: {
								type: "integer",
								required: true
							},
							updatedAt: {
								type: "integer",
								required: true
							}
						}
					}
				} }
			},
			render: (args, value) => text(renderHosts(value.hosts ?? [], args.query))
		},
		isConcurrencySafe: () => true,
		async execute(args, exec) {
			throwIfAborted(exec?.signal, "remote_hosts");
			const query = typeof args.query === "string" && args.query !== "" ? args.query.toLowerCase() : void 0;
			return { hosts: deps.store.list().map((h) => deps.store.summarize(h)).filter((h) => query === void 0 || h.alias.toLowerCase().includes(query) || h.host.toLowerCase().includes(query) || (h.description ?? "").toLowerCase().includes(query)).map(toAgentHostRow) };
		}
	});
}
function remoteExecTool(deps) {
	return defineTool({
		name: "remote_exec",
		description: "Run a non-interactive shell command on a remote SSH host. stdout/stderr are returned verbatim (may carry secrets).",
		parameters: {
			alias: {
				type: "string",
				required: true,
				description: "Host alias from remote_hosts."
			},
			command: {
				type: "string",
				required: true,
				description: "Shell command to run on the remote host."
			},
			timeoutMs: {
				type: "number",
				description: `Timeout in ms (default 60000, max ${MAX_TIMEOUT_MS}).`
			}
		},
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					success: {
						type: "boolean",
						required: true
					},
					exitCode: { type: "integer" },
					timedOut: {
						type: "boolean",
						required: true
					},
					stdout: {
						type: "string",
						required: true
					},
					stderr: {
						type: "string",
						required: true
					},
					durationMs: {
						type: "number",
						required: true
					},
					error: { type: "string" }
				}
			},
			render: (_args, value) => text(renderExec({
				...value,
				exitCode: value.exitCode ?? null
			}))
		},
		async execute(args, exec) {
			const timeoutMs = clampExecTimeout(args.timeoutMs);
			/**
			* Forward `exec.signal` to the pool's cancel handle (S-08). The pool
			* registers `onCancel` repeatedly (early latch before any wait, then
			* the channel-level handle in `runExec`); keep the latest handle and,
			* if abort already fired (or fires later), call it. This latches late
			* registrations too instead of dropping the channel-level kill.
			*/
			const signal = exec?.signal;
			let cancelHandle;
			let abortRequested = signal?.aborted ?? false;
			const onAbort = () => {
				abortRequested = true;
				cancelHandle?.();
			};
			if (signal !== void 0 && !signal.aborted) signal.addEventListener("abort", onAbort, { once: true });
			try {
				const result = await deps.pool.exec(args.alias, args.command, {
					...timeoutMs === void 0 ? {} : { timeoutMs },
					onCancel: (cancel) => {
						cancelHandle = cancel;
						if (abortRequested) cancel();
					}
				});
				return {
					success: result.success,
					timedOut: result.timedOut,
					stdout: result.stdout,
					stderr: result.stderr,
					durationMs: result.durationMs,
					...result.exitCode !== null ? { exitCode: result.exitCode } : {},
					...result.error !== void 0 ? { error: result.error } : {}
				};
			} finally {
				signal?.removeEventListener("abort", onAbort);
			}
		}
	});
}
function remoteLsTool(deps) {
	return defineTool({
		name: "remote_ls",
		description: "List one remote directory over SFTP (absolute POSIX path).",
		parameters: {
			alias: {
				type: "string",
				required: true,
				description: "Host alias from remote_hosts."
			},
			path: {
				type: "string",
				required: true,
				description: "Absolute remote directory path."
			}
		},
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: { entries: {
					type: "array",
					required: true,
					items: {
						type: "object",
						additionalProperties: false,
						properties: {
							name: {
								type: "string",
								required: true
							},
							path: {
								type: "string",
								required: true
							},
							isDir: {
								type: "boolean",
								required: true
							},
							size: {
								type: "integer",
								required: true
							},
							mtime: {
								type: "integer",
								required: true
							},
							mode: {
								type: "integer",
								required: true
							},
							isSymlink: {
								type: "boolean",
								required: true
							}
						}
					}
				} }
			},
			render: (_args, value) => text((value.entries ?? []).map((e) => `${entryKind(e)} ${e.size} ${e.name}`).join("\n") || "(empty directory)")
		},
		async execute(args, exec) {
			throwIfAborted(exec?.signal, "remote_ls");
			return { entries: await awaitWithAbort(new RemoteFiles(deps.pool).list(args.alias, args.path), exec?.signal, "remote_ls") };
		}
	});
}
function remoteReadTool(deps) {
	return defineTool({
		name: "remote_read",
		description: "Read a remote text file over SFTP (absolute POSIX path, first 8 MiB window). Refuses binary files.",
		parameters: {
			alias: {
				type: "string",
				required: true,
				description: "Host alias from remote_hosts."
			},
			path: {
				type: "string",
				required: true,
				description: "Absolute remote file path."
			}
		},
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					size: {
						type: "integer",
						required: true
					},
					truncated: {
						type: "boolean",
						required: true
					},
					text: {
						type: "string",
						required: true
					}
				}
			},
			render: (_args, value) => text((value.text ?? "") + (value.truncated === true ? "\n[... truncated: file exceeds 8 MiB ...]" : ""))
		},
		async execute(args, exec) {
			throwIfAborted(exec?.signal, "remote_read");
			const result = await awaitWithAbort(new RemoteFiles(deps.pool).read(args.alias, args.path), exec?.signal, "remote_read");
			if (result.binary) throw new Error("binary file: remote_read serves text only");
			return {
				size: result.size,
				truncated: result.truncated,
				text: result.text ?? ""
			};
		}
	});
}
function remoteWriteTool(deps) {
	return defineTool({
		name: "remote_write",
		description: "Write a remote text file over SFTP (absolute POSIX path, creates parent dirs). Overwrites without confirmation.",
		parameters: {
			alias: {
				type: "string",
				required: true,
				description: "Host alias from remote_hosts."
			},
			path: {
				type: "string",
				required: true,
				description: "Absolute remote file path."
			},
			content: {
				type: "string",
				required: true,
				description: "UTF-8 text content to write."
			}
		},
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: { size: {
					type: "integer",
					required: true
				} }
			},
			render: (_args, value) => text(`wrote ${value.size ?? 0} bytes`)
		},
		async execute(args, exec) {
			throwIfAborted(exec?.signal, "remote_write");
			/**
			* Exactly the declared shape. `write` also reports the version it left
			* behind (the editor's save guard reads it), but the model has no use for
			* a timestamp and this schema refuses undeclared keys — DSH rejects such a
			* result BEFORE the model ever sees it, which would make this tool
			* uncallable rather than merely verbose.
			*/
			return { size: (await awaitWithAbort(new RemoteFiles(deps.pool).write(args.alias, args.path, args.content, "utf8"), exec?.signal, "remote_write")).size };
		}
	});
}
//#endregion
//#region src/index.ts
/** Stable cordis plugin name. */
const name = "remote-vs";
/**
* Services required before the remote surfaces can mount. MINIMAL ON PURPOSE
* (2026-10-13 deadlock lesson): our routers REPLACE fs/subprocess/spillStore
* at root, so anything downstream of them (workingDirectory, agents, …)
* transitively waits on us — declaring them here cycles the whole Host
* (remote-vs → workingDirectory → fs-router → remoteWorlds → remote-vs).
* Every other service is read SOFT via ctx.get() at call time (the
* tool-bash pattern: no startup wait, no throw, undefined when absent).
*/
const inject = [
	"webServer",
	"tools",
	"systemPrompt"
];
/**
* Plugin config schema. Under the 0.1.7 settings model this schema IS the
* entry's settings page; every field is `volatile()` so edits reach the
* running instance without a remount.
*
* The two timeout fields exist because "large project" is host-specific: a cold
* `git status` on a big monorepo outlived the old fixed 45 s client deadline,
* so the limit is a setting rather than a constant. Both are clamped into
* [MIN_TIMEOUT_MS, MAX_TIMEOUT_MS] (see `timeouts.ts`) on every read, so a bad
* value degrades to the default instead of disabling the explorer.
*/
const Config = z.object({
	announceToAgent: z.boolean().default(false).volatile(),
	enabled: z.boolean().default(true).volatile(),
	routingMode: z.union([
		"off",
		"shadow",
		"enforce"
	]).default("enforce").volatile(),
	gitTimeoutMs: z.number().step(1).min(MIN_TIMEOUT_MS).max(MAX_TIMEOUT_MS).default(DEFAULT_GIT_TIMEOUT_MS).volatile(),
	readTimeoutMs: z.number().step(1).min(MIN_TIMEOUT_MS).max(MAX_TIMEOUT_MS).default(DEFAULT_READ_TIMEOUT_MS).volatile()
});
function readField(field, fallback) {
	if (field === void 0) return fallback;
	if (typeof field === "object" && field !== null && typeof field.get === "function") {
		const value = field.get();
		return value === void 0 ? fallback : value;
	}
	return field;
}
const TOOL_NAMES = [
	"remote_hosts",
	"remote_exec",
	"remote_ls",
	"remote_read",
	"remote_write"
];
const GUIDANCE = "本机已安装 dsh-remote-vs 插件（DSH 远程开发）：侧边栏「远程工作台」页管理 SSH 主机与远端工作区。能力：主机配置存 $DSH_HOME/dsh-remote.json（证书/密码，与 dsh-ssh.json 独立）；remote_hosts 列出主机、remote_exec 执行远程命令、remote_ls/remote_read/remote_write 经 SFTP 读写远端文件；推送流水线做版本比对后推送 helper 可执行文件；Remote 预设提供远端 bash 工具集。限制：主机必须先在 GUI 里配好，agent 不可建主机；密码明文存于 0600 私有文件；远端输出原样返回，可能含敏感信息。网络出口支持跟随 profile 默认出口、直连、HTTP CONNECT 或 SOCKS5 代理、单跳跳板。";
/**
* Per-session remote mapping block (dynamic runtime context provider).
* Remote sessions under enforce get their alias→host→root mapping next to
* the cwd block; everything else (local route, off/shadow mode, tombstoned
* binding, missing host entry details) answers '' — empty text contributes
* nothing, so local sessions stay noise-free.
*
* Evaluated at every assembly: sync memory reads only (mode flag, route
* table scan, store maps — no I/O, no RPC), and it must never throw (an
* assembly provider throwing fails the model step — callers wrap in
* try/catch and treat any error as '').
*/
function workspaceMappingText(worlds, store, cwd) {
	if (worlds.mode !== "enforce") return "";
	let route;
	try {
		route = worlds.routeDir(cwd);
	} catch {
		return "";
	}
	if (route.kind !== "remote") return "";
	const entry = store.get(route.alias);
	const host = entry !== void 0 ? `${route.alias} (${entry.user}@${entry.host}:${entry.port})` : `${route.alias} (host entry missing)`;
	return [
		`Remote workspace (transparent execution ON): session cwd ${route.aliasPath} is an empty local alias; tools resolve here:`,
		`- host: ${host}`,
		`- remote root: ${route.remotePath}`,
		"Relative paths and POSIX absolutes run on the remote host; the alias dir holds no real files.",
		"- File paths in your reply: use the remote absolute path (e.g. /home/...) or a path relative to the remote root above — never a path relative to your current directory; a click resolves against the remote root."
	].join("\n");
}
function apply(ctx, config) {
	const store = new RemoteStore();
	const viewSettings = new RemoteViewSettingsStore();
	const pool = new RemotePool(store);
	const worlds = new RemoteWorlds(ctx, {
		store,
		pool,
		mode: () => readField(config?.routingMode, "enforce")
	});
	ctx.provide("remoteWorlds", worlds);
	ctx.effect(() => () => {
		pool.dispose();
	}, "dsh-remote-vs: pool");
	ctx.effect(() => () => {
		worlds.dispose().catch(() => void 0);
	}, "dsh-remote-vs: worlds");
	worlds.syncWorkspaces().catch((error) => {
		try {
			ctx.logger.warn(`[remote-vs] workspace sync failed: ${error instanceof Error ? error.message : String(error)}`);
		} catch {}
	});
	try {
		const seed = seedHelperCache();
		if (!seed.vendorMissing && (seed.seeded.length > 0 || seed.failed.length > 0)) try {
			ctx.logger.info(`[remote-vs] helper cache seeded: ${seed.seeded.length} copied, ${seed.skipped.length} kept${seed.failed.length > 0 ? `, FAILED: ${seed.failed.join(", ")}` : ""}`);
		} catch {}
	} catch {}
	ctx.effect(() => ctx.systemPrompt.context({
		name: "remote-vs:workspace-mapping",
		order: 105,
		required: true,
		interpolate: false,
		text: (context) => {
			try {
				const session = context.agent?.session;
				if (session === void 0) return "";
				const workingDirectory = ctx.get("workingDirectory");
				if (workingDirectory === void 0) return "";
				let cwd;
				try {
					cwd = workingDirectory.get(session);
				} catch {
					return "";
				}
				return workspaceMappingText(worlds, store, cwd);
			} catch {
				return "";
			}
		}
	}), "dsh-remote-vs: workspace mapping");
	const resolve = () => ({
		announceToAgent: readField(config?.announceToAgent, false),
		enabled: readField(config?.enabled, true)
	});
	const resolveTimeoutsNow = () => resolveTimeouts({
		gitTimeoutMs: readField(config?.gitTimeoutMs, DEFAULT_GIT_TIMEOUT_MS),
		readTimeoutMs: readField(config?.readTimeoutMs, DEFAULT_READ_TIMEOUT_MS)
	});
	/**
	* Which sessions get a ledger.
	*
	* Subagent sessions are skipped on purpose, the same policy DSH's own
	* recorder uses: a delegated session writes into the same workspace, so its
	* files show up in the parent session's diff anyway, while recording it
	* separately would run the scans once per subagent turn (a Team run fans out,
	* and the scan is the expensive part).
	*/
	const ledgerTarget = (session) => {
		const header = session.header;
		if (header?.origin === "subagent" || (header?.delegationDepth ?? 0) > 0) return void 0;
		let cwd = header?.cwd ?? "";
		try {
			const current = ctx.get("workingDirectory")?.get?.(session);
			if (typeof current === "string" && current !== "") cwd = current;
		} catch {}
		return cwd === "" ? void 0 : {
			sessionId: session.id,
			cwd
		};
	};
	const changes = new SessionChanges({
		pool,
		worlds,
		timeouts: resolveTimeoutsNow,
		log: (level, message) => {
			try {
				if (level === "warn") ctx.logger.warn(`[remote-vs] changes: ${message}`);
				else ctx.logger.info(`[remote-vs] changes: ${message}`);
			} catch {}
		}
	});
	ctx.on("session/event", (session, event) => {
		try {
			if (event.type !== "turn/start" && event.type !== "turn/end") return;
			const target = ledgerTarget(session);
			if (target === void 0) return;
			if (event.type === "turn/start") changes.beginTurn(target);
			else changes.endTurn(target, event.data.turn);
		} catch {}
	});
	ctx.on("session/disposed", (session) => {
		changes.forget(session.id);
	});
	ctx.on("agent/turn-stopping", (payload) => {
		try {
			const target = ledgerTarget(payload.agent.session);
			if (target !== void 0) changes.endTurn(target, payload.turn);
		} catch {}
	});
	ctx.effect(() => () => {
		changes.dispose();
	}, "dsh-remote-vs: changes ledger");
	/**
	* DSH's own sidebar can delete a Workspace. That is the user removing it
	* outright, so the remote binding that named it must go too (tombstoned by
	* `removeWorkspace`, keeping sessions readable). The REVERSE direction is
	* deliberately asymmetric: unbinding from this plugin keeps the native
	* Workspace record and only adds a fail-closed tombstone — the user asked for
	* exactly that, so a tombstone never vanishes from DSH's workspace list.
	*
	* `domain/changed` is a host-internal event, hence the structural cast: it is
	* not part of this plugin's inject surface, and a host without it simply keeps
	* the old behaviour (the deletion stays local).
	*/
	try {
		ctx.on("domain/changed", (change) => {
			try {
				if (change.domain !== "workspace" || change.table !== "workspaces") return;
				if (change.operation !== "deleted" || typeof change.key !== "string") return;
				const removed = worlds.forgetNativeWorkspace(change.key);
				if (removed !== void 0) ctx.logger.info(`[remote-vs] native workspace deleted: binding ${removed} unbound`);
			} catch {}
		});
	} catch {}
	/**
	* Local port forwards (`ssh -L`) — resident listeners with their own
	* lifecycle, on purpose.
	*
	* A forward's listener must survive `sync()` erasing and re-registering the
	* route table (a settings edit must not kill a tunnel), so the manager is not
	* created inside `makeRoutes`; the routes only see its CRUD face. Its effect
	* is registered BEFORE the routes effect, so unload closes routes first, then
	* the forwards (their channels still need a live pool), and the pool last.
	*/
	const forwards = new ForwardManager({
		pool,
		log: (level, message) => {
			try {
				if (level === "warn") ctx.logger.warn(`[remote-vs] forwards: ${message}`);
				else ctx.logger.info(`[remote-vs] forwards: ${message}`);
			} catch {}
		}
	});
	/**
	* Session-domain workbench services (the「Agent 看板」/「事件检查」/「后台任务」
	* page).
	*
	* Both sit OUTSIDE `makeRoutes`, exactly one per mount, because
	* `FleetService` subscribes to `session/event` and keeps incremental folds:
	* two instances would handle every event twice and split the cache. `sync()`
	* today only re-registers the SAME route array (it never calls `makeRoutes`),
	* so this is not a live bug — it is a contract the wiring must keep. If a
	* future change moves `makeRoutes` inside `sync()`, these two constructs would
	* start running per settings edit; the fiber effect below is what keeps them
	* singular and disposed exactly once.
	*
	* Neither service reads a remote host: they answer from DSH's own session,
	* subagent, projection and job services, which is what makes the page work for
	* a remote session at all.
	*/
	const workbenchFleet = new FleetService(ctx);
	const workbenchJobs = new TaskService(ctx);
	ctx.effect(() => () => {
		workbenchFleet.dispose();
	}, "dsh-remote-vs: workbench fleet");
	ctx.effect(() => () => {
		workbenchJobs.dispose();
	}, "dsh-remote-vs: workbench jobs");
	const { routes, upgrade, terminalSessions } = makeRoutes({
		store,
		pool,
		worlds,
		ctx,
		timeouts: resolveTimeoutsNow,
		changes,
		forwards,
		viewSettings,
		workbench: {
			fleet: workbenchFleet,
			jobs: workbenchJobs
		}
	});
	/**
	* PTY sessions own their own lifetime, separate from route registration.
	*
	* `sync()` rebuilds the route/tool registrations whenever a volatile config
	* value changes (`loader/volatile-update` fires for every settings edit), and a
	* cleanup that also closed terminals made "change one setting" kill every live
	* remote shell. So the registry gets a fiber-scoped effect of its own: it is
	* disposed exactly once — when the plugin is actually unloaded — and never by
	* the route re-registration in `sync()`.
	*
	* Cleanup order is load-bearing: this effect is registered AFTER the pool
	* effect but BEFORE the routes effect created in `sync()`, and cordis starts a
	* fiber's effect cleanups in reverse registration order (these cleanups are
	* synchronous) — so on unload the routes are unregistered first (no new shell
	* can be opened), then the terminals close (a channel close still has a live
	* pool), and the pool is disposed last.
	*/
	ctx.effect(() => () => {
		terminalSessions.dispose();
	}, "dsh-remote-vs: terminal sessions");
	/**
	* Forwards close after routes (no new local connection can arrive once the
	* route table is gone) and BEFORE the pool is disposed (a channel close still
	* needs a live connection). Registered before `sync()` creates the routes
	* effect, so the reverse-order cleanup above holds.
	*/
	ctx.effect(() => () => {
		forwards.dispose();
	}, "dsh-remote-vs: port forwards");
	let disposeRoutes;
	const tools = [
		remoteHostsTool({
			store,
			pool
		}),
		remoteExecTool({
			store,
			pool
		}),
		remoteLsTool({
			store,
			pool
		}),
		remoteReadTool({
			store,
			pool
		}),
		remoteWriteTool({
			store,
			pool
		})
	];
	let disposeTools;
	let disposeSection;
	const sync = () => {
		if (disposeSection !== void 0) {
			disposeSection();
			disposeSection = void 0;
		}
		if (disposeRoutes !== void 0) {
			disposeRoutes();
			disposeRoutes = void 0;
		}
		if (disposeTools !== void 0) {
			disposeTools();
			disposeTools = void 0;
		}
		const value = resolve();
		if (!value.enabled) {
			forwards.stopAll();
			return;
		}
		if (value.announceToAgent) disposeSection = ctx.systemPrompt.section({
			name: "plugin:dsh-remote-vs",
			order: 60,
			text: () => {
				if (TOOL_NAMES.filter((n) => ctx.tools.get(n) !== void 0).length === 0) return "";
				return GUIDANCE;
			}
		});
		disposeRoutes = ctx.effect(() => {
			const disposers = routes.map((route) => ctx.webServer.register(route));
			const upgradeDisposer = ctx.webServer.registerUpgrade(upgrade);
			return () => {
				for (const dispose of disposers) dispose();
				upgradeDisposer();
			};
		}, "dsh-remote-vs: routes");
		disposeTools = ctx.effect(() => {
			const disposers = tools.map((tool) => ctx.tools.register(tool));
			return () => {
				for (const dispose of disposers) dispose();
			};
		}, "dsh-remote-vs: tools");
	};
	ctx.on("loader/volatile-update", () => {
		sync();
	});
	/**
	* Preset auto-switch for a new session born in a remote workspace (Phase 4b).
	*
	* 2026-11-10, bug "sometimes no Remote preset ~3 s after creating a session":
	*
	* - The Web client does not always MINT a session. `createInWorkspace` reuses
	*   the first listed BLANK session of the workspace by passing its id, and the
	*   Host answers that through `agents.resume` → `agent/created` with source
	*   `'resume'`. The old `source !== 'startup'` guard silently skipped exactly
	*   those sessions. Blankness (no turn started) is the precondition the preset
	*   registry itself enforces, so it is what we check now — a resumed session
	*   with history is excluded by it.
	* - One 2.5 s shot also lost every transient state: the preset may not be
	*   composed yet, the working directory may be unreadable, or the workspace
	*   binding may not be listed. `runPresetSwitchAttempts` retries those for a
	*   bounded time and stops on terminal reasons (routing off, history, user's
	*   own preset, local directory).
	*
	* The listener still DETACHES: it returns immediately, so session creation
	* never waits for a switch (the original 2026-10-13 race: selecting during
	* creation while both preset trees register tools could kill the session).
	* Failure modes are logged, never thrown; manual selection stays the fallback.
	*/
	const attemptPresetSwitch = async (agent) => {
		const presets = ctx.get("agentPresets");
		const agents = ctx.get("agents");
		const workingDirectory = ctx.get("workingDirectory");
		let boundary;
		try {
			boundary = agents?.turnBoundaryOf?.(agent.session);
		} catch {
			boundary = void 0;
		}
		let cwd = "";
		try {
			const current = workingDirectory?.get?.(agent.session);
			if (typeof current === "string") cwd = current;
		} catch {}
		let remote;
		let tombstoned = false;
		if (cwd !== "") try {
			remote = worlds.routeDir(cwd).kind === "remote";
		} catch (error) {
			if (error instanceof TombstonedError) tombstoned = true;
		}
		let currentPreset;
		let defaultPreset;
		try {
			currentPreset = presets?.composedPreset(agent.ctx);
			defaultPreset = presets?.defaultId;
		} catch {
			currentPreset = void 0;
			defaultPreset = void 0;
		}
		const facts = {
			mode: worlds.mode,
			hasPresets: presets !== void 0,
			blank: boundary !== void 0 && boundary.openTurnStartSeq === null && boundary.lastTurn === 0,
			cwd,
			remote,
			tombstoned,
			currentPreset,
			defaultPreset
		};
		const step = decidePresetSwitch(facts);
		if (step.action !== "switch") return {
			step,
			facts
		};
		if (presets === void 0) return {
			step: {
				action: "stop",
				reason: "presets-absent"
			},
			facts
		};
		try {
			await presets.select(agent, step.target);
			return {
				step: {
					action: "stop",
					reason: "switched",
					target: step.target
				},
				facts
			};
		} catch (error) {
			const locked = error instanceof Error && /locked|already started/i.test(error.message);
			return {
				step: {
					action: locked ? "stop" : "retry",
					reason: locked ? "locked" : "select-failed"
				},
				facts
			};
		}
	};
	ctx.on("agent/created", (payload) => {
		(async () => {
			try {
				const { step, facts, attempts } = await runPresetSwitchAttempts(() => attemptPresetSwitch(payload.agent));
				try {
					if (step.reason === "switched" && facts?.remote === true) {
						const target = step.action === "stop" ? step.target : void 0;
						ctx.logger.info(`[remote-vs] remote session ${facts.cwd}: preset switched to ${target ?? remotePresetTargetFor(facts.defaultPreset)} after ${attempts} attempt(s)`);
					} else if (step.action === "retry") ctx.logger.warn(`[remote-vs] preset auto-switch gave up after ${attempts} attempt(s): ${step.reason}`);
					else if (facts?.remote === true) ctx.logger.info(`[remote-vs] preset auto-switch skipped for ${facts.cwd}: ${step.reason}`);
				} catch {}
			} catch (error) {
				try {
					ctx.logger.warn(`[remote-vs] preset auto-switch skipped: ${error instanceof Error ? error.message : String(error)}`);
				} catch {}
			}
		})();
	});
	sync();
}
//#endregion
export { Config, apply, inject, name };
