# pro-xy-ws-api

Plugin for [pro-xy](https://github.com/adros/pro-xy) that streams proxied traffic to clients over a WebSocket (socket.io 4) and lets them change the proxy's config. [pro-xy-ui](https://github.com/Nexus-SvK/pro-xy-ui) is the main client.

This is a fork of [adros/pro-xy-ws-api](https://github.com/adros/pro-xy-ws-api). Version 1.0 upgrades it to socket.io 4 and tightens who may connect; see [Changes in 1.0](#changes-in-10).

## Install

```bash
npm i -g github:Nexus-SvK/pro-xy-ws-api#v1.0.0
```

Then add `"pro-xy-ws-api"` to `plugins` in `~/.pro-xyrc.json`. The socket listens on the proxy's own port.

## Config

All optional, in the `"pro-xy-ws-api"` section of `~/.pro-xyrc.json`:

| Key | Default | Meaning |
| --- | --- | --- |
| `token` | none | Shared secret. When set, clients must send it (`auth: {token}` in socket.io 4, `?token=` in socket.io 2). |
| `allowRemoteConnect` | `false` | Accept clients from other machines. **Requires `token`**: without one, the plugin stays local-only and logs a warning. |
| `allowedOrigins` | Tauri and NW.js origins | Browser origins allowed to connect. Setting it replaces the defaults. Entries ending in `*` match by prefix. |
| `maxBodyBytes` | `0` (no limit) | Send at most this many bytes of each body. Body-end events still report the full size. |

**Who can connect by default:** clients on this machine whose request has no `Origin` header (desktop apps' native code, scripts), or whose origin is the Tauri app (`tauri://localhost`, `http(s)://tauri.localhost`) or an NW.js app (`chrome-extension://*`, for the legacy pro-xy-ui). Web pages open in a browser are refused, so a website can't read your traffic or kill the proxy.

The NW.js default also admits browser extensions, since they share that origin scheme. Once the legacy UI is retired, set `allowedOrigins` without it.

## Protocol (version 2)

**Plugin → client**

| Event | Payload |
| --- | --- |
| `hello` | `{plugin: "pro-xy-ws-api", version, protocol: 2}`, sent first on connect |
| `config` | the full proxy config; on connect and after every change |
| `request` | `{id, url, origUrl, method, headers}` |
| `request-body-chunk` | `{id, chunk}` (binary) |
| `request-body-end` | `{id, bytes, truncated}` |
| `response` | `{id, statusCode, headers}` |
| `response-body-chunk` | `{id, chunk}` (binary) |
| `response-body-end` | `{id, bytes, truncated, aborted?}`; `aborted: true` when the connection closed before the response finished |

For each id, `response` always comes before its body chunks, and every request gets both end events.

**Client → plugin**

| Event | Effect |
| --- | --- |
| `configupdate` | merge an object into the config |
| `configreplace` | replace the config |
| `kill` | stop the proxy process |

Non-object config messages are ignored with a warning.

## Changes in 1.0

- socket.io 1.5 → 4. socket.io 2 clients (the legacy NW.js pro-xy-ui) can still connect.
- **Fixed:** IPv4 clients were refused on modern Node. The local-only check compared the socket's address to `127.0.0.1` exactly, but a dual-stack listener reports `::ffff:127.0.0.1`. It now checks the client's address and treats all loopback forms as local.
- **Fixed:** responses sent with `res.end(body)` (such as pro-xy's own 502 error message) lost their body, and headers were read from the deprecated `res._headers`.
- **New:** origin check, optional token (required for remote access), `hello` event, `maxBodyBytes`, `bytes`/`truncated`/`aborted` on body-end events.
- Stopping the proxy no longer closes pro-xy's HTTP server from inside the plugin.
- Dropped the unused `log4js` dependency and `meld`.

## Tests

```bash
npm test
```

## License

ISC. Original work by Adrian Rakovsky.
