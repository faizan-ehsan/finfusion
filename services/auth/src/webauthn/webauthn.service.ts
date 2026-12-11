import { Injectable, Inject, BadRequestException, NotFoundException } from '@nestjs/common';
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
  type VerifiedRegistrationResponse,
  type VerifiedAuthenticationResponse,
} from '@simplewebauthn/server';
import type {
  RegistrationResponseJSON,
  AuthenticationResponseJSON,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/server';
import { and, eq } from 'drizzle-orm';
import { DB, type AuthDb } from '../db/db.module.js';
import { webauthnCredentials, users } from '../db/schema.js';
import { ChallengeStore } from './challenge.store.js';
import { loadAuthEnv } from '../config/env.js';
import { AuditService } from '../audit/audit.service.js';

/**
 * Phishing-resistant passkeys (WebAuthn). Registration + authentication
 * ceremonies with per-user credential storage (public key + signature counter).
 */
@Injectable()
export class WebauthnService {
  private readonly env = loadAuthEnv();

  constructor(
    @Inject(DB) private readonly handle: AuthDb,
    private readonly challenges: ChallengeStore,
    private readonly audit: AuditService,
  ) {}

  private get db() {
    return this.handle.db;
  }

  async registrationOptions(
    userId: string,
    accountName: string,
  ): Promise<PublicKeyCredentialCreationOptionsJSON> {
    const existing = await this.db
      .select()
      .from(webauthnCredentials)
      .where(eq(webauthnCredentials.userId, userId));

    // The name a person sees in their device's passkey picker. The controller
    // only has the token's subject, a UUID, which reads as noise there; the
    // account's own email or phone is what they will recognise (Phase 0–7 audit).
    const [owner] = await this.db
      .select({ email: users.email, phone: users.phone })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    const userName = owner?.email ?? owner?.phone ?? accountName;

    const options = await generateRegistrationOptions({
      rpName: this.env.RP_NAME,
      rpID: this.env.RP_ID,
      userName,
      userID: new TextEncoder().encode(userId),
      attestationType: 'none',
      authenticatorSelection: { residentKey: 'preferred', userVerification: 'preferred' },
      excludeCredentials: existing.map((c) => ({ id: c.credentialId })),
    });
    this.challenges.set(`reg:${userId}`, options.challenge);
    return options;
  }

  async verifyRegistration(userId: string, response: RegistrationResponseJSON): Promise<void> {
    const expectedChallenge = this.challenges.take(`reg:${userId}`);
    if (!expectedChallenge) throw new BadRequestException('Registration challenge expired');

    const verification: VerifiedRegistrationResponse = await verifyRegistrationResponse({
      response,
      expectedChallenge,
      expectedOrigin: this.env.RP_ORIGIN,
      expectedRPID: this.env.RP_ID,
    });
    if (!verification.verified || !verification.registrationInfo) {
      throw new BadRequestException('Passkey registration failed');
    }
    const { credential } = verification.registrationInfo;
    await this.db.insert(webauthnCredentials).values({
      userId,
      credentialId: credential.id,
      publicKey: Buffer.from(credential.publicKey).toString('base64'),
      counter: credential.counter,
      transports: credential.transports?.join(',') ?? null,
    });
    await this.audit.record({ userId, action: 'passkey_registered', outcome: 'success' });
  }

  async authenticationOptions(userId: string): Promise<PublicKeyCredentialRequestOptionsJSON> {
    const creds = await this.db
      .select()
      .from(webauthnCredentials)
      .where(eq(webauthnCredentials.userId, userId));

    const options = await generateAuthenticationOptions({
      rpID: this.env.RP_ID,
      userVerification: 'preferred',
      allowCredentials: creds.map((c) => ({ id: c.credentialId })),
    });
    this.challenges.set(`auth:${userId}`, options.challenge);
    return options;
  }

  async verifyAuthentication(
    userId: string,
    response: AuthenticationResponseJSON,
  ): Promise<boolean> {
    const expectedChallenge = this.challenges.take(`auth:${userId}`);
    if (!expectedChallenge) throw new BadRequestException('Authentication challenge expired');

    const [cred] = await this.db
      .select()
      .from(webauthnCredentials)
      .where(
        and(
          eq(webauthnCredentials.userId, userId),
          eq(webauthnCredentials.credentialId, response.id),
        ),
      )
      .limit(1);
    if (!cred) throw new BadRequestException('Unknown passkey');

    const verification: VerifiedAuthenticationResponse = await verifyAuthenticationResponse({
      response,
      expectedChallenge,
      expectedOrigin: this.env.RP_ORIGIN,
      expectedRPID: this.env.RP_ID,
      credential: {
        id: cred.credentialId,
        publicKey: new Uint8Array(Buffer.from(cred.publicKey, 'base64')),
        counter: cred.counter,
      },
    });

    if (verification.verified) {
      await this.db
        .update(webauthnCredentials)
        .set({ counter: verification.authenticationInfo.newCounter })
        .where(eq(webauthnCredentials.id, cred.id));
    }
    return verification.verified;
  }

  // --- Passwordless login (unauthenticated ceremony, keyed by email) -------

  private async userByEmail(email: string) {
    const [user] = await this.db
      .select()
      .from(users)
      .where(eq(users.email, email.trim().toLowerCase()))
      .limit(1);
    return user;
  }

  /** Options for signing in with a passkey (no session yet). */
  async loginOptions(email: string): Promise<PublicKeyCredentialRequestOptionsJSON> {
    const user = await this.userByEmail(email);
    const creds = user
      ? await this.db
          .select()
          .from(webauthnCredentials)
          .where(eq(webauthnCredentials.userId, user.id))
      : [];
    if (!user || creds.length === 0) {
      throw new BadRequestException('No passkey is registered for this account');
    }
    const options = await generateAuthenticationOptions({
      rpID: this.env.RP_ID,
      userVerification: 'preferred',
      allowCredentials: creds.map((c) => ({ id: c.credentialId })),
    });
    this.challenges.set(`login:${user.id}`, options.challenge);
    return options;
  }

  /** Verify a passkey login assertion; returns the userId on success. */
  async verifyLogin(email: string, response: AuthenticationResponseJSON): Promise<string> {
    const user = await this.userByEmail(email);
    if (!user) throw new BadRequestException('Passkey verification failed');

    const expectedChallenge = this.challenges.take(`login:${user.id}`);
    if (!expectedChallenge) throw new BadRequestException('Authentication challenge expired');

    const [cred] = await this.db
      .select()
      .from(webauthnCredentials)
      .where(
        and(
          eq(webauthnCredentials.userId, user.id),
          eq(webauthnCredentials.credentialId, response.id),
        ),
      )
      .limit(1);
    if (!cred) throw new BadRequestException('Unknown passkey');

    const verification: VerifiedAuthenticationResponse = await verifyAuthenticationResponse({
      response,
      expectedChallenge,
      expectedOrigin: this.env.RP_ORIGIN,
      expectedRPID: this.env.RP_ID,
      credential: {
        id: cred.credentialId,
        publicKey: new Uint8Array(Buffer.from(cred.publicKey, 'base64')),
        counter: cred.counter,
      },
    });
    if (!verification.verified) throw new BadRequestException('Passkey verification failed');

    await this.db
      .update(webauthnCredentials)
      .set({ counter: verification.authenticationInfo.newCounter })
      .where(eq(webauthnCredentials.id, cred.id));
    return user.id;
  }

  /**
   * Remove one of the account's own passkeys (web #106 "manage passkeys").
   * Scoped by user, so someone else's id answers "not found" rather than
   * deleting it — and the screen had no way to take a lost device's key off the
   * account until the Phase 0–7 audit.
   */
  async remove(userId: string, id: string): Promise<void> {
    const gone = await this.db
      .delete(webauthnCredentials)
      .where(and(eq(webauthnCredentials.id, id), eq(webauthnCredentials.userId, userId)))
      .returning({ id: webauthnCredentials.id });
    if (gone.length === 0) throw new NotFoundException('Passkey not found');
    await this.audit.record({ userId, action: 'passkey_removed', outcome: 'success' });
  }

  async listForUser(userId: string) {
    void users;
    return this.db
      .select({
        id: webauthnCredentials.id,
        createdAt: webauthnCredentials.createdAt,
        transports: webauthnCredentials.transports,
      })
      .from(webauthnCredentials)
      .where(eq(webauthnCredentials.userId, userId));
  }
}
