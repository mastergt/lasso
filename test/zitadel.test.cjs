// node -r ts-node/register/transpile-only --test test/zitadel.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const { generateKeyPairSync, createHash } = require('node:crypto');
const { JwtService } = require('@nestjs/jwt');
const { ZitadelService } = require('../src/auth/zitadel.service');

test('OIDC discovery, PKCE, signed ID token and single-use browser binding', async (t) => {
  const issuer = 'https://issuer.invalid';
  const redirect = 'https://lasso.invalid/auth/zitadel/callback';
  const config = {
    ZITADEL_ISSUER: issuer,
    ZITADEL_REDIRECT_URI: redirect,
    ZITADEL_CLIENT_ID: 'lasso-test',
    ZITADEL_PROJECT_ID: '100',
    ZITADEL_ORG_ID: '200',
  };
  const project = 'urn:zitadel:iam:org:project:100:roles';
  const grant = { 200: 'example.invalid' };
  const exp = Math.floor(Date.now() / 1000) + 600;
  const service = new ZitadelService({ get: (name) => config[name] });
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwt = new JwtService({ privateKey: keys.privateKey });
  let params;
  let overrides = {};
  let badSignature = false;
  t.mock.method(global, 'fetch', async (url, options) => {
    switch (String(url)) {
      case `${issuer}/.well-known/openid-configuration`:
        return Response.json({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/keys`,
        });
      case `${issuer}/keys`:
        return Response.json({
          keys: [{ ...keys.publicKey.export({ format: 'jwk' }), kid: 'test' }],
        });
      case `${issuer}/token`: {
        const body = new URLSearchParams(options.body);
        assert.equal(body.get('redirect_uri'), redirect);
        assert.equal(
          createHash('sha256')
            .update(body.get('code_verifier'))
            .digest('base64url'),
          params.get('code_challenge'),
        );
        const id = jwt.sign(
          {
            sub: '123456789012345678',
            preferred_username: 'shift-1',
            nonce: params.get('nonce'),
            iss: issuer,
            aud: config.ZITADEL_CLIENT_ID,
            exp,
            [project]: {
              operator: grant,
              monitor: grant,
              admin: { 201: 'other.invalid' },
            },
            ...overrides,
          },
          { algorithm: 'RS256', keyid: 'test' },
        );
        return Response.json({
          token_type: 'Bearer',
          access_token: 'test-only',
          id_token: badSignature ? id.slice(0, -8) + 'AAAAAAAA' : id,
        });
      }
      default:
        throw new Error('Unexpected request');
    }
  });
  async function begin() {
    const { handle, url } = await service.begin();
    params = new URL(url).searchParams;
    assert.equal(params.get('code_challenge_method'), 'S256');
    assert.equal(params.get('prompt'), 'select_account');
    assert.equal(
      params.get('scope'),
      'openid profile urn:zitadel:iam:org:project:id:100:aud urn:zitadel:iam:org:projects:roles',
    );
    const path = `/auth/zitadel/callback?code=test&state=${params.get('state')}`;
    return () => service.finish(handle, path);
  }
  const finish = await begin();
  assert.deepEqual(await finish(), {
    subject: '123456789012345678',
    login: 'shift-1',
    role: 'operator',
    expires: exp,
  });
  await assert.rejects(finish(), /Expired login/);
  overrides = { [project]: [{ monitor: grant }, { admin: grant }] };
  assert.equal((await (await begin())()).role, 'admin');
  overrides = { [project]: { monitor: grant } };
  assert.equal((await (await begin())()).role, 'monitor');
  for (const claim of [
    undefined,
    { admin: { 201: 'other.invalid' } },
    { admin: true },
    { owner: grant },
    { operator: { 200: false } },
  ]) {
    overrides = {
      [project]: claim,
      'urn:zitadel:iam:org:project:101:roles': { admin: grant },
      'urn:zitadel:iam:org:project:roles': { admin: grant },
    };
    assert.equal(await (await begin())(), null);
  }
  const { handle } = await service.begin();
  await assert.rejects(
    service.finish(handle, '/?state=other'),
    /Invalid state/,
  );
  for (overrides of [
    { nonce: 'wrong' },
    { aud: 'other' },
    { iss: 'other' },
    { exp: 1 },
  ]) {
    await assert.rejects((await begin())());
  }
  overrides = {};
  badSignature = true;
  await assert.rejects((await begin())());
});
