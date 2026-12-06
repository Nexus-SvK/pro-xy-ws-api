const { Server } = require("socket.io");
const EventEmitter = require("events");

const access = require("./access");

const PROTOCOL_VERSION = 2; // 1 = pro-xy-ws-api 0.1.x (socket.io 1.x, no hello event)
const PACKAGE_VERSION = require("../package.json").version;

class IoManager extends EventEmitter {
	constructor() {
		super();
		this.propagatedClientEvents = [
			"configupdate",
			"configreplace",
			"kill"
		];
	}

	setLogger(logger) {
		this.logger = logger;
	}

	/** getConfig is called on every connection, so access changes apply without a restart. */
	setupSocketIO(httpServer, getConfig) {
		this.io = new Server(httpServer, {
			serveClient: false,
			allowEIO3: true, // socket.io 2 clients (the legacy NW.js pro-xy-ui) can still connect
			cors: false,
			allowRequest: (req, callback) => {
				const policy = access.resolvePolicy(getConfig());
				policy.warnings.forEach(w => this.logger.warn(w));
				const refusal = access.checkRequest(policy, req);
				if (refusal) {
					this.logger.warn(refusal);
				}
				callback(refusal, !refusal);
			}
		});
		this.io.use((socket, next) => {
			const refusal = access.checkToken(access.resolvePolicy(getConfig()), socket.handshake);
			if (refusal) {
				this.logger.warn(`socket from ${socket.handshake.address} refused: ${refusal}`);
				return next(new Error(refusal));
			}
			next();
		});
		this.io.on("connection", socket => this._handleConnection(socket));
		this.logger.debug("socket.io was setup on httpServer");
	}

	_handleConnection(socket) {
		socket.emit("hello", { plugin: "pro-xy-ws-api", version: PACKAGE_VERSION, protocol: PROTOCOL_VERSION });
		this.propagatedClientEvents.forEach(eName => socket.on(eName, msg => this.emit(eName, msg, socket)));
		this.emit("clientconnected", socket);
	}

	closeSocketIO() {
		if (!this.io) {
			return;
		}
		// Not io.close(): in socket.io 4 that also closes the HTTP server, which belongs to pro-xy.
		this.io.disconnectSockets(true);
		this.io.engine.close();
		delete this.io;
		this.logger.debug("socket.io was closed");
	}

	broadcast(name, message) {
		this.io && this.io.emit(name, message);
	}

	getIO() {
		return this.io;
	}
}

IoManager.PROTOCOL_VERSION = PROTOCOL_VERSION;

module.exports = new IoManager();
