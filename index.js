const path = require("path");
const { randomBytes } = require("crypto");
const { EventEmitter } = require("events");

const { Api } = require("./lib/api.js");
const entities = require("./lib/entities.js");
const vaults = require("./lib/vault.js");

const PORT = 6053;


// plain array of "key=value" strings
// (Labels.toJSON() returns a Labels instance again, its `.filter()` expects a query string)
function labelsOf(item) {
    let labels = typeof item.labels?.toJSON === "function" ? item.labels.toJSON() : (item.labels || []);
    return Array.from(labels, String);
}

function label(item, key) {
    return item.labels?.value?.(key) ?? null;
}

function control(device) {
    return device.interfaces.find((iface) => iface.settings?.socket !== "udp") ?? device.interfaces[0];
}

const plain = (obj) => JSON.parse(JSON.stringify(obj));


module.exports = (info, logger, init) => {
    return init([
        "devices",
        "endpoints",
        "mdns",
        "vault"
    ], (scope, [
        C_DEVICES,
        C_ENDPOINTS,
        C_MDNS,
        C_VAULT
    ]) => {

        const events = new EventEmitter();

        // device _id -> entry
        // { device, api, endpoints: Map(label "esphome-key"/"device" -> endpoint), map: Map(uid -> { entity, endpoint, alias }), last: Map(uid -> state msg) }
        const nodes = new Map();

        const vault = vaults(logger, C_VAULT);


        // -------------------------------------------------------------------
        // item classes for states/commands added to existing endpoints
        // -------------------------------------------------------------------
        const classes = () => {

            let State = null;
            let Command = null;

            // index loop: `items` is a Proxy whose get trap fails on Symbol.iterator (for...of, spread)
            let items = C_ENDPOINTS.items;

            for (let i = 0; i < items.length; i++) {

                let item = items[i];

                State ||= typeof item.states?.[0]?.constructor?.validate === "function" ? item.states[0].constructor : null;
                Command ||= typeof item.commands?.[0]?.constructor?.validate === "function" ? item.commands[0].constructor : null;

                if (State && Command) {
                    break;
                }

            }

            // plugin runs in <backend>/plugins/<uuid>/
            try {
                State ||= require(path.join(process.cwd(), "components/endpoints/class.state.js"));
                Command ||= require(path.join(process.cwd(), "components/endpoints/class.command.js"));
            } catch (err) {
                logger.trace(`Could not load item classes: ${err.message}`);
            }

            return { State, Command };

        };


        // states added by ensure(): save value changes
        const persistTimers = new Map();

        const persist = (item) => {
            clearTimeout(persistTimers.get(item._id));
            persistTimers.set(item._id, setTimeout(() => {
                persistTimers.delete(item._id);
                C_ENDPOINTS.update(item._id, {
                    states: item.states.map(plain)
                }).catch((err) => {
                    logger.debug(`Could not save states of "${item.name}": ${err.message}`);
                });
            }, 100));
        };


        /**
         * Existing endpoint: add missing states/commands, update param enums (light effects)
         * instances first, the update merges into them (by _id), see helper/merge.js
         */
        const ensure = async (item, def) => {

            let changed = [];
            let { State, Command } = classes();

            def.states.forEach((state) => {

                if (item.states.some(({ alias }) => alias === state.alias)) {
                    return;
                }

                if (typeof State?.validate !== "function") {
                    return logger.debug(`No State class, "${item.name}" gets no state "${state.alias}"`);
                }

                let { error, value } = State.validate({
                    ...state,
                    _id: randomBytes(12).toString("hex")
                });

                if (error) {
                    return logger.warn(error, `Could not add state "${state.name}" to "${item.name}"`);
                }

                let instance = new State(value, () => {
                    C_ENDPOINTS.events.emit("state", plain(instance));
                    persist(item);
                });

                item.states.push(instance);
                changed.push(`state "${state.alias}"`);

            });

            def.commands.forEach((cmd) => {

                let existing = item.commands.find(({ alias }) => alias === cmd.alias);

                if (existing) {

                    // enum changed (e.g. new light effects)
                    cmd.params?.forEach((param) => {

                        let target = existing.params?.find(({ key }) => key === param.key);

                        if (target && param.enum && JSON.stringify(target.enum ?? []) !== JSON.stringify(param.enum)) {
                            target.enum = param.enum;
                            changed.push(`enum of "${cmd.alias}.${param.key}"`);
                        }

                    });

                    return;

                }

                if (typeof Command?.validate !== "function") {
                    return logger.debug(`No Command class, "${item.name}" gets no command "${cmd.alias}"`);
                }

                let { error, value } = Command.validate({
                    ...cmd,
                    _id: randomBytes(12).toString("hex")
                });

                if (error) {
                    return logger.warn(error, `Could not add command "${cmd.name}" to "${item.name}"`);
                }

                item.commands.push(new Command(value));
                changed.push(`command "${cmd.alias}"`);

            });

            if (changed.length === 0) {
                return;
            }

            await C_ENDPOINTS.update(item._id, {
                commands: item.commands.map(plain),
                states: item.states.map(plain)
            });

            logger.info(`Endpoint "${item.name}" updated: ${changed.join(", ")}`);

        };


        const findEndpoint = (device, key) => {
            return C_ENDPOINTS.items.find((item) => {
                return item.device === device._id && (key === "device" ? label(item, "esphome-entity") === "device" : label(item, "esphome-key") === key);
            });
        };


        // endpoint by definition: existing (ensure) or new
        const endpoint = async (entry, key, def) => {

            let { device } = entry;
            let iface = control(device);
            let item = findEndpoint(device, key);

            let full = {
                ...def,
                commands: def.commands.map((cmd) => ({ ...cmd, interface: iface._id }))
            };

            if (item) {
                await ensure(item, full);
                return item;
            }

            let added = await C_ENDPOINTS.add({
                ...full,
                device: device._id
            });

            logger.info(`Endpoint "${def.name}" added`);

            return C_ENDPOINTS.items.find(({ _id }) => _id === added?._id) || added || findEndpoint(device, key);

        };


        const setAvailable = (entry, value) => {

            let item = entry.endpoints.get("device") || findEndpoint(entry.device, "device");
            let state = item?.states.find(({ alias }) => alias === "AVAILABLE");

            if (state && state.value !== value) {
                state.value = value;
            }

        };


        const apply = (entry, msg) => {

            // typed: a BinarySensorStateResponse must not end up at the event entity with the same key
            let id = entities.ref(msg);

            entry.last.set(id, msg);

            let target = entry.map.get(id);

            if (!target) {
                return;
            }

            let values = entities.values(target.entity, msg, target.alias);

            Object.entries(values).forEach(([alias, value]) => {

                let state = target.endpoint.states.find((state) => state.alias === alias);

                if (state && state.value !== value) {
                    state.value = value;
                }

            });

        };


        const current = (item) => {
            return item.states.reduce((obj, { alias, value }) => {
                obj[alias] = value;
                return obj;
            }, {});
        };


        const lean = (params) => {
            return Array.from(params || []).filter(Boolean).reduce((obj, { key, value }) => {
                obj[key] = value;
                return obj;
            }, {});
        };


        // command -> entity of this entry (looked up on every trigger: entity list can change)
        const handler = (entry, item, cmd) => {
            cmd.setHandler(async ({ params }, done) => {
                try {

                    let target = null;

                    if (label(item, "esphome-entity") === "device") {
                        target = [...entry.map.values()].find(({ endpoint, alias, entity }) => {
                            return endpoint === item && alias === cmd.alias && entity.type === "button";
                        });
                    } else {
                        target = [...entry.map.values()].find(({ endpoint }) => endpoint === item);
                    }

                    if (!target) {
                        throw new Error(`Entity for "${item.name}" / "${cmd.name}" not found (device not connected yet, or removed from the firmware)`);
                    }

                    let [name, obj] = entities.command(target.entity, cmd.alias, lean(params), current(item));

                    entry.api.send(name, obj);

                    done(null, true);

                } catch (err) {

                    logger.debug(`Command "${cmd.name}" on "${item.name}" failed: ${err.message}`);
                    done(err, false);

                }
            });
        };


        // device info: name, meta & labels (only when something changed)
        const describe = async (entry, info) => {

            let { device } = entry;

            let mac = String(info.mac_address || "").toLowerCase().replace(/[^0-9a-f]/g, "");
            let name = info.friendly_name || info.name;

            let wanted = {
                "esphome-name": info.name,
                "esphome-mac": mac || null,
                "version": info.esphome_version,
                "model": String(info.model || "").replace(/,/g, " ") || null,
                "project": info.project_name ? `${info.project_name} ${info.project_version}`.trim() : null
            };

            let labels = labelsOf(device);
            let changed = false;

            Object.entries(wanted).forEach(([key, value]) => {

                if (!value || label(device, key) === String(value)) {
                    return;
                }

                labels = labels.filter((txt) => !txt.startsWith(`${key}=`));
                labels.push(`${key}=${value}`);
                changed = true;

            });

            let update = {};

            if (changed) {
                update.labels = labels;
            }

            // added by discovery with the mdns name: use the friendly name
            if (name && name !== device.name && label(device, "esphome-renamed") !== "true" && device.name === info.name) {
                update.name = name;
                update.labels = [...(update.labels || labels), "esphome-renamed=true"];
            }

            if (!device.meta?.model && (info.model || info.manufacturer)) {
                update.meta = {
                    ...(device.meta || {}),
                    manufacturer: info.manufacturer || "Espressif",
                    model: info.model || null
                };
            }

            if (Object.keys(update).length === 0) {
                return;
            }

            await C_DEVICES.update(device._id, update);

        };


        // connected: device info, endpoints for the entity list, handlers
        const reconcile = async (entry, info, list) => {

            let { device } = entry;

            try {
                await describe(entry, info);
            } catch (err) {
                logger.warn(err, `Could not update device "${device.name}"`);
            }

            let deviceName = info.friendly_name || info.name || device.name;
            let supported = list.filter(entities.supported);

            // what is not mapped, and why (unsupported types like select/number/cover, hidden entities)
            let skipped = list.filter((entity) => !entities.supported(entity)).map((entity) => {
                let reason = entity.disabled_by_default ? "disabled by default" : (entity.is_status_binary_sensor ? "status sensor" : "type not supported");
                return `${entity.type || "?"} "${entity.name || entity.object_id}" (${reason})`;
            });

            if (skipped.length > 0) {
                logger.debug(`ESPHome "${device.name}": ${skipped.length} entities not mapped: ${skipped.join(", ")}`);
            }
            let aliases = entities.deviceAliases(supported);
            let map = new Map();

            let main = await endpoint(entry, "device", entities.definition("device", {
                device: device.name,
                entities: supported,
                aliases
            }));

            entry.endpoints.set("device", main);

            supported.forEach((entity) => {
                if (entities.STATE_ENTITIES.includes(entity.type) || entity.type === "button") {
                    map.set(entities.ref(entity), {
                        entity,
                        endpoint: main,
                        alias: aliases.get(entities.ref(entity))
                    });
                }
            });

            for (let entity of supported.filter(({ type }) => entities.ENDPOINT_ENTITIES.includes(type))) {

                let key = entities.uid(entity);

                try {

                    let item = await endpoint(entry, key, entities.definition(entity.type, {
                        device: deviceName,
                        entity
                    }));

                    entry.endpoints.set(key, item);
                    map.set(entities.ref(entity), { entity, endpoint: item, alias: null });

                } catch (err) {

                    logger.warn(err, `Could not add endpoint for "${entity.name}" (${entity.type}) of "${device.name}"`);

                }

            }

            // entities no longer in the firmware: endpoints stay, commands fail
            let gone = C_ENDPOINTS.items.filter((item) => {
                return item.device === device._id && label(item, "esphome-key") && ![...map.values()].some(({ endpoint }) => endpoint === item);
            });

            if (gone.length > 0) {
                logger.info(`"${device.name}": ${gone.map(({ name }) => `"${name}"`).join(", ")} no longer reported by the device`);
            }

            entry.map = map;

            // handlers (again: new commands)
            new Set([...map.values()].map(({ endpoint }) => endpoint)).forEach((item) => {
                item.commands.forEach((cmd) => handler(entry, item, cmd));
            });

            setAvailable(entry, entry.api.connected);

            // states received while the endpoints were created
            entry.last.forEach((msg) => apply(entry, msg));

        };


        // homeassistant.event / homeassistant.action of the device -> string states on the device endpoint
        // value: JSON { event|action, data, (data_template, variables), timestamp }
        // (timestamp: the same event twice in a row is a new value, the state event fires again)
        const ACTION_STATES = {
            event: { name: "Event", alias: "HA_EVENT", type: "string" },
            action: { name: "Action", alias: "HA_ACTION", type: "string" }
        };

        // data_template like Home Assistant renders it, for simple placeholders: "{{ type }}" + variables { type: "ACK_STATUS" }
        // complex templates (filters, expressions) stay as they are and are kept in "data_template"
        const PLACEHOLDER = /\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}/g;

        const render = (templates, variables) => {

            let data = {};
            let rest = {};

            Object.entries(templates).forEach(([key, template]) => {

                let value = String(template).replace(PLACEHOLDER, (match, name) => {
                    return Object.hasOwnProperty.call(variables, name) ? variables[name] : match;
                });

                if (/\{\{|\{%/.test(value)) {
                    rest[key] = template;
                } else {
                    data[key] = value;
                }

            });

            return { data, rest };

        };

        const action = async (entry, msg) => {

            let item = entry.endpoints.get("device") || C_ENDPOINTS.items.find((endpoint) => {
                return endpoint.device === entry.device._id && label(endpoint, "esphome-entity") === "device";
            });

            let { data, rest } = render(msg.data_template, msg.variables);

            data = { ...data, ...msg.data };

            logger.debug(`ESPHome "${entry.device.name}" ${msg.event ? "event" : "action"} "${msg.service}": ${JSON.stringify(data)}${Object.keys(rest).length > 0 ? ` (templates: ${JSON.stringify(rest)}, variables: ${JSON.stringify(msg.variables)})` : ""}`);

            if (!item) {
                return;
            }

            let def = ACTION_STATES[msg.event ? "event" : "action"];

            if (!item.states.some(({ alias }) => alias === def.alias)) {
                await ensure(item, { states: [def], commands: [] });
            }

            // templates that could not be rendered: raw, with the variables
            let value = {
                [msg.event ? "event" : "action"]: msg.service,
                data,
                ...(Object.keys(rest).length > 0 ? { data_template: rest, variables: msg.variables } : {}),
                timestamp: Date.now()
            };

            let state = item.states.find(({ alias }) => alias === def.alias);

            if (state) {
                state.value = JSON.stringify(value);
            }

        };


        const failed = async (entry, err) => {

            let { device } = entry;
            let hint = {
                EENCRYPTION_REQUIRED: "the device uses API encryption, add the key (api: encryption: key:) as secret \"ENCRYPTION_KEY\" in the vault",
                EINVALID_KEY: "the encryption key in the vault is wrong",
                ENO_ENCRYPTION: "the device does not use API encryption, remove the key in the vault",
                EINVALID_PASSWORD: "the API password is wrong, set it as secret \"PASSWORD\" in the vault"
            }[err?.code];

            if (!hint) {
                return;
            }

            if (["EENCRYPTION_REQUIRED", "EINVALID_KEY", "EINVALID_PASSWORD"].includes(err.code)) {
                try {
                    await vault.ensure(device);
                } catch (e) {
                    logger.warn(e, `Could not add vault for "${device.name}"`);
                }
            }

            // once per error, not on every retry
            if (entry.warned !== err.code) {
                entry.warned = err.code;
                logger.warn(`ESPHome "${device.name}": ${hint} (vault "${vault.name(device)}")`);
            }

        };


        const setup = (device) => {

            if (nodes.has(device._id)) {
                return;
            }

            let iface = control(device);

            if (!iface) {
                return logger.warn(`ESPHome "${device.name}" has no interface`);
            }

            let api = new Api(iface, {
                logger,
                name: device.name,
                credentials: () => vault.credentials(device)
            });

            let entry = {
                device,
                api,
                endpoints: new Map(),
                map: new Map(),
                last: new Map(),
                warned: null,
                queue: Promise.resolve()
            };

            nodes.set(device._id, entry);

            api.on("open", (info, list) => {

                entry.warned = null;
                entry.last.clear();

                // serialized: a reconnect while the endpoints are still created
                entry.queue = entry.queue.then(() => reconcile(entry, info, list)).catch((err) => {
                    logger.error(err, `Could not set up endpoints of "${device.name}"`);
                });

            });

            api.on("state", (msg) => apply(entry, msg));

            api.on("action", (msg) => {
                entry.queue = entry.queue.then(() => action(entry, msg)).catch((err) => {
                    logger.warn(err, `Could not handle action "${msg.service}" of "${device.name}"`);
                });
            });

            api.on("close", () => setAvailable(entry, false));

            api.on("failed", (err) => failed(entry, err));

            // encryption announced via mdns: vault entry right away
            if (label(device, "esphome-encryption") === "true") {
                vault.ensure(device).catch((err) => {
                    logger.warn(err, `Could not add vault for "${device.name}"`);
                });
            }

            setAvailable(entry, false);
            api.start();

        };


        const teardown = (device) => {

            let entry = nodes.get(device?._id);

            if (!entry) {
                return;
            }

            entry.api.stop();
            nodes.delete(device._id);

        };


        C_DEVICES.found({
            labels: [
                "esphome=true"
            ]
        }, setup);

        C_DEVICES.events.on("remove", teardown);

        // discovery: adopted (by hand added devices), new ip, announcement
        events.on("adopted", setup);

        events.on("moved", (device) => {
            nodes.get(device._id)?.api.restart(true);
        });

        events.on("seen", (device) => {
            nodes.get(device._id)?.api.wake();
        });

        // new/changed key or password: reconnect
        C_VAULT.events.on("update", (item) => {

            let id = label(item, "esphome-device");
            let entry = id && nodes.get(id);

            if (entry) {
                logger.debug(`Vault of "${entry.device.name}" changed, reconnect`);
                entry.warned = null;
                entry.api.restart(true);
            }

        });


        require("./discovery.js")(logger, [
            C_DEVICES,
            C_MDNS
        ], events, {
            PORT,
            labelsOf
        });


    });
};
