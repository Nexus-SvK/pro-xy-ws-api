// Streams each proxied request and response to the socket clients:
//   request, request-body-chunk*, request-body-end,
//   response, response-body-chunk*, response-body-end
// Body-end events carry {id, bytes, truncated} and, if the connection was cut
// off before the response finished, aborted: true.

let counter = 0;

function toBuffer(chunk, encoding) {
	if (chunk == null || typeof chunk === "function") {
		return null;
	}
	if (Buffer.isBuffer(chunk)) {
		return chunk;
	}
	if (chunk instanceof Uint8Array) {
		return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
	}
	return Buffer.from(String(chunk), typeof encoding === "string" ? encoding : "utf8");
}

/** writeHead's headers argument: an object, or a flat [name, value, ...] array. */
function headersFromArgs(args) {
	const arg = args.find(a => a && typeof a === "object");
	const out = {};
	if (Array.isArray(arg)) {
		const flat = Array.isArray(arg[0]) ? arg.flat() : arg;
		for (let i = 0; i + 1 < flat.length; i += 2) {
			out[String(flat[i]).toLowerCase()] = flat[i + 1];
		}
	} else if (arg) {
		for (const [name, value] of Object.entries(arg)) {
			out[name.toLowerCase()] = value;
		}
	}
	return out;
}

/** Counts body bytes and cuts what is sent to clients at maxBytes (0 = no limit). */
function bodyMeter(maxBytes) {
	let bytes = 0;
	return {
		take(buffer) {
			const before = bytes;
			bytes += buffer.length;
			if (!maxBytes || before + buffer.length <= maxBytes) {
				return buffer;
			}
			return before >= maxBytes ? null : buffer.subarray(0, maxBytes - before);
		},
		summary() {
			return { bytes, truncated: !!maxBytes && bytes > maxBytes };
		}
	};
}

const executor = {
	logger: null,
	setLogger(logger) {
		this.logger = logger;
	},

	/** options.maxBodyBytes: send at most this many bytes of each body (0 = all). */
	exec(io, req, res, options = {}) {
		const id = ++counter;
		if (!io) {
			return;
		}
		const maxBytes = options.maxBodyBytes > 0 ? options.maxBodyBytes : 0;

		this._emitRequest(io, req, id);
		this._tapRequestBody(io, req, id, bodyMeter(maxBytes));
		this._tapResponse(io, res, id, bodyMeter(maxBytes));
	},

	_emitRequest(io, req, id) {
		this.logger.trace(`emitting request #${id} for ${req.url}`);
		io.emit("request", {
			id,
			url: req.url,
			origUrl: req.origUrl,
			method: req.method,
			headers: req.headers
		});
	},

	_tapRequestBody(io, req, id, meter) {
		req.on("data", chunk => {
			const part = meter.take(toBuffer(chunk));
			part && part.length && io.emit("request-body-chunk", { id, chunk: part });
		});
		req.on("end", () => io.emit("request-body-end", Object.assign({ id }, meter.summary())));
	},

	_tapResponse(io, res, id, meter) {
		const logger = this.logger;
		let responded = false;
		let ended = false;

		function emitResponse(statusCode, extraHeaders) {
			if (responded) {
				return;
			}
			responded = true;
			logger.trace(`emitting response for #${id}`);
			io.emit("response", {
				id,
				statusCode,
				headers: Object.assign({}, res.getHeaders(), extraHeaders)
			});
		}

		function emitChunk(chunk, encoding) {
			const buffer = toBuffer(chunk, encoding);
			if (!buffer || buffer.length === 0) {
				return;
			}
			emitResponse(res.statusCode, {});
			const part = meter.take(buffer);
			part && part.length && io.emit("response-body-chunk", { id, chunk: part });
		}

		function emitEnd(aborted) {
			if (ended) {
				return;
			}
			ended = true;
			emitResponse(res.statusCode, {});
			const end = Object.assign({ id }, meter.summary());
			if (aborted) {
				end.aborted = true;
			}
			io.emit("response-body-end", end);
		}

		const writeHead = res.writeHead;
		res.writeHead = function(statusCode, ...rest) {
			emitResponse(statusCode, headersFromArgs(rest));
			return writeHead.call(this, statusCode, ...rest);
		};

		const write = res.write;
		res.write = function(chunk, encoding, callback) {
			emitChunk(chunk, encoding);
			return write.call(this, chunk, encoding, callback);
		};

		const end = res.end;
		res.end = function(chunk, encoding, callback) {
			emitChunk(chunk, encoding);
			return end.call(this, chunk, encoding, callback);
		};

		res.on("finish", () => emitEnd(false));
		res.on("close", () => emitEnd(!res.writableFinished));
	}
};

module.exports = executor;
