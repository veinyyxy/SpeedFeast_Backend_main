import { createPublicKey, verify } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const issuer = 'https://token.actions.githubusercontent.com';
const jwksUri = `${issuer}/.well-known/jwks`;
const audience = 'sts.amazonaws.com';
const owner = 'veinyyxy';
const ownerId = '14145707';
const environment = 'techlong-sandbox-ecr-publish';
const ref = 'refs/heads/main';
const targets = {
  platform: {
    repository: 'veinyyxy/TechlongSoftware', id: '1323312747', before: '813bde87fb1c3f9887bd83cce19339d77ed0fb2c',
    file: 'platform-ecr-release.yml', workflow: 'Platform branch release to ECR',
    subject: 'repo:veinyyxy@14145707/TechlongSoftware@1323312747:environment:techlong-sandbox-ecr-publish',
  },
  tenant: {
    repository: 'veinyyxy/SpeedFeast_Backend_main', id: '1064124445', before: 'a062a4d552ea76b8b24b09ab948954f69a4f8ef2',
    file: 'backend-ecr-release.yml', workflow: 'Release tenant image to ECR',
    subject: 'repo:veinyyxy/SpeedFeast_Backend_main:environment:techlong-sandbox-ecr-publish',
  },
};

const requireProof = (ok, code) => { if (!ok) throw Error(`T42_ECR_OIDC_${code}`); };
const revision = /^[a-f0-9]{40}$/;
const runId = /^[1-9][0-9]{0,19}$/;
const utf8 = new TextDecoder('utf-8', { fatal: true });

function selectSource(role, env, event) {
  requireProof(Object.hasOwn(targets, role), 'TARGET');
  const target = targets[role];
  const workflowRef = `${target.repository}/.github/workflows/${target.file}@${ref}`;
  requireProof(env.GITHUB_EVENT_NAME === 'push' && env.GITHUB_REF === ref && env.GITHUB_REF_TYPE === 'branch' &&
    event?.ref === ref && event.before === target.before && event.deleted === false && event.created === false &&
    event.forced === false, 'FIRST_PUSH');
  requireProof(env.GITHUB_REPOSITORY === target.repository && env.GITHUB_REPOSITORY_ID === target.id &&
    env.GITHUB_REPOSITORY_OWNER_ID === ownerId && String(event.repository?.id) === target.id &&
    String(event.repository?.owner?.id) === ownerId && event.repository?.full_name === target.repository, 'REPOSITORY');
  requireProof(env.GITHUB_ACTOR === owner && env.GITHUB_ACTOR_ID === ownerId &&
    event.sender?.login === owner && String(event.sender.id) === ownerId, 'ACTOR');
  requireProof(revision.test(env.GITHUB_SHA) && env.GITHUB_SHA !== target.before && event.after === env.GITHUB_SHA &&
    runId.test(env.GITHUB_RUN_ID) && env.GITHUB_RUN_ATTEMPT === '1', 'RUN');
  requireProof(env.GITHUB_WORKFLOW === target.workflow && env.GITHUB_WORKFLOW_REF === workflowRef &&
    env.GITHUB_WORKFLOW_SHA === env.GITHUB_SHA, 'WORKFLOW');
  return { target, sha: env.GITHUB_SHA, run: env.GITHUB_RUN_ID, workflowRef };
}

function selectTokenEndpoint(env) {
  const raw = env.ACTIONS_ID_TOKEN_REQUEST_URL;
  requireProof(typeof raw === 'string' && raw.length > 0, 'TOKEN_ENDPOINT_MISSING');
  requireProof(/^[!-~]+$/.test(raw), 'TOKEN_ENDPOINT_FORMAT');
  let url;
  try { url = new URL(raw); } catch { requireProof(false, 'TOKEN_ENDPOINT_FORMAT'); }
  requireProof(url.protocol === 'https:' && url.hostname.endsWith('.actions.githubusercontent.com') &&
    !url.username && !url.password && !url.port && !raw.includes('#'), 'TOKEN_ENDPOINT_ORIGIN');
  const audiences = url.searchParams.getAll('audience');
  requireProof(audiences.length === 0 || (audiences.length === 1 && audiences[0] === audience), 'TOKEN_AUDIENCE');
  const credential = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  requireProof(typeof credential === 'string' && /^[\x21-\x7e]{1,20000}$/.test(credential), 'TOKEN_AUTH');

  // GitHub supplies the request path and query. Keep its existing encoding when adding the audience.
  const request = url.href;
  const separator = request.endsWith('?') ? '' : request.includes('?') ? '&' : '?';
  const target = audiences.length ? url : new URL(request + separator + 'audience=' + encodeURIComponent(audience));
  return { url: target, credential };
}

async function fetchJson(fetchImpl, url, headers, maxBytes, stage) {
  let response;
  try {
    response = await fetchImpl(String(url), {
      method: 'GET', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(15_000),
      headers: { accept: 'application/json', ...headers },
    });
  } catch {
    requireProof(false, `${stage}_TRANSPORT`);
  }
  if (response.status !== 200 || response.redirected === true || (response.url && response.url !== String(url))) {
    await response.body?.cancel().catch(() => {});
    requireProof(false, `${stage}_RESPONSE`);
  }
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of response.body ?? []) {
      size += chunk.byteLength;
      requireProof(size <= maxBytes, `${stage}_BODY_LIMIT`);
      chunks.push(Buffer.from(chunk));
    }
    return JSON.parse(utf8.decode(Buffer.concat(chunks, size)));
  } catch (error) {
    if (error?.message === `T42_ECR_OIDC_${stage}_BODY_LIMIT`) throw error;
    requireProof(false, `${stage}_BODY`);
  }
}

function decodePart(part) {
  const bytes = Buffer.from(part, 'base64url');
  requireProof(bytes.length > 0 && bytes.toString('base64url') === part, 'JWT_ENCODING');
  return bytes;
}

function parseJwt(value) {
  requireProof(typeof value === 'string' && value.length <= 24_000 && /^[\w-]+\.[\w-]+\.[\w-]+$/.test(value), 'JWT_SHAPE');
  const [encodedHeader, encodedClaims, encodedSignature] = value.split('.');
  let header, claims;
  try {
    header = JSON.parse(utf8.decode(decodePart(encodedHeader)));
    claims = JSON.parse(utf8.decode(decodePart(encodedClaims)));
  } catch {
    requireProof(false, 'JWT_JSON');
  }
  requireProof(header?.alg === 'RS256' && typeof header.kid === 'string' && /^[A-Za-z0-9._-]{1,160}$/.test(header.kid) &&
    !['jku', 'jwk', 'x5u', 'crit', 'b64'].some(field => Object.hasOwn(header, field)), 'JWT_HEADER');
  return { header, claims, signature: decodePart(encodedSignature), signingInput: Buffer.from(`${encodedHeader}.${encodedClaims}`, 'ascii') };
}

function verifyClaims(claims, { target, sha, run, workflowRef }, currentTime) {
  const expected = {
    iss: issuer, aud: audience, sub: target.subject, repository: target.repository, repository_id: target.id,
    repository_owner: owner, repository_owner_id: ownerId, ref, ref_type: 'branch', environment,
    workflow: target.workflow, workflow_ref: workflowRef, workflow_sha: sha, sha,
    run_id: run, run_attempt: '1', event_name: 'push', actor: owner, actor_id: ownerId,
  };
  for (const [key, value] of Object.entries(expected)) requireProof(claims?.[key] === value, `CLAIM_${key.toUpperCase()}`);
  const now = Math.floor(currentTime / 1000);
  requireProof(Number.isSafeInteger(now) && [claims.iat, claims.nbf, claims.exp].every(value => Number.isSafeInteger(value) && value > 0) &&
    claims.iat <= now && claims.nbf <= now && claims.exp > now && claims.iat < claims.exp && claims.nbf < claims.exp &&
    claims.exp < 253402300800, 'CLAIM_TIME');
}

function verifySignature(jwt, jwks) {
  requireProof(Array.isArray(jwks?.keys), 'JWKS_KEYS');
  const candidates = jwks.keys.filter(key => key?.kid === jwt.header.kid);
  requireProof(candidates.length === 1, 'JWKS_KID');
  const [jwk] = candidates;
  requireProof(jwk.kty === 'RSA' && (jwk.alg === undefined || jwk.alg === 'RS256') &&
    (jwk.use === undefined || jwk.use === 'sig') && !Object.hasOwn(jwk, 'd'), 'JWKS_KEY');
  let verified = false;
  try {
    const key = createPublicKey({ key: jwk, format: 'jwk' });
    verified = key.asymmetricKeyType === 'rsa' && key.asymmetricKeyDetails?.modulusLength >= 2048 &&
      verify('RSA-SHA256', jwt.signingInput, key, jwt.signature);
  } catch { /* Malformed keys are refused without exposing the response. */ }
  requireProof(verified, 'JWT_SIGNATURE');
}

/** Uses one GitHub runner token request and one issuer JWKS request, with no STS exchange. */
export async function collectEcrOidcProof(role, env, event, { fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  const source = selectSource(role, env, event);
  requireProof(env.NODE_TLS_REJECT_UNAUTHORIZED !== '0' && env.NODE_USE_ENV_PROXY !== '1' && !env.NODE_EXTRA_CA_CERTS, 'TLS_OVERRIDE');
  const { url, credential } = selectTokenEndpoint(env);
  const response = await fetchJson(fetchImpl, url, { authorization: `Bearer ${credential}` }, 32 * 1024, 'TOKEN');
  const jwt = parseJwt(response?.value);
  verifyClaims(jwt.claims, source, now());
  const jwks = await fetchJson(fetchImpl, jwksUri, {}, 256 * 1024, 'JWKS');
  verifySignature(jwt, jwks);
  verifyClaims(jwt.claims, source, now());
  const { target, sha, run, workflowRef } = source;
  return {
    schema: 'techlong/t42-branch-ecr-oidc-proof/v1', role, signatureVerified: true, issuer, audience,
    subject: target.subject, repository: target.repository, repositoryId: target.id, repositoryOwnerId: ownerId,
    ref, environment, workflow: target.workflow, workflowRef, workflowSha: sha, sha, before: target.before,
    runId: run, runAttempt: 1, eventName: 'push', actor: owner, actorId: ownerId,
    issuedAtUtc: new Date(jwt.claims.iat * 1000).toISOString(), expiresAtUtc: new Date(jwt.claims.exp * 1000).toISOString(),
  };
}

async function main(args, env) {
  requireProof(args.length === 1 && Object.hasOwn(targets, args[0]), 'ARGUMENTS');
  const path = env.GITHUB_EVENT_PATH;
  requireProof(typeof path === 'string' && isAbsolute(path), 'EVENT_PATH');
  const eventFile = await stat(path);
  requireProof(eventFile.isFile() && eventFile.size > 0 && eventFile.size <= 2 * 1024 * 1024, 'EVENT_FILE');
  const event = JSON.parse(await readFile(path, 'utf8'));
  const proof = await collectEcrOidcProof(args[0], env, event);
  process.stdout.write(JSON.stringify(proof) + '\n');
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2), process.env).catch(error => {
    const code = /^T42_ECR_OIDC_[A-Z0-9_]+$/.test(error?.message ?? '') ? error.message : 'T42_ECR_OIDC_REFUSED';
    process.stderr.write(code + '\n');
    process.exitCode = 1;
  });
}
