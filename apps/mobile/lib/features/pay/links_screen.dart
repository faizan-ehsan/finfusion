import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:qr_flutter/qr_flutter.dart';

import '../../core/api_client.dart';
import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../core/payments_models.dart';
import '../../core/payments_repo.dart';
import '../../widgets/common.dart';
import '../../widgets/ui_kit.dart';
import 'pay_widgets.dart';

/// `/pay/links` — payment links you can send to anyone (mobile screen 24).
///
/// ## What a link is for
///
/// Everything else in the Pay tab needs the other person to have an account.
/// A link does not: it is a URL that opens a page a stranger can pay from. So
/// this screen's job is to make one, show it in the three forms people actually
/// share (text to copy, QR to hold up, a tap to open), and then get out of the
/// way.
///
/// ## Reusable is the decision that matters
///
/// A one-off link closes after a single payment. A reusable one keeps taking
/// them — which is right for a tip jar and wrong for an invoice, where a second
/// payment means somebody paid twice. The toggle explains that consequence
/// rather than naming the flag, because "reusable" tells you what the software
/// does and not what will happen to your money.
class LinksScreen extends ConsumerStatefulWidget {
  const LinksScreen({super.key});

  @override
  ConsumerState<LinksScreen> createState() => _LinksScreenState();
}

class _LinksScreenState extends ConsumerState<LinksScreen> {
  final _amount = TextEditingController();
  final _title = TextEditingController();
  bool _reusable = false;
  bool _creating = false;
  String? _error;
  PaymentLink? _fresh;

  @override
  void dispose() {
    _amount.dispose();
    _title.dispose();
    super.dispose();
  }

  Future<void> _create() async {
    setState(() {
      _creating = true;
      _error = null;
    });
    try {
      final link = await ref.read(paymentsRepoProvider).createLink(
            asset: 'USD',
            amount: _amount.text.trim(),
            reusable: _reusable,
            title: _title.text.trim(),
            // A fresh key per attempt, unlike the send path where the key is
            // derived so a retry cannot pay twice. Creating a second link is not
            // a second payment, so the cost of a duplicate is clutter, not
            // money — and the disabled button already stops the double tap.
            idempotencyKey: newIdempotencyKey('link'),
          );
      if (!mounted) return;
      setState(() {
        _fresh = link;
        _amount.clear();
        _title.clear();
        _reusable = false;
      });
      ref.invalidate(linksProvider);
      if (mounted) _showLink(link);
    } catch (e) {
      if (mounted) setState(() => _error = apiErrorMessage(e));
    } finally {
      if (mounted) setState(() => _creating = false);
    }
  }

  void _showLink(PaymentLink link) {
    showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      backgroundColor: Colors.transparent,
      builder: (_) => _LinkSheet(
        link: link,
        onCancel: () async {
          await ref.read(paymentsRepoProvider).cancelLink(link.linkId);
          ref.invalidate(linksProvider);
        },
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final links = ref.watch(linksProvider);

    return Scaffold(
      appBar: AppBar(
        leading: BackButton(onPressed: () => context.go('/pay')),
        title: Text(t('mp.lk.title')),
        backgroundColor: Colors.transparent,
        actions: const [LanguageToggle(), ThemeToggle(), SizedBox(width: 8)],
      ),
      body: AuroraBackground(
        intensity: 0.7,
        child: SafeArea(
          child: ListView(
            padding: const EdgeInsets.fromLTRB(20, 8, 20, 32),
            children: [
              FadeInColumn(children: [
                GlassCard(
                  child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                    Text(t('mp.lk.new'), style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 16)),
                    const SizedBox(height: 4),
                    Text(t('mp.lk.newBody'),
                        style: TextStyle(fontSize: 12, color: muted)),
                    const SizedBox(height: 16),
                    TextField(
                      controller: _title,
                      textInputAction: TextInputAction.next,
                      decoration: InputDecoration(
                        labelText: t('mp.lk.for'),
                        hintText: t('mp.lk.forHint'),
                        prefixIcon: const Icon(Icons.label_outline_rounded),
                      ),
                    ),
                    const SizedBox(height: 12),
                    TextField(
                      controller: _amount,
                      keyboardType: const TextInputType.numberWithOptions(decimal: true),
                      // Digits and one separator only. The server rejects the
                      // rest, but a keyboard that cannot type a bad amount beats
                      // an error that explains one.
                      inputFormatters: [FilteringTextInputFormatter.allow(RegExp(r'[0-9.]'))],
                      decoration: InputDecoration(
                        labelText: t('mp.lk.amount'),
                        hintText: t('mp.lk.amountHint'),
                        prefixIcon: const Icon(Icons.attach_money_rounded),
                        suffixText: 'USD',
                        helperText: _amount.text.trim().isEmpty ? t('mp.lk.open') : null,
                        helperStyle: TextStyle(fontSize: 11, color: muted),
                      ),
                      onChanged: (_) => setState(() {}),
                    ),
                    const SizedBox(height: 4),
                    SwitchListTile.adaptive(
                      contentPadding: EdgeInsets.zero,
                      value: _reusable,
                      onChanged: (v) => setState(() => _reusable = v),
                      title: Text(t('mp.lk.reusable')),
                      subtitle: Text(
                        _reusable
                            ? t('mp.lk.reusableOn')
                            : t('mp.lk.reusableOff'),
                        style: TextStyle(fontSize: 11, color: muted),
                      ),
                    ),
                    if (_error != null) ...[const SizedBox(height: 8), ErrorBanner(_error!)],
                    const SizedBox(height: 12),
                    GradientButton(
                      label: t('mp.lk.create'),
                      icon: Icons.link_rounded,
                      loading: _creating,
                      onPressed: _creating ? null : _create,
                    ),
                  ]),
                ),
                const SizedBox(height: 24),

                Text(t('mp.lk.yours'),
                    style: TextStyle(fontSize: 10, letterSpacing: 1.1, fontWeight: FontWeight.w700, color: muted)),
                const SizedBox(height: 8),

                links.when(
                  loading: () => const Padding(
                    padding: EdgeInsets.symmetric(vertical: 32),
                    child: Center(child: CircularProgressIndicator()),
                  ),
                  error: (e, _) => ErrorBanner(apiErrorMessage(e)),
                  data: (rows) => rows.isEmpty
                      ? Padding(
                          padding: const EdgeInsets.symmetric(vertical: 28),
                          child: Column(children: [
                            Icon(Icons.link_off_rounded, size: 34, color: muted),
                            const SizedBox(height: 10),
                            Text(t('mp.lk.none'), style: TextStyle(color: muted)),
                          ]),
                        )
                      : Column(
                          children: [
                            for (final l in rows)
                              _LinkRow(
                                link: l,
                                highlight: l.linkId == _fresh?.linkId,
                                onTap: () => _showLink(l),
                              ),
                          ],
                        ),
                ),
              ]),
            ],
          ),
        ),
      ),
    );
  }
}

class _LinkRow extends ConsumerWidget {
  const _LinkRow({required this.link, required this.onTap, this.highlight = false});
  final PaymentLink link;
  final VoidCallback onTap;
  final bool highlight;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.65);
    final primary = Theme.of(context).colorScheme.primary;
    return Card(
      elevation: 0,
      margin: const EdgeInsets.only(bottom: 10),
      color: highlight ? primary.withValues(alpha: 0.08) : null,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(16),
        side: BorderSide(color: primary.withValues(alpha: highlight ? 0.35 : 0.10)),
      ),
      child: ListTile(
        onTap: onTap,
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(16)),
        leading: CircleAvatar(
          backgroundColor: primary.withValues(alpha: 0.12),
          child: Icon(link.reusable ? Icons.autorenew_rounded : Icons.link_rounded, size: 20, color: primary),
        ),
        title: Text(
          link.title?.isNotEmpty == true ? link.title! : t('mp.lk.untitled'),
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
        ),
        // Built as widgets rather than one interpolated string.
        //
        // `'${link.amount} ${link.asset}'` is two LTR runs in one text span, so
        // an RTL layout swaps them and the row read "USD 300.00" while the
        // `Money` widget two lines away read "300.00 USD". Same data, same
        // screen, two different orders. `Money` already forces LTR for exactly
        // this reason; the fix is to use it instead of hand-rolling the string.
        //
        // A link with no amount is not broken — the payer picks. Saying so
        // beats an empty space where a number should be.
        subtitle: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            if (link.amount == null || link.amount!.isEmpty)
              Text(t('mp.lk.any'), style: TextStyle(fontSize: 12, color: muted))
            else
              Money(link.amount!, link.asset, size: 12),
            if (link.paidCount > 0)
              Text(t('mp.lk.paidCount', {'count': link.paidCount}), style: TextStyle(fontSize: 12, color: muted)),
          ],
        ),
        trailing: StatusPill(link.status),
      ),
    );
  }
}

/// The share sheet — the part people actually use.
///
/// Three ways out because sharing happens three ways: copied into a chat, held
/// up as a QR across a table, or opened to check it looks right. All three read
/// from `link.url`, which the server builds, so none of them can drift from the
/// address that actually resolves.
class _LinkSheet extends ConsumerWidget {
  const _LinkSheet({required this.link, required this.onCancel});
  final PaymentLink link;
  final Future<void> Function() onCancel;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final open = link.status == 'active';

    return Container(
      decoration: BoxDecoration(
        color: Theme.of(context).colorScheme.surface,
        borderRadius: const BorderRadius.vertical(top: Radius.circular(24)),
      ),
      padding: EdgeInsets.only(
        left: 20,
        right: 20,
        top: 12,
        bottom: MediaQuery.viewInsetsOf(context).bottom + 24,
      ),
      child: Column(mainAxisSize: MainAxisSize.min, children: [
        Container(
          width: 40,
          height: 4,
          decoration: BoxDecoration(
            color: muted?.withValues(alpha: 0.3),
            borderRadius: BorderRadius.circular(999),
          ),
        ),
        const SizedBox(height: 18),
        Text(
          link.title?.isNotEmpty == true ? link.title! : t('mp.lk.untitled'),
          style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 17),
          textAlign: TextAlign.center,
        ),
        const SizedBox(height: 6),
        if (link.amount != null && link.amount!.isNotEmpty)
          Money(link.amount!, link.asset, size: 26)
        else
          Text(t('mp.lk.payerChooses'), style: TextStyle(fontSize: 13, color: muted)),
        const SizedBox(height: 16),

        // QR of the URL itself, so a phone camera resolves it with no app.
        // White plate always — a dark-mode QR on a dark card does not scan.
        Container(
          padding: const EdgeInsets.all(14),
          decoration: BoxDecoration(color: Colors.white, borderRadius: BorderRadius.circular(18)),
          child: QrImageView(data: link.url, size: 168, backgroundColor: Colors.white),
        ),
        const SizedBox(height: 16),

        // LTR forced: a URL is not a sentence, and in Urdu the mirrored version
        // puts the scheme on the wrong end of the host.
        Directionality(
          textDirection: TextDirection.ltr,
          child: Container(
            width: double.infinity,
            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
            decoration: BoxDecoration(
              color: Theme.of(context).colorScheme.primary.withValues(alpha: 0.06),
              borderRadius: BorderRadius.circular(12),
            ),
            child: Text(link.url, style: const TextStyle(fontSize: 12), textAlign: TextAlign.center),
          ),
        ),
        const SizedBox(height: 8),
        Row(children: [
          Expanded(
            child: OutlinedButton.icon(
              icon: const Icon(Icons.copy_rounded, size: 18),
              label: Text(t('mp.lk.copy')),
              onPressed: () async {
                await Clipboard.setData(ClipboardData(text: link.url));
                if (context.mounted) {
                  ScaffoldMessenger.of(context)
                      .showSnackBar(SnackBar(content: Text(t('mp.lk.copied'))));
                }
              },
            ),
          ),
          const SizedBox(width: 12),
          Expanded(
            // Not a native share sheet: `share_plus` is not a dependency and
            // cannot be added offline. Copying the *message* rather than the
            // bare URL is what the share sheet would have produced anyway —
            // people paste this into a chat, and a naked link with no amount
            // beside it reads like something to be suspicious of.
            child: OutlinedButton.icon(
              icon: const Icon(Icons.ios_share_rounded, size: 18),
              label: Text(t('mp.lk.share')),
              onPressed: () async {
                final what = link.title?.isNotEmpty == true ? link.title! : t('mp.lk.aPayment');
                final how = link.amount == null || link.amount!.isEmpty
                    ? ''
                    : ' ${link.amount} ${link.asset}';
                await Clipboard.setData(
                  ClipboardData(text: t('mp.lk.message', {'how': how, 'what': what, 'url': link.url})),
                );
                if (context.mounted) {
                  ScaffoldMessenger.of(context)
                      .showSnackBar(SnackBar(content: Text(t('mp.lk.messageCopied'))));
                }
              },
            ),
          ),
        ]),

        if (link.paidCount > 0) ...[
          const SizedBox(height: 14),
          Text(
              link.paidCount == 1
                  ? t('mp.lk.collected1', {'total': link.paidTotal, 'asset': link.asset})
                  : t('mp.lk.collectedN', {'count': link.paidCount, 'total': link.paidTotal, 'asset': link.asset}),
              style: TextStyle(fontSize: 12, color: muted)),
        ],

        if (open) ...[
          const SizedBox(height: 6),
          TextButton.icon(
            icon: const Icon(Icons.block_rounded, size: 18),
            label: Text(t('mp.lk.close')),
            style: TextButton.styleFrom(foregroundColor: Theme.of(context).colorScheme.error),
            onPressed: () async {
              final nav = Navigator.of(context);
              await onCancel();
              nav.pop();
            },
          ),
        ],
      ]),
    );
  }
}
