import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const account = '402010193138';
const region = 'ca-central-1';
const owner = '14145707';
const environment = 'techlong-sandbox-ecr-publish';
const targets = {
  platform: { repository: 'veinyyxy/TechlongSoftware', id: '1323312747', ecr: 'techlong-sandbox-platform-web' },
  tenant: { repository: 'veinyyxy/SpeedFeast_Backend_main', id: '1064124445', ecr: 'techlong-sandbox-speedfeast' },
};
const digest = /^sha256:[0-9a-f]{64}$/;
const revision = /^[0-9a-f]{40}$/;
const runId = /^[1-9][0-9]{0,19}$/;
const tagPattern = /^sha-[0-9a-f]{40}-[1-9][0-9]{0,19}$/;
const supportedManifests = new Set([
  'application/vnd.docker.distribution.manifest.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
]);

function requireValue(ok, code) {
  if (!ok) throw Error('ECR_RELEASE_' + code);
}

function targetFor(role) {
  requireValue(Object.hasOwn(targets, role), 'TARGET');
  return targets[role];
}

export function selectEcrPush(role, env, event) {
  const target = targetFor(role);
  const branch = env.ECR_RELEASE_BRANCH || 'main';
  requireValue(typeof branch === 'string' && branch.length <= 1024 && !branch.includes('\0'), 'BRANCH');
  const expectedRef = 'refs/heads/' + branch;
  try {
    execFileSync('git', ['check-ref-format', expectedRef], { stdio: 'ignore', windowsHide: true });
  } catch {
    throw Error('ECR_RELEASE_BRANCH');
  }
  requireValue(env.GITHUB_EVENT_NAME === 'push' && env.GITHUB_REF === expectedRef && event?.ref === expectedRef &&
    event.deleted === false, 'PUSH');
  requireValue(env.GITHUB_REPOSITORY === target.repository && env.GITHUB_REPOSITORY_ID === target.id &&
    env.GITHUB_REPOSITORY_OWNER_ID === owner && String(event.repository?.id) === target.id, 'REPOSITORY');
  requireValue(revision.test(env.GITHUB_SHA) && event.after === env.GITHUB_SHA && runId.test(env.GITHUB_RUN_ID) &&
    env.GITHUB_RUN_ATTEMPT === '1', 'RUN');
  requireValue(typeof env.ECR_RELEASE_ROLE_ARN === 'string' &&
    new RegExp('^arn:aws:iam::' + account + ':role/[A-Za-z0-9_+=,.@/-]{1,576}$').test(env.ECR_RELEASE_ROLE_ARN),
  'ROLE_ARN');
  return { repository: target.repository, run: env.GITHUB_RUN_ID };
}

export function requireEcrReview(history) {
  requireValue(Array.isArray(history), 'REVIEW');
  const reviews = history.filter(item =>
    Array.isArray(item?.environments) && item.environments.some(entry => entry?.name === environment));
  requireValue(reviews.length === 1 && reviews[0].state === 'approved' && String(reviews[0].user?.id) === owner,
    'OWNER_APPROVAL');
}

async function readEcrReviews({ repository, run }, token) {
  requireValue(typeof token === 'string' && token.length > 0, 'REVIEW_TOKEN');
  const response = await fetch('https://api.github.com/repos/' + repository + '/actions/runs/' + run + '/approvals', {
    headers: { accept: 'application/vnd.github+json', authorization: 'Bearer ' + token },
    redirect: 'error', signal: AbortSignal.timeout(15_000),
  });
  requireValue(response.ok && response.body, 'REVIEW_HTTP');
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    requireValue(size <= 256 * 1024, 'REVIEW_SIZE');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function verifyEcrUpload(role, imageId, tag, result) {
  const target = targetFor(role);
  requireValue(digest.test(imageId) && tagPattern.test(tag), 'EXPECTED_IMAGE');
  requireValue(Array.isArray(result?.images) && result.images.length === 1 &&
    Array.isArray(result.failures) && result.failures.length === 0, 'ECR_RESPONSE');
  const [image] = result.images;
  requireValue(image?.registryId === account && image.repositoryName === target.ecr &&
    image.imageId?.imageTag === tag && digest.test(image.imageId.imageDigest) &&
    typeof image.imageManifest === 'string' && Buffer.byteLength(image.imageManifest) <= 1024 * 1024,
  'ECR_IDENTITY');
  const wire = image.imageManifest;
  const manifestDigest = 'sha256:' + createHash('sha256').update(wire).digest('hex');
  requireValue(manifestDigest === image.imageId.imageDigest, 'MANIFEST_DIGEST');
  const manifest = JSON.parse(wire);
  requireValue(manifest?.schemaVersion === 2 && supportedManifests.has(manifest.mediaType) &&
    (!image.imageManifestMediaType || image.imageManifestMediaType === manifest.mediaType) &&
    manifest.config?.digest === imageId && Array.isArray(manifest.layers), 'IMAGE_CONFIG');
  return account + '.dkr.ecr.' + region + '.amazonaws.com/' + target.ecr + '@' + manifestDigest;
}

async function main([command, role, image, tag, responsePath, ...extra]) {
  if (command === 'guard' && image === undefined) {
    const event = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, 'utf8'));
    const source = selectEcrPush(role, process.env, event);
    requireEcrReview(await readEcrReviews(source, process.env.GH_TOKEN));
    return;
  }
  if (command === 'confirm' && responsePath && !extra.length) {
    const result = JSON.parse(await readFile(responsePath, 'utf8'));
    console.log(verifyEcrUpload(role, image, tag, result));
    return;
  }
  throw Error('ECR_RELEASE_ARGUMENTS');
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2)).catch(error => {
    const message = error?.message ?? '';
    console.error(/^ECR_RELEASE_[A-Z_]+$/.test(message) ? message : 'ECR_RELEASE_STOP');
    process.exitCode = 1;
  });
}
