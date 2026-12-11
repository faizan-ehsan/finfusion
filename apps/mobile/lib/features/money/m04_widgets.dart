import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/i18n/i18n.dart';
import '../../core/payments_models.dart';

/// Shared pieces for the M04 screens (mobile 15, 29–33, 41–43).
///
/// Feature-level rather than in `widgets/`, the same way `pay_widgets.dart` is:
/// these know about bills, pockets and corridors, and a shared widget that
/// knows about a domain belongs beside that domain.

// --- Formatting ---------------------------------------------------------------

/// The Unicode minus (U+2212), not a hyphen — it aligns with tabular figures.
const _minus = '−';

/// A decimal string as money, grouped.
///
/// Takes a **String**, never a double. Every major-unit amount in this app
/// arrives as a decimal string and stays one (ADR-006); parsing to a double to
/// format it would reintroduce the imprecision the string exists to avoid, at
/// the last possible moment and invisibly.
///
/// The fractional part is passed through **as the server sent it** rather than
/// forced to two places. The services already render each amount at its own
/// asset's scale — `toMajor(minor, scale)` — so padding "1000" (a JPY total) to
/// "1000.00" would invent two decimal places that yen does not have.
String money(String amount, {String? asset}) {
  final trimmed = amount.trim();
  final negative = trimmed.startsWith('-') || trimmed.startsWith(_minus);
  final raw = negative ? trimmed.substring(1) : trimmed;

  final dot = raw.indexOf('.');
  final whole = dot == -1 ? raw : raw.substring(0, dot);
  final frac = dot == -1 ? '' : raw.substring(dot + 1);

  // Anything that is not a run of digits is not an amount. Returning the input
  // unchanged makes bad data visible on screen instead of rendering a confident
  // "0.00" for a value that never arrived.
  if (whole.isEmpty || !RegExp(r'^\d+$').hasMatch(whole)) return amount;

  return '${negative ? _minus : ''}${_group(whole)}${frac.isEmpty ? '' : '.$frac'}'
      '${asset == null ? '' : ' $asset'}';
}

/// A **minor-unit** integer string as money, at the asset's own scale.
///
/// Most M04 amounts arrive already in major units. Two do not:
/// `CategorisedTx.amountMinor` (screen 15's review queue) and the wallet
/// movement rows. For those the conversion is string surgery — no arithmetic on
/// the value at all — for the two reasons `apps/web/src/lib/minor.ts` sets out:
///
/// * **The scale is not always 2.** JPY is 0 and KWD is 3; dividing by a hundred
///   renders ¥1,000 as ¥10.00.
/// * **Parsing loses exact integers past 2^53.** A minor-unit balance is an
///   exact integer by construction, and carrying it as a string is what makes it
///   survive the trip. `double.parse` throws that away at the final step.
///
/// `wallet_detail_screen.dart` does exactly that `double.tryParse(...) / 100`,
/// which is why this exists in a shared file rather than beside screen 15.
String moneyMinor(String amountMinor, {int scale = 2, String? asset}) {
  final trimmed = amountMinor.trim();
  final negative = trimmed.startsWith('-');
  final raw = negative ? trimmed.substring(1) : trimmed;
  if (raw.isEmpty || !RegExp(r'^\d+$').hasMatch(raw)) return amountMinor;

  final safeScale = scale >= 0 ? scale : 2;
  final padded = raw.padLeft(safeScale + 1, '0');
  final cut = padded.length - safeScale;
  final whole = padded.substring(0, cut);
  final frac = safeScale > 0 ? padded.substring(cut) : '';

  return '${negative ? _minus : ''}${_group(whole)}${frac.isEmpty ? '' : '.$frac'}'
      '${asset == null ? '' : ' $asset'}';
}

/// Thousands separators, right to left.
String _group(String whole) {
  final out = StringBuffer();
  for (var i = 0; i < whole.length; i++) {
    if (i > 0 && (whole.length - i) % 3 == 0) out.write(',');
    out.write(whole[i]);
  }
  return out.toString();
}

/// Minor-unit scale for the assets this app deals in.
///
/// The wallet endpoint returns a per-asset `scale` and that is the authority
/// when a wallet is in hand. Screen 15's rows carry an asset code and no wallet,
/// so this table covers them — and falls back to 2, which is right for every
/// currency the seed data uses.
int scaleFor(String asset) => switch (asset.toUpperCase()) {
      'JPY' || 'KRW' || 'VND' || 'CLP' || 'ISK' => 0,
      'KWD' || 'BHD' || 'OMR' || 'JOD' || 'TND' => 3,
      'BTC' => 8,
      'ETH' => 18,
      _ => 2,
    };

/// `2026-09-04T…` as a short readable date.
String shortDate(String iso) {
  final d = DateTime.tryParse(iso);
  if (d == null) return iso;
  const months = [
    'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
    'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
  ];
  return '${d.day} ${months[d.month - 1]} ${d.year}';
}

// --- Goal ring (screens 41, 42) -----------------------------------------------

/// How far a savings pocket has come.
///
/// A ring rather than a bar because a pocket card is square and a goal is a
/// proportion. The **percentage is text in the middle** and the arc is
/// decoration: nobody should have to infer a value from an angle, which is the
/// failure mode of every progress ring that treats its label as optional.
///
/// Past 100% the arc completes and the number keeps going. Clamping the number
/// would hide that somebody saved more than they set out to — the one piece of
/// good news this widget can carry.
class GoalRing extends StatelessWidget {
  const GoalRing({
    super.key,
    required this.percent,
    this.size = 72,
    this.centreLabel,
    this.semanticLabel,
  });

  /// 0–100, or null when there is no goal to make progress against.
  final double? percent;
  final double size;
  final String? centreLabel;
  final String? semanticLabel;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final complete = (percent ?? 0) >= 100;
    final colour = complete ? Colors.green.shade600 : theme.colorScheme.primary;

    // Falls back to the bare percentage rather than to an English sentence: a
    // ring with no caller-supplied label is decoration beside a figure that is
    // already on screen, and "No goal set" in English under an Urdu heading is
    // worse than a number a screen reader can say in either language.
    return Semantics(
      label: semanticLabel ?? (percent == null ? '—' : '${percent!.round()}%'),
      child: SizedBox(
        width: size,
        height: size,
        child: Stack(
          alignment: Alignment.center,
          children: [
            CustomPaint(
              size: Size(size, size),
              painter: _RingPainter(
                // The arc clamps because a ring cannot show 140%. The text does
                // not.
                fraction: percent == null ? 0 : math.min(percent!, 100) / 100,
                track: theme.dividerColor,
                colour: colour,
                stroke: math.max(6, size * 0.09),
              ),
            ),
            Text(
              centreLabel ?? (percent == null ? '—' : '${percent!.round()}%'),
              style: theme.textTheme.labelLarge?.copyWith(
                fontWeight: FontWeight.w700,
                color: percent == null ? theme.disabledColor : colour,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _RingPainter extends CustomPainter {
  _RingPainter({
    required this.fraction,
    required this.track,
    required this.colour,
    required this.stroke,
  });

  final double fraction;
  final Color track;
  final Color colour;
  final double stroke;

  @override
  void paint(Canvas canvas, Size size) {
    final rect = Offset(stroke / 2, stroke / 2) &
        Size(size.width - stroke, size.height - stroke);

    canvas.drawArc(
      rect,
      0,
      math.pi * 2,
      false,
      Paint()
        ..color = track
        ..style = PaintingStyle.stroke
        ..strokeWidth = stroke,
    );

    if (fraction <= 0) return;
    canvas.drawArc(
      rect,
      // Twelve o'clock. Not mirrored for RTL: a progress ring reads as
      // elapsed-versus-remaining, and clock direction is the same in both
      // scripts — flipping it would make an Urdu user's ring run backwards
      // against every other timer they have seen.
      -math.pi / 2,
      math.pi * 2 * fraction,
      false,
      Paint()
        ..color = colour
        ..style = PaintingStyle.stroke
        ..strokeWidth = stroke
        ..strokeCap = StrokeCap.round,
    );
  }

  @override
  bool shouldRepaint(_RingPainter old) =>
      old.fraction != fraction || old.colour != colour || old.track != track;
}

// --- Pocket card (screen 41) ---------------------------------------------------

/// One savings pocket in a list.
///
/// ## Two things wear the same card
///
/// A **goal** pocket has a target and a progress number the service already
/// computed. A **term deposit** has neither — it has a principal, a rate and a
/// maturity date. Rendering the term deposit's ring as "0% of no goal" would be
/// a lie of omission, so its ring shows *time elapsed toward maturity*, which is
/// the thing actually progressing.
///
/// ## Locked is a state, not a warning
///
/// A term deposit that has not matured cannot be withdrawn from without
/// forfeiting accrued profit. That is the deal the user chose, so it reads as a
/// neutral fact with the date — not in danger colours. Colouring an expected
/// state red teaches people to ignore red.
class PocketCard extends StatelessWidget {
  const PocketCard({super.key, required this.pocket, required this.t, this.onTap});

  final Pocket pocket;

  /// Passed in rather than read from a provider.
  ///
  /// `PocketCard` is a `StatelessWidget`, and making it a `ConsumerWidget` just
  /// to reach `tProvider` would give a leaf widget a reason to know about
  /// Riverpod. Every caller already has `t` in hand.
  final Translator t;
  final VoidCallback? onTap;

  double? _termElapsed() {
    final term = pocket.term;
    if (term == null) return null;
    final matures = DateTime.tryParse(term.maturesAt);
    if (matures == null) return null;
    final started = matures.subtract(Duration(days: term.days));
    final span = matures.difference(started).inMilliseconds;
    if (span <= 0) return 100;
    final done = DateTime.now().difference(started).inMilliseconds;
    return (done / span * 100).clamp(0, 100).toDouble();
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final muted = theme.textTheme.bodySmall?.color?.withValues(alpha: 0.7);
    final isTerm = pocket.kind == 'term';
    final elapsed = _termElapsed();
    final closed = pocket.status == 'closed';

    return Opacity(
      opacity: closed ? 0.6 : 1,
      child: Card(
        clipBehavior: Clip.antiAlias,
        child: InkWell(
          onTap: onTap,
          child: Padding(
            padding: const EdgeInsets.all(16),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                GoalRing(
                  percent: isTerm ? elapsed : pocket.progress?.toDouble(),
                  semanticLabel: isTerm
                      ? '${t('savings.termPocket')} — ${elapsed?.round() ?? 0}%'
                      : pocket.goal == null
                          ? t('savings.goalPocket')
                          : '${pocket.progress ?? 0}% — '
                              '${money(pocket.balance)} / ${money(pocket.goal!)}',
                ),
                const SizedBox(width: 16),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Row(
                        children: [
                          Expanded(
                            child: Text(
                              pocket.name,
                              style: theme.textTheme.titleSmall
                                  ?.copyWith(fontWeight: FontWeight.w700),
                              overflow: TextOverflow.ellipsis,
                            ),
                          ),
                          if (pocket.status == 'matured')
                            _Chip(label: t('savings.matured'), tone: Colors.green.shade600),
                          if (closed) _Chip(label: t('savings.closed'), tone: theme.disabledColor),
                        ],
                      ),
                      Text(
                        isTerm ? t('savings.termPocket') : t('savings.goalPocket'),
                        style: theme.textTheme.bodySmall?.copyWith(color: muted),
                      ),
                      const SizedBox(height: 8),
                      Text(
                        money(pocket.balance, asset: pocket.asset),
                        style: theme.textTheme.titleMedium?.copyWith(
                          fontWeight: FontWeight.w800,
                          fontFeatures: const [FontFeature.tabularFigures()],
                        ),
                      ),
                      if (pocket.goal != null)
                        Text(
                          'of ${money(pocket.goal!, asset: pocket.asset)}',
                          style: theme.textTheme.bodySmall?.copyWith(color: muted),
                        ),
                      if (pocket.term != null) ...[
                        const SizedBox(height: 8),
                        Text(
                          // Shown even at zero: a term deposit on day one has
                          // earned nothing, and hiding the row until it earns
                          // something makes the product look like it forgot.
                          '${money(pocket.term!.accrued, asset: pocket.asset)} '
                          '${t('pocket.profitProjected', {'projected': money(pocket.term!.projected)})}',
                          style: theme.textTheme.bodySmall
                              ?.copyWith(color: Colors.green.shade700),
                        ),
                        Text(
                          pocket.status == 'open'
                              ? t('pocket.locked', {'date': shortDate(pocket.term!.maturesAt)})
                              : '${t('savings.matured')} ${shortDate(pocket.term!.maturesAt)}',
                          style: theme.textTheme.bodySmall?.copyWith(color: muted),
                        ),
                      ],
                    ],
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class _Chip extends StatelessWidget {
  const _Chip({required this.label, required this.tone});
  final String label;
  final Color tone;

  @override
  Widget build(BuildContext context) => Container(
        padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
        decoration: BoxDecoration(
          color: tone.withValues(alpha: 0.12),
          borderRadius: BorderRadius.circular(999),
        ),
        child: Text(
          label,
          style: Theme.of(context)
              .textTheme
              .labelSmall
              ?.copyWith(color: tone, fontWeight: FontWeight.w600),
        ),
      );
}

// --- Empty and error states ----------------------------------------------------

/// Nothing here yet — and why, and what to do about it.
class EmptyState extends StatelessWidget {
  const EmptyState({super.key, required this.icon, required this.title, required this.body});
  final IconData icon;
  final String title;
  final String body;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 32, vertical: 48),
      child: Column(
        children: [
          Icon(icon, size: 40, color: theme.disabledColor),
          const SizedBox(height: 12),
          Text(title, style: theme.textTheme.titleSmall, textAlign: TextAlign.center),
          const SizedBox(height: 4),
          Text(
            body,
            style: theme.textTheme.bodySmall
                ?.copyWith(color: theme.textTheme.bodySmall?.color?.withValues(alpha: 0.7)),
            textAlign: TextAlign.center,
          ),
        ],
      ),
    );
  }
}

/// A list that failed to load, with the way back.
///
/// A `ConsumerWidget` rather than taking `t` as a parameter, unlike [PocketCard]
/// next door — and the difference is worth naming so the inconsistency reads as
/// a choice. `PocketCard` is called from four places that all have `t` already;
/// `LoadFailed` is called from a dozen `error:` branches, several of them inside
/// `AsyncValue.when` closures where threading a parameter through means widening
/// a helper's signature purely to carry it. The retry label is the only string
/// it owns, so it fetches that one itself.
class LoadFailed extends ConsumerWidget {
  const LoadFailed({super.key, required this.message, this.onRetry});

  /// Already human — comes from `apiErrorMessage`, which reads the server's own
  /// message out of the error envelope. Not translated here because the string
  /// is the server's, and translating it would mean a second copy of every
  /// error message the API can produce.
  final String message;
  final VoidCallback? onRetry;

  @override
  Widget build(BuildContext context, WidgetRef ref) => Padding(
        padding: const EdgeInsets.all(24),
        child: Column(
          children: [
            Icon(Icons.error_outline_rounded, color: Theme.of(context).colorScheme.error),
            const SizedBox(height: 8),
            Text(message, textAlign: TextAlign.center),
            if (onRetry != null) ...[
              const SizedBox(height: 12),
              OutlinedButton(
                onPressed: onRetry,
                child: Text(ref.watch(tProvider)('action.retry')),
              ),
            ],
          ],
        ),
      );
}
