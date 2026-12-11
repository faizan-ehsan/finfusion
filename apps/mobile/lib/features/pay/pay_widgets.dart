import 'dart:async';

import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/api_client.dart';
import '../../core/i18n/i18n.dart';
import '../../core/payments_models.dart';
import '../../core/payments_repo.dart';
import '../../widgets/ui_kit.dart';

/// Shared pieces for the Pay screens — the picker, money, status and timeline.
///
/// These live together because three screens need the picker and five need the
/// status pill; a copy in each would be five places to fix when a status is
/// added, which is how a `returned` transfer ends up rendering as grey "unknown"
/// on one screen and red "failed" on another.

/// Two letters in a circle, tolerant of a missing name.
///
/// Deliberately total: the web version of this threw on a null name and took the
/// whole send screen down to a blank page. A helper that draws initials should
/// degrade to drawing nothing.
String initialsOf(String? name) {
  final parts = (name ?? '').trim().split(RegExp(r'\s+')).where((p) => p.isNotEmpty);
  if (parts.isEmpty) return '?';
  return parts.take(2).map((p) => p[0].toUpperCase()).join();
}

class Avatar extends StatelessWidget {
  const Avatar(this.name, {super.key, this.radius = 22});
  final String? name;
  final double radius;

  @override
  Widget build(BuildContext context) {
    final primary = Theme.of(context).colorScheme.primary;
    return CircleAvatar(
      radius: radius,
      backgroundColor: primary.withValues(alpha: 0.12),
      child: Text(
        initialsOf(name),
        style: TextStyle(fontWeight: FontWeight.w700, color: primary, fontSize: radius * 0.62),
      ),
    );
  }
}

/// A money figure. Always `Directionality.ltr` — see the note below.
class Money extends StatelessWidget {
  const Money(this.amount, this.asset, {super.key, this.direction, this.size = 16});
  final String amount, asset;

  /// 'in' or 'out'; null for a plain figure with no sign.
  final String? direction;
  final double size;

  @override
  Widget build(BuildContext context) {
    final sign = direction == 'out' ? '−' : direction == 'in' ? '+' : '';
    final green = Theme.of(context).brightness == Brightness.dark
        ? const Color(0xFF34D399)
        : const Color(0xFF059669);
    // An LTR island. In Urdu the bidi algorithm moves a leading `+` or `−` to
    // the far end of the number it belongs to — "+22.50 USD" renders as
    // "USD 22.50+" — and on a transaction list the sign is the difference
    // between money arriving and money leaving. The web app shipped that bug.
    return Directionality(
      textDirection: TextDirection.ltr,
      child: Text.rich(
        TextSpan(children: [
          TextSpan(text: '$sign$amount'),
          TextSpan(
            text: ' $asset',
            style: TextStyle(fontWeight: FontWeight.w500, fontSize: size * 0.8),
          ),
        ]),
        style: TextStyle(
          fontSize: size,
          fontWeight: FontWeight.w700,
          fontFeatures: const [FontFeature.tabularFigures()],
          color: direction == 'in' ? green : null,
        ),
      ),
    );
  }
}

/// One coloured pill per status, defined once so the five screens agree.
class StatusPill extends ConsumerWidget {
  const StatusPill(this.status, {super.key});
  final String status;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    final dark = Theme.of(context).brightness == Brightness.dark;
    // The activity feed's status words (`act.status.*`), so a pill reads the
    // same on every screen and in both languages. It used to capitalise the
    // raw value, which put "Pending" inside the Urdu app (Phase 0–7 audit).
    final key = 'act.status.${status.toLowerCase()}';
    final word = en.containsKey(key) ? t(key) : status;
    final (Color fg, String label) = switch (status.toLowerCase()) {
      'settled' || 'paid' || 'completed' || 'active' => (
          dark ? const Color(0xFF34D399) : const Color(0xFF059669),
          word,
        ),
      'pending' || 'processing' || 'initiated' || 'partial' => (
          dark ? const Color(0xFFFBBF24) : const Color(0xFFB45309),
          word,
        ),
      'failed' || 'returned' || 'cancelled' || 'declined' || 'expired' => (
          dark ? const Color(0xFFF87171) : const Color(0xFFDC2626),
          word,
        ),
      _ => (Theme.of(context).textTheme.bodyMedium!.color!, word),
    };
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
      decoration: BoxDecoration(
        color: fg.withValues(alpha: 0.12),
        borderRadius: BorderRadius.circular(999),
      ),
      child: Text(label, style: TextStyle(fontSize: 11, fontWeight: FontWeight.w700, color: fg)),
    );
  }
}

/// A vertical progress trail — used by transfer status and request detail.
class PayTimeline extends StatelessWidget {
  const PayTimeline({super.key, required this.steps});

  /// `(label, when, done, current)`.
  final List<(String, String?, bool, bool)> steps;

  @override
  Widget build(BuildContext context) {
    final primary = Theme.of(context).colorScheme.primary;
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.6);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        for (var i = 0; i < steps.length; i++)
          IntrinsicHeight(
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Column(
                  children: [
                    Container(
                      width: 20,
                      height: 20,
                      decoration: BoxDecoration(
                        shape: BoxShape.circle,
                        color: steps[i].$3 ? primary : primary.withValues(alpha: 0.15),
                      ),
                      child: steps[i].$3
                          ? const Icon(Icons.check, size: 13, color: Colors.white)
                          : null,
                    ),
                    if (i != steps.length - 1)
                      Expanded(
                        child: Container(width: 2, color: primary.withValues(alpha: 0.15)),
                      ),
                  ],
                ),
                const SizedBox(width: 12),
                Padding(
                  padding: EdgeInsets.only(bottom: i == steps.length - 1 ? 0 : 18),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        steps[i].$1,
                        style: TextStyle(
                          fontWeight: steps[i].$4 ? FontWeight.w700 : FontWeight.w600,
                        ),
                      ),
                      if (steps[i].$2 != null)
                        Text(steps[i].$2!, style: TextStyle(fontSize: 12, color: muted)),
                    ],
                  ),
                ),
              ],
            ),
          ),
      ],
    );
  }
}

/// Picks who to pay: saved people, or a typed handle resolved to a real name.
///
/// ## Resolution happens before confirmation, deliberately
///
/// A handle becomes a *named person* the moment typing stops, and that name is
/// what gets confirmed. It is the same idea as a bank title fetch: the failure
/// it prevents is a mistyped handle becoming an irreversible payment, and no
/// amount of care at the confirm step recovers from confirming an identifier you
/// cannot read.
///
/// Debounced rather than fired per keystroke — every keystroke would be a request
/// the server has to rate-limit, and an in-flight lookup for `@ayes` is worthless
/// the moment `@ayesha` exists.
class RecipientPicker extends ConsumerStatefulWidget {
  const RecipientPicker({super.key, required this.onPick, this.onScan});
  final void Function(ResolvedRecipient recipient, String handle) onPick;
  final VoidCallback? onScan;

  @override
  ConsumerState<RecipientPicker> createState() => _RecipientPickerState();
}

class _RecipientPickerState extends ConsumerState<RecipientPicker> {
  final _handle = TextEditingController();
  Timer? _debounce;
  bool _resolving = false;
  ResolvedRecipient? _resolved;
  String? _error;

  @override
  void dispose() {
    _debounce?.cancel();
    _handle.dispose();
    super.dispose();
  }

  void _onTyped(String value) {
    _debounce?.cancel();
    setState(() {
      _resolved = null;
      _error = null;
    });
    final v = value.trim();
    if (v.length < 3) return;

    _debounce = Timer(const Duration(milliseconds: 350), () async {
      setState(() => _resolving = true);
      try {
        final r = await ref.read(paymentsRepoProvider).resolve(v);
        if (mounted) setState(() => _resolved = r);
      } catch (e) {
        if (mounted) {
          // A 404 here means "no such account", which is worth saying plainly.
          // Anything else is a failure to *ask*, and telling someone their
          // friend does not exist because the network blipped is worse than
          // saying the lookup failed.
          final notFound = e is DioException && e.response?.statusCode == 404;
          setState(() => _error = notFound ? ref.read(tProvider)('mp.pk.noMatch') : apiErrorMessage(e));
        }
      } finally {
        if (mounted) setState(() => _resolving = false);
      }
    });
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final people = ref.watch(contactsProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.6);

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        GlassField(
          controller: _handle,
          ltr: true,
          label: t('mp.pk.handle'),
          icon: Icons.alternate_email_rounded,
          onChanged: _onTyped,
          suffix: widget.onScan == null
              ? null
              : IconButton(
                  icon: const Icon(Icons.qr_code_scanner_rounded),
                  tooltip: t('mp.pk.scan'),
                  onPressed: widget.onScan,
                ),
        ),

        if (_resolving) ...[
          const SizedBox(height: 12),
          Row(children: [
            const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2)),
            const SizedBox(width: 10),
            Text(t('mp.pk.looking'), style: TextStyle(fontSize: 12, color: muted)),
          ]),
        ],

        if (_error != null) ...[
          const SizedBox(height: 12),
          Text(_error!, style: const TextStyle(fontSize: 12, color: Color(0xFFDC2626))),
        ],

        if (_resolved != null) ...[
          const SizedBox(height: 12),
          GlassCard(
            padding: const EdgeInsets.all(14),
            onTap: () => widget.onPick(_resolved!, _handle.text.trim()),
            child: Row(children: [
              Avatar(_resolved!.displayName),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(_resolved!.displayName, style: const TextStyle(fontWeight: FontWeight.w700)),
                    Text(
                      _resolved!.tag == null ? _handle.text.trim() : '@${_resolved!.tag}',
                      style: TextStyle(fontSize: 12, color: muted),
                    ),
                  ],
                ),
              ),
              const Icon(Icons.arrow_forward_rounded, size: 18),
            ]),
          ),
        ],

        const SizedBox(height: 20),
        people.when(
          loading: () => const Center(child: Padding(padding: EdgeInsets.all(20), child: CircularProgressIndicator())),
          error: (_, __) => Text(t('mp.pk.contactsFailed'), style: TextStyle(fontSize: 12, color: muted)),
          data: (list) => list.isEmpty
              ? _Empty(muted: muted)
              : Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      t('mp.pk.saved'),
                      style: TextStyle(fontSize: 10, letterSpacing: 1.1, fontWeight: FontWeight.w700, color: muted),
                    ),
                    const SizedBox(height: 8),
                    for (final c in list) _PersonRow(person: c, onPick: widget.onPick, muted: muted),
                  ],
                ),
        ),
      ],
    );
  }
}

/// A `@tag`, email or phone, always laid out left to right.
///
/// In an Urdu layout `@bilal` rendered as `bilal@`. The `@` is a neutral
/// character by the Unicode bidi algorithm, so at the start of a Latin run
/// inside an RTL paragraph it takes the paragraph's direction and gets reordered
/// to the far end. The result is not a cosmetic slip: the tag shown is not the
/// tag you would type back, on the screen whose entire job is choosing who gets
/// the money.
///
/// Same reasoning as `Money` and the IBAN rows — an identifier is not prose, and
/// nothing about it should mirror. `trailing` carries the prose part (" · 11
/// payments") so it can stay outside the forced run and mirror normally.
class Handle extends StatelessWidget {
  const Handle(this.handle, {super.key, this.trailing, this.muted, this.fontSize = 12});
  final String handle;
  final String? trailing;
  final Color? muted;
  final double fontSize;

  @override
  Widget build(BuildContext context) {
    final style = TextStyle(fontSize: fontSize, color: muted);
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        Flexible(
          child: Directionality(
            textDirection: TextDirection.ltr,
            child: Text(handle, style: style, overflow: TextOverflow.ellipsis),
          ),
        ),
        if (trailing != null) Text(trailing!, style: style),
      ],
    );
  }
}

class _PersonRow extends ConsumerWidget {
  const _PersonRow({required this.person, required this.onPick, this.muted});
  final Counterparty person;
  final void Function(ResolvedRecipient, String) onPick;
  final Color? muted;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    // Someone with no @tag cannot be addressed from here: the send API takes a
    // handle, and `resolve` deliberately never hands back the email or phone
    // that found them (it would make the endpoint a lookup oracle). Rather than
    // offer a tap that 404s, the row says so and stays disabled.
    final payable = person.tag != null;
    return Opacity(
      opacity: payable ? 1 : 0.5,
      child: ListTile(
        contentPadding: EdgeInsets.zero,
        leading: Avatar(person.displayName),
        title: Text(person.displayName, style: const TextStyle(fontWeight: FontWeight.w600)),
        subtitle: payable
            ? Handle(
                '@${person.tag}',
                trailing: person.count > 0
                    ? (person.count == 1 ? t('mp.pk.payments1') : t('mp.pk.paymentsN', {'count': person.count}))
                    : null,
                muted: muted,
              )
            : Text(
                t('mp.pk.noTag'),
                style: TextStyle(fontSize: 12, color: muted),
              ),
        trailing: person.favorite ? const Icon(Icons.star_rounded, size: 18, color: Color(0xFFF59E0B)) : null,
        onTap: !payable
            ? null
            : () => onPick(
                  ResolvedRecipient(
                    userId: person.userId,
                    displayName: person.displayName,
                    tag: person.tag,
                    matchedOn: 'tag',
                  ),
                  '@${person.tag}',
                ),
      ),
    );
  }
}

class _Empty extends ConsumerWidget {
  const _Empty({this.muted});
  final Color? muted;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    return Column(children: [
      Icon(Icons.person_outline_rounded, size: 32, color: muted),
      const SizedBox(height: 8),
      Text(t('mp.pk.none'), style: TextStyle(fontWeight: FontWeight.w600, color: muted)),
      const SizedBox(height: 2),
      Text(
        t('mp.pk.noneBody'),
        textAlign: TextAlign.center,
        style: TextStyle(fontSize: 12, color: muted),
      ),
    ]);
  }
}
