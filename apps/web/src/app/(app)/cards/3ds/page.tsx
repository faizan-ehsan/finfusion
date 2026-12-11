'use client';

import { Suspense, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { ShieldQuestion } from 'lucide-react';
import { PageHeader } from '@/components/app/page-header';
import { EmptyState, RowSkeleton } from '@/components/pay/shared';
import { ThreeDSChallenge, type ThreeDsState } from '@/components/cards/three-ds';
import { useDenyThreeDs, useReissueChallenge, useVerifyThreeDs } from '@/lib/use-cards';
import { useT } from '@/lib/i18n';

/**
 * `/cards/3ds` — the 3-D Secure challenge (web screen 53).
 *
 * ## The challenge is identified by the URL, not by a store
 *
 * The card detail screen pushes here with the challenge id and what is being
 * approved. That means the screen survives a reload, can be opened from a push
 * notification, and holds no state that could go stale — all three of which a
 * global store would have made harder.
 *
 * It also means the *display* values arrive from the query string. That is safe
 * because they are display only: the verification is `challengeId` + `code`
 * against the server, which holds the real amount and merchant. A tampered
 * query string changes what the screen says, not what is approved — and the
 * approval outcome comes back from the server carrying the truth.
 */
export default function ThreeDsPage() {
  return (
    <Suspense
      fallback={
        <div className="mx-auto max-w-md px-4 py-8">
          <RowSkeleton rows={3} />
        </div>
      }
    >
      <ThreeDsInner />
    </Suspense>
  );
}

function ThreeDsInner() {
  const t = useT();
  const router = useRouter();
  const params = useSearchParams();

  const cardId = params.get('cardId') ?? '';
  const authorizationId = params.get('authorizationId');
  const merchant = params.get('merchant') ?? 'Merchant';
  const amount = params.get('amount') ?? '0.00';
  const asset = params.get('asset') ?? 'USD';

  /*
   * The challenge id, expiry and demo code are *state*, seeded from the URL,
   * because "send a new code" replaces all three (P5.11): the old challenge is
   * superseded and a different id is the one that can approve. The URL is
   * updated to match so a reload lands on the live challenge, not the dead one.
   */
  const [challengeId, setChallengeId] = useState(params.get('challengeId'));
  const [expiresAt, setExpiresAt] = useState(
    params.get('expiresAt') || new Date(Date.now() + 300_000).toISOString(),
  );
  const [demoCode, setDemoCode] = useState(params.get('demo') ?? undefined);
  const [notice, setNotice] = useState<string | null>(
    // Opened from a push: no code travelled with it, by design.
    params.get('challengeId') && !params.get('demo') ? t('cards.3dsFromPush') : null,
  );

  const verify = useVerifyThreeDs(cardId);
  const deny = useDenyThreeDs(cardId);
  const reissue = useReissueChallenge();
  const [state, setState] = useState<ThreeDsState>('challenge');
  const [error, setError] = useState<string | null>(null);

  const leave = () => router.push(cardId ? `/cards/${cardId}` : '/cards');

  if (!challengeId) {
    return (
      <div className="mx-auto max-w-md px-4 py-8">
        <PageHeader title={t('cards.3dsScreenTitle')} back="/cards" />
        <EmptyState
          icon={ShieldQuestion}
          title={t('cards.3dsNoChallenge')}
          body={t('cards.3dsNoChallengeBody')}
        />
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-md px-4 py-8">
      <PageHeader title={t('cards.3dsScreenTitle')} back={cardId ? `/cards/${cardId}` : '/cards'} />

      <ThreeDSChallenge
        merchantName={merchant}
        amount={amount}
        asset={asset}
        expiresAt={expiresAt}
        state={state}
        error={error}
        demoCode={demoCode}
        notice={notice}
        onCancel={leave}
        denying={deny.isPending}
        onDeny={() => {
          setError(null);
          deny.mutate(challengeId, {
            onSuccess: () => {
              setState('declined');
              setTimeout(leave, 2600);
            },
            onError: (e) => {
              setState('denied');
              setError(e.message);
            },
          });
        }}
        newCodePending={reissue.isPending}
        onNewCode={
          authorizationId
            ? () => {
                setError(null);
                reissue.mutate(authorizationId, {
                  onSuccess: (res) => {
                    if (!res.challengeId) return;
                    setChallengeId(res.challengeId);
                    setExpiresAt(res.expiresAt ?? expiresAt);
                    setDemoCode(res.demoCode);
                    setNotice(t('cards.3dsNewCodeSent'));
                    const next = new URLSearchParams(params.toString());
                    next.set('challengeId', res.challengeId);
                    if (res.expiresAt) next.set('expiresAt', res.expiresAt);
                    next.delete('demo');
                    router.replace(`/cards/3ds?${next.toString()}`);
                  },
                  onError: (e) => setError(e.message),
                });
              }
            : undefined
        }
        onSubmit={(code) => {
          setError(null);
          setState('verifying');
          verify.mutate(
            { challengeId, code },
            {
              onSuccess: () => {
                setState('approved');
                // Long enough to read the confirmation, short enough not to
                // strand someone on a screen with nothing left to do.
                setTimeout(leave, 2200);
              },
              onError: (e) => {
                const message = e.message;
                // A wrong code is recoverable — stay on the challenge so they
                // can try again. Anything else has ended the authorization.
                const recoverable = /not right|code/i.test(message) && !/newer code/i.test(message);
                setState(recoverable ? 'challenge' : 'denied');
                setError(message);
              },
            },
          );
        }}
      />
    </div>
  );
}
