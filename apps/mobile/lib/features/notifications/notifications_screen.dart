import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/api_client.dart';
import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../core/providers.dart';
import '../../live_notifications.dart' show routeForNotification;
import '../../widgets/common.dart';
import '../../widgets/ui_kit.dart';
import '../money/m04_widgets.dart';

/// One row of the inbox. Hand-written rather than generated: the notification
/// service's list route returns its table rows, not a declared view interface,
/// so there is nothing for `gen-dart-models.mjs` to read.
class InboxItem {
  const InboxItem({
    required this.id,
    required this.category,
    required this.title,
    required this.body,
    required this.read,
    required this.createdAt,
    required this.data,
  });

  final String id;
  final String category;
  final String title;
  final String body;
  final bool read;
  final String createdAt;
  final Map<String, dynamic> data;

  factory InboxItem.fromJson(Map<String, dynamic> j) => InboxItem(
        id: j['id'] as String,
        category: j['category'] as String? ?? 'general',
        title: j['title'] as String? ?? '',
        body: j['body'] as String? ?? '',
        read: j['read'] as bool? ?? false,
        createdAt: j['createdAt'] as String? ?? '',
        data: j['data'] is Map ? Map<String, dynamic>.from(j['data'] as Map) : const {},
      );
}

/// The inbox. `LiveNotifications` invalidates it on every event, so an open
/// inbox shows a new row the moment it arrives.
final notificationsProvider = FutureProvider<List<InboxItem>>((ref) async {
  final r = await ref.read(apiClientProvider).get('/notifications');
  return ((r['data'] as List?) ?? [])
      .map((e) => InboxItem.fromJson(Map<String, dynamic>.from(e as Map)))
      .toList();
});

/// `/notifications` — the notifications inbox (mobile screen 16).
///
/// "List, mark read, deep-link. Notes: push-linked." Built in P5.11: the P5
/// audit found the phone had live notifications arriving over the socket and
/// nowhere to see them afterwards — screen 16 was never built. Each row opens
/// what it is about, using the same routing the live snackbar uses, so a
/// 3-D Secure challenge opens the challenge and a purchase opens the purchase.
class NotificationsScreen extends ConsumerStatefulWidget {
  const NotificationsScreen({super.key});

  @override
  ConsumerState<NotificationsScreen> createState() => _NotificationsScreenState();
}

class _NotificationsScreenState extends ConsumerState<NotificationsScreen> {
  String? _category;
  String? _error;

  Future<void> _markAll() async {
    try {
      await ref.read(apiClientProvider).post('/notifications/read-all', body: {});
      ref.invalidate(notificationsProvider);
    } catch (e) {
      if (mounted) setState(() => _error = apiErrorMessage(e));
    }
  }

  Future<void> _open(InboxItem n) async {
    if (!n.read) {
      try {
        await ref.read(apiClientProvider).patch('/notifications/${n.id}/read');
        ref.invalidate(notificationsProvider);
      } catch (_) {
        // Marking read is a courtesy; failing to must not block the deep link.
      }
    }
    final route = routeForNotification('', n.data);
    if (route != null && mounted) context.go(route);
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final inbox = ref.watch(notificationsProvider);

    return Scaffold(
      appBar: AppBar(
        leading: BackButton(onPressed: () => context.go('/home')),
        title: Text(t('notifications.title')),
        backgroundColor: Colors.transparent,
        actions: const [LanguageToggle(), ThemeToggle(), SizedBox(width: 8)],
      ),
      body: AuroraBackground(
        intensity: 0.6,
        child: SafeArea(
          child: inbox.when(
            loading: () => const Center(child: CircularProgressIndicator()),
            error: (e, _) => Center(
              child: Padding(
                padding: const EdgeInsets.all(24),
                child: LoadFailed(
                  message: apiErrorMessage(e),
                  onRetry: () => ref.invalidate(notificationsProvider),
                ),
              ),
            ),
            data: (items) {
              final unread = items.where((n) => !n.read).length;
              final categories = items.map((n) => n.category).toSet().toList()..sort();
              final shown = _category == null ? items : items.where((n) => n.category == _category).toList();

              return RefreshIndicator(
                onRefresh: () async => ref.invalidate(notificationsProvider),
                child: ListView(
                  padding: const EdgeInsets.fromLTRB(20, 8, 20, 40),
                  physics: const AlwaysScrollableScrollPhysics(),
                  children: [
                    Row(children: [
                      Expanded(
                        child: Text(
                          unread > 0 ? t('notifications.unread', {'count': unread}) : t('notifications.caughtUp'),
                          style: TextStyle(fontSize: 13, color: muted),
                        ),
                      ),
                      if (unread > 0)
                        TextButton.icon(
                          onPressed: _markAll,
                          icon: const Icon(Icons.done_all_rounded, size: 18),
                          label: Text(t('notifications.markAll')),
                        ),
                    ]),
                    if (categories.length > 1) ...[
                      const SizedBox(height: 6),
                      Wrap(spacing: 8, runSpacing: 8, children: [
                        ChoiceChip(
                          label: Text(t('notifications.all')),
                          selected: _category == null,
                          onSelected: (_) => setState(() => _category = null),
                        ),
                        for (final c in categories)
                          ChoiceChip(
                            label: Text(t('notifications.category.$c')),
                            selected: _category == c,
                            onSelected: (_) => setState(() => _category = c),
                          ),
                      ]),
                    ],
                    if (_error != null) ...[const SizedBox(height: 10), ErrorBanner(_error!)],
                    const SizedBox(height: 12),
                    if (shown.isEmpty)
                      EmptyState(
                        icon: Icons.notifications_off_outlined,
                        title: t('notifications.empty'),
                        body: t('notifications.emptyBody'),
                      )
                    else
                      for (final n in shown)
                        Padding(
                          padding: const EdgeInsets.only(bottom: 8),
                          child: InkWell(
                            borderRadius: BorderRadius.circular(16),
                            onTap: () => _open(n),
                            child: GlassCard(
                              child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
                                Icon(
                                  n.category == 'security'
                                      ? Icons.shield_outlined
                                      : n.category == 'money'
                                          ? Icons.payments_outlined
                                          : Icons.notifications_none_rounded,
                                  color: Theme.of(context).colorScheme.primary,
                                ),
                                const SizedBox(width: 12),
                                Expanded(
                                  child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                                    Text(n.title,
                                        style: TextStyle(
                                            fontWeight: n.read ? FontWeight.w500 : FontWeight.w700)),
                                    const SizedBox(height: 2),
                                    Text(n.body, style: TextStyle(fontSize: 13, color: muted)),
                                  ]),
                                ),
                                if (!n.read)
                                  Container(
                                    width: 8,
                                    height: 8,
                                    margin: const EdgeInsets.only(top: 6),
                                    decoration: BoxDecoration(
                                      color: Theme.of(context).colorScheme.primary,
                                      shape: BoxShape.circle,
                                    ),
                                  ),
                              ]),
                            ),
                          ),
                        ),
                  ],
                ),
              );
            },
          ),
        ),
      ),
    );
  }
}
