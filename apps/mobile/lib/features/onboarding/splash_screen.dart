import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import '../../core/i18n/i18n.dart';
import '../../core/providers.dart';
import '../../theme/app_theme.dart';

/// Warm-start splash: brand animation while we resolve the session, then route.
class SplashScreen extends ConsumerStatefulWidget {
  const SplashScreen({super.key});
  @override
  ConsumerState<SplashScreen> createState() => _SplashScreenState();
}

class _SplashScreenState extends ConsumerState<SplashScreen> with SingleTickerProviderStateMixin {
  late final AnimationController _c = AnimationController(vsync: this, duration: const Duration(milliseconds: 900))..forward();

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) async {
      final router = GoRouter.of(context);
      // Where the guard was sending them before it discovered there was no
      // session yet. A deep link should survive hydration, not be swallowed by
      // it — otherwise tapping "you were paid" in a notification lands on Home.
      final next = GoRouterState.of(context).uri.queryParameters['next'];
      final auth = ref.read(authControllerProvider.notifier);
      await auth.hydrate();
      await Future<void>.delayed(const Duration(milliseconds: 700));
      final s = ref.read(authControllerProvider);
      if (!s.authenticated) {
        // Keep carrying `next`: signing in should still finish the journey.
        router.go(next == null ? '/welcome' : '/login?next=${Uri.encodeComponent(next)}');
        return;
      }
      router.go(next ?? '/home');
    });
  }

  @override
  void dispose() {
    _c.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final t = ref.watch(tProvider);
    final curve = CurvedAnimation(parent: _c, curve: Curves.easeOutBack);
    return Scaffold(
      backgroundColor: FF.darkBg,
      body: Stack(
        children: [
          // Ambient brand glow
          Positioned(
            top: -120,
            right: -80,
            child: _Blob(color: FF.darkPrimary.withValues(alpha: 0.35), size: 320),
          ),
          Positioned(
            bottom: -140,
            left: -100,
            child: _Blob(color: FF.violet.withValues(alpha: 0.3), size: 360),
          ),
          Center(
            child: ScaleTransition(
              scale: Tween<double>(begin: 0.6, end: 1).animate(curve),
              child: FadeTransition(
                opacity: _c,
                child: Column(mainAxisSize: MainAxisSize.min, children: [
                  Container(
                    width: 88,
                    height: 88,
                    alignment: Alignment.center,
                    decoration: BoxDecoration(
                      gradient: FF.brandGradient,
                      borderRadius: BorderRadius.circular(24),
                      boxShadow: [BoxShadow(color: FF.darkPrimary.withValues(alpha: 0.5), blurRadius: 40, offset: const Offset(0, 12))],
                    ),
                    child: const Text('F', style: TextStyle(color: Colors.white, fontSize: 44, fontWeight: FontWeight.w800)),
                  ),
                  const SizedBox(height: 20),
                  const Text('FinFusion', style: TextStyle(color: Colors.white, fontSize: 26, fontWeight: FontWeight.w800, letterSpacing: -0.5)),
                  const SizedBox(height: 6),
                  Text(t('acc.sp.tagline'), style: TextStyle(color: Colors.white.withValues(alpha: 0.6), fontSize: 14)),
                ]),
              ),
            ),
          ),
          Positioned(
            bottom: 48,
            left: 0,
            right: 0,
            child: Center(
              child: SizedBox(
                width: 24,
                height: 24,
                child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white.withValues(alpha: 0.5)),
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class _Blob extends StatelessWidget {
  const _Blob({required this.color, required this.size});
  final Color color;
  final double size;
  @override
  Widget build(BuildContext context) {
    return Container(
      width: size,
      height: size,
      decoration: BoxDecoration(
        shape: BoxShape.circle,
        gradient: RadialGradient(colors: [color, color.withValues(alpha: 0)]),
      ),
    );
  }
}
