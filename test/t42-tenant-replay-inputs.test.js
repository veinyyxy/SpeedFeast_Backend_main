const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { mkdir, mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const test = require('node:test');

const helper = import('../scripts/ci/prepare-t42-tenant-replay.mjs');
const hash = (body, algorithm = 'sha256') => createHash(algorithm).update(body).digest('hex');

test('manual replay pins the source date, builder, network and OCI export before retaining proofs', async () => {
  const body = await readFile('.github/workflows/backend-image-candidate.yml', 'utf8');
  const { pins } = await helper;
  const manual = body.split('id: oci_export')[1].split('Run isolated container self-check')[0];
  const toolCheck = manual.indexOf('sha256sum --check --strict');
  const bootstrap = manual.indexOf('docker buildx inspect --bootstrap');
  const build = manual.indexOf('docker buildx build');
  assert.ok(toolCheck > 0 && toolCheck < bootstrap && bootstrap < build);
  assert.ok(manual.includes(pins.buildx) && manual.includes(pins.buildkit));
  assert.match(manual, /git show -s --format=%ct/);
  assert.match(manual, /git -c core\.autocrlf=false -c core\.eol=lf archive --format=tar/);
  assert.match(manual, /--build-arg "SOURCE_DATE_EPOCH=\$epoch"/);
  assert.match(manual, /--no-cache --network none/);
  assert.match(manual, /compression=gzip,compression-level=6,force-compression=true,rewrite-timestamp=true/);
  assert.match(body, /t42-tenant-oci\/evidence\/replay-inputs.json/);
  assert.match(body, /replayInputsSha256 = createHash\('sha256'\).update\(replayInputs\).digest\('hex'\)/);
});

async function fixture(context) {
  const directory = await mkdtemp(join(tmpdir(), 't42-tenant-replay-fixture-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function write(directory, name, bytes) {
  const file = join(directory, name);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, bytes);
}

test('replay derives the offline recipe without changing the ordinary Dockerfile', async () => {
  const { renderReplayDockerfile } = await helper;
  const original = await readFile('Dockerfile');
  const generated = renderReplayDockerfile(original);
  assert.equal((generated.match(/npm ci --offline --cache \/tmp\/t42-npm-cache/g) ?? []).length, 2);
  assert.equal((generated.match(/RUN --mount=type=bind,from=t42inputs/g) ?? []).length, 2);
  assert.match(generated, /COPY --from=t42inputs --chmod=0444 \/ca\/aws-rds-global-bundle.pem \/aws-rds-global-bundle.pem/);
  assert.doesNotMatch(generated, /^# syntax=|apt-get update|truststore\.pki\.rds\.amazonaws\.com/m);
  assert.doesNotMatch(generated, /^\+/m);
  const runtime = 'FROM gcr.io/distroless/';
  assert.equal(generated.slice(generated.indexOf(runtime)), original.toString().slice(original.toString().indexOf(runtime)));
  assert.throws(() => renderReplayDockerfile(Buffer.concat([original, Buffer.from('\n')])), /DOCKERFILE_DIGEST/);
});

test('replay checks the approved inventory, exact cache content and public CA', async (context) => {
  const { verifyMaterialInventory } = await helper;
  const directory = await fixture(context);
  const tarball = Buffer.from('isolated synthetic npm package');
  const integrity = hash(tarball, 'sha512');
  const cache = `npm-cache/_cacache/content-v2/sha512/${integrity.slice(0, 2)}/${integrity.slice(2, 4)}/${integrity.slice(4)}`;
  const ca = Buffer.from('synthetic CA');
  const contents = [
    ['ca/aws-rds-global-bundle.pem', ca],
    [cache, tarball],
    [`npm-cache/_cacache/index-v5/00/00/${'1'.repeat(60)}`, Buffer.from('synthetic entry')],
  ];
  for (const [name, bytes] of contents) await write(directory, name, bytes);
  const expected = { lock: '2'.repeat(64), ca: hash(ca), packages: 1 };
  const manifest = Buffer.from(JSON.stringify({ schema: 'techlong/t42-replay-materials/v1', role: 'tenant', lockSha256: expected.lock,
    files: contents.map(([path, bytes]) => ({ path, size: bytes.length, sha256: hash(bytes) })) }));
  await write(directory, 't42-replay-materials.json', manifest);
  const approval = hash(manifest);
  const result = await verifyMaterialInventory(directory, approval, expected);
  assert.equal(result.materialsManifestSha256, approval);
  assert.equal(result.npmContentCount, 1);
  await assert.rejects(() => verifyMaterialInventory(directory, '3'.repeat(64), expected), /MANIFEST_DIGEST/);
  await write(directory, cache, Buffer.alloc(tarball.length));
  await assert.rejects(() => verifyMaterialInventory(directory, approval, expected), /FILE_INTEGRITY/);
  await write(directory, cache, tarball);
  await write(directory, 'unexpected-file', 'extra');
  await assert.rejects(() => verifyMaterialInventory(directory, approval, expected), /MATERIAL_SET/);
});

test('replay checks Buildx and the pinned amd64 BuildKit config before use', async (context) => {
  const { verifyToolInputs } = await helper;
  const directory = await fixture(context);
  const buildx = Buffer.from('synthetic executable bytes');
  const config = Buffer.from(JSON.stringify({ os: 'linux', architecture: 'amd64', rootfs: { type: 'layers', diff_ids: ['sha256:' + '8'.repeat(64)] } }));
  const manifest = Buffer.from(JSON.stringify({ schemaVersion: 2, config: { size: config.length, digest: `sha256:${hash(config)}` }, layers: [{}] }));
  await write(directory, 'buildx', buildx);
  await write(directory, 'buildkit-manifest.json', manifest);
  await write(directory, 'buildkit-config.json', config);
  const expected = { buildx: hash(buildx), buildkit: hash(manifest), buildkitConfig: hash(config) };
  assert.equal((await verifyToolInputs(directory, expected)).buildkitConfigDigest, `sha256:${hash(config)}`);
  await assert.rejects(() => verifyToolInputs(directory, { ...expected, buildx: '0'.repeat(64) }), /BUILDX_DIGEST/);
  await assert.rejects(() => verifyToolInputs(directory, { ...expected, buildkit: '0'.repeat(64) }), /BUILDKIT_DIGEST/);
  await assert.rejects(() => verifyToolInputs(directory, { ...expected, buildkitConfig: '0'.repeat(64) }), /BUILDKIT_CONFIG/);
});

test('materials-only dispatch excludes the build and uses the same verified loader before preflight', async () => {
  const body = await readFile('.github/workflows/backend-image-candidate.yml', 'utf8');
  const [candidate, materials] = body.split('  replay_materials:\n');
  assert.match(candidate, /image:\n    if: github\.event_name != 'workflow_dispatch' \|\| !inputs\.replay_materials_only/);
  assert.match(materials, /if: github\.event_name == 'workflow_dispatch' && inputs\.replay_materials_only && !inputs\.oci_evidence/);
  assert.match(materials, /permissions:\n      contents: read/);
  assert.match(materials, /\[\[ "\$T42_OCI_EVIDENCE" == false \]\]/);
  assert.doesNotMatch(materials, /docker |id-token:|aws /);
  assert.deepEqual(Array.from(materials.matchAll(/path: .*?t42-tenant-replay-materials\/(\S+)/g), match => match[1]), ['materials-preflight.json']);
  assert.match(materials, /replay\.materialsManifestSha256, loaded\.materialsSha256/);
  assert.match(materials, /replayInputsSha256: createHash\('sha256'\)\.update\(replayRaw\)/);
  assert.match(materials, /sourceArchiveSha256/);
  assert.match(materials, /GITHUB_REPOSITORY_ID" == 1064124445/);
  const loader = 'node scripts/ci/t42-replay-carrier.mjs tenant scripts/ci/t42-replay-carrier.json';
  for (const step of [candidate.split('id: oci_export')[1], materials]) {
    const archive = step.indexOf('archive --format=tar');
    const load = step.indexOf(loader);
    const preflight = step.indexOf('prepare-t42-tenant-replay.mjs');
    assert.ok(archive > 0 && archive < load && load < preflight);
  }
});

test('materials receipt binds the approved bytes and projects out carrier details', async (context) => {
  const workflow = await readFile('.github/workflows/backend-image-candidate.yml', 'utf8');
  const materials = workflow.split('  replay_materials:\n')[1];
  const receiptProgram = materials.match(/<<'NODE'\n([\s\S]+?)\n {10}NODE\n/)[1];
  const directory = await fixture(context);
  const carrierConfigSha256 = '2'.repeat(64);
  const materialsManifestSha256 = '3'.repeat(64);
  const sourceCommit = '4'.repeat(40);
  const sourceDateEpoch = '1795883797';
  const sourceArchiveSha256 = '5'.repeat(64);
  const loaded = {role: 'tenant', carrierConfigSha256, materialsSha256: materialsManifestSha256,
    archiveSha256: '6'.repeat(64), archiveBytes: 100, materialFiles: 1, url: 'https://example.invalid/private-marker'};
  const replay = {role: 'tenant', sourceCommit, sourceDateEpoch, materialsManifestSha256,
    buildxSha256: '7'.repeat(64), buildkitManifestDigest: 'sha256:' + '8'.repeat(64),
    buildkitConfigDigest: 'sha256:' + '9'.repeat(64), privateLocator: 'private-marker'};
  const replayBytes = Buffer.from(JSON.stringify(replay));
  await write(directory, 'carrier-verification.json', JSON.stringify(loaded));
  await write(directory, 'prepared/replay-inputs.json', replayBytes);
  const env = {...process.env, T42_REPLAY_CARRIER_SHA256: carrierConfigSha256, T42_REPLAY_INPUTS_SHA256: materialsManifestSha256,
    GITHUB_SHA: sourceCommit, GITHUB_RUN_ATTEMPT: '1', GITHUB_RUN_ID: '123', GITHUB_REPOSITORY_ID: '1064124445',
    GITHUB_REPOSITORY: 'veinyyxy/SpeedFeast_Backend_main', RUNNER_ARCH: 'X64', RUNNER_ENVIRONMENT: 'github-hosted'};
  const args = ['--input-type=module', '-', directory, sourceDateEpoch, sourceArchiveSha256];
  const wrong = spawnSync(process.execPath, args, {input: receiptProgram, env: {...env, T42_REPLAY_INPUTS_SHA256: '0'.repeat(64)}});
  assert.equal(wrong.status, 1);
  const output = join(directory, 'materials-preflight.json');
  await assert.rejects(() => readFile(output), {code: 'ENOENT'});
  const correct = spawnSync(process.execPath, args, {input: receiptProgram, env});
  assert.equal(correct.status, 0, correct.stderr?.toString());
  const receipt = await readFile(output, 'utf8');
  const data = JSON.parse(receipt);
  assert.equal(data.replayInputsSha256, hash(replayBytes));
  assert.equal(data.sourceArchiveSha256, sourceArchiveSha256);
  assert.equal(data.archiveSha256, loaded.archiveSha256);
  assert.equal(data.carrierConfigSha256, carrierConfigSha256);
  assert.equal(data.imageBuilds, 0);
  assert.equal(data.osScans, 0);
  assert.doesNotMatch(receipt, /private-marker|https:\/\//);
});
