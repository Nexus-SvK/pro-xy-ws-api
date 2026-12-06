const crypto = require("crypto");

// Who may open the socket. The socket can read all proxied traffic, rewrite the
// config and kill the proxy, so access is local-only by default and web pages
// (which can open WebSockets to localhost) are refused by origin.

// Origins sent by the desktop apps that are allowed by default:
//  - Tauri 2 (Linux/macOS use tauri://localhost, Windows uses http(s)://tauri.localhost)
//  - NW.js apps (the legacy pro-xy-ui) send chrome-extension://<app id>
const DEFAULT_ALLOWED_ORIGINS = [
	"tauri://localhost",
	"http://tauri.localhost",
	"https://tauri.localhost",
	"chrome-extension://*"
];

function isLoopback(address) {
	if (!address) {
		return false;
	}
	const ip = address.startsWith("::ffff:") ? address.slice(7) : address;
	return ip === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(ip);
}

function originAllowed(origin, allowedOrigins) {
	if (!origin) {
		return true; // not a browser: desktop apps' native clients, CLI tools
	}
	return allowedOrigins.some(pattern => pattern.endsWith("*") ?
		origin.startsWith(pattern.slice(0, -1)) :
		origin === pattern);
}

function tokensMatch(given, expected) {
	if (typeof given !== "string") {
		return false;
	}
	const a = Buffer.from(given);
	const b = Buffer.from(expected);
	return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Reads the plugin's section of the pro-xy config into an access policy.
 *   allowRemoteConnect  accept connections from other machines (needs a token)
 *   token               shared secret clients send as auth.token (or ?token= for socket.io 2 clients)
 *   allowedOrigins      browser origins allowed to connect; replaces the defaults
 */
function resolvePolicy(config) {
	const section = (config && config["pro-xy-ws-api"]) || {};
	const token = typeof section.token === "string" && section.token.length > 0 ? section.token : null;
	const warnings = [];
	let remote = !!section.allowRemoteConnect;
	if (remote && !token) {
		remote = false;
		warnings.push("allowRemoteConnect is set but no token is configured: accepting local connections only. Set \"token\" in the \"pro-xy-ws-api\" config section to allow remote clients.");
	}
	const allowedOrigins = Array.isArray(section.allowedOrigins) ? section.allowedOrigins : DEFAULT_ALLOWED_ORIGINS;
	return { remote, token, allowedOrigins, warnings };
}

/** Checked on every HTTP request to the socket endpoint, before the handshake. */
function checkRequest(policy, req) {
	if (!policy.remote && !isLoopback(req.socket.remoteAddress)) {
		return `connection from ${req.socket.remoteAddress} refused: remote connections are not allowed`;
	}
	if (!originAllowed(req.headers.origin, policy.allowedOrigins)) {
		return `connection with origin "${req.headers.origin}" refused`;
	}
	return null;
}

/** Checked on the socket.io handshake. */
function checkToken(policy, handshake) {
	if (!policy.token) {
		return null;
	}
	const given = (handshake.auth && handshake.auth.token) || (handshake.query && handshake.query.token);
	return tokensMatch(given, policy.token) ? null : "missing or wrong token";
}

module.exports = {
	DEFAULT_ALLOWED_ORIGINS,
	isLoopback,
	originAllowed,
	resolvePolicy,
	checkRequest,
	checkToken
};
