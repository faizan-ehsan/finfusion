import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/card_models.dart' as api;
import '../../core/i18n/i18n.dart';
import '../../widgets/step_up_sheet.dart';
import '../../widgets/ui_kit.dart';

/// Shared pieces for the M05 card screens (mobile 34-39).
///
/// Feature-level rather than in `widgets/`, the same way `m04_widgets.dart` and
/// `pay_widgets.dart` are: these know about cards, controls and challenges, and
/// a shared widget that knows about a domain belongs beside that domain.
///
/// `card_models.dart` is imported with a prefix because it declares a class
/// called `Card`, and so does Flutter. Hiding either one would make the other
/// unavailable to a file that legitimately needs both; the prefix keeps `api.Card`
/// and Material's `Card` both reachable and both obvious.

// --- Step-up -------------------------------------------------------------------

/// Is this the server asking us to prove who we are?
///
/// Two card routes carry `@RequiresStepUp()` — `POST /cards/:id/reveal` and
/// `POST /cards/:id/pin` — and the guard answers `step_up_required` rather than
/// a bare 401.
///
/// The first version of the reveal flow showed a confirmation dialog and, on
/// "yes", called the endpoint anyway. That is not a step-up: it asks the user a
/// question the *client* answers, sends the same unelevated token, and the
/// server refuses it. Every reveal would have failed with a message about
/// something going wrong. The dead-i18n-key test is what surfaced it —
/// `cards.pinStepUp` was referenced by nothing, which meant the PIN screen had
/// no step-up path at all, which meant neither did reveal.
bool isStepUp(Object e) =>
    e is DioException &&
    e.response?.data is Map &&
    (e.response!.data as Map)['error'] is Map &&
    ((e.response!.data as Map)['error'] as Map)['code'] == 'step_up_required';

/// The prompt, in the shape the Pay screens already use.
///
/// Explain *why* it is being asked, then one button that completes the step-up
/// in place and hands control back so the caller can retry (P5.11). It used to
/// go to `/2fa`, which is TOTP *enrolment* — it can set up an authenticator but
/// cannot complete a step-up — so on mobile the card number could never be
/// revealed and a PIN never set. See `step_up_sheet.dart`.
class StepUpPrompt extends ConsumerWidget {
  const StepUpPrompt({super.key, required this.reason, required this.t, required this.onVerified});

  /// Said verbatim, naming the thing being unlocked — "confirm it's you" with
  /// no object is the phrasing that trains people to approve anything.
  final String reason;
  final Translator t;

  /// Called once the client holds an elevated token. The caller retries.
  final VoidCallback onVerified;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    return GlassCard(
      child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Icon(Icons.verified_user_rounded, size: 20, color: Theme.of(context).colorScheme.primary),
        const SizedBox(width: 12),
        Expanded(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text(t('cards.stepUpTitle'), style: const TextStyle(fontWeight: FontWeight.w700)),
            const SizedBox(height: 4),
            Text(reason, style: TextStyle(fontSize: 12, color: muted)),
            const SizedBox(height: 10),
            GradientButton(
              label: t('cards.stepUpVerify'),
              height: 44,
              icon: Icons.fingerprint_rounded,
              onPressed: () async {
                if (await showStepUpSheet(context, ref, reason: reason)) onVerified();
              },
            ),
          ]),
        ),
      ]),
    );
  }
}

// --- Card art ------------------------------------------------------------------

/// The palettes a card can be issued with.
///
/// Keyed by the `artKey` the service stores, so the same card looks the same on
/// web and mobile. The keys are the contract; the colours are this app's reading
/// of them.
const Map<String, List<Color>> cardArt = {
  'graphite': [Color(0xFF2B2F36), Color(0xFF12141A)],
  'aurora': [Color(0xFF4C1D95), Color(0xFF1E3A8A)],
  'sunrise': [Color(0xFFB45309), Color(0xFF7C2D12)],
  'mint': [Color(0xFF065F46), Color(0xFF064E3B)],
  'rose': [Color(0xFF9F1239), Color(0xFF4C0519)],
};

List<Color> _palette(String key) => cardArt[key] ?? cardArt['graphite']!;

/// A card, drawn.
///
/// ## The only number on the face is the last four
///
/// Not a stylistic choice. A full PAN rendered anywhere outside the reveal flow
/// is a PAN that appears in a screenshot, a screen recording, and the app
/// switcher's thumbnail — none of which the reveal timer can reach. The face
/// shows `•••• 4242` and the real number lives behind step-up, in state that a
/// timer clears.
class CardArt extends StatelessWidget {
  const CardArt({
    super.key,
    required this.card,
    required this.t,
    this.height = 200,
    this.dimmed = false,
  });

  final api.Card card;
  final Translator t;
  final double height;

  /// Frozen or consumed cards are drawn flat, so the state is visible at a
  /// glance rather than only in a banner somebody has to read.
  final bool dimmed;

  @override
  Widget build(BuildContext context) {
    final colours = _palette(card.artKey);
    return Semantics(
      label: '${card.scheme} ${card.type} card ending ${card.last4}',
      child: Opacity(
        opacity: dimmed ? 0.55 : 1,
        child: Container(
          height: height,
          padding: const EdgeInsets.all(20),
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(20),
            gradient: LinearGradient(
              colors: colours,
              begin: Alignment.topLeft,
              end: Alignment.bottomRight,
            ),
            boxShadow: [
              BoxShadow(
                color: colours.last.withValues(alpha: 0.45),
                blurRadius: 24,
                offset: const Offset(0, 10),
              ),
            ],
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                children: [
                  Text(
                    card.label ?? 'FinFusion',
                    style: const TextStyle(
                      color: Colors.white,
                      fontWeight: FontWeight.w700,
                      fontSize: 15,
                    ),
                    overflow: TextOverflow.ellipsis,
                  ),
                  const Spacer(),
                  // A frozen card says so on its face. Dimming alone is a signal
                  // only someone comparing two cards can read, and a colour-blind
                  // or low-contrast reader gets nothing from it at all.
                  if (card.status == 'frozen')
                    Container(
                      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
                      margin: const EdgeInsetsDirectional.only(end: 8),
                      decoration: BoxDecoration(
                        color: Colors.white24,
                        borderRadius: BorderRadius.circular(999),
                      ),
                      child: Text(
                        t('cards.frozen'),
                        style: const TextStyle(
                          color: Colors.white,
                          fontSize: 10,
                          fontWeight: FontWeight.w700,
                        ),
                      ),
                    ),
                  Text(
                    card.scheme.toUpperCase(),
                    style: const TextStyle(
                      color: Colors.white70,
                      fontWeight: FontWeight.w800,
                      letterSpacing: 1.4,
                      fontSize: 12,
                    ),
                  ),
                ],
              ),
              const Spacer(),
              // Forced left-to-right: a masked card number is a number, and in
              // an RTL layout the bullets and the digits would otherwise swap
              // ends and read as `4242 ••••`.
              Directionality(
                textDirection: TextDirection.ltr,
                child: Text(
                  '••••  ••••  ••••  ${card.last4}',
                  style: const TextStyle(
                    color: Colors.white,
                    fontFeatures: [FontFeature.tabularFigures()],
                    fontSize: 18,
                    letterSpacing: 1.5,
                  ),
                ),
              ),
              const SizedBox(height: 10),
              Row(
                children: [
                  Directionality(
                    textDirection: TextDirection.ltr,
                    child: Text(
                      expiryLabel(card.expMonth, card.expYear),
                      style: const TextStyle(
                        color: Colors.white70,
                        fontFeatures: [FontFeature.tabularFigures()],
                        fontSize: 13,
                      ),
                    ),
                  ),
                  const Spacer(),
                  Text(
                    card.asset,
                    style: const TextStyle(
                      color: Colors.white70,
                      fontWeight: FontWeight.w700,
                      fontSize: 13,
                    ),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// `9/2029`, zero-padded, in ASCII digits.
String expiryLabel(int month, int year) =>
    '${month.toString().padLeft(2, '0')}/${year.toString().substring(2)}';

/// A PAN in groups of four, for the one screen allowed to show it.
String formatPan(String pan) {
  final digits = pan.replaceAll(RegExp(r'\s'), '');
  final out = <String>[];
  for (var i = 0; i < digits.length; i += 4) {
    out.add(digits.substring(i, i + 4 > digits.length ? digits.length : i + 4));
  }
  return out.join(' ');
}

// --- Controls ------------------------------------------------------------------

/// One channel toggle, with the consequence spelled out underneath.
///
/// The description is not decoration. "Online" on its own does not tell anyone
/// that turning it off will break their subscriptions, and a control whose
/// effect is a surprise is one people switch back on and never touch again.
class ControlToggle extends StatelessWidget {
  const ControlToggle({
    super.key,
    required this.icon,
    required this.label,
    required this.description,
    required this.value,
    required this.onChanged,
    this.busy = false,
  });

  final IconData icon;
  final String label;
  final String description;
  final bool value;
  final ValueChanged<bool> onChanged;
  final bool busy;

  @override
  Widget build(BuildContext context) {
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);

    /*
     * Wrapped in a transparent `Material`, and the reason is a real defect
     * rather than a style preference.
     *
     * `ListTile` paints its ink splash onto the nearest `Material` ancestor.
     * These live inside a `GlassCard`, which is a decorated container, so the
     * splash was being painted *behind* that decoration and never seen —
     * tapping a control gave no feedback at all on a device. Flutter says so
     * out loud ("ListTile background color or ink splashes may be invisible"),
     * five times, once per toggle, and that message only appears at runtime:
     * `flutter analyze` is silent and the widget tests never render into a
     * decorated ancestor.
     *
     * `MaterialType.transparency` adds a surface for the ink without adding a
     * background, so the glass still shows through.
     */
    return Material(
      type: MaterialType.transparency,
      child: SwitchListTile.adaptive(
        value: value,
        onChanged: busy ? null : onChanged,
        contentPadding: const EdgeInsets.symmetric(horizontal: 4),
        secondary: Icon(icon, color: muted),
        title: Text(label, style: const TextStyle(fontWeight: FontWeight.w600)),
        subtitle: Text(description, style: TextStyle(fontSize: 12, color: muted)),
      ),
    );
  }
}

/// A spend cap, as a slider *and* a number.
///
/// The slider is for getting roughly there; the field is for getting it exactly
/// right. A slider alone cannot express "500" reliably with a thumb, and a field
/// alone gives no sense of the range — so both, bound to one value.
///
/// Steps are whole major units. A daily card limit of 247.36 is not a thing
/// anyone wants, and allowing it makes the slider useless at every useful width.
class LimitSlider extends StatefulWidget {
  const LimitSlider({
    super.key,
    required this.label,
    required this.hint,
    required this.asset,
    required this.value,
    required this.onChanged,
    required this.max,
    this.spent,
  });

  final String label;
  final String hint;
  final String asset;

  /// Major units, decimal string. Empty means "no limit".
  final String value;
  final ValueChanged<String> onChanged;
  final double max;
  final String? spent;

  @override
  State<LimitSlider> createState() => _LimitSliderState();
}

class _LimitSliderState extends State<LimitSlider> {
  /*
   * One controller, owned by the State.
   *
   * The first version built a `TextEditingController` inside `build()` and
   * forced the caret to the end of it. That is wrong twice over: a controller
   * created in `build` is allocated on every frame and never disposed, and
   * re-seeding the caret on every rebuild fights the user — typing in the middle
   * of "1500" would jump the cursor to the end after each keystroke.
   *
   * The controller is kept in step with the parent's value instead, and only
   * when they actually differ, so a rebuild caused by something else on the
   * screen does not disturb a field being typed into.
   */
  late final TextEditingController _field = TextEditingController(text: widget.value);

  @override
  void didUpdateWidget(LimitSlider old) {
    super.didUpdateWidget(old);
    if (widget.value != _field.text) {
      _field.value = TextEditingValue(
        text: widget.value,
        selection: TextSelection.collapsed(offset: widget.value.length),
      );
    }
  }

  @override
  void dispose() {
    _field.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final t = Translations.of(context);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final numeric = double.tryParse(widget.value) ?? 0;

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Row(
          children: [
            Expanded(
              child: Text(
                widget.label,
                style: const TextStyle(fontWeight: FontWeight.w600),
                overflow: TextOverflow.ellipsis,
              ),
            ),
            // 130, not 110: the field carries a hint ("No limit"), a currency
            // suffix and up to five digits, and 110 left its decoration
            // overflowing on a phone.
            SizedBox(
              width: 130,
              child: TextField(
                controller: _field,
                keyboardType: const TextInputType.numberWithOptions(decimal: true),
                textAlign: TextAlign.end,
                decoration: InputDecoration(
                  isDense: true,
                  suffixText: widget.asset,
                  hintText: t('cards.limitNone'),
                ),
                // Digits and one dot. Typing letters into a money field should
                // do nothing rather than produce NaN downstream.
                onChanged: (v) => widget.onChanged(
                  v.replaceAll(RegExp(r'[^0-9.]'), '').replaceAllMapped(
                        RegExp(r'(\..*)\.'),
                        (m) => m.group(1)!,
                      ),
                ),
              ),
            ),
          ],
        ),
        Text(widget.hint, style: TextStyle(fontSize: 12, color: muted)),
        Slider(
          value: numeric.clamp(0, widget.max),
          max: widget.max,
          divisions: (widget.max / 10).round(),
          label: numeric == 0 ? t('cards.limitNone') : numeric.toStringAsFixed(0),
          onChanged: (v) => widget.onChanged(v == 0 ? '' : v.toStringAsFixed(0)),
        ),
        if (widget.spent != null && numeric > 0)
          Text(
            t('cards.spentOf', {
              'spent': '${widget.spent} ${widget.asset}',
              'cap': '${widget.value} ${widget.asset}',
            }),
            style: TextStyle(fontSize: 12, color: muted),
          ),
      ],
    );
  }
}

/// Reads the translator out of an `InheritedWidget` planted by each screen.
///
/// `LimitSlider` is a plain `StatelessWidget` rather than a `ConsumerWidget`
/// because it is pure presentation — giving it a `WidgetRef` to fetch one string
/// would make every future reuse drag Riverpod along. The screen that already
/// watches `tProvider` passes it down instead.
class Translations extends InheritedWidget {
  const Translations({super.key, required this.t, required super.child});

  final Translator t;

  static Translator of(BuildContext context) {
    final found = context.dependOnInheritedWidgetOfExactType<Translations>();
    // Falling back to the key itself, exactly as `translate()` does for a
    // missing key: a widget used outside the provider shows `cards.limitNone`,
    // which is visibly wrong rather than silently blank.
    return found?.t ?? (String key, [Map<String, Object?>? vars]) => key;
  }

  @override
  bool updateShouldNotify(Translations old) => old.t != t;
}

// --- Delivery ------------------------------------------------------------------

/// The four states a posted card passes through, in order.
///
/// `cancelled` is deliberately absent: it is not a stage on the way to
/// delivery, it is the journey ending, and drawing it as step five would suggest
/// the card is still coming.
const List<String> deliveryStages = ['ordered', 'printed', 'shipped', 'delivered'];

/// Where the plastic is.
class DeliveryTracker extends StatelessWidget {
  const DeliveryTracker({super.key, required this.order, required this.t});

  final api.PhysicalOrder order;
  final Translator t;

  @override
  Widget build(BuildContext context) {
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final theme = Theme.of(context);

    if (order.status == 'cancelled') {
      return Row(children: [
        Icon(Icons.cancel_outlined, color: theme.colorScheme.error),
        const SizedBox(width: 8),
        Text(t('cards.statusCancelled')),
      ]);
    }

    final reached = deliveryStages.indexOf(order.status);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        for (var i = 0; i < deliveryStages.length; i++)
          Row(children: [
            Icon(
              i <= reached ? Icons.check_circle_rounded : Icons.circle_outlined,
              size: 18,
              color: i <= reached ? theme.colorScheme.primary : muted,
            ),
            const SizedBox(width: 10),
            Text(
              t(_stageKey(deliveryStages[i])),
              style: TextStyle(
                fontWeight: i == reached ? FontWeight.w700 : FontWeight.w400,
                color: i <= reached ? null : muted,
              ),
            ),
          ]),
        const SizedBox(height: 8),
        Directionality(
          textDirection: TextDirection.ltr,
          child: Text(
            t('cards.tracking', {'ref': order.trackingRef}),
            style: TextStyle(fontSize: 12, color: muted),
          ),
        ),
        Text(order.address, style: TextStyle(fontSize: 12, color: muted)),
      ],
    );
  }
}

String _stageKey(String stage) => switch (stage) {
      'ordered' => 'cards.stageOrdered',
      'printed' => 'cards.statusPrinted',
      'shipped' => 'cards.statusShipped',
      'delivered' => 'cards.statusDelivered',
      _ => 'cards.statusCancelled',
    };
