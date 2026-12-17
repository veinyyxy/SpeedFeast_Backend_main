import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { join, parse, resolve } from 'node:path';
import { Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { createGunzip } from 'node:zlib';

const imageIndexMedia = 'application/vnd.oci.image.index.v1+json';
const imageManifestMedia = 'application/vnd.oci.image.manifest.v1+json';
const imageConfigMedia = 'application/vnd.oci.image.config.v1+json';
const tarLayerMedia = 'application/vnd.oci.image.layer.v1.tar';
const gzipLayerMedia = `${tarLayerMedia}+gzip`;
const architecture = 'linux/amd64';
const shaPattern = /^[a-f0-9]{64}$/;
const digestPattern = /^sha256:[a-f0-9]{64}$/;
const commitPattern = /^[a-f0-9]{40}$/;
const maximumJson = 1_048_576;
const maximumReport = maximumJson * 16;
const maximumBlob = 1_073_741_824;
const maximumStored = maximumBlob * 2;
const maximumExpanded = maximumBlob * 4;
const maximumLayers = 99;
const knownCi = Object.freeze({
  'veinyyxy/TechlongSoftware': Object.freeze({ repositoryId: '1323312747', workflow: 'platform-hosting-candidate.yml' }),
  'veinyyxy/SpeedFeast_Backend_main': Object.freeze({ repositoryId: '1064124445', workflow: 'backend-image-candidate.yml' }),
});

export const t42OciEvidenceSchema = 'techlong/t42-oci-image-evidence/v1';
export const t42OciSelfCheckSchema = 'techlong/t42-oci-self-check/v1';

function requireEvidence(condition, code) {
  if (!condition) throw Error(`T42_OCI_EVIDENCE_${code}`);
}

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const digest = bytes => `sha256:${hash(bytes)}`;
const positiveSize = bytes => Number.isSafeInteger(bytes) && bytes > 0;
const samePath = (left, right) => process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
const sameObject = (left, right) => left.dev === right.dev && left.ino === right.ino;
const sameFile = (left, right) => right.isFile() && right.nlink === 1n && sameObject(left, right) && left.size === right.size &&
  left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
const ordered = (left, right) => Array.isArray(left) && left.length === right.length && right.every((value, index) => left[index] === value);

function localPath(input) {
  requireEvidence(typeof input === 'string' && input.length > 0 && !input.includes('\0'), 'PATH');
  const path = resolve(input);
  const { root } = parse(path);
  requireEvidence(path !== root && (process.platform !== 'win32' ||
    (/^[A-Za-z]:\\$/.test(root) && !path.slice(root.length).includes(':'))), 'PATH');
  return path;
}

async function openDirectory(input) {
  const path = localPath(input);
  const before = await lstat(path, { bigint: true });
  requireEvidence(before.isDirectory() && samePath(await realpath(path), path), 'DIRECTORY');
  return { path, before };
}

async function verifyDirectory(directory) {
  const after = await lstat(directory.path, { bigint: true });
  requireEvidence(after.isDirectory() && sameObject(directory.before, after) && samePath(await realpath(directory.path), directory.path),
    'DIRECTORY_CHANGED');
}

async function withRegularFile(input, maximum, expected, consume) {
  const path = localPath(input);
  const before = await lstat(path, { bigint: true });
  requireEvidence(before.isFile() && before.nlink === 1n && before.size > 0n && before.size <= BigInt(maximum) &&
    (expected === undefined || before.size === BigInt(expected)) && samePath(await realpath(path), path), 'REGULAR_FILE');
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    requireEvidence(sameFile(before, await handle.stat({ bigint: true })), 'FILE_CHANGED');
    const result = await consume(handle, Number(before.size), path);
    requireEvidence(sameFile(before, await handle.stat({ bigint: true })) && sameFile(before, await lstat(path, { bigint: true })) &&
      samePath(await realpath(path), path), 'FILE_CHANGED');
    return result;
  } finally {
    await handle.close();
  }
}

async function boundedBytes(input, maximum, expected) {
  return withRegularFile(input, maximum, expected, async (handle, size) => {
    const chunks = [];
    let total = 0;
    for await (const chunk of handle.createReadStream({ start: 0, end: size - 1, autoClose: false })) {
      total += chunk.length;
      requireEvidence(total <= size, 'FILE_SIZE');
      chunks.push(chunk);
    }
    requireEvidence(total === size, 'FILE_SIZE');
    return Buffer.concat(chunks, total);
  });
}

function readJson(bytes) {
  const text = bytes.toString('utf8');
  requireEvidence(Buffer.from(text, 'utf8').equals(bytes), 'UTF8');
  try {
    const data = JSON.parse(text);
    requireEvidence(data && typeof data === 'object', 'JSON_SHAPE');
    return { data, text };
  } catch {
    throw Error('T42_OCI_EVIDENCE_INVALID_JSON');
  }
}

function projectDescriptor(input, allowedMedia, maximum) {
  requireEvidence(input && typeof input === 'object' && allowedMedia.includes(input.mediaType) &&
    typeof input.digest === 'string' && digestPattern.test(input.digest) && positiveSize(input.size) && input.size <= maximum &&
    !Object.hasOwn(input, 'urls') && !Object.hasOwn(input, 'data'), 'DESCRIPTOR');
  return Object.freeze({ digest: input.digest, size: input.size, mediaType: input.mediaType });
}

function blobPath(directory, { digest: value }) {
  return join(directory.path, value.slice(7));
}

async function checkLayer(directory, layer, diffId, maximumUncompressed) {
  return withRegularFile(blobPath(directory, layer), maximumBlob, layer.size, async (handle, size, file) => {
    const storedHash = createHash('sha256'), expandedHash = createHash('sha256');
    let storedBytes = 0, expandedBytes = 0;
    const captureStored = new Transform({ transform(chunk, encoding, callback) {
      storedBytes += chunk.length;
      if (storedBytes > size) { callback(Error('T42_OCI_EVIDENCE_LAYER_SIZE')); return; }
      storedHash.update(chunk);
      callback(null, chunk);
    } });
    const captureExpanded = new Writable({ write(chunk, encoding, callback) {
      expandedBytes += chunk.length;
      if (expandedBytes > maximumUncompressed) { callback(Error('T42_OCI_EVIDENCE_LAYER_EXPANSION')); return; }
      expandedHash.update(chunk);
      callback();
    } });
    const decoder = layer.mediaType === gzipLayerMedia ? [createGunzip()] : [];
    await pipeline(handle.createReadStream({ start: 0, end: size - 1, autoClose: false }), captureStored, ...decoder, captureExpanded);
    requireEvidence(storedBytes === size && `sha256:${storedHash.digest('hex')}` === layer.digest, 'LAYER_DIGEST');
    requireEvidence(expandedBytes > 0 && `sha256:${expandedHash.digest('hex')}` === diffId, 'LAYER_DIFF_ID');
    return { blob: Object.freeze({ digest: layer.digest, size, file }), expandedBytes };
  });
}

/** Check raw OCI bytes without a registry, Docker daemon or an image unpack. */
export async function inspectT42OciLayout(layout) {
  const root = await openDirectory(layout);
  const blobRoot = await openDirectory(join(root.path, 'blobs'));
  const directory = await openDirectory(join(blobRoot.path, 'sha256'));
  const format = readJson(await boundedBytes(join(root.path, 'oci-layout'), maximumJson)).data;
  requireEvidence(format.imageLayoutVersion === '1.0.0', 'LAYOUT_VERSION');
  const index = readJson(await boundedBytes(join(root.path, 'index.json'), maximumJson)).data;
  requireEvidence(index.schemaVersion === 2 && (index.mediaType === undefined || index.mediaType === imageIndexMedia) &&
    Array.isArray(index.manifests) && index.manifests.length === 1, 'IMAGE_INDEX');
  const leaf = index.manifests[0];
  const manifestDescriptor = projectDescriptor(leaf, [imageManifestMedia], maximumJson);
  requireEvidence(leaf.platform === undefined || (leaf.platform?.os === 'linux' && leaf.platform.architecture === 'amd64' &&
    (leaf.platform.variant === undefined || leaf.platform.variant === '')), 'IMAGE_INDEX_PLATFORM');
  const raw = await boundedBytes(blobPath(directory, manifestDescriptor), maximumJson, manifestDescriptor.size);
  requireEvidence(digest(raw) === manifestDescriptor.digest, 'MANIFEST_DIGEST');
  const { data: manifest, text: wire } = readJson(raw);
  requireEvidence(manifest.schemaVersion === 2 && manifest.mediaType === imageManifestMedia && manifest.manifests === undefined &&
    manifest.artifactType === undefined && manifest.subject === undefined && Array.isArray(manifest.layers) &&
    manifest.layers.length > 0 && manifest.layers.length <= maximumLayers, 'IMAGE_MANIFEST');
  const config = projectDescriptor(manifest.config, [imageConfigMedia], maximumJson);
  const layers = manifest.layers.map(layer => projectDescriptor(layer, [tarLayerMedia, gzipLayerMedia], maximumBlob));
  const descriptors = [manifestDescriptor, config, ...layers];
  requireEvidence(new Set(descriptors.map(item => item.digest)).size === descriptors.length &&
    descriptors.reduce((sum, item) => sum + item.size, 0) <= maximumStored, 'LAYER_INVENTORY');
  const configFile = blobPath(directory, config);
  const configBytes = await boundedBytes(configFile, maximumJson, config.size);
  requireEvidence(digest(configBytes) === config.digest, 'CONFIG_DIGEST');
  const configDocument = readJson(configBytes).data;
  const diffIds = configDocument.rootfs?.diff_ids;
  requireEvidence(configDocument.os === 'linux' && configDocument.architecture === 'amd64' &&
    (configDocument.variant === undefined || configDocument.variant === '') && configDocument.rootfs?.type === 'layers' &&
    Array.isArray(diffIds) && diffIds.length === layers.length && diffIds.every(value => typeof value === 'string' && digestPattern.test(value)),
  'IMAGE_CONFIG');
  const blobList = [Object.freeze({ digest: config.digest, size: config.size, file: configFile })];
  const layerList = [];
  let totalExpanded = 0;
  for (const [index, layer] of layers.entries()) {
    const diffId = diffIds[index];
    const { blob, expandedBytes } = await checkLayer(directory, layer, diffId, Math.min(maximumBlob, maximumExpanded - totalExpanded));
    totalExpanded += expandedBytes;
    blobList.push(blob);
    layerList.push(Object.freeze({ ...layer, diffId }));
  }
  for (const entry of [directory, blobRoot, root]) await verifyDirectory(entry);
  Object.freeze(layerList);
  const receipt = Object.freeze({ schema: t42OciEvidenceSchema, platform: architecture, manifest: manifestDescriptor.digest,
    manifestMediaType: imageManifestMedia, config, layers: layerList });
  return Object.freeze({ wire, manifest: manifestDescriptor.digest, manifestMediaType: imageManifestMedia, config: config.digest,
    layers: layerList, blobs: Object.freeze(blobList), receipt });
}

export function verifyT42LoadedImage(inspection, dockerInspect) {
  const image = Array.isArray(dockerInspect) && dockerInspect.length === 1 ? dockerInspect[0] : dockerInspect;
  const diffIds = inspection?.layers?.map(layer => layer.diffId);
  requireEvidence(inspection?.receipt?.schema === t42OciEvidenceSchema && digestPattern.test(inspection.config) && Array.isArray(diffIds) &&
    diffIds.length > 0 && image?.Id === inspection.config && image.Os === 'linux' && image.Architecture === 'amd64' &&
    (image.Variant === undefined || image.Variant === '') && (image.RootFS?.Type === undefined || image.RootFS.Type === 'layers') &&
    ordered(image.RootFS?.Layers, diffIds), 'LOADED_IMAGE');
  return Object.freeze({ imageConfigDigest: inspection.config, platform: architecture, diffIds: Object.freeze(diffIds) });
}

function sourceFromContext(env) {
  const repository = env.GITHUB_REPOSITORY;
  const expected = Object.hasOwn(knownCi, repository) && knownCi[repository];
  const source = { repository, repositoryId: env.GITHUB_REPOSITORY_ID, commit: env.GITHUB_SHA, workflowRef: env.GITHUB_WORKFLOW_REF,
    runId: env.GITHUB_RUN_ID, runAttempt: 1 };
  requireEvidence(expected && env.GITHUB_ACTIONS === 'true' && ['push', 'workflow_dispatch'].includes(env.GITHUB_EVENT_NAME) &&
    env.GITHUB_REF === 'refs/heads/main' && env.GITHUB_RUN_ATTEMPT === '1' && source.repositoryId === expected.repositoryId &&
    typeof source.commit === 'string' && commitPattern.test(source.commit) &&
    source.workflowRef === `${source.repository}/.github/workflows/${expected.workflow}@refs/heads/main` &&
    typeof source.runId === 'string' && /^[1-9][0-9]{0,19}$/.test(source.runId), 'CI_SOURCE');
  return Object.freeze(source);
}

function scanReceipt(rawReport, rawSummary, inspection, now) {
  const report = readJson(rawReport).data, summary = readJson(rawSummary).data;
  const reportSha256 = hash(rawReport);
  const reportRows = report.Results;
  const diffIds = inspection.layers.map(({ diffId }) => diffId);
  requireEvidence(report.ArtifactType === 'container_image' && report.Metadata?.ImageID === inspection.config &&
    ordered(report.Metadata.DiffIDs, diffIds) && Array.isArray(reportRows), 'SCAN_IMAGE');
  const osRows = reportRows.filter(row => row?.Class === 'os-pkgs');
  requireEvidence(osRows.length === 1 && reportRows.every(row => row?.Class === 'os-pkgs' || !row?.Vulnerabilities?.length) &&
    Array.isArray(osRows[0].Packages) && osRows[0].Packages.length >= 10, 'SCAN_OS_INVENTORY');
  const findings = osRows[0].Vulnerabilities ?? [];
  requireEvidence(Array.isArray(findings), 'SCAN_FINDINGS');
  const counts = { HIGH: 0, CRITICAL: 0 };
  for (const finding of findings) {
    requireEvidence(Object.hasOwn(counts, finding?.Severity), 'SCAN_FINDINGS');
    counts[finding.Severity]++;
  }
  const formalReleaseGatePassed = findings.length === 0;
  const age = now - Date.parse(summary.databaseUpdatedAt);
  requireEvidence(summary.imageConfigDigest === inspection.config && summary.reportSha256 === reportSha256 &&
    summary.scannerVersion === '0.75.0' && (summary.scope === undefined || summary.scope === 'os') &&
    summary.findingSeverityCounts?.HIGH === counts.HIGH && summary.findingSeverityCounts?.CRITICAL === counts.CRITICAL &&
    summary.outcome === (formalReleaseGatePassed ? 'OS_HIGH_CRITICAL_ZERO' : 'HIGH_CRITICAL_FINDINGS') &&
    summary.ignoredFindingsAllowed === false && summary.ignoreUnfixedAllowed === false &&
    Number.isFinite(age) && age >= -300_000 && age <= 48 * 3_600_000 &&
    typeof summary.databaseSha256 === 'string' && shaPattern.test(summary.databaseSha256) &&
    typeof summary.databaseMetadataSha256 === 'string' && shaPattern.test(summary.databaseMetadataSha256), 'SCAN_SUMMARY');
  return Object.freeze({ reportSha256, summarySha256: hash(rawSummary), scannerVersion: summary.scannerVersion,
    databaseUpdatedAt: summary.databaseUpdatedAt, databaseSha256: summary.databaseSha256, databaseMetadataSha256: summary.databaseMetadataSha256,
    findingSeverityCounts: Object.freeze(counts), formalReleaseGatePassed });
}

function selfCheckReceipt(raw, inspection, source) {
  const checked = readJson(raw).data;
  requireEvidence(checked.schema === t42OciSelfCheckSchema && checked.sourceCommit === source.commit &&
    checked.imageConfigDigest === inspection.config && checked.platform === architecture && checked.network === 'none' &&
    checked.outcome === 'PASSED', 'SELF_CHECK');
  return Object.freeze({ sha256: hash(raw) });
}

async function writeEvidenceFile(path, content) {
  const file = await open(path, 'wx', 0o600);
  try {
    await file.writeFile(content);
    await file.sync();
  } finally {
    await file.close();
  }
}

export async function recordT42OciEvidence({ layout, dockerInspect, outputDirectory, scanReport, scanSummary, selfCheck,
  env = process.env, now = Date.now() } = {}) {
  const source = sourceFromContext(env);
  const directory = await openDirectory(outputDirectory);
  const inspection = await inspectT42OciLayout(layout);
  verifyT42LoadedImage(inspection, dockerInspect);
  const [rawReport, rawSummary, rawSelfCheck] = await Promise.all([boundedBytes(scanReport, maximumReport),
    boundedBytes(scanSummary, maximumJson), boundedBytes(selfCheck, maximumJson)]);
  const scan = scanReceipt(rawReport, rawSummary, inspection, now);
  const receipt = Object.freeze({ ...inspection.receipt, source, scan, selfCheck: selfCheckReceipt(rawSelfCheck, inspection, source) });
  const bytes = Buffer.from(JSON.stringify(receipt) + '\n', 'utf8');
  await verifyDirectory(directory);
  await writeEvidenceFile(join(directory.path, 'oci-manifest.json'), Buffer.from(inspection.wire, 'utf8'));
  await verifyDirectory(directory);
  await writeEvidenceFile(join(directory.path, 'oci-receipt.json'), bytes);
  return Object.freeze({ receipt, receiptSha256: hash(bytes) });
}

export async function runT42OciEvidenceCli(args, env = process.env) {
  const [mode, layout, inspectFile, outputDirectory, scanReport, scanSummary, selfCheck] = args;
  requireEvidence((mode === 'inspect' && args.length === 3) || (mode === 'record' && args.length === 7), 'ARGUMENTS');
  const dockerInspect = readJson(await boundedBytes(inspectFile, maximumJson)).data;
  if (mode === 'record') return recordT42OciEvidence({ layout, dockerInspect, outputDirectory, scanReport, scanSummary, selfCheck, env });
  const inspection = await inspectT42OciLayout(layout);
  verifyT42LoadedImage(inspection, dockerInspect);
  return inspection.receipt;
}

if (process.argv[1] && samePath(resolve(process.argv[1]), fileURLToPath(import.meta.url))) {
  runT42OciEvidenceCli(process.argv.slice(2)).then(result => {
    process.stdout.write(JSON.stringify(result) + '\n');
  }).catch(error => {
    const code = /^T42_OCI_EVIDENCE_[A-Z_]+$/.test(error?.message ?? '') ? error.message : 'T42_OCI_EVIDENCE_REFUSED';
    process.stderr.write(code + '\n');
    process.exitCode = 1;
  });
}
