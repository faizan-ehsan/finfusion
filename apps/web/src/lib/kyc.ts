'use client';

import { useCallback, useEffect, useState } from 'react';
import { api } from './api';

/**
 * The KYC wizard's client (web #9–#12).
 *
 * The wizard is four routes — `/kyc`, `/kyc/documents`, `/kyc/selfie`,
 * `/kyc/review` — as the screens doc names them, and the state they share is
 * the case on the server, not a component's memory: each step loads the
 * person's open case, so a refresh, a back button or coming back tomorrow
 * resumes where they were ("Notes: resume in-progress case").
 */
export type KycTier = 'tier0' | 'tier1' | 'tier2' | 'business';
export type KycStatus = 'draft' | 'in_review' | 'approved' | 'rejected' | 'more_info';
export type IdType = 'cnic' | 'passport';

export interface TierInfo {
  tier: KycTier;
  label: string;
  dailyTransferMinor: number;
  monthlyTransferMinor: number;
  maxWalletBalanceMinor: number;
  requiredDocuments: string[];
  requiresLiveness: boolean;
  requiresReview: boolean;
}

export interface KycCaseRow {
  id: string;
  status: KycStatus;
  targetTier: KycTier;
  type: 'personal' | 'business';
  reason: string | null;
  createdAt: string;
}

export interface ExtractedFields {
  fullName?: string;
  documentNumber?: string;
  dateOfBirth?: string;
  expiryDate?: string;
}

export interface KycCaseView {
  id: string;
  status: KycStatus;
  targetTier: KycTier;
  livenessPassed: boolean | null;
  reason: string | null;
  documents: Array<{ docType: string; qualityOk: boolean; uploadedAt: string }>;
  requirements: { documents: string[]; requiresLiveness: boolean } | null;
  extracted?: Array<{ docType: string; fields: ExtractedFields | null }>;
}

/** The case a person is working on: the newest one still open, else the newest. */
export function openCase(rows: KycCaseRow[]): KycCaseRow | null {
  const personal = rows.filter((r) => r.type === 'personal');
  return personal.find((r) => r.status === 'draft' || r.status === 'more_info') ?? personal[0] ?? null;
}

/**
 * A stand-in for the presigned upload (sandbox).
 *
 * The bytes never leave the device: the storage key is the file's SHA-256, so
 * the simulated document reader gives the same answer for the same photo every
 * time — retaking with a different image is what changes the result, which is
 * how a real blur check behaves. Production swaps this for the presigned
 * object-store upload; the case API is unchanged.
 */
export async function fileKey(prefix: string, file: Blob): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${prefix}-${hex.slice(0, 48)}`;
}

const ID_TYPE_KEY = 'ff_kyc_id_type';
export function rememberIdType(t: IdType): void {
  try {
    localStorage.setItem(ID_TYPE_KEY, t);
  } catch {
    /* storage off: CNIC is the default */
  }
}
export function rememberedIdType(): IdType {
  try {
    return localStorage.getItem(ID_TYPE_KEY) === 'passport' ? 'passport' : 'cnic';
  } catch {
    return 'cnic';
  }
}

/** The slots a person fills for a tier and ID type, in the order they are asked for. */
export function documentSlots(tier: KycTier, idType: IdType): Array<{ docType: string; label: 'front' | 'back' | 'photoPage' | 'address'; required: boolean }> {
  const slots: Array<{ docType: string; label: 'front' | 'back' | 'photoPage' | 'address'; required: boolean }> =
    idType === 'passport'
      ? [{ docType: 'cnic_or_passport', label: 'photoPage', required: true }]
      : [
          { docType: 'cnic_or_passport', label: 'front', required: true },
          // The back is asked for because the doc says "front+back"; the
          // tier rule requires only the identity document itself.
          { docType: 'cnic_back', label: 'back', required: false },
        ];
  if (tier === 'tier2') slots.push({ docType: 'proof_of_address', label: 'address', required: true });
  return slots;
}

export function useKyc() {
  const [tiers, setTiers] = useState<TierInfo[] | null>(null);
  const [rows, setRows] = useState<KycCaseRow[] | null>(null);
  const [view, setView] = useState<KycCaseView | null>(null);
  const [error, setError] = useState(false);

  const reload = useCallback(async () => {
    try {
      const [t, c] = await Promise.all([
        api.get<{ data: TierInfo[] }>('/kyc/tiers', false),
        api.get<{ data: KycCaseRow[] }>('/kyc/cases'),
      ]);
      setTiers(t.data);
      setRows(c.data);
      const open = openCase(c.data);
      setView(open ? await api.get<KycCaseView>(`/kyc/cases/${open.id}`) : null);
    } catch {
      setError(true);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  return { tiers, rows, view, error, reload, setView };
}

export const kycApi = {
  start: (targetTier: KycTier) => api.post<KycCaseRow>('/kyc/cases', { targetTier, type: 'personal' }),
  addDocument: (caseId: string, docType: string, storageKey: string) =>
    api.post<{ docType: string; qualityOk: boolean; extracted: ExtractedFields }>(`/kyc/cases/${caseId}/documents`, {
      docType,
      storageKey,
    }),
  liveness: (caseId: string, selfieKey: string) =>
    api.post<{ passed: boolean; score: number }>(`/kyc/cases/${caseId}/liveness`, { selfieKey }),
  submit: (caseId: string) => api.post<{ status: KycStatus }>(`/kyc/cases/${caseId}/submit`, {}),
  view: (caseId: string) => api.get<KycCaseView>(`/kyc/cases/${caseId}`),
};
