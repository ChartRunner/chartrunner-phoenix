// Prints a fresh ed25519 public key (base58). The private key is never written anywhere: the address only needs to be a
// real, otherwise unused wallet address that the recorded Phoenix fixtures are rewritten to (see record.mjs).
import { generateKeyPairSync } from "node:crypto";
import { getAddressDecoder } from "@solana/kit";

const { publicKey } = generateKeyPairSync("ed25519");
const x = publicKey.export({ format: "jwk" }).x;
console.log(getAddressDecoder().decode(new Uint8Array(Buffer.from(x, "base64url"))));
