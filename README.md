# Introduction
ESPHome integration for OpenHaus over the native API (the one Home Assistant uses, tcp port `6053`).<br />
No ESPHome changes needed: every device with `api:` in its YAML works, with or without encryption.

Features:
- Discovery via mDNS (`_esphomelib._tcp.local`), new IP (DHCP) updates the interface
- Plaintext & encrypted API (Noise, `api: encryption: key:`), key/password from the vault
- Push updates, no polling; keepalive with ping, reconnect with backoff
- Entities: `sensor`, `binary_sensor`, `text_sensor`, `event`, `button`, `switch`, `light`, `lock`
- `homeassistant.event`/`.action` of the device as states (e.g. Doorman bus telegrams)
- Endpoints are extended when the firmware gets new entities (existing `_id`s stay)

Tested against a simulated device (ESPHome 2022.12 plaintext, 2022.3 with password, 2026.x with Noise),
the Noise implementation is cross-checked against the reference implementation (`noiseprotocol`).

# Installation
1) Create a new plugin over the OpenHaus backend HTTP API (intents: `devices`, `endpoints`, `mdns`, `vault`)
2) Mount the plugin source code folder into the backend
3) run `npm install`

# Devices
Devices are added automatically when they answer the mDNS query (every 10 minutes) or announce themselves (boot):
- interface `tcp` `<ip>:6053`
- labels `esphome=true`, `esphome-name=<name>`, `esphome-mac=<mac>`, `version=…`, `platform=…`, `board=…`
- after the first connection: name = `friendly_name` (if set), `model=…`

Without mDNS: add the device by hand with the label `esphome=true` and a `tcp` interface `<ip>:6053`.
It is matched to its mDNS announcement later by the IP (no second device).

## Encryption & password
Most current ESPHome configs have `api: encryption: key: "…"`.<br />
If a device needs a key (announced via mDNS, or rejected the connection), the plugin creates a vault
**"ESPHome: &lt;device&gt;"** with the secrets:

| Key | Value |
|---|---|
| `ENCRYPTION_KEY` | `api: encryption: key:` from the YAML (base64) |
| `PASSWORD` | `api: password:` (only ESPHome < 2026.1, deprecated) |

Older firmware (before ~2023) does not announce the encryption via mDNS and just drops unencrypted
connections; the plugin then probes the device once with a noise hello to tell "needs a key" from "offline".

Enter the key there, the plugin reconnects at once (otherwise every 5 minutes).
A missing/wrong key or password is logged once as warning.

# Endpoints
### Device endpoint (one per device)
| | Alias | Type | |
|---|---|---|---|
| State | `AVAILABLE` | boolean | API connection is up |
| State | `<OBJECT_ID>` | number | each `sensor`, name with unit, e.g. `PM_2_5` "PM 2.5 (µg/m³)" (rounded to `accuracy_decimals`) |
| State | `<OBJECT_ID>` | boolean | each `binary_sensor` |
| State | `<OBJECT_ID>` | string | each `text_sensor` |
| Command | `<OBJECT_ID>` | - | each `button`, e.g. `RESTART` |
| State | `<OBJECT_ID>` | string | each `event` entity, e.g. Doorman `ENTRANCE_DOORBELL`: `{"event_type":"default","timestamp":…}` (new timestamp on every event) |
| State | `HA_EVENT` | string | last `homeassistant.event` of the device as JSON, e.g. Doorman: `{"event":"esphome.doorman","data":{"telegram":"…","type":"ACK_STATUS","address":"0","payload":"1","serial_number":"0"},"timestamp":…}` (added on the first event) |
| State | `HA_ACTION` | string | last `homeassistant.action`/`.service` call as JSON (`action`, `data`, `variables`, `timestamp`) |

`data_template` with simple placeholders (`{{ type }}`) is rendered with the `variables` (like Home Assistant does) and
merged into `data`; templates with filters/expressions stay in `data_template` (+ `variables`).
`HA_EVENT`/`HA_ACTION` contain a timestamp, so the same event twice in a row fires the state event twice.
In Node-RED: state node → JSON node → `msg.payload.data.type`.

Alias = ESPHome object id in upper case (`pm_2_5` -> `PM_2_5`). Sensors and buttons hidden by default (`disabled_by_default`,
e.g. uptime/diagnostics, "Restore Factory Settings") and the `status` binary sensor (= `AVAILABLE`) are skipped.
Hidden switches, lights and locks are created (the Doorman hides "Relay" and "Hallway Light" by default but shows them as quick actions),
except config/diagnostic ones (`entity_category`, e.g. "Experimental Firmware").

### Switch endpoint (one per switch)
States: `ON` (boolean) · Commands: `ON`, `OFF`, `TOGGLE`

### Lock endpoint (one per lock)
States: `STATE` (`Locked`, `Unlocked`, `Jammed`, `Locking`, `Unlocking`, `Opening`, `Open`), `LOCKED` (boolean) ·
Commands: `UNLOCK`, `LOCK`, `OPEN` (if the lock supports it), param `code` if the lock requires one.

Doorman: the door opener is the lock "Entrance Door": `UNLOCK` opens the door, the firmware locks again after 5s.
"Second Entrance Door" is created too (hidden by default in Home Assistant).

### Light endpoint (one per light)
| Alias | State | Command params |
|---|---|---|
| `ON` / `OFF` | `ON` (boolean) | `transition` (s, optional) |
| `TOGGLE` | | |
| `BRIGHTNESS` | `BRIGHTNESS` (%) | `brightness` 0-100 (0 = off), `transition` |
| `COLOR` (RGB lights) | `HUE` (°), `SATURATION` (%), `RGB` (`#rrggbb`) | `hue` 0-360, `saturation` 0-100, `transition`; or `r`/`g`/`b` (0-255), or `hex` (`#ff8800`), optional `brightness` |
| `COLOR_TEMP` (white lights) | `COLOR_TEMP` (K) | `kelvin` (range of the light) |
| `EFFECT` (lights with effects) | `EFFECT` | `effect` (dropdown with the effects of the light, case insensitive) |

Node-RED, `msg.payload`:
```json
{ "hex": "#00ff00" }
{ "hue": 30, "saturation": 100, "transition": 2 }
{ "effect": "Rainbow" }
```

# Not supported (yet)
`cover`, `fan`, `number`, `select`, `climate`, `text`, `valve`, `update`, media player, user defined actions, Bluetooth proxy, voice assistant, logs,
Home Assistant states for the device (`homeassistant` sensor platform), responses to actions (`wants_response`).
Entities of these types are ignored; they are listed in the debug log after connecting
(`ESPHome "<device>": n entities not mapped: select "Relay Mode" (type not supported), …`).

# Development
Add plugin item via HTTP API:<br />
[PUT] `http://{{HOST}}:{{PORT}}/api/plugins/`
```json
{
   "name": "ESPHome",
   "version": "1.0.0",
   "intents": [
      "devices",
      "endpoints",
      "mdns",
      "vault"
   ],
   "uuid": "1263289f-a816-4692-8925-76e7b2d3bd1f"
}
```

Mount the source code into the backend plugins folder
```sh
sudo mount --bind ~/projects/OpenHaus/plugins/oh-plg-esphome/ ~/projects/OpenHaus/backend/plugins/1263289f-a816-4692-8925-76e7b2d3bd1f/
```

Tests (fake ESPHome device, real backend item classes, no database):
```sh
OH_BACKEND=~/projects/OpenHaus/backend npm test
```
Optional Noise cross-check: `pip install noiseprotocol` (skipped without it).

Protocol references: [api.proto](https://github.com/esphome/esphome/blob/dev/esphome/components/api/api.proto), [aioesphomeapi](https://github.com/esphome/aioesphomeapi).
