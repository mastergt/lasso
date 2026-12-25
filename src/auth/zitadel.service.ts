import { Injectable } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { ConfigService } from '../config/config.service';
import type { Configuration } from 'openid-client';
import { Role, ZitadelIdentity } from './auth.interface';

function projectRole(claim: unknown, organization: string): Role | undefined {
  const grants = Array.isArray(claim) ? claim : [claim];
  for (const role of ['admin', 'operator', 'monitor'] as const) {
    for (const grant of grants) {
      if (!grant || typeof grant !== 'object' || Array.isArray(grant)) continue;
      const orgs = grant[role];
      if (
        orgs &&
        typeof orgs === 'object' &&
        !Array.isArray(orgs) &&
        Object.prototype.hasOwnProperty.call(orgs, organization) &&
        typeof orgs[organization] === 'string' &&
        orgs[organization].trim()
      )
        return role;
    }
  }
}

export const FLOW_MS = 5 * 60 * 1000;
const random = () => randomBytes(32).toString('base64url');

@Injectable()
export class ZitadelService {
  private readonly pending = new Map<
    string,
    {
      expires: number;
      state: string;
      nonce: string;
      verifier: string;
    }
  >();
  private client?: Promise<Configuration>;
  private readonly issuer = this.config.get('ZITADEL_ISSUER');
  private readonly clientId = this.config.get('ZITADEL_CLIENT_ID');
  private readonly redirect = this.config.get('ZITADEL_REDIRECT_URI');
  private readonly project = this.config.get('ZITADEL_PROJECT_ID');
  private readonly organization = this.config.get('ZITADEL_ORG_ID');
  readonly enabled = !!(
    this.issuer &&
    this.clientId &&
    this.redirect &&
    /^\d+$/.test(this.project) &&
    /^\d+$/.test(this.organization)
  );

  constructor(private readonly config: ConfigService) {
    if (!this.enabled) return;
    const issuer = new URL(this.issuer);
    const callback = new URL(this.redirect);
    if (
      issuer.protocol !== 'https:' ||
      issuer.origin !== this.issuer ||
      this.redirect !== callback.origin + '/auth/zitadel/callback' ||
      !(
        callback.protocol === 'https:' ||
        (callback.protocol === 'http:' &&
          ['localhost', '127.0.0.1'].includes(callback.hostname))
      )
    ) {
      throw new Error('Проверьте ZITADEL_ISSUER и ZITADEL_REDIRECT_URI');
    }
  }

  private async discover() {
    const oidc = await import('openid-client');
    const client = await oidc.discovery(
      new URL(this.issuer),
      this.clientId,
      { id_token_signed_response_alg: 'RS256' },
      oidc.None(),
      { timeout: 8 },
    );
    if (client.serverMetadata().issuer !== this.issuer)
      throw new Error('Issuer mismatch');
    oidc.enableNonRepudiationChecks(client);
    return client;
  }

  private configuration() {
    return (this.client ??= this.discover().catch((error) => {
      this.client = undefined;
      throw error;
    }));
  }

  async begin() {
    if (!this.enabled) throw new Error('OIDC disabled');
    const oidc = await import('openid-client');
    const client = await this.configuration();
    const verifier = oidc.randomPKCECodeVerifier();
    const state = random(),
      nonce = random(),
      handle = random();
    const url = oidc.buildAuthorizationUrl(client, {
      scope: `openid profile urn:zitadel:iam:org:project:id:${this.project}:aud urn:zitadel:iam:org:projects:roles`,
      response_type: 'code',
      redirect_uri: this.redirect,
      prompt: 'select_account',
      state,
      nonce,
      code_challenge_method: 'S256',
      code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
    });
    for (const [key, flow] of this.pending)
      if (flow.expires <= Date.now()) this.pending.delete(key);
    if (this.pending.size >= 1000) throw new Error('Too many pending logins');
    this.pending.set(handle, {
      state,
      nonce,
      verifier,
      expires: Date.now() + FLOW_MS,
    });
    return { handle, url: url.href };
  }

  async finish(
    handle: string,
    originalUrl: string,
  ): Promise<ZitadelIdentity | null> {
    const flow = this.pending.get(handle);
    this.pending.delete(handle);
    if (!flow || flow.expires <= Date.now()) throw new Error('Expired login');
    const callback = new URL(this.redirect);
    callback.search = new URL(originalUrl, callback.origin).search;
    if (callback.searchParams.get('state') !== flow.state)
      throw new Error('Invalid state');
    const oidc = await import('openid-client');
    const tokens = await oidc.authorizationCodeGrant(
      await this.configuration(),
      callback,
      {
        expectedState: flow.state,
        expectedNonce: flow.nonce,
        pkceCodeVerifier: flow.verifier,
        idTokenExpected: true,
      },
    );
    const claims = tokens.claims();
    if (
      typeof claims?.sub !== 'string' ||
      !claims.sub.trim() ||
      claims.sub.length > 255 ||
      !Number.isSafeInteger(claims.exp)
    )
      throw new Error('Invalid identity');
    const role = projectRole(
      claims[`urn:zitadel:iam:org:project:${this.project}:roles`],
      this.organization,
    );
    const login =
      typeof claims.preferred_username === 'string'
        ? claims.preferred_username.trim().slice(0, 128)
        : undefined;
    return role
      ? { subject: claims.sub, login, role, expires: claims.exp }
      : null;
  }
}
