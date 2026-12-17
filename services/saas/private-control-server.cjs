const https = require('node:https');
const express = require('express');
const { checkTenantManagementTls } = require('./tenant-management-tls.cjs');

function createPrivateControlServer({ env, readiness, loadRouter }) {
  const port = env.TECHLONG_SAAS_CONTROL_TLS_PORT;
  const hostname = env.TECHLONG_SAAS_CONTROL_TLS_NAME;
  const cert = env.TECHLONG_SAAS_CONTROL_TLS_CERTIFICATE;
  const key = env.TECHLONG_SAAS_CONTROL_TLS_PRIVATE_KEY;
  if ([port, hostname, cert, key].every(value => value === undefined)) return null;
  if (port !== '9443') throw Error('TENANT_MANAGEMENT_TLS_PORT');
  checkTenantManagementTls({ cert, key, hostname });
  const app = express();
  app.disable('x-powered-by');
  app.locals.tenantReadiness = readiness;
  app.use((req, res, next) => {
    const approved = (req.method === 'GET' && req.url === '/api/saas/control') ||
      (req.method === 'POST' && req.url === '/api/saas/provision');
    if (!approved || req.headers.host !== hostname) return res.sendStatus(404);
    res.set('Cache-Control', 'no-store');
    next();
  });
  app.use(express.json({ limit: 262144 }));
  app.use('/api/saas', loadRouter());
  app.use((_err, _req, res, _next) => res.sendStatus(400));
  const server = https.createServer({ cert, key, minVersion: 'TLSv1.3' }, app);
  server.requestTimeout = 8000;
  server.headersTimeout = 8000;
  return server;
}

module.exports = { createPrivateControlServer };
