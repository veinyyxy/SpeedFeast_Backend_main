const { createPrivateKey, X509Certificate } = require('node:crypto');

const hostnamePattern = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const certificatePattern = /^-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+\r?\n-----END CERTIFICATE-----\s*$/;
const privateKeyPattern = /^-----BEGIN PRIVATE KEY-----\r?\n[A-Za-z0-9+/=\r\n]+\r?\n-----END PRIVATE KEY-----\s*$/;
const serverAuth = '1.3.6.1.5.5.7.3.1';

/** Validate fixed ECS Secret material before binding the management listener. */
function checkTenantManagementTls({ cert, key, hostname, now = Date.now() }) {
  try {
    if (!hostnamePattern.test(hostname) || typeof cert !== 'string' || typeof key !== 'string' ||
        cert.length > 16384 || key.length > 16384 || !certificatePattern.test(cert) || !privateKeyPattern.test(key)) throw Error();
    const certificate = new X509Certificate(cert);
    if (certificate.ca || certificate.subjectAltName !== 'DNS:' + hostname ||
        !certificate.checkHost(hostname, { subject: 'never', wildcards: false }) ||
        certificate.subject !== certificate.issuer || !certificate.verify(certificate.publicKey) ||
        !certificate.checkPrivateKey(createPrivateKey(key)) ||
        certificate.keyUsage?.length !== 1 || certificate.keyUsage[0] !== serverAuth ||
        !Number.isFinite(now) || Date.parse(certificate.validFrom) > now || Date.parse(certificate.validTo) <= now) throw Error();
  } catch {
    throw Error('TENANT_MANAGEMENT_TLS_MATERIAL');
  }
}

module.exports = { checkTenantManagementTls };
