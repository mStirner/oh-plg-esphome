// Connection to an ESPHome device (native API, tcp 6053) over the device interface
//
// connect -> [noise handshake] -> Hello (+ Authentication) -> DeviceInfo -> ListEntities -> SubscribeStates
//
// Events:
// - "open" (info, entities)   connected, entity list complete, states follow
// - "state" (state)           { type, key, device_id, ...fields } of a *StateResponse
// - "action" (action)         { service, event, data, data_template, variables } homeassistant.event/.action of the device
// - "close"                   connection lost (only after "open")
// - "failed" (err)            connect failed, err.code: EENCRYPTION_REQUIRED, EINVALID_KEY, ENO_ENCRYPTION,
//                             EINVALID_PASSWORD, ETIMEDOUT, EPROTO, ...

const { EventEmitter } = require("events");

const protobuf = require("./protobuf.js");
const { BY_ID, BY_NAME, ENTITY_TYPES, STATE_TYPES, UNSUPPORTED, ENTITY_BASE } = require("./messages.js");
const { randomBytes } = require("crypto");
const { PlainFrames, NoiseFrames } = require("./frames.js");
const { decodePsk } = require("./noise.js");

const TIMING = {
    // reconnect delays in seconds, the last one repeats
    RECONNECT: [1, 2, 5, 10, 30, 60],
    // wrong/missing key or password: no need to hammer the device, a vault change reconnects at once
    RECONNECT_AUTH: 5 * 60,
    // own keepalive: ping, no answer until the next ping = connection dead
    PING_INTERVAL: 20 * 1000,
    // mdns answers (e.g. the ESPHome dashboard asks every few seconds): at most one extra connect per interval
    WAKE_THROTTLE: 10 * 1000,
    // noise probe after a plaintext connection was dropped without answer,
    // a negative result is trusted for PROBE_INTERVAL (offline devices: no probe on every retry)
    PROBE_TIMEOUT: 5 * 1000,
    PROBE_INTERVAL: 10 * 60 * 1000
};

const API_VERSION = [1, 10];

const AUTH_ERRORS = ["EENCRYPTION_REQUIRED", "EINVALID_KEY", "ENO_ENCRYPTION", "EINVALID_PASSWORD"];


function error(message, code) {
    let err = new Error(message);
    err.code = code;
    return err;
}


class Api extends EventEmitter {

    /**
     * @param {Object} iface device interface (tcp, port 6053)
     * @param {Object} [options]
     * @param {Function} [options.credentials] async () => ({ key, password })
     */
    constructor(iface, {
        logger = null,
        name = null,
        credentials = async () => ({}),
        timeout = 10000,
        clientInfo = "OpenHaus"
    } = {}) {

        super();

        this.iface = iface;
        this.logger = logger;
        this.name = name || iface?.settings?.host;
        this.credentials = credentials;
        this.timeout = timeout;
        this.clientInfo = clientInfo;

        this.sock = null;
        this.frames = null;
        this.connected = false;
        this.stopped = true;
        this.attempt = 0;
        this.timer = null;
        this.pinger = null;

        this.info = null;
        this.entities = [];
        this.apiVersion = null;
        this.lastError = null;

    }

    start() {

        if (!this.stopped) {
            return;
        }

        this.stopped = false;
        this.connect();

    }

    stop() {

        this.stopped = true;
        clearTimeout(this.timer);

        this.teardown();

    }

    /**
     * Reconnect now (new ip, new key in the vault, device announced itself)
     * @param {Boolean} [force=false] close a working connection too
     */
    restart(force = false) {

        if (this.stopped) {
            return;
        }

        if (this.sock && !force) {
            return;
        }

        clearTimeout(this.timer);
        this.attempt = 0;

        if (this.sock) {
            this.teardown();
        }

        this.connect();

    }

    /**
     * Device announced itself (mdns): connect now if not connected,
     * throttled, not while a key/password is missing (the vault update reconnects)
     */
    wake() {

        if (this.stopped || this.sock || AUTH_ERRORS.includes(this.lastError?.code)) {
            return;
        }

        if (Date.now() - (this.lastConnect || 0) < TIMING.WAKE_THROTTLE) {
            return;
        }

        clearTimeout(this.timer);
        this.connect();

    }

    /**
     * Does the device speak noise? (connect with a random key: a noise device answers
     * with a server hello frame, 0x01, before rejecting the key)
     * @returns {Promise<Boolean>}
     */
    probe() {
        return new Promise((resolve) => {

            let sock = null;
            let done = false;

            let finish = (result) => {

                if (done) {
                    return;
                }

                done = true;
                clearTimeout(timer);

                if (sock) {
                    sock.removeAllListeners("data");
                    sock.on("error", () => { });
                    sock.destroy();
                }

                resolve(result);

            };

            let timer = setTimeout(() => finish(false), TIMING.PROBE_TIMEOUT);

            try {

                sock = this.iface.bridge();

                sock.once("data", (chunk) => finish(chunk[0] === 0x01));
                sock.once("error", () => finish(false));
                sock.once("close", () => finish(false));

                sock.write(new NoiseFrames(randomBytes(32)).start());

            } catch (err) {

                finish(false);

            }

        });
    }

    teardown(err = null) {

        clearInterval(this.pinger);
        clearTimeout(this.handshakeTimer);

        let sock = this.sock;
        this.sock = null;
        this.frames = null;

        if (sock) {
            sock.removeAllListeners("data");
            sock.removeAllListeners("close");
            sock.removeAllListeners("end");
            sock.on("error", () => { });
            sock.destroy();
        }

        let was = this.connected;
        this.connected = false;

        if (was) {
            this.logger?.debug(`${this.name}: disconnected${err ? ` (${err.message})` : ""}`);
            this.emit("close", err);
        }

        return was;

    }

    schedule(err) {

        if (this.stopped) {
            return;
        }

        let delay = AUTH_ERRORS.includes(err?.code) ? TIMING.RECONNECT_AUTH : TIMING.RECONNECT[Math.min(this.attempt, TIMING.RECONNECT.length - 1)];
        this.attempt += 1;

        clearTimeout(this.timer);

        this.timer = setTimeout(() => {
            if (!this.stopped && !this.sock) {
                this.connect();
            }
        }, delay * 1000);

    }

    async connect() {

        clearTimeout(this.timer);

        let creds = {};

        try {
            creds = (await this.credentials()) || {};
        } catch (err) {
            this.logger?.debug(`${this.name}: could not read credentials: ${err.message}`);
        }

        if (this.stopped || this.sock) {
            return;
        }

        let frames = null;

        try {
            frames = creds.key ? new NoiseFrames(decodePsk(creds.key)) : new PlainFrames();
        } catch (err) {
            err.code = "EINVALID_KEY";
            this.failed(err);
            return;
        }

        let sock = this.iface.bridge();

        this.lastConnect = Date.now();
        this.sock = sock;
        this.frames = frames;
        this.password = creds.password || "";
        this.entities = [];

        let alive = true;
        let ended = false;
        this.gotHello = false;

        let close = (err) => {

            if (ended || this.sock !== sock) {
                return;
            }

            ended = true;

            let was = this.teardown(err);

            if (was) {
                this.schedule(err);
                return;
            }

            // plaintext, dropped before any answer (older ESPHome versions with encryption
            // just reset the connection): ask the device if it speaks noise
            let probed = Date.now() - (this.lastProbe || 0) < TIMING.PROBE_INTERVAL;

            if (!frames.encrypted && !this.gotHello && !probed && !AUTH_ERRORS.includes(err?.code) && !this.stopped) {

                this.lastProbe = Date.now();

                this.probe().then((noise) => {

                    // positive: probe again after the key was set & did not work
                    if (noise) {
                        this.lastProbe = 0;
                    }


                    if (this.stopped || this.sock) {
                        return;
                    }

                    if (noise) {
                        this.failed(error("Device requires an encryption key (api: encryption:)", "EENCRYPTION_REQUIRED"));
                    } else {
                        this.failed(err || error("Connection closed during connect", "ECONNCLOSED"));
                    }

                });

                return;

            }

            this.failed(err || error("Connection closed during connect", frames.encrypted && frames.state !== "ready" ? "ENO_ENCRYPTION" : "ECONNCLOSED"));

        };

        this.handshakeTimer = setTimeout(() => {
            close(error(`No answer within ${this.timeout / 1000}s`, "ETIMEDOUT"));
        }, this.timeout);

        sock.on("data", (chunk) => {

            alive = true;

            let results = [];

            try {
                results = frames.feed(chunk);
            } catch (err) {
                return close(err);
            }

            for (let result of results) {

                if (this.sock !== sock) {
                    return;
                }

                try {

                    if (result.ready) {
                        this.logger?.trace(`${this.name}: noise handshake done (${result.name}, ${result.mac})`);
                        this.hello();
                        continue;
                    }

                    this.message(result.type, result.payload, close);

                } catch (err) {

                    return close(err);

                }

            }

        });

        sock.on("error", (err) => {
            this.logger?.trace(`${this.name}: socket error: ${err.message}`);
            close(err);
        });

        sock.on("end", () => close(null));
        sock.on("close", () => close(null));

        // keepalive
        this.pinger = setInterval(() => {

            if (!this.connected) {
                return;
            }

            if (!alive) {
                return close(error("No ping response", "ETIMEDOUT"));
            }

            alive = false;
            this.send("PingRequest");

        }, TIMING.PING_INTERVAL);

        try {

            let start = frames.start();

            if (start) {
                sock.write(start);
            } else {
                this.hello();
            }

        } catch (err) {

            close(err);

        }

    }

    failed(err) {

        this.lastError = err;

        if (!AUTH_ERRORS.includes(err?.code)) {
            this.logger?.debug(`${this.name}: connect failed: ${err?.message}`);
        }

        this.emit("failed", err);
        this.schedule(err);

    }

    hello() {

        this.write("HelloRequest", {
            client_info: this.clientInfo,
            api_version_major: API_VERSION[0],
            api_version_minor: API_VERSION[1]
        });

        // like aioesphomeapi: always send the authentication, without waiting for the answer
        // (ESPHome < 2026.1 needs it, newer ones ignore it; an answer comes only for a wrong password)
        this.write("AuthenticationRequest", {
            password: this.password
        });

    }

    message(type, payload, close) {

        let def = BY_ID.get(type);

        if (!def) {

            // entity of an unsupported type while listing: name for the log
            if (UNSUPPORTED[type] && !this.connected) {
                let base = type === 41 ? { 1: ["name", "string"], 2: ["key", "fixed32"] } : ENTITY_BASE;
                this.entities.push({ type: UNSUPPORTED[type], ...protobuf.decode(base, payload) });
                return;
            }

            this.logger?.trace(`${this.name}: unknown message type ${type} (${payload.length} bytes)`);
            return;

        }

        let msg = protobuf.decode(def.schema, payload);

        if (ENTITY_TYPES[def.name]) {
            this.entities.push({ type: ENTITY_TYPES[def.name], ...msg });
            return;
        }

        if (STATE_TYPES[def.name]) {
            this.emit("state", { type: STATE_TYPES[def.name], ...msg });
            return;
        }

        switch (def.name) {

            case "HelloResponse":
                this.gotHello = true;
                this.apiVersion = [msg.api_version_major, msg.api_version_minor];
                this.logger?.trace(`${this.name}: hello from "${msg.name}" (${msg.server_info}, api ${this.apiVersion.join(".")})`);
                this.write("DeviceInfoRequest");
                break;

            case "AuthenticationResponse":
                if (msg.invalid_password) {
                    close(error("Invalid password", "EINVALID_PASSWORD"));
                }
                break;

            case "DeviceInfoResponse":
                this.info = msg;
                this.write("ListEntitiesRequest");
                break;

            case "ListEntitiesDoneResponse":

                clearTimeout(this.handshakeTimer);

                this.connected = true;
                this.attempt = 0;
                this.lastError = null;

                this.logger?.debug(`${this.name}: connected (${this.info?.esphome_version}, ${this.entities.length} entities)`);

                this.emit("open", this.info, this.entities);
                this.write("SubscribeStatesRequest");

                // homeassistant.event / homeassistant.action of the device (e.g. Doorman: "esphome.doorman"),
                // without the subscription ESPHome logs "dropped; client has not subscribed to actions"
                this.write("SubscribeHomeassistantServicesRequest");

                break;

            case "HomeassistantActionRequest": {

                let map = (list) => (list || []).reduce((obj, { key, value }) => {
                    obj[key] = value;
                    return obj;
                }, {});

                this.emit("action", {
                    service: msg.service,
                    event: msg.is_event,
                    data: map(msg.data),
                    data_template: map(msg.data_template),
                    variables: map(msg.variables)
                });

                break;

            }

            case "PingRequest":
                this.write("PingResponse");
                break;

            case "GetTimeRequest":
                this.write("GetTimeResponse", {
                    epoch_seconds: Math.floor(Date.now() / 1000)
                });
                break;

            case "DisconnectRequest":
                this.write("DisconnectResponse");
                close(error("Device closed the connection", "ECONNCLOSED"));
                break;

            default:
                // PingResponse, DisconnectResponse, ...
                break;

        }

    }

    write(name, obj = {}) {

        let def = BY_NAME.get(name);

        this.sock.write(this.frames.encode(def.id, protobuf.encode(def.schema, obj)));

    }

    /**
     * Send a message, connection must be open
     */
    send(name, obj = {}) {

        if (!this.connected || !this.sock) {
            throw error(`Device "${this.name}" not connected`, "ENOTCONNECTED");
        }

        this.write(name, obj);

    }

}


module.exports = {
    Api,
    TIMING,
    AUTH_ERRORS
};
