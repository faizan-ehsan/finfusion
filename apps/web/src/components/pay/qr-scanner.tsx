'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { CameraOff, Keyboard } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useT } from '@/lib/i18n';

export type ScannerState = 'starting' | 'scanning' | 'unsupported' | 'denied' | 'error';

/**
 * The camera QR scanner (M03 §3 `QrScanner`).
 *
 * ## Why `BarcodeDetector` rather than a decoding library
 *
 * Decoding is a far larger problem than encoding — perspective correction,
 * binarisation, error correction — and no dependency can currently be installed
 * here. `BarcodeDetector` is native where it exists, hardware accelerated, and
 * free to ship.
 *
 * The cost is real, and larger than "Firefox and Safari lack it": availability
 * is per *platform*, not per browser. Chrome on Android, macOS and ChromeOS has
 * it; Chrome on **Windows and Linux does not**. The fallback copy used to say
 * "Chrome and Edge can scan in the browser", which a Chrome-on-Windows user
 * reads while being refused — the message names their browser as the fix for a
 * problem their browser is having. It now describes the missing capability and
 * points at manual entry, which is the thing that always works.
 *
 * Rather than degrade into a viewfinder that silently never finds anything —
 * the worst outcome, because the user keeps trying — an unsupported browser is
 * told at once and offered manual entry.
 *
 * ## Why the payload handler is injected
 *
 * The scanner reports *what it read*; deciding where that leads belongs to the
 * screen. Keeping routing out of here is what lets the same component serve
 * "pay this person" and, later, "add this beneficiary".
 */
export function QrScanner({
  onScan,
  manualLabel,
  manualPlaceholder = '@ayesha',
}: {
  onScan: (raw: string) => void;
  manualLabel?: string;
  manualPlaceholder?: string;
}) {
  const t = useT();
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef<number | null>(null);
  const [state, setState] = useState<ScannerState>('starting');
  const [manual, setManual] = useState(false);
  const [typed, setTyped] = useState('');

  const report = useCallback(
    (raw: string) => {
      // Haptics where available: the user is looking at the code, not the
      // screen, so a buzz is the fastest possible confirmation.
      navigator.vibrate?.(40);
      onScan(raw);
    },
    [onScan],
  );

  useEffect(() => {
    let cancelled = false;

    async function start() {
      const Detector = (
        window as unknown as {
          BarcodeDetector?: new (o: object) => {
            detect: (s: CanvasImageSource) => Promise<Array<{ rawValue: string }>>;
          };
        }
      ).BarcodeDetector;

      if (!Detector) {
        setState('unsupported');
        setManual(true);
        return;
      }

      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          // The rear camera is the one pointed at someone else's phone.
          video: { facingMode: 'environment' },
        });
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = stream;
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play();
        }
        setState('scanning');

        const detector = new Detector({ formats: ['qr_code'] });
        const tick = async () => {
          if (cancelled || !videoRef.current) return;
          try {
            const found = await detector.detect(videoRef.current);
            if (found[0]?.rawValue) {
              report(found[0].rawValue);
              return;
            }
          } catch {
            // A single failed frame is normal — motion blur, focus hunting.
          }
          rafRef.current = requestAnimationFrame(() => void tick());
        };
        void tick();
      } catch (e) {
        setState((e as Error).name === 'NotAllowedError' ? 'denied' : 'error');
        setManual(true);
      }
    }

    void start();
    return () => {
      cancelled = true;
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      // Releasing the camera matters: a stream left open keeps the indicator
      // light on after the user has navigated away.
      streamRef.current?.getTracks().forEach((t) => t.stop());
    };
  }, [report]);

  const live = state === 'scanning' || state === 'starting';

  return (
    <div>
      {live ? (
        <div className="relative overflow-hidden rounded-xl bg-black">
          <video
            ref={videoRef}
            playsInline
            muted
            className="aspect-square w-full object-cover"
            aria-label={t('p.qs.viewfinder')}
          />
          {/* Corner marks rather than a full overlay: they show where to aim
              without hiding what the camera can see. */}
          <div className="pointer-events-none absolute inset-0 grid place-items-center">
            <div className="relative h-3/5 w-3/5">
              {[
                'start-0 top-0 border-s-4 border-t-4',
                'end-0 top-0 border-e-4 border-t-4',
                'start-0 bottom-0 border-s-4 border-b-4',
                'end-0 bottom-0 border-e-4 border-b-4',
              ].map((pos) => (
                <span key={pos} className={`absolute h-8 w-8 rounded-sm border-white/90 ${pos}`} />
              ))}
            </div>
          </div>
          <p className="absolute inset-x-0 bottom-4 text-center text-sm text-white/80">
            {state === 'starting' ? t('p.qs.starting') : t('p.qs.point')}
          </p>
        </div>
      ) : (
        <div className="rounded-xl border border-dashed border-border p-8 text-center">
          <CameraOff className="mx-auto h-10 w-10 text-muted" aria-hidden />
          <p className="mt-3 font-medium">
            {state === 'denied'
              ? t('p.qs.denied')
              : state === 'unsupported'
                ? t('p.qs.unsupported')
                : t('p.qs.error')}
          </p>
          <p className="mx-auto mt-1.5 max-w-sm text-sm text-muted">
            {state === 'denied'
              ? t('p.qs.deniedBody')
              : state === 'unsupported'
                ? t('p.qs.unsupportedBody')
                : t('p.qs.errorBody')}
          </p>
        </div>
      )}

      {manual ? (
        <form
          className="mt-6 space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (typed.trim()) report(typed.trim());
          }}
        >
          <label htmlFor="qr-manual" className="block text-sm font-medium">
            {manualLabel ?? t('p.qs.manual')}
          </label>
          <div className="flex gap-2">
            <input
              id="qr-manual"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              placeholder={manualPlaceholder}
              dir="ltr"
              className="h-12 flex-1 rounded-md border border-border bg-bg px-4 outline-none focus:border-primary focus:ring-2 focus:ring-primary/25"
            />
            <Button type="submit" disabled={!typed.trim()}>
              {t('p.qs.go')}
            </Button>
          </div>
        </form>
      ) : (
        state === 'scanning' && (
          <button
            onClick={() => setManual(true)}
            className="mx-auto mt-6 flex items-center gap-2 text-sm font-medium text-primary hover:underline"
          >
            <Keyboard className="h-4 w-4" aria-hidden /> {t('p.qs.type')}
          </button>
        )
      )}
    </div>
  );
}
