// Frame helpers of the ESPHome native API
//
// Plaintext: 0x00 | varint(length) | varint(type) | protobuf
// Noise:     0x01 | uint16be(length) | frame
//   client -> NOISE_HELLO (0x01 0x00 0x00) + handshake frame (0x00 + noise message 1)
//   device -> server hello (0x01 chosen protocol, name\0, mac\0 (2025.4+))
//   device -> handshake (0x00 + noise message 2, or 0x01 + error text)
//   then:      encrypted(uint16be(type) | uint16be(length) | protobuf)

const { encodeVarint, decodeVarint } = require("./protobuf.js");
const { Handshake } = require("./noise.js");

const NOISE_HELLO = Buffer.from([0x01, 0x00, 0x00]);


function error(message, code) {
    let err = new Error(message);
    err.code = code;
    return err;
}


// varint at offset, null when incomplete
function tryVarint(buf, offset) {

    for (let i = offset; i < Math.min(buf.length, offset + 10); i++) {
        if ((buf[i] & 0x80) === 0) {
            return decodeVarint(buf, offset);
        }
    }

    if (buf.length - offset >= 10) {
        throw error("Invalid varint in frame header", "EPROTO");
    }

    return null;

}


class PlainFrames {

    constructor() {
        this.buffer = Buffer.alloc(0);
        this.encrypted = false;
    }

    // nothing to do before the first message
    start() {
        return null;
    }

    encode(type, payload) {
        return Buffer.concat([
            Buffer.from([0x00]),
            encodeVarint(payload.length),
            encodeVarint(type),
            payload
        ]);
    }

    /**
     * @param {Buffer} chunk
     * @returns {Array<{ type: Number, payload: Buffer }>}
     */
    feed(chunk) {

        this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;

        let out = [];

        while (this.buffer.length > 0) {

            let indicator = this.buffer[0];

            if (indicator === 0x01) {
                throw error("Device requires an encryption key (api: encryption:)", "EENCRYPTION_REQUIRED");
            }

            if (indicator !== 0x00) {
                throw error(`Invalid frame indicator 0x${indicator.toString(16)}`, "EPROTO");
            }

            let len = tryVarint(this.buffer, 1);

            if (!len) {
                break;
            }

            let type = tryVarint(this.buffer, 1 + len[1]);

            if (!type) {
                break;
            }

            let start = 1 + len[1] + type[1];
            let end = start + len[0];

            if (this.buffer.length < end) {
                break;
            }

            out.push({
                type: type[0],
                payload: Buffer.from(this.buffer.subarray(start, end))
            });

            this.buffer = this.buffer.subarray(end);

        }

        return out;

    }

}


class NoiseFrames {

    /**
     * @param {Buffer} psk 32 bytes
     */
    constructor(psk) {
        this.buffer = Buffer.alloc(0);
        this.encrypted = true;
        this.handshake = new Handshake(psk);
        this.state = "init";
        this.send = null;
        this.receive = null;
        this.server = {
            name: null,
            mac: null
        };
    }

    frame(payload) {

        if (payload.length > 0xffff) {
            throw error("Frame too large", "EPROTO");
        }

        let header = Buffer.from([0x01, (payload.length >> 8) & 0xff, payload.length & 0xff]);

        return Buffer.concat([header, payload]);

    }

    /**
     * Client hello + first handshake message
     */
    start() {

        this.state = "hello";

        return Buffer.concat([
            NOISE_HELLO,
            this.frame(Buffer.concat([Buffer.from([0x00]), this.handshake.writeMessage()]))
        ]);

    }

    encode(type, payload) {

        if (this.state !== "ready") {
            throw error("Noise handshake not finished", "EPROTO");
        }

        let header = Buffer.alloc(4);
        header.writeUInt16BE(type, 0);
        header.writeUInt16BE(payload.length, 2);

        return this.frame(this.send.encrypt(Buffer.concat([header, payload])));

    }

    /**
     * @param {Buffer} chunk
     * @returns {Array<{ type: Number, payload: Buffer } | { ready: true }>}
     */
    feed(chunk) {

        this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;

        let out = [];

        while (this.buffer.length > 0) {

            let indicator = this.buffer[0];

            if (indicator === 0x00) {
                throw error("Device does not use encryption, remove the encryption key", "ENO_ENCRYPTION");
            }

            if (indicator !== 0x01) {
                throw error(`Invalid frame indicator 0x${indicator.toString(16)}`, "EPROTO");
            }

            if (this.buffer.length < 3) {
                break;
            }

            let len = this.buffer.readUInt16BE(1);

            if (this.buffer.length < 3 + len) {
                break;
            }

            let frame = Buffer.from(this.buffer.subarray(3, 3 + len));
            this.buffer = this.buffer.subarray(3 + len);

            let result = this.handle(frame);

            if (result) {
                out.push(result);
            }

        }

        return out;

    }

    handle(frame) {
        switch (this.state) {

            case "hello": {

                if (frame.length === 0 || frame[0] !== 0x01) {
                    throw error(`Unsupported noise protocol selected by device (${frame[0]})`, "EPROTO");
                }

                let rest = frame.subarray(1);
                let [name = "", mac = ""] = rest.toString("utf8").split("\0");

                this.server = {
                    name: name || null,
                    mac: mac || null
                };

                this.state = "handshake";
                return null;

            }

            case "handshake": {

                if (frame.length === 0) {
                    throw error("Empty handshake frame", "EPROTO");
                }

                if (frame[0] !== 0x00) {

                    let reason = frame.subarray(1).toString("utf8");

                    if (reason === "Handshake MAC failure") {
                        throw error("Invalid encryption key", "EINVALID_KEY");
                    }

                    throw error(`Handshake failed: ${reason}`, "EHANDSHAKE");

                }

                try {
                    this.handshake.readMessage(frame.subarray(1));
                } catch (err) {
                    throw error(`Invalid encryption key (${err.message})`, "EINVALID_KEY");
                }

                let { send, receive } = this.handshake.split();

                this.send = send;
                this.receive = receive;
                this.state = "ready";

                return {
                    ready: true,
                    ...this.server
                };

            }

            case "ready": {

                let plain = this.receive.decrypt(frame);

                if (plain.length < 4) {
                    throw error("Encrypted frame too short", "EPROTO");
                }

                let type = plain.readUInt16BE(0);
                let len = plain.readUInt16BE(2);

                return {
                    type,
                    payload: Buffer.from(plain.subarray(4, 4 + len))
                };

            }

            default:
                throw error(`Unexpected frame in state "${this.state}"`, "EPROTO");

        }
    }

}


module.exports = {
    PlainFrames,
    NoiseFrames,
    NOISE_HELLO
};
