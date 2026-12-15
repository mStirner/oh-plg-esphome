// Fake ESPHome device (native API server, tcp), plaintext or noise (key set)
// Uses the protocol modules of the plugin for framing; the noise responder was
// cross-checked against the python reference implementation (noiseprotocol).

const net = require("net");
const { EventEmitter } = require("events");

const protobuf = require("../lib/protobuf.js");
const { BY_ID, BY_NAME } = require("../lib/messages.js");
const { encodeVarint, decodeVarint } = require("../lib/protobuf.js");
const { Handshake, decodePsk } = require("../lib/noise.js");

const LIST = {
    event: "ListEntitiesEventResponse",
    lock: "ListEntitiesLockResponse",
    binary_sensor: "ListEntitiesBinarySensorResponse",
    light: "ListEntitiesLightResponse",
    sensor: "ListEntitiesSensorResponse",
    switch: "ListEntitiesSwitchResponse",
    text_sensor: "ListEntitiesTextSensorResponse",
    button: "ListEntitiesButtonResponse"
};

const STATE = {
    event: "EventResponse",
    lock: "LockStateResponse",
    binary_sensor: "BinarySensorStateResponse",
    light: "LightStateResponse",
    sensor: "SensorStateResponse",
    switch: "SwitchStateResponse",
    text_sensor: "TextSensorStateResponse"
};

// IKEA Vindriktning with ESPHome (pm1006 + 3 RGB LEDs + fan switch)
const ENTITIES = () => [
    { type: "sensor", object_id: "pm_2_5", key: 1001, name: "PM 2.5", unit_of_measurement: "µg/m³", accuracy_decimals: 0, device_class: "pm25", state_class: 1 },
    { type: "sensor", object_id: "wifi_signal", key: 1002, name: "WiFi Signal", unit_of_measurement: "dBm", accuracy_decimals: 0, device_class: "signal_strength" },
    { type: "sensor", object_id: "uptime", key: 1003, name: "Uptime", unit_of_measurement: "s", accuracy_decimals: 0, disabled_by_default: true },
    { type: "binary_sensor", object_id: "status", key: 1004, name: "Status", is_status_binary_sensor: true, device_class: "connectivity" },
    { type: "binary_sensor", object_id: "fan_running", key: 1005, name: "Fan running" },
    { type: "text_sensor", object_id: "air_quality", key: 1006, name: "Air quality" },
    { type: "button", object_id: "restart", key: 1007, name: "Restart", device_class: "restart" },
    { type: "switch", object_id: "fan", key: 1008, name: "Fan" },
    { type: "light", object_id: "leds", key: 1009, name: "LEDs", supported_color_modes: [35], min_mireds: 153, max_mireds: 500, effects: ["None", "Rainbow", "Pulse"] }
];


class FakeEsphome extends EventEmitter {

    constructor({
        name = "vindriktning",
        friendlyName = "",
        mac = "AC:0B:FB:DD:7F:1D",
        version = "2022.12.3",
        apiMinor = 7,
        key = null,
        password = null,
        // older versions with encryption: plaintext connections are just dropped, no reject frame
        dropPlain = false,
        entities = ENTITIES()
    } = {}) {

        super();

        this.name = name;
        this.friendlyName = friendlyName;
        this.mac = mac;
        this.version = version;
        this.apiMinor = apiMinor;
        this.key = key;
        this.password = password;
        this.dropPlain = dropPlain;
        this.entities = entities;
        this.connections = 0;

        this.clients = new Set();
        this.received = [];     // [{ name, msg }]
        this.commands = [];     // switch/light/button commands

        this.states = {
            1001: { state: 12 },
            1002: { state: -61.4 },
            1003: { state: 3600 },
            1004: { state: true },
            1005: { state: false },
            1006: { state: "Good" },
            1008: { state: false },
            1009: { state: false, brightness: 1, red: 1, green: 0, blue: 0, color_mode: 35, effect: "None" }
        };

        this.server = net.createServer((sock) => this.connection(sock));

    }

    listen() {
        return new Promise((resolve) => {
            this.server.listen(this.port || 0, "127.0.0.1", () => {
                this.port = this.server.address().port;
                resolve(this);
            });
        });
    }

    close() {
        return new Promise((resolve) => {
            this.clients.forEach(({ sock }) => sock.destroy());
            this.server.close(() => resolve());
        });
    }

    // drop all connections (reboot)
    drop() {
        this.clients.forEach(({ sock }) => sock.destroy());
    }

    connection(sock) {

        let client = {
            sock,
            buffer: Buffer.alloc(0),
            mode: null,
            noise: null,
            send: null,
            receive: null,
            state: "init",
            subscribed: false
        };

        this.clients.add(client);
        this.connections += 1;

        sock.on("close", () => this.clients.delete(client));
        sock.on("error", () => { });

        sock.on("data", (chunk) => {

            client.buffer = Buffer.concat([client.buffer, chunk]);

            try {
                this.feed(client);
            } catch (err) {
                this.emit("error-test", err);
                sock.destroy();
            }

        });

    }

    feed(client) {

        while (client.buffer.length > 0) {

            if (!client.mode) {

                let indicator = client.buffer[0];

                if (indicator === 0x00) {

                    if (this.key && this.dropPlain) {
                        client.sock.destroy();
                        client.buffer = Buffer.alloc(0);
                        return;
                    }

                    if (this.key) {
                        // noise device, plaintext client: like ESPHome
                        let text = Buffer.from("Bad indicator byte");
                        client.sock.write(Buffer.concat([Buffer.from([0x01, 0x00, text.length + 1, 0x01]), text]));
                        client.sock.end();
                        client.buffer = Buffer.alloc(0);
                        return;
                    }

                    client.mode = "plain";

                } else if (indicator === 0x01) {

                    if (!this.key) {
                        // plaintext device, noise client
                        client.sock.destroy();
                        client.buffer = Buffer.alloc(0);
                        return;
                    }

                    client.mode = "noise";
                    client.state = "hello";

                } else {

                    client.sock.destroy();
                    return;

                }

            }

            if (client.mode === "plain") {

                let [len, l1] = decodeVarint(client.buffer, 1);
                let [type, l2] = decodeVarint(client.buffer, 1 + l1);
                let start = 1 + l1 + l2;

                if (client.buffer.length < start + len) {
                    return;
                }

                let payload = client.buffer.subarray(start, start + len);
                client.buffer = client.buffer.subarray(start + len);

                this.message(client, type, payload);
                continue;

            }

            // noise frames
            if (client.buffer.length < 3) {
                return;
            }

            let len = client.buffer.readUInt16BE(1);

            if (client.buffer.length < 3 + len) {
                return;
            }

            let frame = client.buffer.subarray(3, 3 + len);
            client.buffer = client.buffer.subarray(3 + len);

            if (client.state === "hello") {
                // NOISE_HELLO: empty frame
                client.state = "handshake";
                continue;
            }

            if (client.state === "handshake") {

                let hs = new Handshake(decodePsk(this.key), { initiator: false });

                try {
                    hs.readMessage(frame.subarray(1));
                } catch (err) {
                    let text = Buffer.from("Handshake MAC failure");
                    this.frame(client, Buffer.concat([Buffer.from([0x01]), Buffer.from(this.name + "\0" + this.mac + "\0")]));
                    this.frame(client, Buffer.concat([Buffer.from([0x01]), text]));
                    client.sock.end();
                    return;
                }

                // server hello: protocol 0x01, name\0, mac\0
                this.frame(client, Buffer.concat([Buffer.from([0x01]), Buffer.from(`${this.name}\0${this.mac}\0`)]));
                this.frame(client, Buffer.concat([Buffer.from([0x00]), hs.writeMessage()]));

                let { send, receive } = hs.split();
                client.send = send;
                client.receive = receive;
                client.state = "ready";
                continue;

            }

            let plain = client.receive.decrypt(frame);
            let type = plain.readUInt16BE(0);
            let size = plain.readUInt16BE(2);

            this.message(client, type, plain.subarray(4, 4 + size));

        }

    }

    frame(client, payload) {
        client.sock.write(Buffer.concat([Buffer.from([0x01, payload.length >> 8, payload.length & 0xff]), payload]));
    }

    write(client, name, obj = {}) {

        let { id, schema } = BY_NAME.get(name);
        let payload = protobuf.encode(schema, obj);

        if (client.mode === "plain") {
            client.sock.write(Buffer.concat([Buffer.from([0x00]), encodeVarint(payload.length), encodeVarint(id), payload]));
            return;
        }

        let header = Buffer.alloc(4);
        header.writeUInt16BE(id, 0);
        header.writeUInt16BE(payload.length, 2);

        this.frame(client, client.send.encrypt(Buffer.concat([header, payload])));

    }

    broadcast(name, obj) {
        this.clients.forEach((client) => {
            if (client.subscribed) {
                this.write(client, name, obj);
            }
        });
    }

    message(client, type, payload) {

        let def = BY_ID.get(type);
        let msg = def ? protobuf.decode(def.schema, payload) : {};

        this.received.push({ name: def?.name || type, msg });
        this.emit("message", def?.name, msg);

        switch (def?.name) {

            case "HelloRequest":
                client.authenticated = !this.password && this.apiMinor >= 14;
                this.write(client, "HelloResponse", {
                    api_version_major: 1,
                    api_version_minor: this.apiMinor,
                    server_info: `${this.name} (esphome v${this.version})`,
                    name: this.name
                });
                break;

            case "AuthenticationRequest":

                if (this.password && msg.password !== this.password) {
                    this.write(client, "AuthenticationResponse", { invalid_password: true });
                    client.sock.end();
                    return;
                }

                client.authenticated = true;

                // ESPHome < 2026.1 answers, newer ones ignore it
                if (this.apiMinor < 14) {
                    this.write(client, "AuthenticationResponse", { invalid_password: false });
                }

                break;

            case "DeviceInfoRequest":
                this.write(client, "DeviceInfoResponse", {
                    uses_password: Boolean(this.password),
                    name: this.name,
                    friendly_name: this.friendlyName,
                    mac_address: this.mac,
                    esphome_version: this.version,
                    compilation_time: "Dec  9 2026, 20:00:00",
                    model: "esp01_1m",
                    manufacturer: "Espressif"
                });
                break;

            case "ListEntitiesRequest":

                if (!client.authenticated) {
                    client.sock.destroy();
                    return;
                }

                this.entities.forEach((entity) => {
                    this.write(client, LIST[entity.type], entity);
                });

                this.write(client, "ListEntitiesDoneResponse");
                break;

            case "SubscribeStatesRequest":

                client.subscribed = true;

                this.entities.forEach((entity) => {
                    if (STATE[entity.type] && this.states[entity.key]) {
                        this.write(client, STATE[entity.type], { key: entity.key, ...this.states[entity.key] });
                    }
                });

                break;

            case "SubscribeHomeassistantServicesRequest":
                client.actions = true;
                break;

            case "PingRequest":
                this.write(client, "PingResponse");
                break;

            case "SwitchCommandRequest":
                this.commands.push({ name: def.name, msg });
                this.setState(msg.key, { state: msg.state });
                break;

            case "LightCommandRequest": {

                this.commands.push({ name: def.name, msg });

                let state = { ...this.states[msg.key] };

                if (msg.has_state) state.state = msg.state;
                if (msg.has_brightness) state.brightness = msg.brightness;
                if (msg.has_rgb) Object.assign(state, { red: msg.red, green: msg.green, blue: msg.blue });
                if (msg.has_color_temperature) state.color_temperature = msg.color_temperature;
                if (msg.has_effect) state.effect = msg.effect;

                this.setState(msg.key, state);
                break;

            }

            case "LockCommandRequest":

                this.commands.push({ name: def.name, msg });

                // like the Doorman: unlock = open the door, auto lock after a moment
                this.setState(msg.key, { state: msg.command === 1 ? 1 : 2 });

                if (msg.command !== 1) {
                    setTimeout(() => this.setState(msg.key, { state: 1 }), 100);
                }

                break;

            case "ButtonCommandRequest":
                this.commands.push({ name: def.name, msg });
                break;

            default:
                break;

        }

    }

    setState(key, state) {

        this.states[key] = { ...this.states[key], ...state };

        let entity = this.entities.find((e) => e.key === key);

        if (entity && STATE[entity.type]) {
            this.broadcast(STATE[entity.type], { key, ...this.states[key] });
        }

    }

    // homeassistant.event / .action, only to clients that subscribed (like ESPHome)
    action(obj) {

        let sent = 0;

        this.clients.forEach((client) => {
            if (client.actions) {
                this.write(client, "HomeassistantActionRequest", obj);
                sent += 1;
            }
        });

        return sent;

    }

    // device -> client requests
    request(name, obj) {
        this.clients.forEach((client) => {
            if (client.subscribed) {
                this.write(client, name, obj);
            }
        });
    }

}


module.exports = {
    FakeEsphome,
    ENTITIES
};
