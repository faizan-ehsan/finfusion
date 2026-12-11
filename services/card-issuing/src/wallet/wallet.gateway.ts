import { randomBytes, randomInt } from 'node:crypto';
import { Injectable } from '@nestjs/common';

/**
 * The port to a wallet token service provider — Apple's and Google's, in real
 * life.
 *
 * P05 §Outputs, M05 §1 and §4 and the phase plan all say the same thing:
 * "Apple/Google Pay tokenization mocked **at the adapter**". The phrase is
 * doing work. It means the issuing side is real — a token is a row, it has a
 * lifecycle, the network resolves it to a card, freezing the card stops it —
 * and only the call out to the wallet provider is simulated. A button that
 * said "added" and did nothing, which is what the mobile app had before P5.11,
 * is a mock of the *screen*, not of the adapter.
 *
 * Swapping in a real provider means implementing this class against their
 * provisioning API (push provisioning, with the encrypted card data they
 * specify) and changing one provider binding in the module. Nothing else in the
 * service learns which provider answered.
 */
export abstract class WalletProvisioningGateway {
  abstract provision(input: {
    wallet: 'apple_pay' | 'google_pay';
    scheme: 'visa' | 'mastercard';
    cardLast4: string;
    deviceName: string;
  }): Promise<{ tokenRef: string; dpanLast4: string }>;

  /** Tell the provider a token is dead, so the device stops offering it. */
  abstract remove(tokenRef: string): Promise<void>;
}

/**
 * The sandbox's wallet provider.
 *
 * Returns what a real one does: an opaque token reference the device will
 * present instead of the PAN, and the last four of the device PAN the wallet
 * displays. The device last four is drawn so it never equals the card's own —
 * on a real phone the two differ, and that difference is how a cardholder tells
 * the phone's credential from the plastic in their pocket.
 */
@Injectable()
export class SimWalletProvisioningAdapter extends WalletProvisioningGateway {
  async provision(input: {
    wallet: 'apple_pay' | 'google_pay';
    scheme: 'visa' | 'mastercard';
    cardLast4: string;
    deviceName: string;
  }): Promise<{ tokenRef: string; dpanLast4: string }> {
    let dpanLast4 = input.cardLast4;
    while (dpanLast4 === input.cardLast4) {
      dpanLast4 = String(randomInt(0, 10_000)).padStart(4, '0');
    }
    const prefix = input.wallet === 'apple_pay' ? 'apl' : 'gpy';
    return { tokenRef: `wtk_${prefix}_${randomBytes(16).toString('hex')}`, dpanLast4 };
  }

  async remove(): Promise<void> {
    // A real provider is told here; the sandbox has nobody to tell.
  }
}
