import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lookup } from 'node:dns';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm } from 'node:fs/promises';
import { get } from 'node:https';
import { basename, dirname, join, resolve } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const schema = 'techlong/t42-oci-replay-carrier/v1';
const materialSchema = 'techlong/t42-replay-materials/v1';
const manifestName = 't42-replay-materials.json';
const tools = ['buildx', 'buildkit-config.json', 'buildkit-manifest.json'];
const sha256 = /^[0-9a-f]{64}$/;
const maxArchive = 320 * 1024 * 1024;
const maxMember = 128 * 1024 * 1024;
const maxPayload = 300 * 1024 * 1024;
const maxListing = 2 * 1024 * 1024;
const run = promisify(execFile);
const tidyEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  !/^(?:TAR_OPTIONS|GZIP|GZIP_OPT|BZIP|BZIP2|XZ_OPT|LANG|LC_ALL)$/i.test(name)));
const hash = buffer => createHash('sha256').update(buffer).digest('hex');

function requireValue(condition, code) {
  if (!condition) throw Error('T42_REPLAY_CARRIER_' + code);
}

function sameKeys(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function publicIpv4(address) {
  const [first, second, third] = address.split('.').map(Number);
  return first > 0 && first < 224 && ![10, 127].includes(first) &&
    !(first === 100 && second >= 64 && second < 128) &&
    !(first === 169 && second === 254) && !(first === 172 && second >= 16 && second < 32) &&
    !(first === 192 && [0, 168].includes(second)) && !(first === 192 && second === 88 && third === 99) &&
    !(first === 198 && [18, 19].includes(second)) &&
    !(first === 198 && second === 51 && third === 100) && !(first === 203 && second === 0 && third === 113);
}

function publicLookup(host, _options, callback) {
  lookup(host, { family: 4, all: true }, (error, addresses) => {
    if (error || !addresses.length || addresses.some(({ address }) => !publicIpv4(address))) {
      callback(Error('T42_REPLAY_CARRIER_DNS'));
      return;
    }
    callback(null, addresses[0].address, 4);
  });
}

function validateConfig(config, role, materialSha) {
  requireValue(['platform', 'tenant'].includes(role) && typeof materialSha === 'string' && sha256.test(materialSha), 'ROLE');
  requireValue(sameKeys(config, ['schema', 'role', 'url', 'archiveSha256', 'archiveBytes', 'materialsSha256']) &&
    config.schema === schema && config.role === role && config.materialsSha256 === materialSha &&
    typeof config.archiveSha256 === 'string' && sha256.test(config.archiveSha256) &&
    Number.isSafeInteger(config.archiveBytes) && config.archiveBytes > 0 && config.archiveBytes <= maxArchive &&
    typeof config.url === 'string' && config.url.length <= 900, 'CONFIG');
  const url = new URL(config.url);
  requireValue(url.href === config.url && url.protocol === 'https:' && !url.port && !url.username && !url.password &&
    !url.search && !url.hash && /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z](?:[a-z0-9-]*[a-z0-9])?$/.test(url.hostname) &&
    /^\/[A-Za-z0-9._/-]+$/.test(url.pathname) && url.pathname.endsWith('/' + config.archiveSha256 + '.tar.gz'), 'URL');
  return url;
}

async function requestArchive(url, file, maxBytes) {
  const response = await new Promise((resolve, reject) => {
    const request = get(url, { agent: false, family: 4, lookup: publicLookup, minVersion: 'TLSv1.2',
      headers: { 'accept-encoding': 'identity' }, signal: AbortSignal.timeout(180_000) }, resolve);
    request.on('error', () => reject(Error('T42_REPLAY_CARRIER_REQUEST')));
  });
  if (response.statusCode !== 200 ||
    (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity') ||
    (response.headers['content-length'] !== undefined && response.headers['content-length'] !== String(maxBytes))) {
    response.destroy();
    throw Error('T42_REPLAY_CARRIER_RESPONSE');
  }
  let received = 0;
  const bounded = new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length;
      if (received > maxBytes) callback(Error('T42_REPLAY_CARRIER_ARCHIVE_SIZE'));
      else callback(null, chunk);
    },
  });
  await pipeline(response, bounded, createWriteStream(file, { flags: 'wx', mode: 0o600 }));
}

async function fileDigest(file, expectedBytes, expectedSha) {
  const stats = await lstat(file);
  requireValue(stats.isFile() && stats.size === expectedBytes, 'FILE_SIZE');
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(file)) digest.update(chunk);
  requireValue(digest.digest('hex') === expectedSha, 'FILE_SHA256');
}

function memberPath(value) {
  return typeof value === 'string' && value.length <= 240 && value.split('/').every(segment =>
    segment && segment !== '.' && segment !== '..' && /^[A-Za-z0-9_.+-]+$/.test(segment));
}

async function tar(args) {
  const { stdout } = await run('tar', args, { env: { ...tidyEnv, LC_ALL: 'C' }, maxBuffer: maxListing,
    windowsHide: true, encoding: 'buffer' });
  return stdout;
}

function lines(buffer) {
  return buffer.toString('utf8').split(/\r?\n/).filter(Boolean);
}

async function archiveInventory(archive, config) {
  const names = lines(await tar(['-tzf', archive]));
  requireValue(names.length >= 5 && names.length <= 5004 && new Set(names.map(name => name.toLowerCase())).size === names.length &&
    names.every(memberPath), 'MEMBER_PATH');
  const manifestPath = config.role + '/' + manifestName;
  requireValue(names.includes(manifestPath) && tools.every(file => names.includes(file)) &&
    names.every(file => tools.includes(file) || file.startsWith(config.role + '/')), 'MEMBER_ROLE');
  const verbose = lines(await tar(['-tzvf', archive]));
  // GNU tar and bsdtar both start ordinary file lines with "-". Links, directories
  // and special objects are disallowed. Producer packages contain files only.
  requireValue(verbose.length === names.length, 'MEMBER_TYPE');
  let total = 0;
  const sizes = new Map();
  for (const [index, row] of verbose.entries()) {
    const match = /^-[rwxStTs-]{9}\s+(?:\S+\/\S+|\d+\s+\S+\s+\S+)\s+(\d+)\s/.exec(row);
    const size = Number(match?.[1]);
    requireValue(match && row.endsWith(' ' + names[index]) && Number.isSafeInteger(size) && size > 0 && size <= maxMember,
      'MEMBER_TYPE_OR_SIZE');
    sizes.set(names[index], size);
    total += size;
  }
  requireValue(total <= maxPayload && sizes.get(manifestPath) <= maxListing, 'PAYLOAD_SIZE');
  const manifestBytes = await tar(['-xOzf', archive, manifestPath]);
  requireValue(hash(manifestBytes) === config.materialsSha256, 'MATERIAL_SHA256');
  const material = JSON.parse(manifestBytes);
  requireValue(material?.schema === materialSchema && material.role === config.role &&
    Array.isArray(material.files) && material.files.length === names.length - 4, 'MATERIAL_MANIFEST');
  const expected = new Set([...tools, manifestPath]);
  for (const { path, size, sha256: digest } of material.files) {
    requireValue(memberPath(path) && !expected.has(config.role + '/' + path) &&
      Number.isSafeInteger(size) && size === sizes.get(config.role + '/' + path) &&
      typeof digest === 'string' && sha256.test(digest), 'MATERIAL_ENTRY');
    expected.add(config.role + '/' + path);
  }
  requireValue(names.every(name => expected.has(name)), 'MATERIAL_INVENTORY');
  return material;
}

async function extractedFiles(root, prefix = '') {
  const entries = await readdir(join(root, prefix), { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const path = prefix ? prefix + '/' + entry.name : entry.name;
    requireValue(memberPath(path) && !entry.isSymbolicLink(), 'EXTRACTED_PATH');
    if (entry.isDirectory()) files.push(...await extractedFiles(root, path));
    else {
      requireValue(entry.isFile(), 'EXTRACTED_TYPE');
      files.push(path);
    }
  }
  return files;
}

async function verifyExtracted(payload, material, role, materialSha) {
  const allowed = new Set([...tools, role + '/' + manifestName, ...material.files.map(file => role + '/' + file.path)]);
  const files = await extractedFiles(payload);
  requireValue(files.length === allowed.size && files.every(file => allowed.has(file)), 'EXTRACTED_INVENTORY');
  const manifest = await readFile(join(payload, role, manifestName));
  requireValue(hash(manifest) === materialSha, 'EXTRACTED_MANIFEST');
  // The existing repository preflight also verifies the tool and solution-specific constraints.
  for (const { path, size, sha256: digest } of material.files) {
    await fileDigest(join(payload, role, path), size, digest);
  }
}

async function absent(path) {
  try { await lstat(path); } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  throw Error('T42_REPLAY_CARRIER_TARGET_EXISTS');
}

export async function stageReplayCarrier({ role, configPath, configSha, materialSha, target, download = requestArchive }) {
  requireValue(typeof configSha === 'string' && sha256.test(configSha), 'APPROVAL');
  const stats = await lstat(configPath);
  requireValue(stats.isFile() && stats.size <= 8192, 'APPROVAL_FILE');
  const configBytes = await readFile(configPath);
  requireValue(hash(configBytes) === configSha, 'APPROVAL_SHA256');
  const config = JSON.parse(configBytes);
  const url = validateConfig(config, role, materialSha);
  const requested = resolve(target);
  const parent = await realpath(dirname(requested));
  const destination = join(parent, basename(requested));
  await absent(destination);
  const stage = await mkdtemp(join(parent, '.t42-replay-carrier-'));
  try {
    const archive = join(stage, 'materials.tar.gz');
    await download(url, archive, config.archiveBytes);
    await fileDigest(archive, config.archiveBytes, config.archiveSha256);
    const material = await archiveInventory(archive, config);
    const payload = join(stage, 'payload');
    await mkdir(payload);
    await tar(['-xkzf', archive, '-C', payload, '--no-same-owner', '--no-same-permissions']);
    await verifyExtracted(payload, material, role, materialSha);
    await absent(destination);
    await rename(payload, destination);
    return { role, carrierConfigSha256: configSha, archiveSha256: config.archiveSha256,
      archiveBytes: config.archiveBytes, materialsSha256: materialSha, materialFiles: material.files.length };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [role, configPath, configSha, materialSha, target] = process.argv.slice(2);
  stageReplayCarrier({ role, configPath, configSha, materialSha, target }).then(
    result => console.log(JSON.stringify(result)),
    error => {
      const message = error?.message ?? '';
      console.error(/^T42_REPLAY_CARRIER_[A-Z0-9_]+$/.test(message) ? message : 'T42_REPLAY_CARRIER_STOP');
      process.exitCode = 1;
    });
}
