// Discovery of ESPHome devices via mDNS
//
// ESPHome devices with "api:" announce (and answer queries for) the service
//   PTR _esphomelib._tcp.local -> vindriktning._esphomelib._tcp.local
//   SRV vindriktning._esphomelib._tcp.local -> vindriktning.local:6053
//   TXT version=2022.12.3 mac=ac0bfbdd7f1d platform=ESP8266 board=esp01_1m network=wifi
//       (newer: friendly_name=..., api_encryption=Noise_NNpsk0_25519_ChaChaPoly_SHA256, ...)
//   A   vindriktning.local -> 192.168.2.123
//
// New devices are added (labels esphome=true, esphome-name, esphome-mac, ...),
// known devices with a new ip get the interface updated, devices added by hand (label esphome=true,
// same ip, no esphome-mac) are adopted.

const SERVICE = "_esphomelib._tcp.local";
const QUERY_INTERVAL = 10 * 60 * 1000;


function txt(record) {

    let list = Array.isArray(record?.data) ? record.data : [record?.data];

    return list.filter(Boolean).reduce((obj, entry) => {

        let str = Buffer.isBuffer(entry) ? entry.toString("utf8") : String(entry);
        let index = str.indexOf("=");

        if (index > 0) {
            obj[str.slice(0, index).toLowerCase()] = str.slice(index + 1);
        }

        return obj;

    }, {});

}


/**
 * PTR answer + packet -> { name, host, port, txt } or null
 */
function parse(answer, packet) {

    let instance = String(answer?.data || "");
    let suffix = `.${SERVICE}`;

    if (!instance.toLowerCase().endsWith(suffix.toLowerCase())) {
        return null;
    }

    let name = instance.slice(0, -suffix.length);
    let records = [...(packet?.answers || []), ...(packet?.additionals || [])];
    let same = (a, b) => String(a || "").toLowerCase().replace(/\.$/, "") === String(b || "").toLowerCase().replace(/\.$/, "");

    let srv = records.find((rec) => rec.type === "SRV" && same(rec.name, instance));
    let info = txt(records.find((rec) => rec.type === "TXT" && same(rec.name, instance)));
    let target = srv?.data?.target || `${name}.local`;
    let a = records.find((rec) => rec.type === "A" && same(rec.name, target));

    if (!a) {
        return null;
    }

    return {
        name,
        host: a.data,
        port: Number(srv?.data?.port) || 6053,
        txt: info
    };

}


module.exports = (logger, [
    C_DEVICES,
    C_MDNS
], events, {
    PORT = 6053,
    labelsOf
} = {}) => {

    const pending = new Set();

    const label = (item, key) => item.labels?.value?.(key) ?? null;
    const control = (device) => device.interfaces.find((iface) => iface.settings?.socket !== "udp") ?? device.interfaces[0];

    const announced = async ({ name, host, port, txt }) => {

        let mac = String(txt.mac || "").toLowerCase().replace(/[^0-9a-f]/g, "") || null;
        let id = mac || name;

        if (pending.has(id)) {
            return;
        }

        pending.add(id);

        try {

            let known = C_DEVICES.items.find((device) => {
                return label(device, "esphome") === "true" && (mac ? label(device, "esphome-mac") === mac : label(device, "esphome-name") === name);
            });

            if (known) {

                let iface = control(known);

                if (iface && (iface.settings.host !== host || Number(iface.settings.port) !== port)) {

                    logger.info(`ESPHome "${known.name}" has a new address: ${iface.settings.host}:${iface.settings.port} -> ${host}:${port}`);

                    await C_DEVICES.update(known._id, {
                        interfaces: known.interfaces.map((item) => {

                            let obj = JSON.parse(JSON.stringify(item));

                            if (item === iface) {
                                obj.settings.host = host;
                                obj.settings.port = port;
                            }

                            return obj;

                        })
                    });

                    // the update is merged into the item
                    iface.settings.host = host;
                    iface.settings.port = port;

                    events.emit("moved", known);
                    return;

                }

                // e.g. device was offline/rebooted: connect now
                events.emit("seen", known);
                return;

            }

            // added by hand: label esphome=true, same ip
            let manual = C_DEVICES.items.find((device) => {
                return label(device, "esphome") === "true" && !label(device, "esphome-mac") && control(device)?.settings?.host === host;
            });

            if (manual) {

                await C_DEVICES.update(manual._id, {
                    labels: [
                        ...labelsOf(manual).filter((txt) => !/^esphome-(mac|name)=/.test(txt)),
                        `esphome-name=${name}`,
                        ...(mac ? [`esphome-mac=${mac}`] : [])
                    ]
                });

                logger.info(`ESPHome "${manual.name}" (${host}) adopted`);
                events.emit("adopted", manual);
                return;

            }

            let labels = [
                "esphome=true",
                `esphome-name=${name}`
            ];

            mac && labels.push(`esphome-mac=${mac}`);
            txt.version && labels.push(`version=${txt.version}`);
            txt.platform && labels.push(`platform=${txt.platform}`);
            txt.board && labels.push(`board=${txt.board}`);
            txt.network && labels.push(`network=${txt.network}`);
            txt.api_encryption && labels.push("esphome-encryption=true");

            await C_DEVICES.add({
                name,
                icon: "fa-solid fa-microchip",
                interfaces: [{
                    type: "ETHERNET",
                    settings: {
                        socket: "tcp",
                        host,
                        port: port || PORT
                    }
                }],
                labels
            });

            logger.info(`ESPHome device "${name}" found (${host}:${port})`);

        } catch (err) {

            logger.error(err, `Could not handle mdns announcement of "${name}" (${host})`);

        } finally {

            pending.delete(id);

        }

    };


    C_MDNS.found({
        name: SERVICE,
        type: "PTR"
    }, (record) => {

        record.match((answer, packet) => {

            let device = parse(answer, packet);

            if (!device) {
                return logger.trace(`Incomplete mdns answer for ${answer?.data}`);
            }

            return announced(device);

        });

        // running devices answer the query
        const query = () => {
            try {
                record.query?.();
            } catch (err) {
                logger.debug(`Could not query ${SERVICE}: ${err.message}`);
            }
        };

        query();
        setInterval(query, QUERY_INTERVAL).unref?.();

    }, async (filter) => {
        try {

            await C_MDNS.add(filter);

        } catch (err) {

            logger.error(err, `Could not add mdns record "${filter.name}" (${filter.type})`);

        }
    });

};

module.exports.parse = parse;
module.exports.txt = txt;
module.exports.SERVICE = SERVICE;
