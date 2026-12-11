import { FinFusion, VERSION, setDefaultCheckoutUrl } from './index.js';

/**
 * The script-tag build's entry: `window.FinFusion`, pointed at the origin the
 * script came from, and — when the tag carries `data-button` — the button
 * rendered right where the tag is, so the snippet the portal hands a merchant
 * works with no code of theirs:
 *
 * ```html
 * <script src="…/sdk/finfusion.js" data-button="<id>" async></script>
 * ```
 *
 * `data-amount` pre-fills an open amount; `data-locale="ur"` forces Urdu. The
 * outcome is a DOM event on the button (`finfusion:completed`, `:canceled`,
 * `:closed`, `:expired`) that bubbles, for pages that want to react.
 */
declare global {
  interface Window {
    FinFusion?: typeof FinFusion & { version: string };
  }
}

const script = document.currentScript as HTMLScriptElement | null;
const origin = script?.src ? new URL(script.src).origin : undefined;
setDefaultCheckoutUrl(origin);
window.FinFusion = Object.assign(FinFusion, { version: VERSION });

const buttonId = script?.dataset.button;
if (script && buttonId) {
  const slot = document.createElement('div');
  slot.className = 'finfusion-button-slot';
  script.insertAdjacentElement('afterend', slot);
  try {
    FinFusion({ locale: script.dataset.locale === 'ur' ? 'ur' : script.dataset.locale === 'en' ? 'en' : undefined }).button({
      buttonId,
      container: slot,
      amount: script.dataset.amount,
    });
  } catch (e) {
    console.error(e);
  }
}
