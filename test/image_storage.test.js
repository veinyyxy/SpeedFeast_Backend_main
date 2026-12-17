const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createImageStorage,
  detectImageMime,
  resolveImageStorageConfig,
} = require('../services/image_storage');
const { storeMerchantImageAsset } = require('../routes/merchant_assets')._test;

const PNG_HEADER = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

test('image magic bytes identify supported formats and reject fake images', () => {
  assert.equal(detectImageMime(Buffer.from([0xff, 0xd8, 0xff, 0x00])), 'image/jpeg');
  assert.equal(detectImageMime(PNG_HEADER), 'image/png');
  assert.equal(
    detectImageMime(Buffer.from('RIFF0000WEBP', 'ascii')),
    'image/webp'
  );
  assert.equal(detectImageMime(Buffer.from('not an image')), null);
});

test('local storage remains the default for development', () => {
  assert.deepEqual(resolveImageStorageConfig({}), {
    provider: 'local',
    bucket: null,
    region: null,
    publicBaseUrl: '/images',
  });
});

test('production requires an explicit image storage provider', () => {
  assert.throws(
    () => resolveImageStorageConfig({ NODE_ENV: 'production' }),
    /IMAGE_STORAGE_PROVIDER/
  );
});

test('production local storage is fail-closed outside the exact ephemeral canary', () => {
  assert.throws(
    () => resolveImageStorageConfig({
      NODE_ENV: 'production',
      IMAGE_STORAGE_PROVIDER: 'local',
    }),
    /exact sandbox ephemeral canary gates/
  );
  assert.throws(
    () => resolveImageStorageConfig({
      NODE_ENV: 'production',
      IMAGE_STORAGE_PROVIDER: 'local',
      APP_RUNTIME_MODE: 'aws_sandbox_ephemeral_canary',
      ALLOW_EPHEMERAL_IMAGE_STORAGE: 'true ',
    }),
    /exact sandbox ephemeral canary gates/
  );
  assert.deepEqual(resolveImageStorageConfig({
    NODE_ENV: 'production',
    IMAGE_STORAGE_PROVIDER: 'local',
    APP_RUNTIME_MODE: 'aws_sandbox_ephemeral_canary',
    ALLOW_EPHEMERAL_IMAGE_STORAGE: 'true',
  }), {
    provider: 'local',
    bucket: null,
    region: null,
    publicBaseUrl: '/images',
  });
});

test('S3 storage requires bucket, region, and public base URL', () => {
  assert.throws(
    () => resolveImageStorageConfig({ IMAGE_STORAGE_PROVIDER: 's3' }),
    /IMAGE_S3_BUCKET/
  );
  assert.throws(
    () => resolveImageStorageConfig({
      IMAGE_STORAGE_PROVIDER: 's3',
      IMAGE_S3_BUCKET: 'images',
    }),
    /AWS_REGION/
  );
  assert.throws(
    () => resolveImageStorageConfig({
      IMAGE_STORAGE_PROVIDER: 's3',
      IMAGE_S3_BUCKET: 'images',
      AWS_REGION: 'ca-central-1',
    }),
    /IMAGE_PUBLIC_BASE_URL/
  );
});

test('S3 storage builds encoded public URLs and sends SDK commands', async () => {
  const commands = [];
  class PutObjectCommand {
    constructor(input) { this.input = input; }
  }
  class DeleteObjectCommand {
    constructor(input) { this.input = input; }
  }
  const storage = createImageStorage({
    config: {
      provider: 's3',
      bucket: 'speedfeast-images',
      region: 'ca-central-1',
      publicBaseUrl: 'https://images.example.com',
    },
    s3Client: {
      async send(command) { commands.push(command); },
    },
    s3Sdk: { PutObjectCommand, DeleteObjectCommand },
  });

  assert.equal(
    storage.publicUrl('products/2026/07/a file.png'),
    'https://images.example.com/products/2026/07/a%20file.png'
  );
  await storage.upload({
    objectKey: 'products/2026/07/image.png',
    buffer: PNG_HEADER,
    contentType: 'image/png',
  });
  await storage.remove('products/2026/07/image.png');

  assert.equal(commands.length, 2);
  assert.equal(commands[0].input.Bucket, 'speedfeast-images');
  assert.equal(commands[0].input.ContentType, 'image/png');
  assert.equal(commands[1].input.Key, 'products/2026/07/image.png');
});

test('S3 object is deleted when the media_assets insert fails', async () => {
  const uploaded = [];
  const removed = [];
  const storageClient = {
    provider: 's3',
    bucket: 'speedfeast-images',
    keyForUpload: (key) => key,
    publicUrl: (key) => `https://images.example.com/${key}`,
    async upload(value) { uploaded.push(value); },
    async remove(key) { removed.push(key); },
  };
  const dbPool = {
    async query() { throw new Error('database unavailable'); },
  };

  await assert.rejects(
    storeMerchantImageAsset({
      file: {
        buffer: PNG_HEADER,
        size: PNG_HEADER.length,
        originalname: 'menu.png',
        mimetype: 'image/png',
      },
      productImageObjectPrefix: 'products/2026/07',
      merchantAuthPayload: { merchant_user_id: 'merchant-user-1' },
      storageClient,
      dbPool,
    }),
    /database unavailable/
  );

  assert.equal(uploaded.length, 1);
  assert.deepEqual(removed, [uploaded[0].objectKey]);
});

test('S3 media record contains provider, bucket, key, and public URL', async () => {
  let query;
  const storageClient = {
    provider: 's3',
    bucket: 'speedfeast-images',
    keyForUpload: (key) => key,
    publicUrl: (key) => `https://images.example.com/${key}`,
    async upload() {},
    async remove() {},
  };
  const dbPool = {
    async query(text, params) {
      query = { text, params };
      return { rows: [{ asset_id: 'asset-1', public_url: params[4] }] };
    },
  };

  const asset = await storeMerchantImageAsset({
    file: {
      buffer: PNG_HEADER,
      size: PNG_HEADER.length,
      originalname: 'menu.png',
      mimetype: 'image/png',
    },
    productImageObjectPrefix: 'products/2026/07',
    merchantAuthPayload: {
      merchant_user_id: 'merchant-user-1',
      store_id: 'cdd417c5-9351-428a-975b-4df73a99f1ab',
    },
    storageClient,
    dbPool,
  });

  assert.equal(asset.asset_id, 'asset-1');
  assert.match(query.text, /storage_provider/);
  assert.match(query.text, /bucket/);
  assert.equal(query.params[0], 'cdd417c5-9351-428a-975b-4df73a99f1ab');
  assert.equal(query.params[1], 's3');
  assert.equal(query.params[2], 'speedfeast-images');
  assert.match(query.params[3], /^products\/2026\/07\/.+\.png$/);
  assert.equal(query.params[4], `https://images.example.com/${query.params[3]}`);
});

const SHARED_BUCKET = 'techlong-sandbox-tenant-files-402010193138-ca-central-1';
const APP_A = 'app_' + 'a'.repeat(32);
const APP_B = 'app_' + 'b'.repeat(32);
const MEDIA_ORIGIN = 'https://images.example.com';

function sharedImageStorageEnv(instanceId) {
  return {
    NODE_ENV: 'production',
    IMAGE_STORAGE_PROVIDER: 's3',
    IMAGE_S3_BUCKET: SHARED_BUCKET,
    IMAGE_STORAGE_MODE: 'shared-tenant-prefix-v1',
    AWS_REGION: 'ca-central-1',
    IMAGE_PUBLIC_BASE_URL: MEDIA_ORIGIN,
    SAAS_INSTANCE_ID: instanceId,
    IMAGE_S3_KEY_PREFIX: 'tenants/' + instanceId + '/',
  };
}

function inMemoryS3(env, commands) {
  class PutObjectCommand { constructor(input) { this.input = input; } }
  class DeleteObjectCommand { constructor(input) { this.input = input; } }
  return createImageStorage({
    env,
    s3Client: { async send(command) { commands.push(command.input); } },
    s3Sdk: { PutObjectCommand, DeleteObjectCommand },
  });
}

test('shared image storage requires the exact server-side tenant prefix and HTTPS origin', () => {
  const env = sharedImageStorageEnv(APP_A);
  assert.equal(resolveImageStorageConfig(env).keyPrefix, env.IMAGE_S3_KEY_PREFIX);
  assert.throws(() => resolveImageStorageConfig({ ...env, IMAGE_S3_KEY_PREFIX: '' }), /IMAGE_S3_KEY_PREFIX/);
  assert.throws(() => resolveImageStorageConfig({ ...env, SAAS_INSTANCE_ID: APP_B }), /IMAGE_S3_KEY_PREFIX/);
  assert.throws(() => resolveImageStorageConfig({ ...env, SAAS_INSTANCE_ID: 'app_../other' }), /IMAGE_S3_KEY_PREFIX/);
  const portable = { ...sharedImageStorageEnv('app_' + 'a'.repeat(24)), IMAGE_S3_BUCKET: 'techlong-europe-tenant-images', AWS_REGION: 'eu-west-1' };
  assert.equal(resolveImageStorageConfig(portable).bucket, portable.IMAGE_S3_BUCKET);
  assert.equal(resolveImageStorageConfig(portable).keyPrefix, portable.IMAGE_S3_KEY_PREFIX);
  assert.throws(() => resolveImageStorageConfig({ ...env, IMAGE_STORAGE_MODE: undefined }), /IMAGE_STORAGE_MODE/);
  assert.throws(() => resolveImageStorageConfig({ ...env, IMAGE_STORAGE_MODE: 'unknown' }), /IMAGE_STORAGE_MODE/);
  assert.throws(() => resolveImageStorageConfig({ ...env, TECHLONG_SAAS_CONTROL_TLS_PORT: '9443', IMAGE_STORAGE_MODE: undefined }), /IMAGE_STORAGE_MODE/);
  assert.throws(() => resolveImageStorageConfig({ ...env, IMAGE_PUBLIC_BASE_URL: 'http://images.example.com' }), /HTTPS origin/);
});

test('shared bucket issues tenant-specific product URLs and rejects sibling writes and deletes', async () => {
  const commands = [];
  const a = inMemoryS3(sharedImageStorageEnv(APP_A), commands);
  const b = inMemoryS3(sharedImageStorageEnv(APP_B), commands);
  const relativeKey = 'products/2026/07/image.png';
  const key = a.keyForUpload(relativeKey);
  const sibling = b.keyForUpload(relativeKey);
  assert.equal(key, 'tenants/' + APP_A + '/' + relativeKey);
  assert.notEqual(key, sibling);
  assert.equal(a.publicUrl(key), MEDIA_ORIGIN + '/' + key);
  assert.throws(() => a.keyForUpload('products/2026/07/../../private/file.png'), /relative product image key/);
  for (const invalid of [sibling, relativeKey, 'tenants/' + APP_A + '/private/file.png', key + '/../another.png']) {
    assert.throws(() => a.publicUrl(invalid), /outside the tenant product prefix/);
    await assert.rejects(a.upload({ objectKey: invalid, buffer: PNG_HEADER, contentType: 'image/png' }), /outside the tenant product prefix/);
    await assert.rejects(a.remove(invalid), /outside the tenant product prefix/);
  }
  assert.equal(commands.length, 0);
  await a.upload({ objectKey: key, buffer: PNG_HEADER, contentType: 'image/png' });
  await a.remove(key);
  assert.deepEqual(commands.map(({ Bucket, Key }) => ({ Bucket, Key })), [
    { Bucket: SHARED_BUCKET, Key: key }, { Bucket: SHARED_BUCKET, Key: key },
  ]);
});

test('merchant image persistence and compensation use the exact same tenant-prefixed key', async () => {
  const commands = [];
  const storageClient = inMemoryS3(sharedImageStorageEnv(APP_A), commands);
  let query;
  await assert.rejects(storeMerchantImageAsset({
    file: { buffer: PNG_HEADER, size: PNG_HEADER.length, originalname: 'product.png' },
    productImageObjectPrefix: 'products/2026/07',
    merchantAuthPayload: { merchant_user_id: 'merchant-user-1' },
    storageClient,
    dbPool: { async query(_sql, params) { query = params; throw new Error('database unavailable'); } },
  }), /database unavailable/);
  assert.equal(commands.length, 2);
  assert.equal(query[2], SHARED_BUCKET);
  assert.ok(query[3].startsWith('tenants/' + APP_A + '/products/2026/07/'));
  assert.equal(query[4], MEDIA_ORIGIN + '/' + query[3]);
  assert.deepEqual(commands.map(command => command.Key), [query[3], query[3]]);
});
