// ESPHome entities -> OpenHaus endpoints
//
// Per device:
// - one "device" endpoint: AVAILABLE + all sensor/binary_sensor/text_sensor states, buttons as commands
// - one endpoint per switch: ON state, ON/OFF/TOGGLE commands
// - one endpoint per light: ON, BRIGHTNESS, HUE/SATURATION/RGB, COLOR_TEMP, EFFECT (depending on the light)
//
// Entities are identified by `${device_id}-${key}` (key = hash of the object id, stable as long as the name stays the same).

const { COLOR_CAPABILITY: CAP, LOCK_STATES, LOCK_COMMANDS } = require("./messages.js");

const STATE_ENTITIES = ["sensor", "binary_sensor", "text_sensor", "event"];
const ENDPOINT_ENTITIES = ["switch", "light", "lock"];

const WIDE = 1e15;


// internal reference: keys are only unique per entity type (binary_sensor "Entrance Doorbell" and
// event "Entrance Doorbell" have the same key), states/commands are typed messages
function ref(entity) {
    return `${entity.type}:${uid(entity)}`;
}

// endpoint label "esphome-key" (unchanged format, existing endpoints)
function uid(entity) {
    return `${entity.device_id || 0}-${entity.key >>> 0}`;
}

// same as ESPHome: lowercase, spaces -> "_", only [a-z0-9_-]
function snake(name) {
    return String(name || "").toLowerCase().replace(/\s+/g, "_").replace(/[^a-z0-9_-]/g, "");
}

function objectId(entity) {
    return entity.object_id || snake(entity.name);
}

function baseAlias(entity) {
    let id = objectId(entity).toUpperCase().replace(/-/g, "_");
    return id || `${entity.type.toUpperCase()}_${entity.key >>> 0}`;
}

// endpoint name: "<device> <entity>", entity name empty (ESPHome 2023.8+) = device name
function title(device, entity) {

    let name = String(entity.name || "").trim();
    let dev = String(device || "").trim();

    if (!name) {
        return dev || objectId(entity);
    }

    if (!dev || name.toLowerCase().startsWith(dev.toLowerCase())) {
        return name;
    }

    return `${dev} ${name}`;

}

function supported(entity) {

    // hidden by default: skip sensors (uptime, diagnostics), buttons (e.g. "Restore Factory Settings")
    // and config/diagnostic controls (e.g. "Experimental Firmware"); keep hidden plain switches/lights/locks:
    // devices like the Doorman hide their controls ("Relay", "Hallway Light") in HA but show them as quick actions
    if (entity.disabled_by_default && (STATE_ENTITIES.includes(entity.type) || entity.type === "button" || entity.entity_category)) {
        return false;
    }

    // "status" binary sensor = api connected, same as AVAILABLE
    if (entity.type === "binary_sensor" && entity.is_status_binary_sensor) {
        return false;
    }

    return [...STATE_ENTITIES, ...ENDPOINT_ENTITIES, "button"].includes(entity.type);

}


// value range of number states, the backend ignores values outside
function range({ unit_of_measurement: unit = "", device_class: cls = "" }) {

    if (["humidity", "battery", "moisture"].includes(cls) || (unit === "%" && !cls)) {
        return [0, 100];
    }

    if (unit === "dBm" || unit === "dB") {
        return [-200, 100];
    }

    return [-WIDE, WIDE];

}


function sensorState(entity, alias) {

    let unit = entity.unit_of_measurement ? ` (${entity.unit_of_measurement})` : "";

    switch (entity.type) {

        case "sensor": {
            let [min, max] = range(entity);
            return { name: `${entity.name || objectId(entity)}${unit}`, alias, type: "number", min, max };
        }

        case "binary_sensor":
            return { name: entity.name || objectId(entity), alias, type: "boolean" };

        case "text_sensor":
            return { name: entity.name || objectId(entity), alias, type: "string" };

        // value: JSON { event_type, timestamp } (timestamp: the same event twice is a new value)
        case "event":
            return { name: entity.name || objectId(entity), alias, type: "string" };

        default:
            return null;

    }

}


/**
 * Aliases of the device endpoint: unique, stable (order of the entity list)
 * @returns {Map<String, String>} uid -> alias
 */
function deviceAliases(entities) {

    let taken = new Set(["AVAILABLE"]);
    let map = new Map();

    entities.filter((entity) => {
        return supported(entity) && (STATE_ENTITIES.includes(entity.type) || entity.type === "button");
    }).forEach((entity) => {

        let alias = baseAlias(entity);

        if (taken.has(alias)) {
            alias = `${alias}_${entity.type.toUpperCase()}`;
        }

        if (taken.has(alias)) {
            alias = `${alias}_${entity.key >>> 0}`;
        }

        taken.add(alias);
        map.set(ref(entity), alias);

    });

    return map;

}


function capabilities(entity) {

    let caps = (entity.supported_color_modes || []).reduce((acc, mode) => acc | mode, 0);

    // ESPHome < 2021.8
    if (!caps) {
        caps = CAP.ON_OFF;
        caps |= entity.legacy_supports_brightness ? CAP.BRIGHTNESS : 0;
        caps |= entity.legacy_supports_rgb ? CAP.RGB : 0;
        caps |= entity.legacy_supports_white_value ? CAP.WHITE : 0;
        caps |= entity.legacy_supports_color_temperature ? CAP.COLOR_TEMPERATURE : 0;
    }

    return caps;

}

function kelvinRange(entity) {

    let min = entity.max_mireds > 0 ? Math.round(1e6 / entity.max_mireds) : 2000;
    let max = entity.min_mireds > 0 ? Math.round(1e6 / entity.min_mireds) : 6500;

    return [Math.min(min, max), Math.max(min, max)];

}


const TRANSITION = {
    key: "transition",
    type: "number",
    min: 0,
    max: 3600
};


/**
 * Endpoint definition (without device/interface)
 * @returns {{ name, icon, labels, states, commands }}
 */
function definition(kind, { device, entity = null, entities = [], aliases = null }) {

    if (kind === "device") {

        aliases = aliases || deviceAliases(entities);

        let states = [{ name: "Available", alias: "AVAILABLE", type: "boolean" }];
        let commands = [];

        entities.filter(supported).forEach((entity) => {

            let alias = aliases.get(ref(entity));

            if (STATE_ENTITIES.includes(entity.type)) {
                states.push(sensorState(entity, alias));
            }

            if (entity.type === "button") {
                commands.push({ name: entity.name || objectId(entity), alias, icon: "fa-solid fa-hand-pointer" });
            }

        });

        return {
            name: device,
            icon: "fa-solid fa-microchip",
            labels: ["esphome=true", "esphome-entity=device"],
            states,
            commands
        };

    }

    let labels = ["esphome=true", `esphome-entity=${entity.type}`, `esphome-key=${uid(entity)}`];

    if (kind === "lock") {

        // e.g. Doorman "Entrance Door": UNLOCK opens the door, auto lock after a few seconds
        let code = entity.requires_code ? [{ key: "code", type: "string" }] : undefined;
        let commands = [
            { name: "Unlock", alias: "UNLOCK", icon: "fa-solid fa-lock-open", ...(code ? { params: code } : {}) },
            { name: "Lock", alias: "LOCK", icon: "fa-solid fa-lock", ...(code ? { params: code } : {}) }
        ];

        if (entity.supports_open) {
            commands.push({ name: "Open", alias: "OPEN", icon: "fa-solid fa-door-open", ...(code ? { params: code } : {}) });
        }

        return {
            name: title(device, entity),
            icon: "fa-solid fa-door-closed",
            labels,
            states: [
                { name: "State", alias: "STATE", type: "string" },
                { name: "Locked", alias: "LOCKED", type: "boolean" }
            ],
            commands
        };

    }

    if (kind === "switch") {
        return {
            name: title(device, entity),
            icon: "fa-solid fa-toggle-on",
            labels,
            states: [{ name: "On", alias: "ON", type: "boolean" }],
            commands: [
                { name: "On", alias: "ON", icon: "fa-solid fa-toggle-on" },
                { name: "Off", alias: "OFF", icon: "fa-solid fa-toggle-off" },
                { name: "Toggle", alias: "TOGGLE", icon: "fa-solid fa-repeat" }
            ]
        };
    }

    if (kind === "light") {

        let caps = capabilities(entity);
        let effects = (entity.effects || []).filter(Boolean);

        let states = [{ name: "On", alias: "ON", type: "boolean" }];

        let commands = [
            { name: "On", alias: "ON", icon: "fa-solid fa-lightbulb", params: [{ ...TRANSITION }] },
            { name: "Off", alias: "OFF", icon: "fa-regular fa-lightbulb", params: [{ ...TRANSITION }] },
            { name: "Toggle", alias: "TOGGLE", icon: "fa-solid fa-repeat" }
        ];

        if (caps & CAP.BRIGHTNESS) {
            states.push({ name: "Brightness (%)", alias: "BRIGHTNESS", type: "number", min: 0, max: 100 });
            commands.push({
                name: "Brightness",
                alias: "BRIGHTNESS",
                icon: "fa-solid fa-sun",
                params: [{ key: "brightness", type: "number", min: 0, max: 100, classes: ["brightness-fader"] }, { ...TRANSITION }]
            });
        }

        if (caps & CAP.RGB) {
            states.push(
                { name: "Hue (°)", alias: "HUE", type: "number", min: 0, max: 360 },
                { name: "Saturation (%)", alias: "SATURATION", type: "number", min: 0, max: 100 },
                { name: "RGB", alias: "RGB", type: "string" }
            );
            commands.push({
                name: "Color",
                alias: "COLOR",
                icon: "fa-solid fa-palette",
                params: [
                    { key: "hue", type: "number", min: 0, max: 360, classes: ["hue-fader"] },
                    { key: "saturation", type: "number", min: 0, max: 100, classes: ["saturation-fader"] },
                    { ...TRANSITION }
                ]
            });
        }

        if (caps & (CAP.COLOR_TEMPERATURE | CAP.COLD_WARM_WHITE)) {
            let [min, max] = kelvinRange(entity);
            states.push({ name: "Color temperature (K)", alias: "COLOR_TEMP", type: "number", min, max });
            commands.push({
                name: "Color temperature",
                alias: "COLOR_TEMP",
                icon: "fa-solid fa-temperature-half",
                params: [{ key: "kelvin", type: "number", min, max }, { ...TRANSITION }]
            });
        }

        if (effects.length > 0) {
            states.push({ name: "Effect", alias: "EFFECT", type: "string" });
            commands.push({
                name: "Effect",
                alias: "EFFECT",
                icon: "fa-solid fa-wand-magic-sparkles",
                params: [{ key: "effect", type: "string", enum: effects.map((name) => ({ name, value: name })) }]
            });
        }

        return {
            name: title(device, entity),
            icon: "fa-solid fa-lightbulb",
            labels,
            states,
            commands
        };

    }

    throw new Error(`Unsupported endpoint kind "${kind}"`);

}


// ---------------------------------------------------------------------------
// color helpers
// ---------------------------------------------------------------------------
function rgbToHsv(r, g, b) {

    let max = Math.max(r, g, b);
    let min = Math.min(r, g, b);
    let d = max - min;
    let h = 0;

    if (d > 0) {
        if (max === r) {
            h = ((g - b) / d) % 6;
        } else if (max === g) {
            h = (b - r) / d + 2;
        } else {
            h = (r - g) / d + 4;
        }
        h *= 60;
        if (h < 0) {
            h += 360;
        }
    }

    return {
        hue: Math.round(h) % 360,
        saturation: max > 0 ? Math.round((d / max) * 100) : 0
    };

}

function hsvToRgb(hue, saturation, value = 1) {

    let h = ((Number(hue) % 360) + 360) % 360;
    let s = Math.min(Math.max(Number(saturation) / 100, 0), 1);
    let c = value * s;
    let x = c * (1 - Math.abs(((h / 60) % 2) - 1));
    let m = value - c;
    let [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];

    return [r + m, g + m, b + m];

}

function toHex([r, g, b]) {
    return "#" + [r, g, b].map((v) => Math.round(Math.min(Math.max(v, 0), 1) * 255).toString(16).padStart(2, "0")).join("");
}

function parseHex(hex) {

    let match = String(hex || "").trim().match(/^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i);

    if (!match) {
        return null;
    }

    return match.slice(1, 4).map((v) => parseInt(v, 16) / 255);

}


// ---------------------------------------------------------------------------
// device state -> OpenHaus state values
// ---------------------------------------------------------------------------
function round(value, decimals) {

    if (!Number.isFinite(value)) {
        return null;
    }

    if (Number.isInteger(decimals) && decimals >= 0 && decimals <= 10) {
        return Number(value.toFixed(decimals));
    }

    return value;

}

/**
 * @returns {Object} alias -> value
 */
function values(entity, msg, alias = null) {

    switch (entity.type) {

        case "sensor":
            return { [alias]: msg.missing_state ? null : round(msg.state, entity.accuracy_decimals) };

        case "binary_sensor":
            return { [alias]: msg.missing_state ? null : Boolean(msg.state) };

        case "text_sensor":
            return { [alias]: msg.missing_state ? null : String(msg.state) };

        case "event":
            return { [alias]: JSON.stringify({ event_type: msg.event_type, timestamp: Date.now() }) };

        case "lock": {
            let state = LOCK_STATES[msg.state] ?? null;
            return {
                STATE: state === "None" ? null : state,
                LOCKED: state === "Locked" ? true : (["Unlocked", "Open", "Opening", "Unlocking"].includes(state) ? false : null)
            };
        }

        case "switch":
            return { ON: msg.missing_state ? null : Boolean(msg.state) };

        case "light": {

            let out = {
                ON: Boolean(msg.state),
                BRIGHTNESS: Math.round(msg.brightness * 100)
            };

            if (msg.red || msg.green || msg.blue) {
                let { hue, saturation } = rgbToHsv(msg.red, msg.green, msg.blue);
                out.HUE = hue;
                out.SATURATION = saturation;
                out.RGB = toHex([msg.red, msg.green, msg.blue]);
            }

            if (msg.color_temperature > 0) {
                out.COLOR_TEMP = Math.round(1e6 / msg.color_temperature);
            }

            out.EFFECT = msg.effect || null;

            return out;

        }

        default:
            return {};

    }

}


// ---------------------------------------------------------------------------
// OpenHaus command -> device message
// ---------------------------------------------------------------------------
function invalid(message) {
    let err = new Error(message);
    err.code = "EINVALID";
    return err;
}

function num(value) {
    return value === undefined || value === null || value === "" ? null : Number(value);
}

function transition(params, out) {

    let t = num(params.transition);

    if (t !== null && t >= 0) {
        out.has_transition_length = true;
        out.transition_length = Math.round(t * 1000);
    }

    return out;

}

/**
 * @param {Object} entity
 * @param {String} alias command alias
 * @param {Object} params lean params
 * @param {Object} current current state values (alias -> value) of the endpoint
 * @returns {[String, Object]} [message name, fields]
 */
function command(entity, alias, params = {}, current = {}) {

    let base = { key: entity.key >>> 0 };

    if (entity.device_id) {
        base.device_id = entity.device_id;
    }

    if (entity.type === "button") {
        return ["ButtonCommandRequest", base];
    }

    if (entity.type === "lock") {

        if (!Object.hasOwnProperty.call(LOCK_COMMANDS, alias)) {
            throw invalid(`Unknown lock command "${alias}"`);
        }

        let code = params.code ?? null;

        if (entity.requires_code && !code) {
            throw invalid("Param \"code\" required");
        }

        return ["LockCommandRequest", {
            ...base,
            command: LOCK_COMMANDS[alias],
            ...(code ? { has_code: true, code: String(code) } : {})
        }];

    }

    if (entity.type === "switch") {

        let state = alias === "ON" ? true : alias === "OFF" ? false : alias === "TOGGLE" ? !current.ON : null;

        if (state === null) {
            throw invalid(`Unknown switch command "${alias}"`);
        }

        return ["SwitchCommandRequest", { ...base, state }];

    }

    if (entity.type !== "light") {
        throw invalid(`Entity type "${entity.type}" has no commands`);
    }

    switch (alias) {

        case "ON":
            return ["LightCommandRequest", transition(params, { ...base, has_state: true, state: true })];

        case "OFF":
            return ["LightCommandRequest", transition(params, { ...base, has_state: true, state: false })];

        case "TOGGLE":
            return ["LightCommandRequest", { ...base, has_state: true, state: !current.ON }];

        case "BRIGHTNESS": {

            let b = num(params.brightness);

            if (b === null || !(b >= 0 && b <= 100)) {
                throw invalid("Param \"brightness\" (0-100) required");
            }

            if (b === 0) {
                return ["LightCommandRequest", transition(params, { ...base, has_state: true, state: false })];
            }

            return ["LightCommandRequest", transition(params, {
                ...base,
                has_state: true,
                state: true,
                has_brightness: true,
                brightness: b / 100
            })];

        }

        case "COLOR": {

            // hue/saturation (faders), or r/g/b (0-255), or hex "#ff8800"
            let rgb = null;

            if (params.hex !== undefined && params.hex !== null) {
                rgb = parseHex(params.hex);
            } else if (num(params.r) !== null || num(params.g) !== null || num(params.b) !== null) {
                rgb = [params.r, params.g, params.b].map((v) => Math.min(Math.max((num(v) || 0) / 255, 0), 1));
            } else if (num(params.hue) !== null) {
                rgb = hsvToRgb(num(params.hue), num(params.saturation) ?? 100);
            }

            if (!rgb) {
                throw invalid("Color required: hue/saturation, r/g/b or hex");
            }

            let out = {
                ...base,
                has_state: true,
                state: true,
                has_rgb: true,
                red: rgb[0],
                green: rgb[1],
                blue: rgb[2]
            };

            let b = num(params.brightness);

            if (b !== null && b > 0 && b <= 100) {
                out.has_brightness = true;
                out.brightness = b / 100;
            }

            return ["LightCommandRequest", transition(params, out)];

        }

        case "COLOR_TEMP": {

            let k = num(params.kelvin);

            if (!(k > 0)) {
                throw invalid("Param \"kelvin\" required");
            }

            return ["LightCommandRequest", transition(params, {
                ...base,
                has_state: true,
                state: true,
                has_color_temperature: true,
                color_temperature: 1e6 / k
            })];

        }

        case "EFFECT": {

            let effect = String(params.effect ?? "").trim();

            if (!effect) {
                throw invalid("Param \"effect\" required");
            }

            // case insensitive match on the effect list
            let match = (entity.effects || []).find((name) => name.toLowerCase() === effect.toLowerCase());

            return ["LightCommandRequest", {
                ...base,
                has_state: true,
                state: true,
                has_effect: true,
                effect: match || effect
            }];

        }

        default:
            throw invalid(`Unknown light command "${alias}"`);

    }

}


module.exports = {
    STATE_ENTITIES,
    ENDPOINT_ENTITIES,
    uid,
    ref,
    snake,
    objectId,
    title,
    supported,
    deviceAliases,
    capabilities,
    definition,
    values,
    command,
    rgbToHsv,
    hsvToRgb,
    toHex,
    parseHex
};
