import 'package:dio/dio.dart' show DioException;
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/api_client.dart';
import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../widgets/common.dart';
import '../../widgets/step_up_sheet.dart';
import '../../widgets/ui_kit.dart';
import '../money/m04_widgets.dart';

/// The building blocks of the Grow tab and the agent app (M07, P7.7).
///
/// One frame for every page — a back arrow, the title, the language and theme
/// toggles, pull to refresh — so the twenty-three screens of this phase look
/// like one app, and the step-up and error handling every money action needs
/// lives in one place rather than twenty-three.

/// A page of the Grow tab or the agent app.
class GrowPage extends ConsumerWidget {
  const GrowPage({
    super.key,
    required this.title,
    required this.children,
    this.back = '/grow',
    this.intro,
    this.onRefresh,
    this.actions = const [],
  });

  final String title;
  final String back;
  final String? intro;
  final List<Widget> children;
  final Future<void> Function()? onRefresh;
  final List<Widget> actions;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final list = ListView(
      physics: const AlwaysScrollableScrollPhysics(),
      padding: const EdgeInsets.fromLTRB(16, 8, 16, 32),
      children: [
        if (intro != null) ...[
          Text(intro!, style: TextStyle(fontSize: 13, color: muted)),
          const SizedBox(height: 16),
        ],
        ...children,
      ],
    );
    return Scaffold(
      appBar: AppBar(
        leading: BackButton(onPressed: () => context.go(back)),
        title: Text(title),
        backgroundColor: Colors.transparent,
        actions: [...actions, const LanguageToggle(), const ThemeToggle(), const SizedBox(width: 8)],
      ),
      body: AuroraBackground(
        intensity: 0.5,
        child: SafeArea(
          child: onRefresh == null ? list : RefreshIndicator(onRefresh: onRefresh!, child: list),
        ),
      ),
    );
  }
}

/// `AsyncValue` as a list of widgets: a spinner, the failure with a retry, or the data.
List<Widget> asyncList<T>(AsyncValue<T> v, VoidCallback retry, List<Widget> Function(T) data) => v.when(
      loading: () => [const Padding(padding: EdgeInsets.all(40), child: Center(child: CircularProgressIndicator()))],
      error: (e, _) => [LoadFailed(message: apiErrorMessage(e), onRetry: retry)],
      data: data,
    );

/// A heading over a group.
class SectionLabel extends StatelessWidget {
  const SectionLabel(this.text, {super.key});
  final String text;

  @override
  Widget build(BuildContext context) {
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    return Padding(
      padding: const EdgeInsets.only(top: 16, bottom: 8),
      child: Text(text.toUpperCase(),
          style: TextStyle(fontSize: 11, letterSpacing: 1.1, fontWeight: FontWeight.w700, color: muted)),
    );
  }
}

/// A status in the reader's language, with a colour.
class StatusChip extends ConsumerWidget {
  const StatusChip(this.status, {super.key});
  final String status;

  static const _good = {'approved', 'posted', 'active', 'paid', 'repaid', 'recovered', 'rewarded', 'claimed'};
  static const _bad = {'failed', 'rejected', 'suspended', 'expired', 'canceled', 'overdue', 'defaulted', 'written_off'};

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    final key = 'g.status.$status';
    final label = t(key);
    final scheme = Theme.of(context).colorScheme;
    final color = _good.contains(status)
        ? Colors.green.shade600
        : _bad.contains(status)
            ? scheme.error
            : Colors.orange.shade700;
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
      decoration: BoxDecoration(color: color.withValues(alpha: 0.12), borderRadius: BorderRadius.circular(999)),
      child: Text(label == key ? status.replaceAll('_', ' ') : label,
          style: TextStyle(fontSize: 11, fontWeight: FontWeight.w700, color: color)),
    );
  }
}

/// A labelled number in a small card.
class StatTile extends StatelessWidget {
  const StatTile({super.key, required this.label, required this.value, this.hint});
  final String label;
  final String value;
  final String? hint;

  @override
  Widget build(BuildContext context) {
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    return GlassCard(
      padding: const EdgeInsets.all(14),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Text(label, style: TextStyle(fontSize: 12, color: muted)),
        const SizedBox(height: 4),
        Text(value, style: const TextStyle(fontSize: 18, fontWeight: FontWeight.w800)),
        if (hint != null) ...[
          const SizedBox(height: 2),
          Text(hint!, style: TextStyle(fontSize: 11, color: muted)),
        ],
      ]),
    );
  }
}

/// Two [StatTile]s, or any two widgets, side by side.
class TwoUp extends StatelessWidget {
  const TwoUp(this.a, this.b, {super.key});
  final Widget a;
  final Widget b;

  @override
  Widget build(BuildContext context) => Padding(
        padding: const EdgeInsets.only(bottom: 10),
        child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Expanded(child: a),
          const SizedBox(width: 10),
          Expanded(child: b),
        ]),
      );
}

/// A progress bar with its numbers said aloud.
class ProgressLine extends StatelessWidget {
  const ProgressLine({super.key, required this.value, required this.max, required this.label});
  final double value;
  final double max;
  final String label;

  @override
  Widget build(BuildContext context) {
    final f = max <= 0 ? 0.0 : (value / max).clamp(0.0, 1.0);
    return Semantics(
      label: label,
      value: '${(f * 100).round()}%',
      child: ClipRRect(
        borderRadius: BorderRadius.circular(99),
        child: LinearProgressIndicator(value: f, minHeight: 8),
      ),
    );
  }
}

/// A row in a list: a title, a line under it, and something on the end.
class LineItem extends StatelessWidget {
  const LineItem({super.key, required this.title, this.subtitle, this.trailing, this.onTap, this.icon});
  final String title;
  final String? subtitle;
  final Widget? trailing;
  final VoidCallback? onTap;
  final IconData? icon;

  @override
  Widget build(BuildContext context) => Padding(
        padding: const EdgeInsets.only(bottom: 8),
        child: GlassCard(
          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
          onTap: onTap,
          child: Row(children: [
            if (icon != null) ...[Icon(icon, size: 22), const SizedBox(width: 12)],
            Expanded(
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text(title, style: const TextStyle(fontWeight: FontWeight.w600)),
                if (subtitle != null)
                  Text(subtitle!,
                      style: TextStyle(fontSize: 12, color: Theme.of(context).textTheme.bodySmall?.color?.withValues(alpha: 0.7))),
              ]),
            ),
            if (trailing != null) trailing!,
          ]),
        ),
      );
}

/// Rupees, grouped: "1,250.00 PKR".
String pkr(String amount) => money(amount, asset: 'PKR');

/// Money as typed: digits and at most two decimals, more than zero.
bool isAmount(String v) => RegExp(r'^\d{1,13}(\.\d{1,2})?$').hasMatch(v.trim()) && (double.tryParse(v.trim()) ?? 0) > 0;

/// True when the service asked for a fresh step-up before it would act.
bool needsStepUp(Object e) {
  if (e is! DioException) return false;
  final data = e.response?.data;
  return data is Map && data['error'] is Map && (data['error'] as Map)['code'] == 'step_up_required';
}

/// Runs a money action; when the server asks for a step-up, shows the sheet and
/// runs it once more after the person has confirmed it is them. Returns the
/// error text, or null when it worked.
Future<String?> guarded(BuildContext context, WidgetRef ref, String reason, Future<void> Function() action) async {
  try {
    await action();
    return null;
  } catch (e) {
    if (!needsStepUp(e)) return apiErrorMessage(e);
    if (!context.mounted) return null;
    final ok = await showStepUpSheet(context, ref, reason: reason);
    if (!ok) return null;
    try {
      await action();
      return null;
    } catch (e2) {
      return apiErrorMessage(e2);
    }
  }
}

/// A message under a form: green when it worked, red when it did not.
class FormMessage extends StatelessWidget {
  const FormMessage({super.key, required this.text, required this.ok});
  final String text;
  final bool ok;

  @override
  Widget build(BuildContext context) => Padding(
        padding: const EdgeInsets.only(top: 10),
        child: Text(text,
            style: TextStyle(color: ok ? Colors.green.shade600 : Theme.of(context).colorScheme.error, fontSize: 13)),
      );
}

/// The translator, for widgets that only need it once.
Translator tOf(WidgetRef ref) => ref.read(tProvider);
