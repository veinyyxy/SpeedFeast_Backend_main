import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export const pins = Object.freeze({
  buildx: '5fb31a097304fbf6dd4038649a0decf32c2b9510e4047acd7d68b9d700c46194',
  buildkit: 'a521fc1fd903a46c611c733dd692548512232fba2e0386d6055846a903d05a71',
  buildkitConfig: '04715b97f7210e7d3fa070701cc44fbd15b2bfceeecf060b2bbba8237c60a9fb',
  lock: 'b4896e24e5d172b5d4579067d88292742eb15a4e0122956fc76af6360680390c',
  dockerfile: '23fdf31f3f218a9491c5cd67a545fe1fb79b2caa39259c95b502065e4d25818c',
  ca: '90a6f1a7978a1b1b096dca6c57511ca48d3b8cf052f8e704baf358f34ea2f21b',
});

const sha256 = /^[0-9a-f]{64}$/;
const caPath = 'ca/aws-rds-global-bundle.pem';
const manifestPath = 't42-replay-materials.json';
const cacheContent = /^npm-cache\/_cacache\/content-v2\/sha512\/[0-9a-f]{2}\/[0-9a-f]{2}\/[0-9a-f]{124}$/;
const cacheIndex = /^npm-cache\/_cacache\/index-v5\/[0-9a-f]{2}\/[0-9a-f]{2}\/[0-9a-f]{60}$/;
const maxBytes = 1024 * 1024 * 1024;

function requireInput(condition, code) {
  if (!condition) throw new Error(`T42_TENANT_REPLAY_${code}`);
}

function hash(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

async function fileSize(path, limit) {
  const info = await lstat(path);
  requireInput(info.isFile() && !info.isSymbolicLink() && info.size > 0 && info.size <= limit, 'FILE');
  return info.size;
}

async function checkedBytes(path, limit) {
  await fileSize(path, limit);
  const data = await readFile(path);
  requireInput(data.length <= limit, 'FILE_SIZE');
  return data;
}

async function fileHash(path, expectedSize, sha512) {
  const digest = createHash('sha256');
  const integrity = sha512 && createHash('sha512');
  let bytes = 0;
  for await (const chunk of createReadStream(path)) {
    bytes += chunk.length;
    requireInput(bytes <= expectedSize, 'FILE_SIZE');
    digest.update(chunk);
    integrity?.update(chunk);
  }
  requireInput(bytes === expectedSize && (!sha512 || integrity.digest('hex') === sha512), 'FILE_INTEGRITY');
  return digest.digest('hex');
}

async function exactInventory(directory, prefix = '') {
  const root = await lstat(directory);
  requireInput(root.isDirectory() && !root.isSymbolicLink(), 'DIRECTORY');
  const all = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    requireInput(/^[A-Za-z0-9_.-]+$/.test(entry.name), 'PATH');
    const path = prefix + entry.name;
    requireInput(path.length <= 255, 'PATH');
    if (entry.isDirectory()) {
      requireInput(path === 'ca' || path === 'npm-cache' || path.startsWith('npm-cache/_cacache'), 'DIRECTORY');
      all.push(...await exactInventory(join(directory, entry.name), `${path}/`));
    } else {
      requireInput(entry.isFile(), 'FILE_TYPE');
      all.push(path);
    }
    requireInput(all.length <= 2001, 'INVENTORY_SIZE');
  }
  return all;
}

export async function verifyMaterialInventory(directory, approvedSha256, expected = { lock: pins.lock, ca: pins.ca, packages: 277 }) {
  requireInput(sha256.test(approvedSha256 ?? ''), 'APPROVED_MANIFEST');
  const bytes = await checkedBytes(join(directory, manifestPath), 1024 * 1024);
  requireInput(hash(bytes) === approvedSha256, 'MANIFEST_DIGEST');
  const manifest = JSON.parse(bytes);
  requireInput(manifest.schema === 'techlong/t42-replay-materials/v1' && manifest.role === 'tenant' &&
    manifest.lockSha256 === expected.lock && Array.isArray(manifest.files) && manifest.files.length <= 2000, 'MANIFEST');
  const expectedPaths = [manifestPath];
  let prior = '';
  let total = 0;
  let contentCount = 0;
  let indexCount = 0;
  for (const entry of manifest.files) {
    const { path, size, sha256: digest } = entry;
    requireInput(typeof path === 'string' && path > prior &&
      (path === caPath || cacheContent.test(path) || cacheIndex.test(path)) && Number.isSafeInteger(size) &&
      size > 0 && size <= 256 * 1024 * 1024 && sha256.test(digest), 'MANIFEST_ENTRY');
    prior = path;
    total += size;
    requireInput(total <= maxBytes, 'MATERIAL_SIZE');
    if (cacheContent.test(path)) contentCount += 1;
    if (cacheIndex.test(path)) indexCount += 1;
    if (path === caPath) requireInput(digest === expected.ca, 'CA_DIGEST');
    expectedPaths.push(path);
  }
  requireInput(expectedPaths.includes(caPath) && contentCount === expected.packages && indexCount > 0, 'MATERIAL_SET');
  const actualPaths = await exactInventory(directory);
  requireInput(actualPaths.sort().join('\n') === expectedPaths.sort().join('\n'), 'MATERIAL_SET');
  for (const { path, size, sha256: digest } of manifest.files) {
    const location = join(directory, ...path.split('/'));
    requireInput(await fileSize(location, size) === size, 'FILE_SIZE');
    const sha512 = cacheContent.test(path) ? path.split('/').slice(-3).join('') : null;
    requireInput(await fileHash(location, size, sha512) === digest, 'MATERIAL_DIGEST');
  }
  return { materialsManifestSha256: approvedSha256, npmContentCount: contentCount, npmIndexCount: indexCount };
}

export async function verifyToolInputs(directory, expected = pins) {
  const buildx = join(directory, 'buildx');
  const buildxSize = await fileSize(buildx, 256 * 1024 * 1024);
  requireInput(await fileHash(buildx, buildxSize) === expected.buildx, 'BUILDX_DIGEST');
  const rawManifest = await checkedBytes(join(directory, 'buildkit-manifest.json'), 1024 * 1024);
  requireInput(hash(rawManifest) === expected.buildkit, 'BUILDKIT_DIGEST');
  const manifest = JSON.parse(rawManifest);
  const config = await checkedBytes(join(directory, 'buildkit-config.json'), 1024 * 1024);
  const buildkitConfigDigest = `sha256:${hash(config)}`;
  const image = JSON.parse(config);
  requireInput(buildkitConfigDigest === `sha256:${expected.buildkitConfig}` && manifest.schemaVersion === 2 && manifest.config?.size === config.length &&
    manifest.config.digest === buildkitConfigDigest && Array.isArray(manifest.layers) && manifest.layers.length > 0 &&
    image.os === 'linux' && image.architecture === 'amd64' && image.rootfs?.type === 'layers' &&
    image.rootfs.diff_ids?.length === manifest.layers.length, 'BUILDKIT_CONFIG');
  return { buildxSha256: expected.buildx, buildkitManifestDigest: `sha256:${expected.buildkit}`, buildkitConfigDigest };
}

export function renderReplayDockerfile(source) {
  requireInput(hash(source) === pins.dockerfile, 'DOCKERFILE_DIGEST');
  const dockerfile = source.toString('utf8');
  const npmMount = [
    'RUN --mount=type=bind,from=t42inputs,source=/npm-cache,target=/t42-locked-npm',
    '    cp -a /t42-locked-npm /tmp/t42-npm-cache',
    '    && npm ci --offline --cache /tmp/t42-npm-cache --no-audit --no-fund',
  ].join(' \\' + '\n');
  const aptStart = dockerfile.indexOf('RUN apt-get update');
  const runtime = dockerfile.indexOf('FROM gcr.io/distroless/', aptStart);
  requireInput(aptStart >= 0 && runtime > aptStart && dockerfile.startsWith('# syntax=docker/dockerfile:1.7\n'), 'DOCKERFILE_SHAPE');
  const caStage = `COPY --from=t42inputs --chmod=0444 /${caPath} /aws-rds-global-bundle.pem\n` +
    `RUN printf '%s  %s\\n' '${pins.ca}' /aws-rds-global-bundle.pem | sha256sum --check --strict\n\n\n`;
  const withCa = dockerfile.slice(0, aptStart) + caStage + dockerfile.slice(runtime);
  return withCa.slice('# syntax=docker/dockerfile:1.7\n\n'.length)
    .replace('RUN npm ci --omit=dev \\\n    && npm cache clean --force', `${npmMount} --omit=dev \\\n    && rm -rf /tmp/t42-npm-cache`)
    .replace('RUN npm ci\n', `${npmMount} \\\n    && rm -rf /tmp/t42-npm-cache\n`);
}

async function main(args) {
  const [rootPath, sourcePath, outputPath, approval, sourceCommit, rawEpoch, ...other] = args;
  requireInput(!other.length && [rootPath, sourcePath, outputPath].every(Boolean) &&
    /^[0-9a-f]{40}$/.test(sourceCommit ?? '') && /^[1-9][0-9]{8,9}$/.test(rawEpoch ?? ''), 'ARGS');
  const root = resolve(rootPath);
  const source = resolve(sourcePath);
  const output = resolve(outputPath);
  requireInput(!output.startsWith(root + sep) && !source.startsWith(root + sep), 'PATH');
  const [tools, material, sourceLock, recipe] = await Promise.all([
    verifyToolInputs(root), verifyMaterialInventory(join(root, 'tenant'), approval),
    checkedBytes(join(source, 'package-lock.json'), 2 * 1024 * 1024), checkedBytes(join(source, 'Dockerfile'), 256 * 1024),
  ]);
  requireInput(hash(sourceLock) === pins.lock, 'LOCK');
  const replay = renderReplayDockerfile(recipe);
  const receipt = { schema: 'techlong/t42-oci-replay-inputs/v1', role: 'tenant', sourceCommit, sourceDateEpoch: rawEpoch,
    lockSha256: pins.lock, dockerfileSha256: hash(Buffer.from(replay)), ...tools, ...material,
    platform: 'linux/amd64', compression: 'gzip', compressionLevel: 6, rewriteTimestamp: true, buildCache: 'disabled', runNetwork: 'none' };
  await writeFile(join(output, 'Dockerfile'), replay, { flag: 'wx' });
  await writeFile(join(output, 'replay-inputs.json'), `${JSON.stringify(receipt)}\n`, { flag: 'wx' });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message.startsWith('T42_TENANT_REPLAY_') ? error.message : 'T42_TENANT_REPLAY_UNAVAILABLE');
    process.exitCode = 1;
  });
}
