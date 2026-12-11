'use client';

/**
 * Minimal WebAuthn browser helpers (no external dependency): base64url <-> buffer
 * plus the passkey sign-in ceremony against our /passkeys/login endpoints.
 */
import { api } from './api';

function b64uToBuf(b64u: string): ArrayBuffer {
  const pad = '='.repeat((4 - (b64u.length % 4)) % 4);
  const b64 = (b64u + pad).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(b64);
  const buf = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) buf[i] = raw.charCodeAt(i);
  return buf.buffer;
}

function bufToB64u(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let str = '';
  for (const b of bytes) str += String.fromCharCode(b);
  return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

interface RequestOptionsJSON {
  challenge: string;
  timeout?: number;
  rpId?: string;
  userVerification?: UserVerificationRequirement;
  allowCredentials?: Array<{ id: string; type?: string; transports?: string[] }>;
}

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
}

export function passkeysSupported(): boolean {
  return typeof window !== 'undefined' && !!window.PublicKeyCredential;
}

interface CreationOptionsJSON {
  challenge: string;
  rp: { id?: string; name: string };
  user: { id: string; name: string; displayName: string };
  pubKeyCredParams: Array<{ type: 'public-key'; alg: number }>;
  timeout?: number;
  attestation?: AttestationConveyancePreference;
  authenticatorSelection?: AuthenticatorSelectionCriteria;
  excludeCredentials?: Array<{ id: string; type?: string; transports?: string[] }>;
}

/**
 * Register a passkey for the signed-in user (web #5 and #106).
 *
 * The auth service has offered `/passkeys/register/*` since M01; the web had
 * only the sign-in half of the ceremony, so a passkey could be used here but
 * never made here — the security page told people to "register one from your
 * device settings screen", which did not exist. Phase 0–7 audit.
 */
export async function passkeyRegister(): Promise<void> {
  const opts = await api.post<CreationOptionsJSON>('/passkeys/register/options', {});
  const publicKey: PublicKeyCredentialCreationOptions = {
    challenge: b64uToBuf(opts.challenge),
    rp: opts.rp,
    user: { id: b64uToBuf(opts.user.id), name: opts.user.name, displayName: opts.user.displayName },
    pubKeyCredParams: opts.pubKeyCredParams,
    timeout: opts.timeout ?? 60_000,
    attestation: opts.attestation ?? 'none',
    authenticatorSelection: opts.authenticatorSelection,
    excludeCredentials: opts.excludeCredentials?.map((c) => ({
      type: 'public-key' as const,
      id: b64uToBuf(c.id),
      transports: c.transports as AuthenticatorTransport[] | undefined,
    })),
  };
  const cred = (await navigator.credentials.create({ publicKey })) as PublicKeyCredential | null;
  if (!cred) throw new Error('Passkey creation was cancelled.');
  const resp = cred.response as AuthenticatorAttestationResponse;
  await api.post('/passkeys/register/verify', {
    response: {
      id: cred.id,
      rawId: bufToB64u(cred.rawId),
      type: cred.type,
      clientExtensionResults: cred.getClientExtensionResults(),
      response: {
        clientDataJSON: bufToB64u(resp.clientDataJSON),
        attestationObject: bufToB64u(resp.attestationObject),
        transports: typeof resp.getTransports === 'function' ? resp.getTransports() : undefined,
      },
    },
  });
}

/** Full passwordless sign-in ceremony. Throws ApiError/DOMException on failure. */
export async function passkeySignIn(email: string): Promise<TokenPair> {
  const opts = await api.post<RequestOptionsJSON>('/passkeys/login/options', { email }, false);

  const publicKey: PublicKeyCredentialRequestOptions = {
    challenge: b64uToBuf(opts.challenge),
    timeout: opts.timeout ?? 60_000,
    rpId: opts.rpId,
    userVerification: opts.userVerification ?? 'preferred',
    allowCredentials: opts.allowCredentials?.map((c) => ({
      type: 'public-key' as const,
      id: b64uToBuf(c.id),
      transports: c.transports as AuthenticatorTransport[] | undefined,
    })),
  };

  const cred = (await navigator.credentials.get({ publicKey })) as PublicKeyCredential | null;
  if (!cred) throw new Error('Passkey sign-in was cancelled.');
  const resp = cred.response as AuthenticatorAssertionResponse;

  return api.post<TokenPair>(
    '/passkeys/login/verify',
    {
      email,
      response: {
        id: cred.id,
        rawId: bufToB64u(cred.rawId),
        type: cred.type,
        clientExtensionResults: cred.getClientExtensionResults(),
        response: {
          clientDataJSON: bufToB64u(resp.clientDataJSON),
          authenticatorData: bufToB64u(resp.authenticatorData),
          signature: bufToB64u(resp.signature),
          userHandle: resp.userHandle ? bufToB64u(resp.userHandle) : undefined,
        },
      },
    },
    false,
  );
}
