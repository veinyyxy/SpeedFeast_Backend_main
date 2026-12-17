import {
  createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, diffieHellman,
  generateKeyPairSync, hkdfSync, randomBytes,
} from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { link, mkdtemp, open, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';

const version = Buffer.from('TLIMAGE1', 'ascii');
const publicSize = 44;
const saltSize = 32;
const nonceSize = 12;
const tagSize = 16;
const headerSize = version.length + publicSize + saltSize + nonceSize;
const keyContext = Buffer.from('Techlong GitHub image download v1', 'utf8');

function parsePublicKey(encoded) {
  if (typeof encoded !== 'string' || !/^[A-Za-z0-9_-]{59}$/.test(encoded)) {
    throw Error('Expected a download public key from the keygen command.');
  }
  const der = Buffer.from(encoded, 'base64url');
  if (der.length !== publicSize || der.toString('base64url') !== encoded) {
    throw Error('Invalid download public key.');
  }
  const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== 'x25519') throw Error('Invalid download public key.');
  return key;
}

function contentKey(privateKey, publicKey, salt) {
  const secret = diffieHellman({ privateKey, publicKey });
  try {
    return Buffer.from(hkdfSync('sha256', secret, salt, keyContext, 32));
  } finally {
    secret.fill(0);
  }
}

function validatePublicKey(encoded) {
  const key = parsePublicKey(encoded);
  const fresh = generateKeyPairSync('x25519');
  diffieHellman({ privateKey: fresh.privateKey, publicKey: key }).fill(0);
}

async function generateKey(path) {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  await writeFile(path, privateKey.export({ format: 'pem', type: 'pkcs8' }), { flag: 'wx', mode: 0o600 });
  return publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
}

async function writeNewFile(output, write) {
  const full = resolve(output);
  const parent = await realpath(dirname(full));
  const destination = join(parent, basename(full));
  const stage = await mkdtemp(join(parent, '.techlong-image-'));
  try {
    const temporary = join(stage, 'payload');
    await write(temporary);
    // Publish the completed file exclusively. Keep an existing destination intact.
    await link(temporary, destination);
  } finally {
    if (dirname(stage) === parent && basename(stage).startsWith('.techlong-image-') && await realpath(stage) === stage) {
      await rm(stage, { recursive: true });
    }
  }
}

async function encryptArchive(encoded, input, output) {
  const recipient = parsePublicKey(encoded);
  const ephemeral = generateKeyPairSync('x25519');
  const salt = randomBytes(saltSize);
  const nonce = randomBytes(nonceSize);
  const header = Buffer.concat([version, ephemeral.publicKey.export({ format: 'der', type: 'spki' }), salt, nonce]);
  const key = contentKey(ephemeral.privateKey, recipient, salt);
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: tagSize });
  key.fill(0);
  cipher.setAAD(header);
  await writeNewFile(output, async temporary => {
    const archive = input === '-' ? process.stdin : createReadStream(input);
    async function* encrypted() {
      yield header;
      let receivedData = false;
      for await (const chunk of archive) {
        receivedData ||= chunk.length > 0;
        yield cipher.update(chunk);
      }
      if (!receivedData) throw Error('The image archive was empty.');
      yield cipher.final();
      yield cipher.getAuthTag();
    }
    await pipeline(encrypted(), createWriteStream(temporary, { flags: 'wx', mode: 0o600 }));
  });
}

async function readExactly(handle, length, start) {
  const bytes = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    const { bytesRead } = await handle.read(bytes, read, length - read, start + read);
    if (bytesRead === 0) throw Error('The encrypted image archive is incomplete.');
    read += bytesRead;
  }
  return bytes;
}

async function decryptArchive(privateKeyFile, input, output) {
  const privateKey = createPrivateKey(await readFile(privateKeyFile));
  if (privateKey.asymmetricKeyType !== 'x25519') throw Error('Expected the private key created by keygen.');
  const archive = await open(input, 'r');
  try {
    const stats = await archive.stat();
    if (!stats.isFile() || stats.size <= headerSize + tagSize) throw Error('Invalid encrypted image archive.');
    const header = await readExactly(archive, headerSize, 0);
    if (!header.subarray(0, version.length).equals(version)) throw Error('Unsupported encrypted image archive.');
    const saltOffset = version.length + publicSize;
    const nonceOffset = saltOffset + saltSize;
    const ephemeral = createPublicKey({ key: header.subarray(version.length, saltOffset), format: 'der', type: 'spki' });
    if (ephemeral.asymmetricKeyType !== 'x25519') throw Error('Invalid encrypted image archive.');
    const tagOffset = stats.size - tagSize;
    const tag = await readExactly(archive, tagSize, tagOffset);
    const nonce = header.subarray(nonceOffset);
    const key = contentKey(privateKey, ephemeral, header.subarray(saltOffset, nonceOffset));
    const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: tagSize });
    key.fill(0);
    decipher.setAAD(header);
    decipher.setAuthTag(tag);
    await writeNewFile(output, async temporary => {
      const data = archive.createReadStream({ start: headerSize, end: tagOffset - 1, autoClose: false });
      await pipeline(data, decipher, createWriteStream(temporary, { flags: 'wx', mode: 0o600 }));
    });
  } finally {
    await archive.close();
  }
}

async function main(args) {
  const [mode, key, from, to] = args;
  if (mode === 'keygen' && args.length === 2) return console.log(await generateKey(key));
  if (mode === 'validate-key' && args.length === 2) return validatePublicKey(key);
  if (mode === 'encrypt' && args.length === 4) return encryptArchive(key, from, to);
  if (mode === 'decrypt' && args.length === 4) return decryptArchive(key, from, to);
  throw Error('Usage: keygen <private-key-file> | validate-key <public-key> | encrypt <public-key> <input-or-dash> <output> | decrypt <private-key-file> <input> <output>');
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
