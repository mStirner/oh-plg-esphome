// Tests with a fake ESPHome device (test/fake-esphome.js, plaintext & noise) and the real
// item classes of the backend (Device/Interface, Endpoint, State, Command, Vault, Labels).
// Components are mocked, no database/connector needed.
//
// OH_BACKEND=/path/to/OpenHaus/backend npm test

const { test, after } = require("node:test");
const assert = require("assert");
const path = require("path");
const net = require("net");
const { EventEmitter } = require("events");
const { spawnSync } = require("child_process");

const BACKEND = process.env.OH_BACKEND || path.resolve(__dirname, "../../../backend");

process.env.COMMAND_RESPONSE_TIMEOUT ||= "5000";
process.env.DATABASE_UPDATE_DEBOUNCE_TIMER ||= "15";
Object.assign(process.env, {
    VAULT_MASTER_PASSWORD: process.env.VAULT_MASTER_PASSWORD || "test-master-password",
    VAULT_BLOCK_CIPHER: "aes-256-cbc",
    VAULT_AUTH_TAG_BYTE_LEN: "16",
    VAULT_IV_BYTE_LEN: "16",
    VAULT_KEY_BYTE_LEN: "32",
    VAULT_SALT_BYTE_LEN: "16"
});

const req = (file) => require(path.join(BACKEND, file));

const Item = req("system/component/class.item.js");
const Device = req("components/devices/class.device.js");
const Interface = req("components/devices/class.interface.js");
const Endpoint = req("components/endpoints/class.endpoint.js");
const Command = req("components/endpoints/class.command.js");
const Vault = req("components/vault/class.vault.js");

const protobuf = require("../lib/protobuf.js");
const { Handshake, decodePsk } = require("../lib/noise.js");
const ent = require("../lib/entities.js");
const { TIMING } = require("../lib/api.js");
const { parse } = require("../discovery.js");
const { FakeEsphome, ENTITIES } = require("./fake-esphome.js");
const plugin = require("../index.js");

// fast reconnects
TIMING.RECONNECT.splice(0, TIMING.RECONNECT.length, 0.05);
TIMING.RECONNECT_AUTH = 0.2;
TIMING.WAKE_THROTTLE = 1000;
TIMING.PROBE_TIMEOUT = 1000;


// ---------------------------------------------------------------------------
// logger
// ---------------------------------------------------------------------------
const LOG = [];
const VERBOSE = process.env.VERBOSE === "1";

const logger = ["trace", "verbose", "debug", "info", "warn", "error"].reduce((obj, level) => {
    obj[level] = (...args) => {
        let msg = args.map((a) => a instanceof Error ? a.message : (typeof a === "object" ? JSON.stringify(a) : a)).join(" ");
        LOG.push([level, msg]);
        if (VERBOSE || level === "error") {
            console.log(`  [${level}] ${msg}`);
        }
    };
    return obj;
}, {});


// ---------------------------------------------------------------------------
// interface bridge -> fake device, like the connector does
// ---------------------------------------------------------------------------
const PORTS = new Map();   // host -> port of a fake device

Interface.prototype.bridge = function () {
    return net.connect(PORTS.get(this.settings.host) || 1, "127.0.0.1");
};


// ---------------------------------------------------------------------------
// mocked components, `found` as in system/component/class.component.js
// ---------------------------------------------------------------------------
function component(name, Cls) {

    const events = new EventEmitter();
    const items = [];
    const updates = [];

    if (Cls) {
        Object.defineProperty(Cls, "scope", {
            value: { logger, events, update: async () => { } },
            configurable: true
        });
    }

    const schema = Cls ? Item.schema().concat(Cls.schema()) : null;

    const matches = (filter, target) => {
        let found = false;
        let loop = (filter, target) => {
            for (let key in filter) {
                if (key === "labels" && Array.isArray(filter[key]) && Array.isArray(target[key])) {
                    found = filter[key].every((label) => target[key]?.toString().includes(label));
                    return;
                }
                if (typeof filter[key] === "object") {
                    loop(filter[key], target?.[key]);
                    return;
                }
                if (!target || !Object.hasOwnProperty.call(target, key)) {
                    found = false;
                    return;
                }
                found = filter[key] === target[key];
                if (!found) {
                    return;
                }
            }
        };
        loop(filter, target);
        return found;
    };

    // like the backend: Proxy whose get trap runs a RegExp on the property (throws on Symbols)
    const proxied = new Proxy(items, {
        get: (target, prop) => {
            new RegExp(/^\d+$/).test(prop);
            return target[prop];
        }
    });

    return {
        name,
        items: proxied,
        events,
        updates,
        async add(data) {

            let item = data;

            if (schema) {
                let { error, value } = schema.validate(data);
                if (error) {
                    throw new Error(`[${name}] ${error.message}`);
                }
                item = new Cls(value);
            }

            items.push(item);
            events.emit("add", item);

            return item;

        },
        async update(_id, data) {

            let item = items.find((i) => i._id === _id);

            updates.push({ _id, data: JSON.parse(JSON.stringify(data)) });

            if (data.labels && Cls) {
                let { value } = schema.validate({ ...JSON.parse(JSON.stringify(item)), labels: data.labels });
                item.labels = new Cls(value).labels;
            }

            ["name", "meta"].forEach((key) => {
                if (data[key] !== undefined) {
                    item[key] = data[key];
                }
            });

            events.emit("update", item);
            return item;

        },
        async remove(_id) {
            let index = items.findIndex((i) => i._id === _id);
            let [item] = items.splice(index, 1);
            events.emit("remove", item);
            return item;
        },
        found(filter, cb, nothing) {
            let matched = false;
            items.forEach((item) => {
                if (matches(filter, item)) {
                    matched = true;
                    cb(item);
                }
            });
            if (!matched && nothing instanceof Function) {
                process.nextTick(() => nothing(filter));
            }
            let listener = (item) => matches(filter, item) && cb(item);
            events.on("add", listener);
            return () => events.off("add", listener);
        }
    };

}

const C_DEVICES = component("devices", Device);
const C_ENDPOINTS = component("endpoints", Endpoint);
const C_MDNS = component("mdns");
const C_VAULT = component("vault", Vault);

Object.defineProperty(Command, "scope", {
    value: { logger, events: C_ENDPOINTS.events },
    configurable: true
});

// mdns item: `.match(cb)`, `.query()` like components/mdns
const mdnsMatchers = [];
let queries = 0;
const origMdnsAdd = C_MDNS.add;

C_MDNS.add = async (filter) => {
    return origMdnsAdd({
        ...filter,
        match(cb) {
            mdnsMatchers.push({ ...filter, cb });
        },
        query() {
            queries += 1;
        }
    });
};

const SERVICE = "_esphomelib._tcp.local";

// answer to a PTR query, like ESPHome sends it
function announce(name, host, txt = {}) {

    let instance = `${name}.${SERVICE}`;

    let packet = {
        type: "response",
        answers: [{ type: "PTR", name: SERVICE, data: instance }],
        additionals: [
            { type: "SRV", name: instance, data: { port: 6053, target: `${name}.local` } },
            { type: "TXT", name: instance, data: Object.entries(txt).map(([k, v]) => Buffer.from(`${k}=${v}`)) },
            { type: "A", name: `${name}.local`, data: host }
        ]
    };

    return Promise.all(mdnsMatchers.filter(({ name, type }) => name === SERVICE && type === "PTR").map(({ cb }) => cb(packet.answers[0], packet)));

}


// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeout = 4000, msg = "condition") {
    let start = Date.now();
    while (Date.now() - start < timeout) {
        try {
            if (await fn()) {
                return;
            }
        } catch (err) {
            // retry
        }
        await sleep(15);
    }
    throw new Error(`Timeout waiting for ${msg}`);
}

const trigger = (endpoint, alias, params = []) => new Promise((resolve) => {
    // objects as [{ key, value }] (older backends only take arrays)
    if (!Array.isArray(params)) {
        params = Object.entries(params).map(([key, value]) => ({ key, value }));
    }
    let cmd = endpoint.commands.find((c) => c.alias === alias);
    assert.ok(cmd, `command ${alias} exists on "${endpoint.name}"`);
    cmd.trigger(params, (err, ok) => resolve({ err, ok }));
});

const value = (endpoint, alias) => endpoint?.states.find((s) => s.alias === alias)?.value;
const deviceBy = (key, val) => C_DEVICES.items.find((d) => d.labels?.value?.(key) === val);
const endpointsOf = (device) => C_ENDPOINTS.items.filter((e) => e.device === device._id);
const endpointOf = (device, entity) => endpointsOf(device).find((e) => e.labels.value("esphome-entity") === entity);

const fakes = [];

async function fake(host, options) {
    let dev = await new FakeEsphome(options).listen();
    fakes.push(dev);
    PORTS.set(host, dev.port);
    return dev;
}


let started = false;

async function startPlugin() {

    if (started) {
        return;
    }

    started = true;

    await new Promise((resolve) => {
        plugin({}, logger, (intents, cb) => {
            assert.deepStrictEqual(intents, ["devices", "endpoints", "mdns", "vault"]);
            cb({}, [C_DEVICES, C_ENDPOINTS, C_MDNS, C_VAULT]);
            resolve();
        });
    });

}


after(async () => {
    await Promise.all(fakes.map((dev) => dev.close()));
    setTimeout(() => process.exit(0), 50).unref();
});


// ---------------------------------------------------------------------------
// units
// ---------------------------------------------------------------------------
test("protobuf: roundtrip, defaults, negative int32, packed repeated", () => {

    let schema = {
        1: ["name", "string"],
        2: ["key", "fixed32"],
        3: ["on", "bool"],
        4: ["value", "float"],
        5: ["decimals", "int32"],
        6: ["modes", "enum", true],
        7: ["effects", "string", true],
        8: ["count", "uint32"]
    };

    let obj = { name: "PM 2.5", key: 0xdeadbeef, on: true, value: 1.5, decimals: -2, modes: [1, 35], effects: ["None", "Rainbow"], count: 300 };
    let back = protobuf.decode(schema, protobuf.encode(schema, obj));

    assert.deepStrictEqual(back, obj);

    // defaults are not encoded
    assert.strictEqual(protobuf.encode(schema, { name: "", on: false, value: 0 }).length, 0);
    assert.deepStrictEqual(protobuf.decode(schema, Buffer.alloc(0)), { name: "", key: 0, on: false, value: 0, decimals: 0, modes: [], effects: [], count: 0 });

    // nested repeated messages
    let nested = { 1: ["service", "string"], 2: ["data", "message", true, { 1: ["key", "string"], 2: ["value", "string"] }], 3: ["one", "message", false, { 1: ["v", "uint32"] }] };
    let msg = { service: "esphome.doorman", data: [{ key: "a", value: "1" }, { key: "b", value: "" }], one: { v: 5 } };
    assert.deepStrictEqual(protobuf.decode(nested, protobuf.encode(nested, msg)), msg);
    assert.strictEqual(protobuf.decode(nested, Buffer.alloc(0)).one, null);

    // packed: field 6, wire type 2, [1, 35]
    let packed = Buffer.from([0x32, 0x02, 0x01, 0x23]);
    assert.deepStrictEqual(protobuf.decode(schema, packed).modes, [1, 35]);

    // unknown fields skipped (field 15 varint, field 16 fixed64)
    let unknown = Buffer.concat([Buffer.from([0x78, 0x05]), Buffer.from([0x81, 0x01, 0, 0, 0, 0, 0, 0, 0, 0]), protobuf.encode(schema, { count: 7 })]);
    assert.strictEqual(protobuf.decode(schema, unknown).count, 7);

});

test("noise: handshake & transport between initiator and responder", () => {

    let psk = Buffer.alloc(32, 7);
    let client = new Handshake(psk);
    let server = new Handshake(psk, { initiator: false });

    server.readMessage(client.writeMessage());
    client.readMessage(server.writeMessage());

    let c = client.split();
    let s = server.split();

    assert.strictEqual(s.receive.decrypt(c.send.encrypt(Buffer.from("hello"))).toString(), "hello");
    assert.strictEqual(c.receive.decrypt(s.send.encrypt(Buffer.from("world"))).toString(), "world");

    // wrong key
    let bad = new Handshake(Buffer.alloc(32, 8), { initiator: false });
    assert.throws(() => bad.readMessage(new Handshake(psk).writeMessage()));

    assert.throws(() => decodePsk("dG9vIHNob3J0"));

});

test("noise: interop with python noiseprotocol (skipped without it)", (t) => {

    let check = spawnSync("python3", ["-c", "import noise"]);

    if (check.status !== 0) {
        return t.skip("python3 noiseprotocol not installed");
    }

    let key = require("crypto").randomBytes(32).toString("base64");
    let hs = new Handshake(decodePsk(key));
    let msg1 = hs.writeMessage().toString("hex");

    let script = [
        "import sys, base64",
        "from noise.connection import NoiseConnection",
        "p = NoiseConnection.from_name(b'Noise_NNpsk0_25519_ChaChaPoly_SHA256')",
        "p.set_as_responder(); p.set_psks(base64.b64decode(sys.argv[1])); p.set_prologue(b'NoiseAPIInit\\x00\\x00'); p.start_handshake()",
        "p.read_message(bytes.fromhex(sys.argv[2]))",
        "print(p.write_message().hex())",
        "print(p.encrypt(b'from python').hex())"
    ].join("\n");

    let out = spawnSync("python3", ["-I", "-c", script, key, msg1], { encoding: "utf8" });
    assert.strictEqual(out.status, 0, out.stderr);

    let [msg2, data] = out.stdout.trim().split("\n");
    hs.readMessage(Buffer.from(msg2, "hex"));

    assert.strictEqual(hs.split().receive.decrypt(Buffer.from(data, "hex")).toString(), "from python");

});

test("entities: aliases, light definition, commands, values", () => {

    let list = ENTITIES();
    let supported = list.filter(ent.supported);

    assert.deepStrictEqual(supported.map(({ key }) => key), [1001, 1002, 1005, 1006, 1007, 1008, 1009], "no disabled/status entities");
    assert.deepStrictEqual([...ent.deviceAliases(supported).values()], ["PM_2_5", "WIFI_SIGNAL", "FAN_RUNNING", "AIR_QUALITY", "RESTART"]);

    // hidden by default: controls kept (Doorman "Relay", "Hallway Light"), sensors/buttons skipped
    assert.ok(ent.supported({ type: "switch", key: 1, name: "Relay", disabled_by_default: true }));
    assert.ok(ent.supported({ type: "light", key: 2, name: "Hallway Light", supported_color_modes: [1], disabled_by_default: true }));
    assert.ok(!ent.supported({ type: "button", key: 3, name: "Restore Factory Settings", disabled_by_default: true }));
    assert.ok(!ent.supported({ type: "sensor", key: 4, name: "Uptime", disabled_by_default: true }));

    // on/off light (binary): only ON/OFF/TOGGLE
    let binary = ent.definition("light", { device: "Doorman S3", entity: { type: "light", key: 2, name: "Hallway Light", supported_color_modes: [1] } });
    assert.strictEqual(binary.name, "Doorman S3 Hallway Light");
    assert.deepStrictEqual(binary.commands.map(({ alias }) => alias), ["ON", "OFF", "TOGGLE"]);
    assert.deepStrictEqual(binary.states.map(({ alias }) => alias), ["ON"]);

    // alias collision: sensor & binary sensor "status"
    let aliases = ent.deviceAliases([
        { type: "sensor", key: 1, name: "Status" },
        { type: "binary_sensor", key: 2, name: "Status" }
    ]);
    assert.deepStrictEqual([...aliases.values()], ["STATUS", "STATUS_BINARY_SENSOR"]);

    // no object_id (newer ESPHome): from the name
    assert.strictEqual(ent.objectId({ name: "PM 2.5 Sensor" }), "pm_25_sensor");

    let light = list.find(({ type }) => type === "light");
    let def = ent.definition("light", { device: "Vindriktning", entity: light });

    assert.strictEqual(def.name, "Vindriktning LEDs");
    assert.deepStrictEqual(def.states.map(({ alias }) => alias), ["ON", "BRIGHTNESS", "HUE", "SATURATION", "RGB", "EFFECT"]);
    assert.deepStrictEqual(def.commands.map(({ alias }) => alias), ["ON", "OFF", "TOGGLE", "BRIGHTNESS", "COLOR", "EFFECT"]);
    assert.deepStrictEqual(def.commands.find(({ alias }) => alias === "EFFECT").params[0].enum.map(({ value }) => value), ["None", "Rainbow", "Pulse"]);

    // color temperature light
    let ct = ent.definition("light", { device: "x", entity: { type: "light", key: 1, name: "CT", supported_color_modes: [11], min_mireds: 153, max_mireds: 500 } });
    assert.deepStrictEqual(ct.states.find(({ alias }) => alias === "COLOR_TEMP"), { name: "Color temperature (K)", alias: "COLOR_TEMP", type: "number", min: 2000, max: 6536 });

    // commands
    let [name, msg] = ent.command(light, "COLOR", { hue: 120, saturation: 100, transition: 1.5 });
    assert.strictEqual(name, "LightCommandRequest");
    assert.deepStrictEqual([msg.red, msg.green, msg.blue].map((v) => Math.round(v * 255)), [0, 255, 0]);
    assert.strictEqual(msg.transition_length, 1500);

    assert.deepStrictEqual(ent.command(light, "COLOR", { hex: "#ff8000" })[1].green.toFixed(3), (128 / 255).toFixed(3));
    assert.deepStrictEqual(ent.command(light, "COLOR", { r: 0, g: 0, b: 255 })[1].blue, 1);
    assert.deepStrictEqual(ent.command(light, "BRIGHTNESS", { brightness: 0 })[1], { key: 1009, has_state: true, state: false });
    assert.strictEqual(ent.command(light, "EFFECT", { effect: "rainbow" })[1].effect, "Rainbow");
    assert.strictEqual(ent.command(light, "TOGGLE", {}, { ON: true })[1].state, false);
    assert.throws(() => ent.command(light, "BRIGHTNESS", {}), /brightness/);

    // values
    assert.deepStrictEqual(ent.values(light, { state: true, brightness: 0.5, red: 0, green: 1, blue: 0, effect: "None" }), {
        ON: true, BRIGHTNESS: 50, HUE: 120, SATURATION: 100, RGB: "#00ff00", EFFECT: "None"
    });
    assert.strictEqual(ent.values(list[1], { state: -61.4 }, "WIFI_SIGNAL").WIFI_SIGNAL, -61);
    assert.strictEqual(ent.values(list[0], { state: NaN }, "PM_2_5").PM_2_5, null);
    assert.strictEqual(ent.values(list[0], { state: 5, missing_state: true }, "PM_2_5").PM_2_5, null);

    assert.deepStrictEqual(ent.hsvToRgb(0, 0), [1, 1, 1]);

});

test("discovery: parse PTR answer with SRV/TXT/A", () => {

    let instance = `vindriktning.${SERVICE}`;

    assert.deepStrictEqual(parse({ data: instance }, {
        answers: [],
        additionals: [
            { type: "SRV", name: instance, data: { port: 6053, target: "vindriktning.local" } },
            { type: "TXT", name: instance, data: [Buffer.from("version=2022.12.3"), Buffer.from("mac=ac0bfbdd7f1d")] },
            { type: "A", name: "vindriktning.local", data: "192.168.2.50" }
        ]
    }), {
        name: "vindriktning",
        host: "192.168.2.50",
        port: 6053,
        txt: { version: "2022.12.3", mac: "ac0bfbdd7f1d" }
    });

    // no A record: nothing
    assert.strictEqual(parse({ data: instance }, { answers: [], additionals: [] }), null);

});


// ---------------------------------------------------------------------------
// plaintext device (ESPHome 2022.12, like the Vindriktning)
// ---------------------------------------------------------------------------
let dev = null;
let device = null;
let main = null;
let fan = null;
let leds = null;

test("mdns: device added, connected, endpoints created, states", async () => {

    await startPlugin();
    await waitFor(() => queries >= 1, 2000, "PTR query sent");

    dev = await fake("10.1.0.1");

    await announce("vindriktning", "10.1.0.1", {
        version: "2022.12.3",
        mac: "ac0bfbdd7f1d",
        platform: "ESP8266",
        board: "esp01_1m",
        network: "wifi"
    });

    await waitFor(() => (device = deviceBy("esphome-mac", "ac0bfbdd7f1d")), 2000, "device");

    assert.deepStrictEqual(device.interfaces.map((i) => [i.settings.socket, i.settings.host, i.settings.port]), [["tcp", "10.1.0.1", 6053]]);
    assert.strictEqual(device.labels.value("platform"), "ESP8266");

    await waitFor(() => (main = endpointOf(device, "device")) && value(main, "AVAILABLE") === true, 3000, "connected");
    await waitFor(() => (fan = endpointOf(device, "switch")) && (leds = endpointOf(device, "light")), 2000, "entity endpoints");

    assert.deepStrictEqual(main.states.map(({ alias }) => alias), ["AVAILABLE", "PM_2_5", "WIFI_SIGNAL", "FAN_RUNNING", "AIR_QUALITY"]);
    assert.deepStrictEqual(main.commands.map(({ alias }) => alias), ["RESTART"]);
    assert.strictEqual(main.states.find(({ alias }) => alias === "PM_2_5").name, "PM 2.5 (µg/m³)");

    await waitFor(() => value(main, "PM_2_5") === 12, 2000, "pm2.5");
    await waitFor(() => value(main, "AIR_QUALITY") === "Good", 2000, "all states");
    assert.strictEqual(value(main, "WIFI_SIGNAL"), -61);
    assert.strictEqual(value(main, "FAN_RUNNING"), false);
    assert.strictEqual(value(main, "AIR_QUALITY"), "Good");

    assert.strictEqual(fan.name, "vindriktning Fan");
    assert.strictEqual(leds.name, "vindriktning LEDs");
    await waitFor(() => value(leds, "RGB") === "#ff0000", 2000, "light state");
    assert.strictEqual(value(leds, "ON"), false);

    // hello & authentication with empty password, client info
    let hello = dev.received.find(({ name }) => name === "HelloRequest").msg;
    assert.strictEqual(hello.client_info, "OpenHaus");
    assert.ok(dev.received.some(({ name, msg }) => name === "AuthenticationRequest" && msg.password === ""));

    // labels from DeviceInfo
    await waitFor(() => device.labels.value("version") === "2022.12.3" && device.labels.value("model") === "esp01_1m", 2000, "device info labels");

    // no vault for a plaintext device
    assert.strictEqual(C_VAULT.items.length, 0);

});

test("sensor update pushed by the device", async () => {

    dev.setState(1001, { state: 25.4 });
    await waitFor(() => value(main, "PM_2_5") === 25, 2000, "pm2.5 25");

    dev.setState(1006, { state: "Bad" });
    await waitFor(() => value(main, "AIR_QUALITY") === "Bad", 2000, "air quality");

});

test("switch: ON, TOGGLE", async () => {

    let res = await trigger(fan, "ON");
    assert.ifError(res.err);
    assert.strictEqual(res.ok, true);

    await waitFor(() => value(fan, "ON") === true, 2000, "fan on");
    assert.deepStrictEqual(dev.commands.pop(), { name: "SwitchCommandRequest", msg: { key: 1008, state: true, device_id: 0 } });

    await trigger(fan, "TOGGLE");
    await waitFor(() => value(fan, "ON") === false, 2000, "fan off");

});

test("light: color, brightness, effect, off with transition", async () => {

    let res = await trigger(leds, "COLOR", { hue: 240, saturation: 100 });
    assert.ifError(res.err);

    await waitFor(() => value(leds, "RGB") === "#0000ff" && value(leds, "ON") === true, 2000, "blue");
    assert.strictEqual(value(leds, "HUE"), 240);

    await trigger(leds, "BRIGHTNESS", [{ key: "brightness", value: 40 }]);
    await waitFor(() => value(leds, "BRIGHTNESS") === 40, 2000, "brightness");

    await trigger(leds, "EFFECT", { effect: "pulse" });
    await waitFor(() => value(leds, "EFFECT") === "Pulse", 2000, "effect");

    // hex via node-red (param not declared, passed raw)
    await trigger(leds, "COLOR", { hex: "#00ff00" });
    await waitFor(() => value(leds, "RGB") === "#00ff00", 2000, "green");

    await trigger(leds, "OFF", { transition: 2 });
    await waitFor(() => value(leds, "ON") === false, 2000, "off");

    let last = dev.commands[dev.commands.length - 1].msg;
    assert.strictEqual(last.has_transition_length, true);
    assert.strictEqual(last.transition_length, 2000);

    // invalid
    res = await trigger(leds, "BRIGHTNESS", []);
    assert.ok(res.err);
    assert.strictEqual(res.ok, false);

});

test("button: RESTART", async () => {

    let res = await trigger(main, "RESTART");
    assert.ifError(res.err);

    await waitFor(() => dev.commands.some(({ name, msg }) => name === "ButtonCommandRequest" && msg.key === 1007), 2000, "button");

});

test("device requests: ping & time are answered", async () => {

    let pings = dev.received.filter(({ name }) => name === "PingResponse").length;

    dev.request("PingRequest", {});
    dev.request("GetTimeRequest", {});

    await waitFor(() => dev.received.filter(({ name }) => name === "PingResponse").length === pings + 1, 2000, "ping response");
    await waitFor(() => dev.received.some(({ name }) => name === "GetTimeResponse"), 2000, "time response");

    let time = dev.received.find(({ name }) => name === "GetTimeResponse").msg.epoch_seconds;
    assert.ok(Math.abs(time - Date.now() / 1000) < 5);

});

test("homeassistant events/actions: subscribed, HA_EVENT/HA_ACTION states (e.g. Doorman)", async () => {

    await waitFor(() => dev.received.some(({ name }) => name === "SubscribeHomeassistantServicesRequest"), 2000, "subscription");

    // like the Doorman: homeassistant.event esphome.doorman
    assert.strictEqual(dev.action({
        service: "esphome.doorman",
        is_event: true,
        data: [{ key: "type", value: "door_call" }, { key: "command", value: "0x1100" }]
    }), 1, "delivered");

    let ev = null;
    await waitFor(() => (ev = value(main, "HA_EVENT")) !== undefined && ev !== null, 2000, "HA_EVENT");

    let parsed = JSON.parse(ev);
    assert.strictEqual(parsed.event, "esphome.doorman");
    assert.deepStrictEqual(parsed.data, { type: "door_call", command: "0x1100" });
    assert.ok(parsed.timestamp > 0);

    // same event again -> new value (timestamp), state event fires again
    await sleep(5);
    dev.action({ service: "esphome.doorman", is_event: true, data: [{ key: "type", value: "door_call" }, { key: "command", value: "0x1100" }] });
    await waitFor(() => value(main, "HA_EVENT") !== ev, 2000, "second event");

    // real Doorman: data empty, data_template with placeholders + variables
    let before = value(main, "HA_EVENT");
    await sleep(5);
    dev.action({
        service: "esphome.doorman",
        is_event: true,
        data_template: [
            { key: "telegram", value: "{{ telegram }}" },
            { key: "type", value: "{{type}}" },
            { key: "address", value: "{{ address }}" },
            { key: "serial_number", value: "{{ serial_number }}" }
        ],
        variables: [
            { key: "telegram", value: "1" },
            { key: "type", value: "ACK_STATUS" },
            { key: "address", value: "0" },
            { key: "serial_number", value: "0" }
        ]
    });
    await waitFor(() => value(main, "HA_EVENT") !== before, 2000, "doorman template event");
    let doorman = JSON.parse(value(main, "HA_EVENT"));
    assert.deepStrictEqual(doorman.data, { telegram: "1", type: "ACK_STATUS", address: "0", serial_number: "0" });
    assert.strictEqual(doorman.data_template, undefined, "everything rendered");
    assert.strictEqual(doorman.variables, undefined);

    // action (service call), template with a filter stays raw
    dev.action({
        service: "notify.mobile_app",
        data: [{ key: "message", value: "Ding Dong" }],
        data_template: [{ key: "title", value: "{{ name | upper }}" }],
        variables: [{ key: "name", value: "door" }]
    });
    await waitFor(() => value(main, "HA_ACTION"), 2000, "HA_ACTION");
    let act = JSON.parse(value(main, "HA_ACTION"));
    assert.deepStrictEqual(act.data, { message: "Ding Dong" });
    assert.deepStrictEqual(act.data_template, { title: "{{ name | upper }}" });
    assert.deepStrictEqual(act.variables, { name: "door" });

});

test("lock (Doorman \"Entrance Door\" on a sub device): endpoint, unlock, auto lock", async () => {

    let door = await fake("10.1.0.50", {
        name: "doorman-s3",
        friendlyName: "Doorman S3",
        mac: "AC:00:00:00:00:50",
        version: "2027.1.0-dev",
        apiMinor: 14,
        entities: [
            { type: "lock", key: 5001, name: "Entrance Door", device_id: 77 },
            { type: "lock", key: 5002, name: "Second Entrance Door", device_id: 77, disabled_by_default: true },
            { type: "lock", key: 5003, name: "Safe", requires_code: true, supports_open: true },
            { type: "switch", key: 5004, name: "Experimental Firmware", disabled_by_default: true, entity_category: 1 },
            { type: "switch", key: 5005, name: "Relay", disabled_by_default: true },
            { type: "event", key: 5006, name: "Entrance Doorbell", device_class: "doorbell", event_types: ["default"], device_id: 78 },
            // same name -> same key as the event, hidden (Doorman)
            { type: "binary_sensor", key: 5006, name: "Entrance Doorbell", disabled_by_default: true, device_id: 78 }
        ]
    });

    door.states = { 5001: { state: 1, device_id: 77 }, 5003: { state: 1 } };

    await announce("doorman-s3", "10.1.0.50", { mac: "ac0000000050" });

    let device = null;
    await waitFor(() => (device = deviceBy("esphome-mac", "ac0000000050")), 2000, "device");

    let locks = [];
    // hidden "Second Entrance Door" is created too (controls are kept, only hidden sensors/buttons are skipped)
    await waitFor(() => (locks = endpointsOf(device).filter((e) => e.labels.value("esphome-entity") === "lock")).length === 3, 3000, "lock endpoints");
    assert.ok(locks.some((e) => e.name === "Doorman S3 Second Entrance Door"));

    let entrance = locks.find((e) => e.name === "Doorman S3 Entrance Door");
    assert.ok(entrance, "entrance door endpoint");
    assert.deepStrictEqual(entrance.commands.map(({ alias }) => alias), ["UNLOCK", "LOCK"]);
    await waitFor(() => value(entrance, "STATE") === "Locked" && value(entrance, "LOCKED") === true, 2000, "locked");

    let res = await trigger(entrance, "UNLOCK");
    assert.ifError(res.err);

    // command for the sub device
    await waitFor(() => door.commands.length === 1, 2000, "command");
    assert.deepStrictEqual(door.commands[0].msg, { key: 5001, command: 0, has_code: false, code: "", device_id: 77 });

    await waitFor(() => value(entrance, "STATE") === "Unlocked" && value(entrance, "LOCKED") === false, 2000, "unlocked");
    await waitFor(() => value(entrance, "STATE") === "Locked", 2000, "auto lock");

    // lock with code + open
    let safe = locks.find((e) => e.name === "Doorman S3 Safe");
    assert.deepStrictEqual(safe.commands.map(({ alias }) => alias), ["UNLOCK", "LOCK", "OPEN"]);

    res = await trigger(safe, "OPEN", []);
    assert.ok(res.err, "code required");

    res = await trigger(safe, "OPEN", { code: "1234" });
    assert.ifError(res.err);
    await waitFor(() => door.commands.length === 2, 2000, "open command");
    assert.deepStrictEqual(door.commands[1].msg, { key: 5003, command: 2, has_code: true, code: "1234", device_id: 0 });

    // hidden config switch skipped, hidden plain switch kept
    let switches = endpointsOf(device).filter((e) => e.labels.value("esphome-entity") === "switch");
    assert.deepStrictEqual(switches.map(({ name }) => name), ["Doorman S3 Relay"]);

    // event entity: state on the device endpoint, fires twice for the same event type
    let main = endpointsOf(device).find((e) => e.labels.value("esphome-entity") === "device");
    assert.ok(main.states.some(({ alias, type }) => alias === "ENTRANCE_DOORBELL" && type === "string"));
    assert.strictEqual(value(main, "ENTRANCE_DOORBELL"), null);

    door.setState(5006, { event_type: "default", device_id: 78 });
    await waitFor(() => value(main, "ENTRANCE_DOORBELL"), 2000, "doorbell");
    let first = value(main, "ENTRANCE_DOORBELL");
    assert.strictEqual(JSON.parse(first).event_type, "default");

    await sleep(5);
    door.setState(5006, { event_type: "default", device_id: 78 });
    await waitFor(() => value(main, "ENTRANCE_DOORBELL") !== first, 2000, "second ring");

    // state of the binary sensor with the same key: no fake doorbell event
    let ring = value(main, "ENTRANCE_DOORBELL");
    door.broadcast("BinarySensorStateResponse", { key: 5006, state: true, device_id: 78 });
    door.broadcast("BinarySensorStateResponse", { key: 5006, state: false, device_id: 78 });
    await sleep(100);
    assert.strictEqual(value(main, "ENTRANCE_DOORBELL"), ring, "binary sensor does not fire the event");

    await door.close();

});

test("reboot: AVAILABLE false, reconnect, no duplicate endpoints, commands still work", async () => {

    let count = endpointsOf(device).length;

    dev.drop();

    await waitFor(() => value(main, "AVAILABLE") === false, 2000, "unavailable");

    let res = await trigger(fan, "ON");
    assert.ok(res.err, "command fails while offline");

    await waitFor(() => value(main, "AVAILABLE") === true, 3000, "reconnected");
    assert.strictEqual(endpointsOf(device).length, count);

    res = await trigger(fan, "ON");
    assert.ifError(res.err);
    await waitFor(() => value(fan, "ON") === true, 2000, "fan on again");

});

test("firmware update with a new sensor: state added to the existing endpoint", async () => {

    dev.entities.push({ type: "sensor", object_id: "temperature", key: 1010, name: "Temperature", unit_of_measurement: "°C", accuracy_decimals: 1, device_class: "temperature" });
    dev.states[1010] = { state: 21.37 };

    let id = main._id;
    dev.drop();

    await waitFor(() => value(main, "TEMPERATURE") === 21.4, 3000, "new state");

    assert.strictEqual(endpointOf(device, "device")._id, id, "same endpoint");

    let update = C_ENDPOINTS.updates.filter(({ _id, data }) => _id === id && data.states).pop();
    assert.ok(update.data.states.some(({ alias }) => alias === "TEMPERATURE"), "persisted");

});

test("mdns: new ip -> interface updated, reconnect", async () => {

    PORTS.set("10.1.0.2", dev.port);

    await announce("vindriktning", "10.1.0.2", { mac: "ac0bfbdd7f1d", version: "2022.12.3" });

    await waitFor(() => device.interfaces[0].settings.host === "10.1.0.2", 2000, "new host");
    await waitFor(() => value(main, "AVAILABLE") === true, 3000, "connected");

    assert.strictEqual(C_DEVICES.items.filter((d) => d.labels.value("esphome-mac") === "ac0bfbdd7f1d").length, 1);

});


// ---------------------------------------------------------------------------
// encrypted device (ESPHome 2026, noise)
// ---------------------------------------------------------------------------
const KEY = Buffer.alloc(32, 42).toString("base64");

let enc = null;
let encDevice = null;

test("noise device: vault created, no key -> warning, key set -> connected", async () => {

    enc = await fake("10.1.0.10", {
        name: "office-sensor",
        friendlyName: "Office Sensor",
        mac: "AA:BB:CC:00:11:22",
        version: "2026.11.0",
        apiMinor: 14,
        key: KEY,
        entities: [
            { type: "sensor", key: 2001, name: "Temperature", unit_of_measurement: "°C", accuracy_decimals: 1, device_class: "temperature" },
            { type: "switch", key: 2002, name: "Relay" }
        ]
    });

    enc.states = { 2001: { state: 22.04 }, 2002: { state: true } };

    await announce("office-sensor", "10.1.0.10", {
        mac: "aabbcc001122",
        version: "2026.11.0",
        friendly_name: "Office Sensor",
        api_encryption: "Noise_NNpsk0_25519_ChaChaPoly_SHA256"
    });

    await waitFor(() => (encDevice = deviceBy("esphome-mac", "aabbcc001122")), 2000, "device");
    assert.strictEqual(encDevice.labels.value("esphome-encryption"), "true");

    let vault = null;
    await waitFor(() => (vault = C_VAULT.items.find((v) => v.labels.value("esphome-device") === encDevice._id)), 2000, "vault");

    assert.deepStrictEqual(vault.secrets.map(({ key }) => key), ["ENCRYPTION_KEY", "PASSWORD"]);

    await waitFor(() => LOG.some(([level, msg]) => level === "warn" && msg.includes("office-sensor") && msg.includes("ENCRYPTION_KEY")), 2000, "warning");
    assert.strictEqual(LOG.filter(([level, msg]) => level === "warn" && msg.includes("office-sensor")).length, 1, "warned once");

    // the user sets the key in the vault
    vault.secrets[0].value = require(path.join(BACKEND, "components/vault/encrypt.js"))(KEY);
    await C_VAULT.update(vault._id, { secrets: JSON.parse(JSON.stringify(vault.secrets)) });

    let main = null;
    await waitFor(() => (main = endpointOf(encDevice, "device")) && value(main, "AVAILABLE") === true, 3000, "connected via noise");
    await waitFor(() => value(main, "TEMPERATURE") === 22, 2000, "temperature");

    // friendly name from DeviceInfo
    await waitFor(() => encDevice.name === "Office Sensor", 2000, "renamed");

    let relay = endpointOf(encDevice, "switch");
    await waitFor(() => value(relay, "ON") === true, 2000, "relay state");

    let res = await trigger(relay, "OFF");
    assert.ifError(res.err);
    await waitFor(() => value(relay, "ON") === false, 2000, "relay off");

});

test("noise device: wrong key -> EINVALID_KEY warning", async () => {

    let vault = C_VAULT.items.find((v) => v.labels.value("esphome-device") === encDevice._id);

    vault.secrets[0].value = require(path.join(BACKEND, "components/vault/encrypt.js"))(Buffer.alloc(32, 1).toString("base64"));
    await C_VAULT.update(vault._id, {});

    await waitFor(() => LOG.some(([level, msg]) => level === "warn" && msg.includes("Office Sensor") && msg.includes("key in the vault is wrong")), 3000, "wrong key warning");
    await waitFor(() => value(endpointOf(encDevice, "device"), "AVAILABLE") === false, 2000, "unavailable");

    // fixed again
    vault.secrets[0].value = require(path.join(BACKEND, "components/vault/encrypt.js"))(KEY);
    await C_VAULT.update(vault._id, {});

    await waitFor(() => value(endpointOf(encDevice, "device"), "AVAILABLE") === true, 3000, "connected again");

});


test("older noise device drops plaintext without answer: probe detects encryption, vault + warning", async () => {

    // like the Vindriktning: ESPHome 2022.12 with encryption, mdns without api_encryption
    let old = await fake("10.1.0.30", {
        name: "air-sensor",
        mac: "AC:0B:FB:DD:7F:99",
        version: "2022.12.3",
        apiMinor: 7,
        key: KEY,
        dropPlain: true,
        entities: [{ type: "sensor", key: 4001, name: "PM 2.5", unit_of_measurement: "µg/m³", accuracy_decimals: 0 }]
    });

    old.states = { 4001: { state: 7 } };

    await announce("air-sensor", "10.1.0.30", { mac: "ac0bfbdd7f99", version: "2022.12.3" });

    let device = null;
    await waitFor(() => (device = deviceBy("esphome-mac", "ac0bfbdd7f99")), 2000, "device");
    assert.ok(!device.labels.value("esphome-encryption"), "not announced");

    let vault = null;
    await waitFor(() => (vault = C_VAULT.items.find((v) => v.labels.value("esphome-device") === device._id)), 3000, "vault after probe");
    await waitFor(() => LOG.some(([level, msg]) => level === "warn" && msg.includes("air-sensor") && msg.includes("ENCRYPTION_KEY")), 2000, "warning");

    // mdns answers every few seconds (dashboard): no reconnect storm while the key is missing
    TIMING.RECONNECT_AUTH = 5;
    await sleep(300);
    let before = old.connections;

    for (let i = 0; i < 10; i++) {
        await announce("air-sensor", "10.1.0.30", { mac: "ac0bfbdd7f99", version: "2022.12.3" });
        await sleep(20);
    }

    await sleep(100);
    assert.strictEqual(old.connections, before, "no connects triggered by mdns");
    TIMING.RECONNECT_AUTH = 0.2;

    vault.secrets[0].value = require(path.join(BACKEND, "components/vault/encrypt.js"))(KEY);
    await C_VAULT.update(vault._id, {});

    await waitFor(() => value(endpointOf(device, "device"), "PM_25") === 7, 3000, "connected with key");

});

test("offline plaintext device: mdns answers are throttled, no vault", async () => {

    let off = await fake("10.1.0.40", { name: "offline-thing", mac: "AC:00:00:00:00:40" });
    await off.close();

    // device "answers mdns" but the api port is closed
    PORTS.set("10.1.0.40", 1);

    await announce("offline-thing", "10.1.0.40", { mac: "ac0000000040" });

    let device = null;
    await waitFor(() => (device = deviceBy("esphome-mac", "ac0000000040")), 2000, "device");

    let connects = () => LOG.filter(([level, msg]) => level === "debug" && msg.includes("offline-thing: connect failed")).length;

    await waitFor(() => connects() >= 1, 3000, "first attempt");

    // production backoff for this test
    let fast = [...TIMING.RECONNECT];
    TIMING.RECONNECT.splice(0, TIMING.RECONNECT.length, 5);
    await sleep(100);

    let start = connects();

    for (let i = 0; i < 20; i++) {
        await announce("offline-thing", "10.1.0.40", { mac: "ac0000000040" });
        await sleep(25);
    }

    // 500ms of announcements: throttle 1s + backoff -> at most 2 more attempts
    TIMING.RECONNECT.splice(0, TIMING.RECONNECT.length, ...fast);

    assert.ok(connects() - start <= 2, `attempts: ${connects() - start}`);
    assert.ok(!C_VAULT.items.some((v) => v.labels.value("esphome-device") === device._id), "no vault for an offline device");

});


// ---------------------------------------------------------------------------
// old device with api password, added by hand
// ---------------------------------------------------------------------------
test("password device added by hand: wrong password -> vault, password set -> connected", async () => {

    let pw = await fake("10.1.0.20", {
        name: "garage",
        mac: "11:22:33:44:55:66",
        version: "2022.3.0",
        apiMinor: 6,
        password: "geheim",
        entities: [{ type: "binary_sensor", key: 3001, name: "Door", device_class: "door" }]
    });

    pw.states = { 3001: { state: true } };

    let manual = await C_DEVICES.add({
        name: "Garage",
        interfaces: [{ type: "ETHERNET", settings: { socket: "tcp", host: "10.1.0.20", port: 6053 } }],
        labels: ["esphome=true"]
    });

    let vault = null;
    await waitFor(() => (vault = C_VAULT.items.find((v) => v.labels.value("esphome-device") === manual._id)), 3000, "vault");
    await waitFor(() => LOG.some(([level, msg]) => level === "warn" && msg.includes("Garage") && msg.includes("password is wrong")), 2000, "warning");

    vault.secrets[1].value = require(path.join(BACKEND, "components/vault/encrypt.js"))("geheim");
    await C_VAULT.update(vault._id, {});

    let main = null;
    await waitFor(() => (main = endpointOf(manual, "device")) && value(main, "DOOR") === true, 3000, "connected with password");

    // name given by hand is kept
    assert.strictEqual(manual.name, "Garage");

    // adopted by mdns later: mac label added, no second device
    await announce("garage", "10.1.0.20", { mac: "112233445566" });
    await waitFor(() => manual.labels.value("esphome-mac") === "112233445566", 2000, "adopted");
    assert.strictEqual(C_DEVICES.items.filter((d) => d.interfaces[0]?.settings.host === "10.1.0.20").length, 1);

});


// ---------------------------------------------------------------------------
// removal
// ---------------------------------------------------------------------------
test("device removed: connection closed, no reconnect", async () => {

    await waitFor(() => dev.clients.size === 1, 2000, "one client");

    await C_DEVICES.remove(device._id);
    await waitFor(() => dev.clients.size === 0, 2000, "closed");

    await sleep(300);
    assert.strictEqual(dev.clients.size, 0, "no reconnect");

});
