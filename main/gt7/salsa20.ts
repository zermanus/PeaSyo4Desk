import type { Gt7PacketFormat } from "./types";

const GT7_SALSA_KEY = Buffer.from(
  "Simulator Interface Packet GT7 ver 0.0".slice(0, 32),
  "ascii"
);

const SIGMA_0 = 0x61707865; // "expa"
const SIGMA_1 = 0x3320646e; // "nd 3"
const SIGMA_2 = 0x79622d32; // "2-by"
const SIGMA_3 = 0x6b206574; // "te k"

export const GT7_MAGIC = 0x47375330; // "G7S0"

export const GT7_XOR_KEY_A = 0xdeadbeaf;
export const GT7_XOR_KEY_B = 0xdeadbeef;
export const GT7_XOR_KEY_TILDE = 0x55fabb4f;

const ALL_XOR_KEYS = [GT7_XOR_KEY_B, GT7_XOR_KEY_A, GT7_XOR_KEY_TILDE];

const rotl = (value: number, shift: number): number => {
  return ((value << shift) | (value >>> (32 - shift))) >>> 0;
};

const readU32LE = (buf: Uint8Array, offset: number): number => {
  return (
    (buf[offset] |
      (buf[offset + 1] << 8) |
      (buf[offset + 2] << 16) |
      (buf[offset + 3] << 24)) >>>
    0
  );
};

const writeU32LE = (buf: Uint8Array, offset: number, value: number): void => {
  buf[offset] = value & 0xff;
  buf[offset + 1] = (value >>> 8) & 0xff;
  buf[offset + 2] = (value >>> 16) & 0xff;
  buf[offset + 3] = (value >>> 24) & 0xff;
};

const salsa20Core = (
  input: Uint32Array,
  output: Uint32Array,
  working: Uint32Array
): void => {
  for (let i = 0; i < 16; i += 1) {
    working[i] = input[i];
  }

  for (let round = 0; round < 20; round += 2) {
    // Column round
    working[4] = (working[4] ^ rotl((working[0] + working[12]) >>> 0, 7)) >>> 0;
    working[8] = (working[8] ^ rotl((working[4] + working[0]) >>> 0, 9)) >>> 0;
    working[12] = (working[12] ^ rotl((working[8] + working[4]) >>> 0, 13)) >>> 0;
    working[0] = (working[0] ^ rotl((working[12] + working[8]) >>> 0, 18)) >>> 0;

    working[9] = (working[9] ^ rotl((working[5] + working[1]) >>> 0, 7)) >>> 0;
    working[13] = (working[13] ^ rotl((working[9] + working[5]) >>> 0, 9)) >>> 0;
    working[1] = (working[1] ^ rotl((working[13] + working[9]) >>> 0, 13)) >>> 0;
    working[5] = (working[5] ^ rotl((working[1] + working[13]) >>> 0, 18)) >>> 0;

    working[14] = (working[14] ^ rotl((working[10] + working[6]) >>> 0, 7)) >>> 0;
    working[2] = (working[2] ^ rotl((working[14] + working[10]) >>> 0, 9)) >>> 0;
    working[6] = (working[6] ^ rotl((working[2] + working[14]) >>> 0, 13)) >>> 0;
    working[10] = (working[10] ^ rotl((working[6] + working[2]) >>> 0, 18)) >>> 0;

    working[3] = (working[3] ^ rotl((working[15] + working[11]) >>> 0, 7)) >>> 0;
    working[7] = (working[7] ^ rotl((working[3] + working[15]) >>> 0, 9)) >>> 0;
    working[11] = (working[11] ^ rotl((working[7] + working[3]) >>> 0, 13)) >>> 0;
    working[15] = (working[15] ^ rotl((working[11] + working[7]) >>> 0, 18)) >>> 0;

    // Row round
    working[1] = (working[1] ^ rotl((working[0] + working[3]) >>> 0, 7)) >>> 0;
    working[2] = (working[2] ^ rotl((working[1] + working[0]) >>> 0, 9)) >>> 0;
    working[3] = (working[3] ^ rotl((working[2] + working[1]) >>> 0, 13)) >>> 0;
    working[0] = (working[0] ^ rotl((working[3] + working[2]) >>> 0, 18)) >>> 0;

    working[6] = (working[6] ^ rotl((working[5] + working[4]) >>> 0, 7)) >>> 0;
    working[7] = (working[7] ^ rotl((working[6] + working[5]) >>> 0, 9)) >>> 0;
    working[4] = (working[4] ^ rotl((working[7] + working[6]) >>> 0, 13)) >>> 0;
    working[5] = (working[5] ^ rotl((working[4] + working[7]) >>> 0, 18)) >>> 0;

    working[11] = (working[11] ^ rotl((working[10] + working[9]) >>> 0, 7)) >>> 0;
    working[8] = (working[8] ^ rotl((working[11] + working[10]) >>> 0, 9)) >>> 0;
    working[9] = (working[9] ^ rotl((working[8] + working[11]) >>> 0, 13)) >>> 0;
    working[10] = (working[10] ^ rotl((working[9] + working[8]) >>> 0, 18)) >>> 0;

    working[12] = (working[12] ^ rotl((working[15] + working[14]) >>> 0, 7)) >>> 0;
    working[13] = (working[13] ^ rotl((working[12] + working[15]) >>> 0, 9)) >>> 0;
    working[14] = (working[14] ^ rotl((working[13] + working[12]) >>> 0, 13)) >>> 0;
    working[15] = (working[15] ^ rotl((working[14] + working[13]) >>> 0, 18)) >>> 0;
  }

  for (let i = 0; i < 16; i += 1) {
    output[i] = (working[i] + input[i]) >>> 0;
  }
};

/**
 * Standard Bernstein Salsa20/20 stream XOR cipher.
 * Key must be 32 bytes; nonce must be 8 bytes.
 */
export const salsa20Xor = (
  key: Uint8Array,
  nonce: Uint8Array,
  input: Uint8Array,
  initialCounter = 0
): Buffer => {
  if (key.length !== 32) {
    throw new Error(`Salsa20 key must be 32 bytes, got ${key.length}`);
  }
  if (nonce.length !== 8) {
    throw new Error(`Salsa20 nonce must be 8 bytes, got ${nonce.length}`);
  }

  const out = Buffer.allocUnsafe(input.length);
  const state = new Uint32Array(16);
  const blockWords = new Uint32Array(16);
  const working = new Uint32Array(16);
  const keystream = new Uint8Array(64);

  state[0] = SIGMA_0;
  state[1] = readU32LE(key, 0);
  state[2] = readU32LE(key, 4);
  state[3] = readU32LE(key, 8);
  state[4] = readU32LE(key, 12);
  state[5] = SIGMA_1;
  state[6] = readU32LE(nonce, 0);
  state[7] = readU32LE(nonce, 4);
  state[8] = initialCounter >>> 0;
  state[9] = Math.floor(initialCounter / 0x100000000) >>> 0;
  state[10] = SIGMA_2;
  state[11] = readU32LE(key, 16);
  state[12] = readU32LE(key, 20);
  state[13] = readU32LE(key, 24);
  state[14] = readU32LE(key, 28);
  state[15] = SIGMA_3;

  let offset = 0;
  while (offset < input.length) {
    salsa20Core(state, blockWords, working);
    for (let i = 0; i < 16; i += 1) {
      writeU32LE(keystream, i * 4, blockWords[i]);
    }

    const remaining = Math.min(64, input.length - offset);
    for (let i = 0; i < remaining; i += 1) {
      out[offset + i] = input[offset + i] ^ keystream[i];
    }

    offset += remaining;
    state[8] = (state[8] + 1) >>> 0;
    if (state[8] === 0) {
      state[9] = (state[9] + 1) >>> 0;
    }
  }

  return out;
};

export const buildGt7Nonce = (iv1: number, xorKey: number): Buffer => {
  const iv2 = (iv1 ^ xorKey) >>> 0;
  const nonce = Buffer.allocUnsafe(8);
  nonce.writeUInt32LE(iv2, 0);
  nonce.writeUInt32LE(iv1 >>> 0, 4);
  return nonce;
};

export const detectPacketFormat = (packetLength: number): Gt7PacketFormat => {
  if (packetLength === 296) return "A";
  if (packetLength === 316) return "B";
  if (packetLength === 344) return "~";
  if (packetLength >= 368) return "C";
  return "unknown";
};

const candidateXorKeysForLength = (
  packetLength: number,
  preferredXorKey?: number
): number[] => {
  let ordered: number[];
  if (packetLength === 296) {
    ordered = [GT7_XOR_KEY_A, GT7_XOR_KEY_B, GT7_XOR_KEY_TILDE];
  } else if (packetLength === 316) {
    ordered = [GT7_XOR_KEY_B, GT7_XOR_KEY_A, GT7_XOR_KEY_TILDE];
  } else if (packetLength === 344) {
    ordered = [GT7_XOR_KEY_TILDE, GT7_XOR_KEY_B, GT7_XOR_KEY_A];
  } else if (packetLength === 368) {
    ordered = [GT7_XOR_KEY_B, GT7_XOR_KEY_TILDE, GT7_XOR_KEY_A];
  } else {
    ordered = ALL_XOR_KEYS;
  }

  if (preferredXorKey === undefined) {
    return ordered;
  }

  const normalized = preferredXorKey >>> 0;
  const result = [normalized];
  for (const key of ordered) {
    if (key !== normalized) {
      result.push(key);
    }
  }
  return result;
};

export interface Gt7DecryptResult {
  decrypted: Buffer;
  xorKey: number;
  xorKeyHex: string;
  packetFormat: Gt7PacketFormat;
}

export const decryptGt7Packet = (
  encrypted: Buffer,
  preferredXorKey?: number
): Gt7DecryptResult | null => {
  if (!encrypted || encrypted.length < 296) {
    return null;
  }

  const iv1 = encrypted.readUInt32LE(0x40);
  const candidates = candidateXorKeysForLength(encrypted.length, preferredXorKey);
  const packetFormat = detectPacketFormat(encrypted.length);

  for (const xorKey of candidates) {
    const nonce = buildGt7Nonce(iv1, xorKey);
    const decrypted = salsa20Xor(GT7_SALSA_KEY, nonce, encrypted);
    if (decrypted.readUInt32LE(0) === GT7_MAGIC) {
      return {
        decrypted,
        xorKey,
        xorKeyHex: `0x${xorKey.toString(16).toUpperCase()}`,
        packetFormat,
      };
    }
  }

  return null;
};

/**
 * Helper primarily for unit tests: encrypts a plaintext buffer using the exact
 * GT7 Salsa20 scheme, preserving iv1 at offset 0x40 as the PS5 does.
 */
export const encryptGt7PacketForTest = (
  plaintext: Buffer,
  iv1: number,
  xorKey: number
): Buffer => {
  const nonce = buildGt7Nonce(iv1, xorKey);
  const encrypted = salsa20Xor(GT7_SALSA_KEY, nonce, plaintext);
  encrypted.writeUInt32LE(iv1 >>> 0, 0x40);
  return encrypted;
};
