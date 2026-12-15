// Credentials of ESPHome devices in the vault
//
// One vault per device (only created when needed: encryption announced/required, wrong password),
// labels "esphome=true", "esphome-device=<device _id>", secrets:
// - ENCRYPTION_KEY  api: encryption: key: (base64)
// - PASSWORD        api: password: (ESPHome < 2026.1, deprecated)

const SECRETS = [{
    name: "API encryption key",
    key: "ENCRYPTION_KEY",
    description: "api: encryption: key: (base64, from the ESPHome YAML)"
}, {
    name: "API password",
    key: "PASSWORD",
    description: "api: password: (only ESPHome < 2026.1, deprecated)"
}];


module.exports = (logger, C_VAULT) => {

    const pending = new Map();

    const find = (device) => {
        return C_VAULT.items.find((item) => {
            return item.labels?.value?.("esphome-device") === device._id;
        });
    };

    const name = (device) => {
        return find(device)?.name || `ESPHome: ${device.name}`;
    };

    const secret = (item, key) => {

        let secret = item?.secrets?.find((secret) => secret.key === key);

        if (!secret?.value) {
            return null;
        }

        try {
            return secret.decrypt() || null;
        } catch (err) {
            logger.debug(`Could not decrypt secret "${key}" of vault "${item.name}": ${err.message}`);
            return null;
        }

    };

    return {

        find,
        name,

        /**
         * @returns {Promise<{ key: String|null, password: String|null }>}
         */
        async credentials(device) {

            let item = find(device);

            return {
                key: secret(item, "ENCRYPTION_KEY"),
                password: secret(item, "PASSWORD")
            };

        },

        /**
         * Vault for the device, created if missing
         */
        async ensure(device) {

            let item = find(device);

            if (item) {
                return item;
            }

            // concurrent calls (failed + mdns label)
            if (pending.has(device._id)) {
                return pending.get(device._id);
            }

            let promise = C_VAULT.add({
                name: `ESPHome: ${device.name}`,
                description: "Credentials for the ESPHome native API, used by the ESPHome plugin",
                labels: [
                    "esphome=true",
                    `esphome-device=${device._id}`
                ],
                secrets: SECRETS.map((secret) => ({ ...secret }))
            }).then((item) => {

                logger.info(`Vault "ESPHome: ${device.name}" added, set the encryption key there`);
                return item;

            }).finally(() => {

                pending.delete(device._id);

            });

            pending.set(device._id, promise);

            return promise;

        }

    };

};

module.exports.SECRETS = SECRETS;
