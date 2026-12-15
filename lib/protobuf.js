// Minimal protobuf (proto3) encoder/decoder for the ESPHome native API
//
// A message schema maps field numbers to [name, type, repeated]:
//   { 1: ["key", "fixed32"], 2: ["state", "bool"], 12: ["supported_color_modes", "enum", true] }
//
// Types: string, bytes, bool, uint32, int32, enum, fixed32, float,
//        message (nested, 4th element = schema): { 2: ["data", "message", true, { 1: ["key", "string"], 2: ["value", "string"] }] }
// Unknown fields are skipped, missing fields get their proto3 default.

const WIRE_VARINT = 0;
const WIRE_64BIT = 1;
const WIRE_LENGTH = 2;
const WIRE_32BIT = 5;

const WIRE_TYPES = {
    string: WIRE_LENGTH,
    bytes: WIRE_LENGTH,
    bool: WIRE_VARINT,
    uint32: WIRE_VARINT,
    int32: WIRE_VARINT,
    enum: WIRE_VARINT,
    fixed32: WIRE_32BIT,
    float: WIRE_32BIT,
    message: WIRE_LENGTH
};

const DEFAULTS = {
    string: "",
    bytes: Buffer.alloc(0),
    bool: false,
    uint32: 0,
    int32: 0,
    enum: 0,
    fixed32: 0,
    float: 0
};


function encodeVarint(value) {

    let bytes = [];

    // negative int32: 10 byte two's complement
    let big = BigInt.asUintN(64, BigInt(value));

    do {
        let byte = Number(big & 0x7fn);
        big >>= 7n;
        bytes.push(big > 0n ? byte | 0x80 : byte);
    } while (big > 0n);

    return Buffer.from(bytes);

}


/**
 * @returns {[Number, Number]} [value, bytes read]
 */
function decodeVarint(buf, offset = 0) {

    let result = 0n;
    let shift = 0n;
    let pos = offset;

    while (true) {

        if (pos >= buf.length) {
            throw new RangeError("Truncated varint");
        }

        let byte = buf[pos++];
        result |= BigInt(byte & 0x7f) << shift;

        if ((byte & 0x80) === 0) {
            break;
        }

        shift += 7n;

        if (shift > 63n) {
            throw new RangeError("Varint too long");
        }

    }

    return [result, pos - offset];

}


function key(field, wire) {
    return encodeVarint((field << 3) | wire);
}


function encodeValue(type, value) {
    switch (type) {

        case "string":
        case "bytes": {
            let data = Buffer.isBuffer(value) ? value : Buffer.from(String(value), "utf8");
            return Buffer.concat([encodeVarint(data.length), data]);
        }

        case "bool":
            return encodeVarint(value ? 1 : 0);

        case "uint32":
        case "enum":
            return encodeVarint(value >>> 0);

        case "int32":
            return encodeVarint(value | 0);

        case "fixed32": {
            let buf = Buffer.alloc(4);
            buf.writeUInt32LE(value >>> 0);
            return buf;
        }

        case "float": {
            let buf = Buffer.alloc(4);
            buf.writeFloatLE(Number(value));
            return buf;
        }

        default:
            throw new TypeError(`Unsupported type "${type}"`);

    }
}


function isDefault(type, value) {

    if (value === undefined || value === null) {
        return true;
    }

    if (type === "string") {
        return value === "";
    }

    if (type === "bytes") {
        return value.length === 0;
    }

    if (type === "bool") {
        return !value;
    }

    return Number(value) === 0;

}


/**
 * @param {Object} schema
 * @param {Object} obj
 * @returns {Buffer}
 */
function encode(schema = {}, obj = {}) {

    let parts = [];

    Object.keys(schema).map(Number).sort((a, b) => a - b).forEach((field) => {

        let [name, type, repeated, sub] = schema[field];
        let value = obj[name];

        // nested message: length delimited encoded sub message
        let enc = (item) => type === "message" ? encodeValue("bytes", encode(sub, item)) : encodeValue(type, item);

        if (repeated) {
            (Array.isArray(value) ? value : []).forEach((item) => {
                parts.push(key(field, WIRE_TYPES[type]), enc(item));
            });
            return;
        }

        // proto3: default values are not sent
        if (type === "message" ? !value : isDefault(type, value)) {
            return;
        }

        parts.push(key(field, WIRE_TYPES[type]), enc(value));

    });

    return Buffer.concat(parts);

}


function fromVarint(type, big) {
    switch (type) {

        case "bool":
            return big !== 0n;

        case "int32":
            return Number(BigInt.asIntN(32, big));

        default:
            return Number(BigInt.asUintN(32, big));

    }
}


/**
 * @param {Object} schema
 * @param {Buffer} buf
 * @returns {Object}
 */
function decode(schema = {}, buf = Buffer.alloc(0)) {

    let obj = {};

    // defaults
    Object.values(schema).forEach(([name, type, repeated]) => {
        obj[name] = repeated ? [] : (type === "message" ? null : DEFAULTS[type]);
    });

    let pos = 0;

    while (pos < buf.length) {

        let [tag, len] = decodeVarint(buf, pos);
        pos += len;

        let field = Number(tag >> 3n);
        let wire = Number(tag & 7n);
        let [name, type, repeated] = schema[field] || [];

        let set = (value) => {
            if (repeated) {
                obj[name].push(value);
            } else {
                obj[name] = value;
            }
        };

        switch (wire) {

            case WIRE_VARINT: {

                let [value, n] = decodeVarint(buf, pos);
                pos += n;

                if (name) {
                    set(fromVarint(type, value));
                }

                break;

            }

            case WIRE_64BIT:
                pos += 8;
                break;

            case WIRE_32BIT: {

                if (pos + 4 > buf.length) {
                    throw new RangeError("Truncated 32bit field");
                }

                if (name) {
                    set(type === "float" ? buf.readFloatLE(pos) : buf.readUInt32LE(pos));
                }

                pos += 4;
                break;

            }

            case WIRE_LENGTH: {

                let [size, n] = decodeVarint(buf, pos);
                pos += n;
                size = Number(size);

                if (pos + size > buf.length) {
                    throw new RangeError("Truncated length delimited field");
                }

                let data = buf.subarray(pos, pos + size);
                pos += size;

                if (!name) {
                    break;
                }

                if (type === "message") {
                    set(decode(schema[field][3], data));
                } else if (type === "string") {
                    set(data.toString("utf8"));
                } else if (type === "bytes") {
                    set(Buffer.from(data));
                } else if (repeated && WIRE_TYPES[type] === WIRE_VARINT) {

                    // packed repeated varints
                    let p = 0;

                    while (p < data.length) {
                        let [value, k] = decodeVarint(data, p);
                        p += k;
                        obj[name].push(fromVarint(type, value));
                    }

                } else if (repeated && WIRE_TYPES[type] === WIRE_32BIT) {

                    for (let p = 0; p + 4 <= data.length; p += 4) {
                        obj[name].push(type === "float" ? data.readFloatLE(p) : data.readUInt32LE(p));
                    }

                }

                break;

            }

            default:
                throw new RangeError(`Unsupported wire type ${wire} (field ${field})`);

        }

    }

    return obj;

}


module.exports = {
    encode,
    decode,
    encodeVarint,
    decodeVarint: (buf, offset) => {
        let [value, len] = decodeVarint(buf, offset);
        return [Number(value), len];
    }
};
