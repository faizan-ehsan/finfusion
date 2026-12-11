import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/api_client.dart';
import '../../core/growth_models.dart';
import '../../core/growth_repo.dart';
import '../../core/i18n/i18n.dart';
import '../../core/locale_provider.dart';
import '../../widgets/common.dart';
import '../../widgets/ui_kit.dart';
import '../money/m04_widgets.dart';

/// The agent app's frame (M07, P7.7; ADR-019 §5): the same sixteen pages as
/// the web portal, reached from a drawer, behind a gate. Someone without an
/// approved (or suspended) agent account sees the application and nothing
/// else; the network pages are only in a super-agent's drawer.
const agentNav = <(String, String, IconData, bool)>[
  ('/agent', 'g.agent.nav.home', Icons.home_outlined, false),
  ('/agent/cash-in', 'g.agent.nav.cashIn', Icons.south_rounded, false),
  ('/agent/cash-out', 'g.agent.nav.cashOut', Icons.north_rounded, false),
  ('/agent/float', 'g.agent.nav.float', Icons.account_balance_wallet_outlined, false),
  ('/agent/transactions', 'g.agent.nav.transactions', Icons.history_rounded, false),
  ('/agent/commissions', 'g.agent.nav.commissions', Icons.savings_outlined, false),
  ('/agent/customers', 'g.agent.nav.customers', Icons.people_outline, false),
  ('/agent/settlement', 'g.agent.nav.settlement', Icons.account_balance_outlined, false),
  ('/agent/network', 'g.agent.nav.network', Icons.hub_outlined, true),
  ('/agent/network/float', 'g.agent.nav.distribute', Icons.send_outlined, true),
  ('/agent/reports', 'g.agent.nav.reports', Icons.bar_chart_rounded, false),
  ('/agent/profile', 'g.agent.nav.profile', Icons.qr_code_2_rounded, false),
  ('/agent/security', 'g.agent.nav.security', Icons.shield_outlined, false),
  ('/agent/notifications', 'g.agent.nav.notifications', Icons.notifications_outlined, false),
  ('/agent/help', 'g.agent.nav.help', Icons.help_outline_rounded, false),
];

bool isOperating(AgentAccount? a) => a != null && (a.status == 'approved' || a.status == 'suspended');

/// A page of the agent app. [builder] receives the signed-in agent.
class AgentPage extends ConsumerWidget {
  const AgentPage({super.key, required this.title, required this.builder, this.onRefresh});

  final String title;
  final List<Widget> Function(BuildContext context, AgentAccount agent) builder;
  final Future<void> Function()? onRefresh;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    final me = ref.watch(agentMeProvider);
    final muted = Theme.of(context).textTheme.bodyMedium?.color?.withValues(alpha: 0.7);
    final agent = me.valueOrNull?.agent;
    final isSuper = agent?.kind == 'super_agent';
    return Scaffold(
      appBar: AppBar(
        title: Text(title),
        backgroundColor: Colors.transparent,
        actions: const [LanguageToggle(), ThemeToggle(), SizedBox(width: 8)],
      ),
      drawer: Drawer(
        child: SafeArea(
          child: ListView(children: [
            ListTile(
              title: Text(agent?.businessName ?? t('g.agent.untitled'), style: const TextStyle(fontWeight: FontWeight.w700)),
              subtitle: Text(agent?.agentCode ?? '', textDirection: TextDirection.ltr),
            ),
            const Divider(),
            for (final (path, label, icon, superOnly) in agentNav)
              if (!superOnly || isSuper)
                ListTile(
                  key: Key('agent-nav-${path.replaceAll('/', '-')}'),
                  leading: Icon(icon),
                  title: Text(t(label)),
                  onTap: () {
                    Navigator.of(context).pop();
                    context.go(path);
                  },
                ),
            const Divider(),
            ListTile(
              leading: const Icon(Icons.swap_horiz_rounded),
              title: Text(t('g.agent.nav.personal')),
              onTap: () => context.go('/home'),
            ),
          ]),
        ),
      ),
      // The screens doc's bottom nav — Home, Cash, Customers, Reports, Menu —
      // once the counter is operating; Menu opens the drawer with every page.
      bottomNavigationBar: isOperating(agent) ? const AgentBottomNav() : null,
      body: AuroraBackground(
        intensity: 0.5,
        child: SafeArea(
          child: me.when(
            loading: () => const Center(child: CircularProgressIndicator()),
            error: (e, _) => LoadFailed(message: apiErrorMessage(e), onRetry: () => ref.invalidate(agentMeProvider)),
            data: (m) {
              if (!isOperating(m.agent)) {
                return ListView(padding: const EdgeInsets.all(24), children: [
                  Text(t('g.onboard.title'), style: const TextStyle(fontSize: 20, fontWeight: FontWeight.w800)),
                  const SizedBox(height: 8),
                  Text(t('g.onboard.intro'), style: TextStyle(color: muted)),
                  const SizedBox(height: 16),
                  GradientButton(label: t('g.onboard.title'), onPressed: () => context.go('/agent/onboarding')),
                ]);
              }
              final list = ListView(
                physics: const AlwaysScrollableScrollPhysics(),
                padding: const EdgeInsets.fromLTRB(16, 8, 16, 32),
                children: [
                  if (m.agent!.status == 'suspended')
                    Padding(
                      padding: const EdgeInsets.only(bottom: 12),
                      child: ErrorBanner(t('g.agent.suspendedBanner')),
                    ),
                  ...builder(context, m.agent!),
                ],
              );
              return RefreshIndicator(
                onRefresh: () async {
                  ref.invalidate(agentMeProvider);
                  await onRefresh?.call();
                },
                child: list,
              );
            },
          ),
        ),
      ),
    );
  }
}

/// The agent app's bottom nav (merchant-agent-landing.md: "Bottom nav (Home,
/// Cash, Customers, Reports, Menu)"). Cash covers cash-in and cash-out; Menu
/// opens the drawer, where every other page is.
const agentTabs = <(String, String, IconData)>[
  ('/agent', 'g.agent.nav.home', Icons.home_outlined),
  ('/agent/cash-in', 'g.agent.nav.cash', Icons.payments_outlined),
  ('/agent/customers', 'g.agent.nav.customers', Icons.people_outline),
  ('/agent/reports', 'g.agent.nav.reports', Icons.bar_chart_rounded),
  ('', 'g.agent.nav.menu', Icons.menu_rounded),
];

int agentTabFor(String path) {
  // No route to read (a screen shown outside the router) reads as home.
  if (path.isEmpty || path == '/agent') return 0;
  if (path.startsWith('/agent/cash-')) return 1;
  if (path.startsWith('/agent/customers')) return 2;
  if (path.startsWith('/agent/reports')) return 3;
  return 4;
}

class AgentBottomNav extends ConsumerWidget {
  const AgentBottomNav({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    String path;
    try {
      path = GoRouterState.of(context).uri.path;
    } catch (_) {
      path = '';
    }
    return NavigationBar(
      key: const Key('agent-bottom-nav'),
      selectedIndex: agentTabFor(path),
      labelBehavior: NavigationDestinationLabelBehavior.alwaysShow,
      onDestinationSelected: (i) {
        final target = agentTabs[i].$1;
        if (target.isEmpty) {
          Scaffold.of(context).openDrawer();
        } else {
          context.go(target);
        }
      },
      destinations: [
        for (final (_, label, icon) in agentTabs) NavigationDestination(icon: Icon(icon), label: t(label)),
      ],
    );
  }
}

/// One operation in a list, as the agent reads it.
class AgentTxRow extends ConsumerWidget {
  const AgentTxRow(this.tx, {super.key});
  final AgentTx tx;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final t = ref.watch(tProvider);
    final sign = tx.direction == 'in' ? '+' : '−';
    return Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: GlassCard(
        padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
        child: Row(children: [
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text(t('g.tx.kind.${tx.kind}'), style: const TextStyle(fontWeight: FontWeight.w600)),
              Text('${tx.customerLabel ?? ''}${tx.customerLabel != null ? ' · ' : ''}${shortDate(tx.createdAt)}',
                  style: const TextStyle(fontSize: 12)),
            ]),
          ),
          Column(crossAxisAlignment: CrossAxisAlignment.end, children: [
            Text('$sign${money(tx.amount, asset: 'PKR')}',
                style: TextStyle(fontWeight: FontWeight.w700, color: tx.direction == 'in' ? Colors.green.shade600 : null)),
            const SizedBox(height: 4),
            _MiniStatus(tx.status),
          ]),
        ]),
      ),
    );
  }
}

class _MiniStatus extends ConsumerWidget {
  const _MiniStatus(this.status);
  final String status;
  @override
  Widget build(BuildContext context, WidgetRef ref) => Text(ref.watch(tProvider)('g.status.$status'), style: const TextStyle(fontSize: 11));
}
