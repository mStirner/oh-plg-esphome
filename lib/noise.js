// Noise_NNpsk0_25519_ChaChaPoly_SHA256 (https://noiseprotocol.org/noise.html)
// as used by the ESPHome native API ("api: encryption: key: <base64 32 bytes>")
// Only node:crypto, no dependencies.
//
// Pattern:
//   NNpsk0:
//     -> psk, e
//     <- e, ee
// Prologue: "NoiseAPIInit\x00\x00"

const crypto = require("crypto");

const PROTOCOL = "Noise_NNpsk0_25519_ChaChaPoly_SHA256";
const PROLOGUE = Buffer.from("NoiseAPIInit\x00\x00", "binary");
const DH_LEN = 32;
const TAG_LEN = 16;
const EMPTY = Buffer.alloc(0);

// SubjectPublicKeyInfo prefix of a raw X25519 public key
const SPKI_X25519 = Buffer.from("302a300506032b656e032100", "hex");


function sha256(...parts) {
    let hash = crypto.createHash("sha256");
    parts.forEach((part) => hash.update(part));
    return hash.digest();
}

function hmac(key, ...parts) {
    let mac = crypto.createHmac("sha256", key);
    parts.forEach((part) => mac.update(part));
    return mac.digest();
}

// Noise HKDF: 2 or 3 outputs of 32 bytes
function hkdf(ck, ikm, outputs) {

    let temp = hmac(ck, ikm);
    let out1 = hmac(temp, Buffer.from([0x01]));
    let out2 = hmac(temp, out1, Buffer.from([0x02]));

    if (outputs === 2) {
        return [out1, out2];
    }

    let out3 = hmac(temp, out2, Buffer.from([0x03]));
    return [out1, out2, out3];

}

// 32 bit zeros + 64 bit little endian counter
function nonce(n) {
    let buf = Buffer.alloc(12);
    buf.writeBigUInt64LE(BigInt(n), 4);
    return buf;
}

function encrypt(key, n, ad, plaintext) {

    let cipher = crypto.createCipheriv("chacha20-poly1305", key, nonce(n), { authTagLength: TAG_LEN });

    cipher.setAAD(ad, { plaintextLength: plaintext.length });

    return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);

}

function decrypt(key, n, ad, ciphertext) {

    if (ciphertext.length < TAG_LEN) {
        throw new Error("Ciphertext too short");
    }

    let data = ciphertext.subarray(0, ciphertext.length - TAG_LEN);
    let tag = ciphertext.subarray(ciphertext.length - TAG_LEN);
    let decipher = crypto.createDecipheriv("chacha20-poly1305", key, nonce(n), { authTagLength: TAG_LEN });

    decipher.setAAD(ad, { plaintextLength: data.length });
    decipher.setAuthTag(tag);

    return Buffer.concat([decipher.update(data), decipher.final()]);

}


function keyPair() {

    let { publicKey, privateKey } = crypto.generateKeyPairSync("x25519");
    let pub = publicKey.export({ format: "der", type: "spki" }).subarray(-DH_LEN);

    return { publicKey: pub, privateKey };

}

function dh(privateKey, remotePublic) {

    let publicKey = crypto.createPublicKey({
        key: Buffer.concat([SPKI_X25519, remotePublic]),
        format: "der",
        type: "spki"
    });

    return crypto.diffieHellman({ privateKey, publicKey });

}


/**
 * Transport cipher (one direction), after the handshake
 */
class CipherState {

    constructor(key) {
        this.key = key;
        this.n = 0;
    }

    encrypt(plaintext, ad = EMPTY) {
        return encrypt(this.key, this.n++, ad, plaintext);
    }

    decrypt(ciphertext, ad = EMPTY) {
        // nonce only incremented on success
        let plain = decrypt(this.key, this.n, ad, ciphertext);
        this.n++;
        return plain;
    }

}


/**
 * Handshake state for both roles (initiator = client, responder = only used in tests/fake device)
 */
class Handshake {

    /**
     * @param {Buffer} psk 32 bytes
     * @param {Object} [options]
     * @param {Boolean} [options.initiator=true]
     */
    constructor(psk, { initiator = true, prologue = PROLOGUE } = {}) {

        if (!Buffer.isBuffer(psk) || psk.length !== 32) {
            throw new Error("Pre-shared key must be 32 bytes");
        }

        this.psk = psk;
        this.initiator = initiator;

        let name = Buffer.from(PROTOCOL, "ascii");

        // protocol name longer than 32 bytes: hashed
        this.h = name.length <= 32 ? Buffer.concat([name, Buffer.alloc(32 - name.length)]) : sha256(name);
        this.ck = Buffer.from(this.h);
        this.k = null;
        this.n = 0;

        this.e = null;
        this.re = null;

        this.mixHash(prologue);

    }

    mixHash(data) {
        this.h = sha256(this.h, data);
    }

    mixKey(ikm) {
        let [ck, k] = hkdf(this.ck, ikm, 2);
        this.ck = ck;
        this.k = k;
        this.n = 0;
    }

    mixKeyAndHash(ikm) {
        let [ck, h, k] = hkdf(this.ck, ikm, 3);
        this.ck = ck;
        this.mixHash(h);
        this.k = k;
        this.n = 0;
    }

    encryptAndHash(plaintext) {

        let out = this.k ? encrypt(this.k, this.n++, this.h, plaintext) : plaintext;
        this.mixHash(out);

        return out;

    }

    decryptAndHash(ciphertext) {

        let out = this.k ? decrypt(this.k, this.n++, this.h, ciphertext) : ciphertext;
        this.mixHash(ciphertext);

        return out;

    }

    // "e" token in a psk handshake: MixHash + MixKey
    writeE() {
        this.e = keyPair();
        this.mixHash(this.e.publicKey);
        this.mixKey(this.e.publicKey);
        return this.e.publicKey;
    }

    readE(msg) {

        if (msg.length < DH_LEN) {
            throw new Error("Handshake message too short");
        }

        this.re = Buffer.from(msg.subarray(0, DH_LEN));
        this.mixHash(this.re);
        this.mixKey(this.re);

        return msg.subarray(DH_LEN);

    }

    /**
     * Initiator: "-> psk, e" / Responder: "<- e, ee"
     * @param {Buffer} [payload]
     */
    writeMessage(payload = EMPTY) {

        if (this.initiator) {
            this.mixKeyAndHash(this.psk);
            let e = this.writeE();
            return Buffer.concat([e, this.encryptAndHash(payload)]);
        }

        let e = this.writeE();
        this.mixKey(dh(this.e.privateKey, this.re));

        return Buffer.concat([e, this.encryptAndHash(payload)]);

    }

    /**
     * Initiator: "<- e, ee" / Responder: "-> psk, e"
     * @param {Buffer} msg
     * @returns {Buffer} payload
     */
    readMessage(msg) {

        if (this.initiator) {
            let rest = this.readE(msg);
            this.mixKey(dh(this.e.privateKey, this.re));
            return this.decryptAndHash(rest);
        }

        this.mixKeyAndHash(this.psk);
        let rest = this.readE(msg);

        return this.decryptAndHash(rest);

    }

    /**
     * @returns {{ send: CipherState, receive: CipherState }}
     */
    split() {

        let [k1, k2] = hkdf(this.ck, EMPTY, 2);

        return this.initiator ? {
            send: new CipherState(k1),
            receive: new CipherState(k2)
        } : {
            send: new CipherState(k2),
            receive: new CipherState(k1)
        };

    }

}


/**
 * Base64 key from the ESPHome YAML -> 32 bytes
 */
function decodePsk(key) {

    let psk = Buffer.from(String(key || "").trim(), "base64");

    if (psk.length !== 32) {
        throw new Error("Invalid encryption key, expected 32 bytes base64 encoded (api: encryption: key:)");
    }

    return psk;

}


module.exports = {
    Handshake,
    CipherState,
    decodePsk,
    PROTOCOL,
    PROLOGUE
};
