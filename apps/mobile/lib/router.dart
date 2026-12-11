import 'package:flutter/foundation.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'core/providers.dart';
import 'features/onboarding/splash_screen.dart';
import 'features/onboarding/welcome_screen.dart';
import 'features/auth/login_screen.dart';
import 'features/settings/app_settings_screen.dart';
import 'features/settings/business_profile_screen.dart';
import 'features/settings/devices_screen.dart';
import 'features/settings/menu_screen.dart';
import 'features/settings/notification_prefs_screen.dart';
import 'features/settings/security_screen.dart';
import 'features/settings/verification_screen.dart';
import 'features/auth/signup_screen.dart';
import 'features/auth/set_password_screen.dart';
import 'features/auth/otp_screen.dart';
import 'features/auth/biometric_screen.dart';
import 'features/auth/forgot_password_screen.dart';
import 'features/auth/totp_screen.dart';
import 'features/profile/profile_screen.dart';
import 'features/wallets/wallets_screen.dart';
import 'features/wallets/wallet_detail_screen.dart';
import 'features/fx/convert_screen.dart';
import 'features/fx/rates_screen.dart';
import 'features/fx/alerts_screen.dart';
import 'features/pay/bank_transfer_screen.dart';
import 'features/pay/create_schedule_screen.dart';
import 'features/pay/links_screen.dart';
import 'features/pay/pay_hub_screen.dart';
import 'features/pay/scheduled_screen.dart';
import 'features/pay/transfer_status_screen.dart';
import 'features/pay/receive_screen.dart';
import 'features/pay/request_detail_screen.dart';
import 'features/pay/request_screen.dart';
import 'features/pay/scan_screen.dart';
import 'features/pay/send_screen.dart';
import 'features/bills/bill_pay_screen.dart';
import 'features/bills/bills_screen.dart';
import 'features/topup/topup_screen.dart';
import 'features/remit/remit_screen.dart';
import 'features/remit/remit_tracking_screen.dart';
import 'features/savings/savings_screen.dart';
import 'features/savings/pocket_detail_screen.dart';
import 'features/savings/create_pocket_screen.dart';
import 'features/cards/cards_screen.dart';
import 'features/cards/create_card_screen.dart';
import 'features/cards/card_detail_screen.dart';
import 'features/cards/card_controls_screen.dart';
import 'features/cards/card_order_screen.dart';
import 'features/cards/three_ds_screen.dart';
import 'features/cards/card_transaction_screen.dart';
import 'features/notifications/notifications_screen.dart';
import 'features/insights/insights_screen.dart';
import 'features/kyc/kyc_document_screen.dart';
import 'features/kyc/kyc_liveness_screen.dart';
import 'features/kyc/kyc_review_screen.dart';
import 'features/home/home_screen.dart';
import 'features/activity/activity_screen.dart';
import 'features/activity/transaction_screen.dart';
import 'features/business/checkout_screen.dart';
import 'features/business/dispute_screen.dart';
import 'features/business/disputes_screen.dart';
import 'features/business/invoice_screen.dart';
import 'features/business/offer_screen.dart';
import 'features/business/pay_link_screen.dart';
import 'features/business/saved_businesses_screen.dart';
import 'features/grow/grow_hub_screen.dart';
import 'features/grow/rewards_screen.dart';
import 'features/grow/missions_screen.dart';
import 'features/grow/referrals_screen.dart';
import 'features/grow/loans_screen.dart';
import 'features/grow/loan_detail_screen.dart';
import 'features/grow/statements_screen.dart';
import 'features/agent/agent_onboarding_screen.dart';
import 'features/agent/agent_home_screen.dart';
import 'features/agent/agent_cash_screen.dart';
import 'features/agent/agent_money_screens.dart';
import 'features/agent/agent_more_screens.dart';
import 'features/business/subscription_screen.dart';
import 'features/business/subscriptions_screen.dart';

/// Routes reachable without a session. Everything else is behind the guard.
///
/// `/set-password` and `/verify-otp` are public on purpose: they are steps *in*
/// signing up, so requiring a session to reach them would deadlock enrolment.
const _public = <String>{
  '/splash',
  '/welcome',
  '/login',
  '/signup',
  '/set-password',
  '/verify-otp',
  '/forgot-password',
};

/// Re-runs `redirect` when the session changes.
///
/// Without this, signing in leaves the router's last decision standing and the
/// user sits on `/login` looking at a form they have already completed.
class _AuthRefresh extends ChangeNotifier {
  _AuthRefresh(Ref ref) {
    _sub = ref.listen<AuthState>(authControllerProvider, (_, __) => notifyListeners());
  }
  late final ProviderSubscription<AuthState> _sub;

  @override
  void dispose() {
    _sub.close();
    super.dispose();
  }
}

final routerProvider = Provider<GoRouter>((ref) {
  final refresh = _AuthRefresh(ref);
  ref.onDispose(refresh.dispose);

  return GoRouter(
    initialLocation: '/splash',
    refreshListenable: refresh,

    // --- The session guard ---------------------------------------------------
    //
    // Only the splash screen used to call `hydrate()`, so it was the only way a
    // token ever reached the Dio client. Open the app *anywhere else* — a
    // notification deep link, a shared payment link, a refresh of the web build
    // — and every request went out unauthenticated. `/pay/receive` answered by
    // printing "Missing bearer token" at the user, which is a stack trace
    // wearing a banner, and `/pay/send` degraded to "Could not load your
    // contacts" as though the network were at fault.
    //
    // Hoisting the check here fixes all 25 routes at once and is the same shape
    // as the web fix in `(app)/layout.tsx`: resolve the session *above* the
    // screens, so no screen has to know it might not have one.
    redirect: (context, state) {
      final loc = state.matchedLocation;
      if (_public.contains(loc)) return null;

      final auth = ref.read(authControllerProvider);

      // Not resolved yet — a cold deep link. Send it through the splash, which
      // owns hydration, and hand it the destination so the user still arrives
      // where they were going instead of being dumped on the home screen.
      if (!auth.hydrated) {
        return '/splash?next=${Uri.encodeComponent(state.uri.toString())}';
      }

      // Resolved, and there is no session. `next` survives the login so a link
      // to a request or a payment still opens the thing it pointed at.
      if (!auth.authenticated) {
        return '/login?next=${Uri.encodeComponent(state.uri.toString())}';
      }

      return null;
    },
    routes: [
      GoRoute(path: '/splash', builder: (c, s) => const SplashScreen()),
      GoRoute(path: '/welcome', builder: (c, s) => const WelcomeScreen()),
      GoRoute(path: '/login', builder: (c, s) => const LoginScreen()),
      GoRoute(path: '/signup', builder: (c, s) => const SignupScreen()),
      GoRoute(
        path: '/set-password',
        builder: (c, s) => SetPasswordScreen(email: s.uri.queryParameters['email'] ?? ''),
      ),
      GoRoute(
        path: '/verify-otp',
        builder: (c, s) => OtpScreen(destination: s.uri.queryParameters['dest'] ?? ''),
      ),
      GoRoute(path: '/forgot-password', builder: (c, s) => const ForgotPasswordScreen()),
      GoRoute(path: '/profile', builder: (c, s) => const ProfileScreen()),
      // The Menu tab and its settings (mobile 89, 91–96), Phase 0–7 audit.
      GoRoute(path: '/menu', builder: (c, s) => const MenuScreen()),
      GoRoute(path: '/settings/business', builder: (c, s) => const BusinessProfileScreen()),
      GoRoute(path: '/settings/security', builder: (c, s) => const SecurityScreen()),
      GoRoute(path: '/settings/devices', builder: (c, s) => const DevicesScreen()),
      GoRoute(path: '/settings/notifications', builder: (c, s) => const NotificationPrefsScreen()),
      GoRoute(path: '/settings/verification', builder: (c, s) => const VerificationScreen()),
      GoRoute(path: '/settings/app', builder: (c, s) => const AppSettingsScreen()),
      GoRoute(path: '/biometric', builder: (c, s) => const BiometricScreen()),
      GoRoute(path: '/2fa', builder: (c, s) => const TotpScreen()),
      GoRoute(path: '/kyc/document', builder: (c, s) => const KycDocumentScreen()),
      GoRoute(path: '/kyc/liveness', builder: (c, s) => const KycLivenessScreen()),
      GoRoute(path: '/kyc/review', builder: (c, s) => const KycReviewScreen()),
      GoRoute(path: '/home', builder: (c, s) => const HomeScreen()),
      GoRoute(path: '/wallets', builder: (c, s) => const WalletsScreen()),
      GoRoute(
        path: '/wallets/:asset',
        builder: (c, s) => WalletDetailScreen(asset: (s.pathParameters['asset'] ?? 'USD').toUpperCase()),
      ),
      GoRoute(path: '/convert', builder: (c, s) => const ConvertScreen()),
      GoRoute(path: '/fx/rates', builder: (c, s) => const RatesScreen()),
      GoRoute(path: '/fx/alerts', builder: (c, s) => const AlertsScreen()),

      // --- Pay tab (M03, mobile screens 18–28) ---------------------------------
      GoRoute(path: '/pay', builder: (c, s) => const PayHubScreen()),
      GoRoute(path: '/pay/receive', builder: (c, s) => const ReceiveScreen()),
      GoRoute(
        path: '/pay/send',
        // `?to=` comes from the scanner and the hub's recent row, so a scanned
        // code lands on the amount step instead of making the picker re-ask.
        builder: (c, s) => SendScreen(initialHandle: s.uri.queryParameters['to']),
      ),
      GoRoute(
        path: '/pay/scan',
        builder: (c, s) => ScanScreen(next: s.uri.queryParameters['next']),
      ),
      GoRoute(path: '/pay/request', builder: (c, s) => const RequestScreen()),
      GoRoute(
        path: '/pay/request/:id',
        builder: (c, s) => RequestDetailScreen(id: s.pathParameters['id']!),
      ),
      GoRoute(path: '/pay/links', builder: (c, s) => const LinksScreen()),
      GoRoute(path: '/pay/bank', builder: (c, s) => const BankTransferScreen()),
      GoRoute(
        path: '/pay/transfers/:id',
        builder: (c, s) => TransferStatusScreen(id: s.pathParameters['id']!),
      ),
      // `/new` before `/:id` would be ambiguous, so scheduled creation lives on
      // its own path rather than sharing the detail route with a magic id.
      GoRoute(path: '/pay/scheduled/new', builder: (c, s) => const CreateScheduleScreen()),
      GoRoute(path: '/pay/scheduled', builder: (c, s) => const ScheduledScreen()),

      // --- Bills, top-up, remittance (M04, mobile screens 29–33) ---------------
      GoRoute(path: '/bills', builder: (c, s) => const BillsScreen()),
      GoRoute(
        path: '/bills/pay',
        // Both optional: arriving from the directory pre-selects the biller, and
        // arriving from a saved row pre-fills the reference too. Typed straight
        // into the address bar it is still a working blank form.
        builder: (c, s) => BillPayScreen(
          billerId: s.uri.queryParameters['biller'],
          reference: s.uri.queryParameters['reference'],
        ),
      ),
      GoRoute(path: '/topup', builder: (c, s) => const TopupScreen()),
      GoRoute(path: '/remit', builder: (c, s) => const RemitScreen()),
      GoRoute(
        path: '/remit/:id',
        builder: (c, s) => RemitTrackingScreen(id: s.pathParameters['id']!),
      ),

      // --- Savings and insights (M04, mobile screens 41–43, 15) ----------------
      //
      // `/savings/new` is declared before `/savings/:id` for the same reason
      // `/pay/scheduled/new` is: otherwise "new" is a plausible pocket id.
      GoRoute(path: '/savings', builder: (c, s) => const SavingsScreen()),
      GoRoute(path: '/savings/new', builder: (c, s) => const CreatePocketScreen()),
      GoRoute(
        path: '/savings/:id',
        builder: (c, s) => PocketDetailScreen(id: s.pathParameters['id']!),
      ),
      GoRoute(path: '/insights', builder: (c, s) => const InsightsScreen()),
      // Mobile screen 16 — built in P5.11; reached from the bell on Home.
      GoRoute(path: '/notifications', builder: (c, s) => const NotificationsScreen()),

      // --- Cards (M05, mobile screens 34–39) -----------------------------------
      //
      // Order matters twice here. `/cards/new` and `/cards/3ds` are declared
      // before `/cards/:id` because otherwise "new" and "3ds" are plausible card
      // ids and go_router would match the parameterised route first — the same
      // reason `/savings/new` sits above `/savings/:id`.
      GoRoute(path: '/cards', builder: (c, s) => const CardsScreen()),
      GoRoute(path: '/cards/new', builder: (c, s) => const CreateCardScreen()),
      GoRoute(
        path: '/cards/3ds',
        // Everything comes off the query string, including the card to go back
        // to, so a push notification can open this screen cold. `challengeId`
        // being null is a real state with its own copy, not an error.
        builder: (c, s) => ThreeDsScreen(
          challengeId: s.uri.queryParameters['challengeId'],
          cardId: s.uri.queryParameters['cardId'] ?? '',
          merchant: s.uri.queryParameters['merchant'] ?? 'Merchant',
          amount: s.uri.queryParameters['amount'] ?? '0.00',
          asset: s.uri.queryParameters['asset'] ?? 'USD',
          expiresAt: s.uri.queryParameters['expiresAt'],
          demoCode: s.uri.queryParameters['demo'],
          authorizationId: s.uri.queryParameters['authorizationId'],
          // Only back into a checkout of this app (P6.11) — never a path a
          // query string could otherwise point anywhere.
          returnTo: RegExp(r'^/checkout/[0-9a-f-]{36}(\?after3ds=1)?$').hasMatch(s.uri.queryParameters['returnTo'] ?? '')
              ? s.uri.queryParameters['returnTo']
              : null,
        ),
      ),
      GoRoute(
        path: '/cards/:id',
        builder: (c, s) => CardDetailScreen(id: s.pathParameters['id']!),
      ),
      GoRoute(
        path: '/cards/:id/controls',
        builder: (c, s) => CardControlsScreen(id: s.pathParameters['id']!),
      ),
      GoRoute(
        path: '/cards/:id/order',
        builder: (c, s) => CardOrderScreen(id: s.pathParameters['id']!),
      ),
      // P5.11 — M05 §2's transaction detail.
      GoRoute(
        path: '/cards/:id/transactions/:txId',
        builder: (c, s) => CardTransactionScreen(
          cardId: s.pathParameters['id']!,
          authorizationId: s.pathParameters['txId']!,
        ),
      ),

      // --- Activity (mobile screens 13, 14) — P6.11 ------------------------------
      //
      // The Pay hub's Activity tile and the send receipt both pointed here for
      // two phases with nothing behind the path.
      GoRoute(path: '/activity', builder: (c, s) => const ActivityScreen()),
      GoRoute(path: '/activity/:id', builder: (c, s) => TransactionScreen(id: s.pathParameters['id']!)),

      // --- The customer's side of the merchant suite (M06) — P6.11 -------------
      //
      // The same paths as the web app, so a business's link, QR or notification
      // opens the same thing in either. `/checkout/l/:slug` is declared before
      // `/checkout/:id`, or "l" would be read as a checkout id.
      GoRoute(path: '/checkout/l/:slug', builder: (c, s) => PayLinkScreen(slug: s.pathParameters['slug']!)),
      GoRoute(
        path: '/checkout/:id',
        builder: (c, s) => CheckoutScreen(id: s.pathParameters['id']!, after3ds: s.uri.queryParameters['after3ds'] == '1'),
      ),
      GoRoute(path: '/invoice/:token', builder: (c, s) => InvoiceScreen(token: s.pathParameters['token']!)),
      GoRoute(path: '/subscribe/:token', builder: (c, s) => OfferScreen(token: s.pathParameters['token']!)),
      GoRoute(path: '/subscriptions', builder: (c, s) => const SubscriptionsScreen()),
      GoRoute(path: '/subscriptions/:id', builder: (c, s) => SubscriptionScreen(id: s.pathParameters['id']!)),
      GoRoute(path: '/disputes', builder: (c, s) => const DisputesScreen()),
      GoRoute(path: '/disputes/:id', builder: (c, s) => DisputeScreen(id: s.pathParameters['id']!)),
      GoRoute(path: '/saved-businesses', builder: (c, s) => const SavedBusinessesScreen()),
      // --- M07 (P7.7): the Grow tab (40, 44–49) ---------------------------------
      GoRoute(path: '/grow', builder: (c, s) => const GrowHubScreen()),
      GoRoute(path: '/rewards', builder: (c, s) => const RewardsScreen()),
      GoRoute(path: '/rewards/missions', builder: (c, s) => const MissionsScreen()),
      GoRoute(path: '/referrals', builder: (c, s) => const ReferralsScreen()),
      GoRoute(path: '/loans', builder: (c, s) => const LoansScreen()),
      GoRoute(path: '/loans/:id', builder: (c, s) => LoanDetailScreen(id: s.pathParameters['id']!)),
      GoRoute(path: '/statements', builder: (c, s) => const StatementsScreen()),
      // --- M07 (P7.7): the agent app (16) ---------------------------------------
      GoRoute(path: '/agent', builder: (c, s) => const AgentHomeScreen()),
      GoRoute(path: '/agent/onboarding', builder: (c, s) => const AgentOnboardingScreen()),
      GoRoute(path: '/agent/cash-in', builder: (c, s) => const AgentCashScreen(kind: 'cash_in')),
      GoRoute(path: '/agent/cash-out', builder: (c, s) => const AgentCashScreen(kind: 'cash_out')),
      GoRoute(path: '/agent/float', builder: (c, s) => const AgentFloatScreen()),
      GoRoute(path: '/agent/transactions', builder: (c, s) => const AgentTransactionsScreen()),
      GoRoute(path: '/agent/commissions', builder: (c, s) => const AgentCommissionsScreen()),
      GoRoute(path: '/agent/customers', builder: (c, s) => const AgentCustomersScreen()),
      GoRoute(path: '/agent/settlement', builder: (c, s) => const AgentSettlementScreen()),
      GoRoute(path: '/agent/network', builder: (c, s) => const AgentNetworkScreen()),
      GoRoute(
        path: '/agent/network/float',
        builder: (c, s) => AgentNetworkFloatScreen(subAgentId: s.uri.queryParameters['sub']),
      ),
      GoRoute(path: '/agent/reports', builder: (c, s) => const AgentReportsScreen()),
      GoRoute(path: '/agent/profile', builder: (c, s) => const AgentProfileScreen()),
      GoRoute(path: '/agent/security', builder: (c, s) => const AgentSecurityScreen()),
      GoRoute(path: '/agent/notifications', builder: (c, s) => const AgentNotificationsScreen()),
      GoRoute(path: '/agent/help', builder: (c, s) => const AgentHelpScreen()),
    ],
  );
});
