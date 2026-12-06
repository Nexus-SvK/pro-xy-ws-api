const executor = require("./executor");
const ioManager = require("./ioManager");
const access = require("./access");

let config, proxy, logger;

function init(_proxy, _logger) {
	proxy = _proxy;
	logger = _logger;

	config = proxy.getConfig();

	proxy.on("serverstarted", httpServer => {
		access.resolvePolicy(config).warnings.forEach(w => logger.warn(w));
		ioManager.setupSocketIO(httpServer, () => config);
	});
	proxy.on("serverstop", () => ioManager.closeSocketIO());
	proxy.on("configupdated", handleNewProxyConfig);

	executor.setLogger(logger);
	ioManager.setLogger(logger);

	// messages from client
	ioManager.on("configupdate", updateConfig);
	ioManager.on("configreplace", replaceConfig);
	ioManager.on("kill", suicide);

	ioManager.on("clientconnected", socket => {
		logger.debug(`User connected "${socket.handshake.address}", emitting config`);
		socket.emit("config", config);
	});
}

function exec(_config, req, res) {
	const section = config["pro-xy-ws-api"] || {};
	executor.exec(ioManager.getIO(), req, res, { maxBodyBytes: section.maxBodyBytes });
}

function handleNewProxyConfig(newConfig) {
	config = newConfig;
	logger.debug("emitting new config");
	ioManager.broadcast("config", config);
}

function isPlainObject(value) {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function updateConfig(newConfig) {
	if (!isPlainObject(newConfig)) {
		logger.warn("configupdate ignored: expected an object");
		return;
	}
	logger.debug("configupdate received", newConfig);
	proxy.setConfig(Object.assign({}, config, newConfig));
}

function replaceConfig(newConfig) {
	if (!isPlainObject(newConfig)) {
		logger.warn("configreplace ignored: expected an object");
		return;
	}
	logger.debug("configreplace received", newConfig);
	proxy.setConfig(newConfig);
}

function suicide() {
	logger.info("kill message received, exiting process");
	process.exit(0);
}

module.exports = {
	init,
	exec
};
