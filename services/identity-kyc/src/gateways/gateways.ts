import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';

/**
 * Simulated KYC/compliance providers behind stable interfaces. Deterministic
 * outputs (seeded by input) so tests and demos are reproducible. Production
 * swaps these adapters for 1LINK/NADRA/telco/sanctions-list providers — the
 * interfaces stay identical (production-cutover.md).
 */

function seed(value: string): number {
  const h = createHash('sha256').update(value).digest();
  return h.readUInt32BE(0);
}

export interface OcrResult {
  fullName: string;
  documentNumber: string;
  dateOfBirth: string;
  expiryDate: string;
  qualityOk: boolean;
}

export abstract class OcrGateway {
  abstract extract(docType: string, storageKey: string): Promise<OcrResult>;
}

@Injectable()
export class OcrSimAdapter extends OcrGateway {
  async extract(docType: string, storageKey: string): Promise<OcrResult> {
    const s = seed(`${docType}:${storageKey}`);
    const year = 1970 + (s % 35);
    const num = (s % 9_000_000_000_000) + 1_000_000_000_000;
    return {
      fullName: 'FinFusion Demo User',
      documentNumber: docType === 'passport' ? `P${num.toString().slice(0, 8)}` : num.toString(),
      dateOfBirth: `${year}-0${(s % 9) + 1}-1${s % 9}`,
      expiryDate: `${2030 + (s % 6)}-01-01`,
      // ~1 in 12 sim documents fail a quality check (blur/glare) to exercise retry UI.
      qualityOk: s % 12 !== 0,
    };
  }
}

export abstract class LivenessGateway {
  abstract check(selfieKey: string): Promise<{ passed: boolean; score: number }>;
}

@Injectable()
export class LivenessSimAdapter extends LivenessGateway {
  async check(selfieKey: string): Promise<{ passed: boolean; score: number }> {
    const s = seed(`liveness:${selfieKey}`);
    const score = 60 + (s % 40); // 60..99
    return { passed: score >= 70, score };
  }
}

export interface SanctionsResult {
  hit: boolean;
  matchedList?: string;
}

export abstract class SanctionsGateway {
  abstract screen(fullName: string, documentNumber: string): Promise<SanctionsResult>;
}

@Injectable()
export class SanctionsSimAdapter extends SanctionsGateway {
  private readonly blockedNames = ['sanctioned test', 'ofac demo', 'blocked person'];

  async screen(fullName: string, documentNumber: string): Promise<SanctionsResult> {
    const name = fullName.trim().toLowerCase();
    if (this.blockedNames.includes(name)) return { hit: true, matchedList: 'DEMO_OFAC_SDN' };
    // Deterministic ~2% hit rate for stress-testing the review pipeline.
    const s = seed(`sanctions:${documentNumber}`);
    return s % 50 === 0 ? { hit: true, matchedList: 'DEMO_PEP' } : { hit: false };
  }
}

export abstract class RiskGateway {
  abstract score(input: { sanctionsHit: boolean; targetTier: string }): Promise<number>;
}

@Injectable()
export class RiskSimAdapter extends RiskGateway {
  async score(input: { sanctionsHit: boolean; targetTier: string }): Promise<number> {
    let risk = 10;
    if (input.sanctionsHit) risk += 70;
    if (input.targetTier === 'business') risk += 15;
    if (input.targetTier === 'tier2') risk += 5;
    return Math.min(risk, 100);
  }
}
