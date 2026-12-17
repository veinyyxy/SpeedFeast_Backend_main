const assert = require('node:assert/strict');
const { once } = require('node:events');
const { request } = require('node:https');
const { test } = require('node:test');
const express = require('express');
const { createPrivateControlServer } = require('../services/saas/private-control-server.cjs');
const { execFileSync } = require('node:child_process');

function issue(hostname) {
  const output = execFileSync(process.env.TEST_OPENSSL_EXECUTABLE || 'openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt',
    'ec_paramgen_curve:P-256', '-nodes', '-keyout', '-', '-days', '1', '-subj', '/CN=' + hostname,
    '-addext', 'subjectAltName=DNS:' + hostname, '-addext', 'basicConstraints=critical,CA:FALSE',
    '-addext', 'keyUsage=critical,digitalSignature', '-addext', 'extendedKeyUsage=serverAuth'],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const field = tag => output.match(new RegExp('-----BEGIN ' + tag + '-----[\\s\\S]+?-----END ' + tag + '-----'))[0];
  return { cert: field('CERTIFICATE'), key: field('PRIVATE KEY') };
}

test('direct listener serves only reviewed management paths under its tenant TLS identity', async t => {
  const hostname = 'tenant.example.net';
  const secret = Buffer.alloc(32, 1).toString('base64url');
  const { cert, key } = issue(hostname);
  const neighbor = issue(hostname);
  const tlsEnv = { TECHLONG_SAAS_CONTROL_TLS_PORT: '9443', TECHLONG_SAAS_CONTROL_TLS_NAME: hostname,
    TECHLONG_SAAS_CONTROL_TLS_CERTIFICATE: cert, TECHLONG_SAAS_CONTROL_TLS_PRIVATE_KEY: key };
  assert.throws(() => createPrivateControlServer({ env: { ...tlsEnv, TECHLONG_SAAS_CONTROL_TLS_PRIVATE_KEY: neighbor.key } }), /TLS_MATERIAL/);
  assert.throws(() => createPrivateControlServer({ env: { ...tlsEnv, TECHLONG_SAAS_CONTROL_TLS_CERTIFICATE: undefined } }), /TLS_MATERIAL/);
  assert.equal(createPrivateControlServer({env: {}, loadRouter: () => assert.fail()}), null);
  assert.throws(() => createPrivateControlServer({env: {TECHLONG_SAAS_CONTROL_TLS_PORT: '8443'}}), /TLS_PORT/);
  const router = express.Router();
  router.get('/control', (_req, res) => res.sendStatus(200));
  router.post('/provision', (_req, res) => res.sendStatus(201));
  const server = createPrivateControlServer({ env: { ...tlsEnv, HMAC_SECRET_KEY: secret }, loadRouter: () => router });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const send = (path, method, ca, servername = hostname) => new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port: server.address().port, method, path, ca, servername,
      rejectUnauthorized: true, headers: { host: hostname }, agent: false }, res => {
      res.resume(); res.once('end', () => resolve(res.statusCode));
    });
    req.once('error', reject); req.end();
  });
  const expected = cert;
  assert.equal(await send('/api/saas/control', 'GET', expected), 200);
  assert.equal(await send('/api/saas/provision', 'POST', expected), 201);
  for (const path of ['/api/saas/readiness', '/api/saas/control?other=1', '/health']) assert.equal(await send(path, 'GET', expected), 404);
  await assert.rejects(send('/api/saas/control', 'GET', expected, 'other.example.net'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
  await assert.rejects(send('/api/saas/control', 'GET', neighbor.cert),
    { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
});
