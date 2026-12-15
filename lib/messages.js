// ESPHome native API messages (subset), see esphome/components/api/api.proto
// Field numbers are the same from ESPHome 2022.x to 2026.x for everything used here.

const ENTITY_BASE = {
    1: ["object_id", "string"],     // deprecated in newer versions, may be empty
    2: ["key", "fixed32"],
    3: ["name", "string"],
    4: ["unique_id", "string"]      // removed in newer versions
};

// HomeassistantServiceMap
const MAP = {
    1: ["key", "string"],
    2: ["value", "string"]
};

const MESSAGES = {

    HelloRequest: [1, {
        1: ["client_info", "string"],
        2: ["api_version_major", "uint32"],
        3: ["api_version_minor", "uint32"]
    }],

    HelloResponse: [2, {
        1: ["api_version_major", "uint32"],
        2: ["api_version_minor", "uint32"],
        3: ["server_info", "string"],
        4: ["name", "string"],
        5: ["keepalive_interval", "uint32"]
    }],

    // "ConnectRequest" before ESPHome 2023, "AuthenticationRequest" later, removed in 2026.1
    AuthenticationRequest: [3, {
        1: ["password", "string"]
    }],

    AuthenticationResponse: [4, {
        1: ["invalid_password", "bool"]
    }],

    DisconnectRequest: [5, {
        1: ["reason", "enum"]
    }],

    DisconnectResponse: [6, {}],
    PingRequest: [7, {}],
    PingResponse: [8, {}],
    DeviceInfoRequest: [9, {}],

    DeviceInfoResponse: [10, {
        1: ["uses_password", "bool"],
        2: ["name", "string"],
        3: ["mac_address", "string"],
        4: ["esphome_version", "string"],
        5: ["compilation_time", "string"],
        6: ["model", "string"],
        7: ["has_deep_sleep", "bool"],
        8: ["project_name", "string"],
        9: ["project_version", "string"],
        10: ["webserver_port", "uint32"],
        12: ["manufacturer", "string"],
        13: ["friendly_name", "string"],
        16: ["suggested_area", "string"],
        19: ["api_encryption_supported", "bool"]
    }],

    ListEntitiesRequest: [11, {}],

    ListEntitiesBinarySensorResponse: [12, {
        ...ENTITY_BASE,
        5: ["device_class", "string"],
        6: ["is_status_binary_sensor", "bool"],
        7: ["disabled_by_default", "bool"],
        8: ["icon", "string"],
        9: ["entity_category", "enum"],
        10: ["device_id", "uint32"]
    }],

    ListEntitiesLightResponse: [15, {
        ...ENTITY_BASE,
        12: ["supported_color_modes", "enum", true],
        5: ["legacy_supports_brightness", "bool"],
        6: ["legacy_supports_rgb", "bool"],
        7: ["legacy_supports_white_value", "bool"],
        8: ["legacy_supports_color_temperature", "bool"],
        9: ["min_mireds", "float"],
        10: ["max_mireds", "float"],
        11: ["effects", "string", true],
        13: ["disabled_by_default", "bool"],
        14: ["icon", "string"],
        15: ["entity_category", "enum"],
        16: ["device_id", "uint32"]
    }],

    ListEntitiesSensorResponse: [16, {
        ...ENTITY_BASE,
        5: ["icon", "string"],
        6: ["unit_of_measurement", "string"],
        7: ["accuracy_decimals", "int32"],
        8: ["force_update", "bool"],
        9: ["device_class", "string"],
        10: ["state_class", "enum"],
        12: ["disabled_by_default", "bool"],
        13: ["entity_category", "enum"],
        14: ["device_id", "uint32"]
    }],

    ListEntitiesSwitchResponse: [17, {
        ...ENTITY_BASE,
        5: ["icon", "string"],
        6: ["assumed_state", "bool"],
        7: ["disabled_by_default", "bool"],
        8: ["entity_category", "enum"],
        9: ["device_class", "string"],
        10: ["device_id", "uint32"]
    }],

    ListEntitiesTextSensorResponse: [18, {
        ...ENTITY_BASE,
        5: ["icon", "string"],
        6: ["disabled_by_default", "bool"],
        7: ["entity_category", "enum"],
        8: ["device_class", "string"],
        9: ["device_id", "uint32"]
    }],

    ListEntitiesDoneResponse: [19, {}],
    SubscribeStatesRequest: [20, {}],

    BinarySensorStateResponse: [21, {
        1: ["key", "fixed32"],
        2: ["state", "bool"],
        3: ["missing_state", "bool"],
        4: ["device_id", "uint32"]
    }],

    LightStateResponse: [24, {
        1: ["key", "fixed32"],
        2: ["state", "bool"],
        3: ["brightness", "float"],
        11: ["color_mode", "enum"],
        10: ["color_brightness", "float"],
        4: ["red", "float"],
        5: ["green", "float"],
        6: ["blue", "float"],
        7: ["white", "float"],
        8: ["color_temperature", "float"],
        12: ["cold_white", "float"],
        13: ["warm_white", "float"],
        9: ["effect", "string"],
        14: ["device_id", "uint32"]
    }],

    SensorStateResponse: [25, {
        1: ["key", "fixed32"],
        2: ["state", "float"],
        3: ["missing_state", "bool"],
        4: ["device_id", "uint32"]
    }],

    SwitchStateResponse: [26, {
        1: ["key", "fixed32"],
        2: ["state", "bool"],
        3: ["device_id", "uint32"],
        4: ["missing_state", "bool"]
    }],

    TextSensorStateResponse: [27, {
        1: ["key", "fixed32"],
        2: ["state", "string"],
        3: ["missing_state", "bool"],
        4: ["device_id", "uint32"]
    }],

    LightCommandRequest: [32, {
        1: ["key", "fixed32"],
        2: ["has_state", "bool"],
        3: ["state", "bool"],
        4: ["has_brightness", "bool"],
        5: ["brightness", "float"],
        22: ["has_color_mode", "bool"],
        23: ["color_mode", "enum"],
        20: ["has_color_brightness", "bool"],
        21: ["color_brightness", "float"],
        6: ["has_rgb", "bool"],
        7: ["red", "float"],
        8: ["green", "float"],
        9: ["blue", "float"],
        10: ["has_white", "bool"],
        11: ["white", "float"],
        12: ["has_color_temperature", "bool"],
        13: ["color_temperature", "float"],
        24: ["has_cold_white", "bool"],
        25: ["cold_white", "float"],
        26: ["has_warm_white", "bool"],
        27: ["warm_white", "float"],
        14: ["has_transition_length", "bool"],
        15: ["transition_length", "uint32"],
        16: ["has_flash_length", "bool"],
        17: ["flash_length", "uint32"],
        18: ["has_effect", "bool"],
        19: ["effect", "string"],
        28: ["device_id", "uint32"]
    }],

    SwitchCommandRequest: [33, {
        1: ["key", "fixed32"],
        2: ["state", "bool"],
        3: ["device_id", "uint32"]
    }],

    // homeassistant.event / homeassistant.action (service) calls of the device
    SubscribeHomeassistantServicesRequest: [34, {}],

    // "HomeassistantServiceResponse" before ESPHome 2025.x, same fields
    HomeassistantActionRequest: [35, {
        1: ["service", "string"],
        2: ["data", "message", true, MAP],
        3: ["data_template", "message", true, MAP],
        4: ["variables", "message", true, MAP],
        5: ["is_event", "bool"],
        6: ["call_id", "uint32"],
        7: ["wants_response", "bool"]
    }],

    GetTimeRequest: [36, {}],

    GetTimeResponse: [37, {
        1: ["epoch_seconds", "fixed32"]
    }],

    ListEntitiesButtonResponse: [61, {
        ...ENTITY_BASE,
        5: ["icon", "string"],
        6: ["disabled_by_default", "bool"],
        7: ["entity_category", "enum"],
        8: ["device_class", "string"],
        9: ["device_id", "uint32"]
    }],

    ListEntitiesLockResponse: [58, {
        ...ENTITY_BASE,
        5: ["icon", "string"],
        6: ["disabled_by_default", "bool"],
        7: ["entity_category", "enum"],
        8: ["assumed_state", "bool"],
        9: ["supports_open", "bool"],
        10: ["requires_code", "bool"],
        11: ["code_format", "string"],
        12: ["device_id", "uint32"]
    }],

    LockStateResponse: [59, {
        1: ["key", "fixed32"],
        2: ["state", "enum"],
        3: ["device_id", "uint32"]
    }],

    LockCommandRequest: [60, {
        1: ["key", "fixed32"],
        2: ["command", "enum"],
        3: ["has_code", "bool"],
        4: ["code", "string"],
        5: ["device_id", "uint32"]
    }],

    // event entities (e.g. Doorman "Entrance Doorbell"), no state, only "fired" messages
    ListEntitiesEventResponse: [107, {
        ...ENTITY_BASE,
        5: ["icon", "string"],
        6: ["disabled_by_default", "bool"],
        7: ["entity_category", "enum"],
        8: ["device_class", "string"],
        9: ["event_types", "string", true],
        10: ["device_id", "uint32"]
    }],

    EventResponse: [108, {
        1: ["key", "fixed32"],
        2: ["event_type", "string"],
        3: ["device_id", "uint32"]
    }],

    ButtonCommandRequest: [62, {
        1: ["key", "fixed32"],
        2: ["device_id", "uint32"]
    }]

};

// entity list responses -> entity type
const ENTITY_TYPES = {
    ListEntitiesBinarySensorResponse: "binary_sensor",
    ListEntitiesLightResponse: "light",
    ListEntitiesSensorResponse: "sensor",
    ListEntitiesSwitchResponse: "switch",
    ListEntitiesTextSensorResponse: "text_sensor",
    ListEntitiesButtonResponse: "button",
    ListEntitiesLockResponse: "lock",
    ListEntitiesEventResponse: "event"
};

// state responses -> entity type
const STATE_TYPES = {
    BinarySensorStateResponse: "binary_sensor",
    LightStateResponse: "light",
    SensorStateResponse: "sensor",
    SwitchStateResponse: "switch",
    TextSensorStateResponse: "text_sensor",
    LockStateResponse: "lock",
    EventResponse: "event"
};

// ListEntities*Response ids of entity types not supported (yet): only decoded for the log ("not mapped")
const UNSUPPORTED = {
    13: "cover", 14: "fan", 41: "services", 43: "camera", 46: "climate", 49: "number", 52: "select",
    55: "siren", 63: "media_player", 94: "alarm_control_panel", 97: "text", 100: "date", 103: "time",
    109: "valve", 112: "datetime", 116: "update", 132: "water_heater"
};

const BY_ID = new Map(Object.entries(MESSAGES).map(([name, [id, schema]]) => [id, { name, id, schema }]));
const BY_NAME = new Map(Object.entries(MESSAGES).map(([name, [id, schema]]) => [name, { name, id, schema }]));

// LockState / LockCommand
const LOCK_STATES = ["None", "Locked", "Unlocked", "Jammed", "Locking", "Unlocking", "Opening", "Open"];
const LOCK_COMMANDS = { UNLOCK: 0, LOCK: 1, OPEN: 2 };

// ColorMode bit flags (ESPHome light::ColorCapability)
const COLOR_CAPABILITY = {
    ON_OFF: 1,
    BRIGHTNESS: 2,
    WHITE: 4,
    COLOR_TEMPERATURE: 8,
    COLD_WARM_WHITE: 16,
    RGB: 32
};

module.exports = {
    MESSAGES,
    ENTITY_TYPES,
    STATE_TYPES,
    BY_ID,
    BY_NAME,
    COLOR_CAPABILITY,
    LOCK_STATES,
    LOCK_COMMANDS,
    UNSUPPORTED,
    ENTITY_BASE
};
