import 'package:flutter_test/flutter_test.dart';

import 'package:finfusion/features/agent/agent_widgets.dart';

/// The agent app's bottom nav (merchant-agent-landing.md: "Home, Cash,
/// Customers, Reports, Menu") lights the tab for the page you are on; every
/// other page is under Menu.
void main() {
  test('each page lights its tab', () {
    expect(agentTabs.length, 5);
    expect(agentTabFor('/agent'), 0);
    expect(agentTabFor(''), 0);
    expect(agentTabFor('/agent/cash-in'), 1);
    expect(agentTabFor('/agent/cash-out'), 1);
    expect(agentTabFor('/agent/customers'), 2);
    expect(agentTabFor('/agent/reports'), 3);
    for (final other in ['/agent/float', '/agent/settlement', '/agent/network', '/agent/profile', '/agent/help']) {
      expect(agentTabFor(other), 4, reason: other);
    }
    // Menu has no page of its own: it opens the drawer.
    expect(agentTabs.last.$1, isEmpty);
  });
}
