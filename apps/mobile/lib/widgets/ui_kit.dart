import 'dart:math' as math;
import 'package:flutter/material.dart';
import '../theme/app_theme.dart';

/// Premium reusable widgets for a world-class, animated, responsive UI.
/// All are light/dark aware (driven by Theme) and reduced-motion friendly.

/// Animated "aurora" background — slow-drifting blurred brand orbs behind
/// content. Works in both themes (low-opacity brand/violet/gold).
class AuroraBackground extends StatefulWidget {
  const AuroraBackground({super.key, required this.child, this.intensity = 1});
  final Widget child;
  final double intensity;

  @override
  State<AuroraBackground> createState() => _AuroraBackgroundState();
}

class _AuroraBackgroundState extends State<AuroraBackground> with SingleTickerProviderStateMixin {
  late final AnimationController _c =
      AnimationController(vsync: this, duration: const Duration(seconds: 14));
  bool _started = false;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    // Honour the OS "reduce motion" setting — the Flutter equivalent of the
    // web's `prefers-reduced-motion` (design-system §12 / doc 14 §5).
    //
    // This is a *continuous* animation, so leaving it running when the user has
    // asked for less motion is both an accessibility failure and a needless
    // battery drain. When disabled we park the controller at a fixed frame so
    // the gradient still renders — it simply stops moving.
    final reduceMotion = MediaQuery.maybeDisableAnimationsOf(context) ?? false;
    if (reduceMotion) {
      if (_c.isAnimating) _c.stop();
      _c.value = 0.25; // a pleasant static position in the cycle
      _started = false;
    } else if (!_started) {
      _c.repeat();
      _started = true;
    }
  }

  @override
  void dispose() {
    _c.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final dark = Theme.of(context).brightness == Brightness.dark;
    final a = widget.intensity * (dark ? 0.55 : 0.32);
    return Stack(
      children: [
        Positioned.fill(child: ColoredBox(color: Theme.of(context).scaffoldBackgroundColor)),
        AnimatedBuilder(
          animation: _c,
          builder: (context, _) {
            final t = _c.value * 2 * math.pi;
            return Stack(children: [
              _orb(Alignment(-0.9 + 0.15 * math.sin(t), -0.8 + 0.12 * math.cos(t)), 260, FF.darkPrimary.withValues(alpha: a)),
              _orb(Alignment(0.95 + 0.1 * math.cos(t * 0.8), 0.7 + 0.15 * math.sin(t * 0.9)), 300, FF.violet.withValues(alpha: a)),
              _orb(Alignment(0.6 + 0.2 * math.sin(t * 1.1), -0.3 + 0.2 * math.cos(t)), 150, FF.accent.withValues(alpha: a * 0.8)),
            ]);
          },
        ),
        widget.child,
      ],
    );
  }

  Widget _orb(Alignment align, double size, Color color) {
    return Align(
      alignment: align,
      child: Container(
        width: size,
        height: size,
        decoration: BoxDecoration(
          shape: BoxShape.circle,
          gradient: RadialGradient(colors: [color, color.withValues(alpha: 0)]),
        ),
      ),
    );
  }
}

/// Frosted glass surface card.
class GlassCard extends StatelessWidget {
  const GlassCard({
    super.key,
    required this.child,
    this.padding = const EdgeInsets.all(20),
    this.onTap,
  });
  final Widget child;
  final EdgeInsets padding;

  /// Makes the whole card the tap target, with a ripple clipped to its corners.
  ///
  /// Wrapping the *contents* in an InkWell instead — the obvious alternative —
  /// leaves the padding dead and the ripple square, so a card that looks
  /// tappable has an inner region that is and an outer region that is not. On a
  /// 2-column phone grid the padding is a meaningful share of the tile.
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final dark = Theme.of(context).brightness == Brightness.dark;
    return Container(
      padding: padding,
      decoration: BoxDecoration(
        color: Theme.of(context).colorScheme.surface.withValues(alpha: dark ? 0.55 : 0.75),
        borderRadius: BorderRadius.circular(FF.radiusLg),
        border: Border.all(color: Colors.white.withValues(alpha: dark ? 0.08 : 0.6)),
        boxShadow: [
          BoxShadow(
            color: Colors.black.withValues(alpha: dark ? 0.4 : 0.08),
            blurRadius: 30,
            offset: const Offset(0, 12),
          ),
        ],
      ),
      child: onTap == null
          ? child
          : Material(
              color: Colors.transparent,
              child: InkWell(
                onTap: onTap,
                borderRadius: BorderRadius.circular(FF.radiusLg),
                child: child,
              ),
            ),
    );
  }
}

/// Gradient primary button with press-scale + optional glow + loading.
class GradientButton extends StatefulWidget {
  const GradientButton({
    super.key,
    required this.label,
    this.onPressed,
    this.loading = false,
    this.icon,
    this.gradient,
    this.height = 54,
  });
  final String label;
  final VoidCallback? onPressed;
  final bool loading;
  final IconData? icon;
  final Gradient? gradient;
  final double height;

  @override
  State<GradientButton> createState() => _GradientButtonState();
}

class _GradientButtonState extends State<GradientButton> {
  bool _down = false;

  @override
  Widget build(BuildContext context) {
    final enabled = widget.onPressed != null && !widget.loading;
    return GestureDetector(
      onTapDown: enabled ? (_) => setState(() => _down = true) : null,
      onTapUp: enabled ? (_) => setState(() => _down = false) : null,
      onTapCancel: () => setState(() => _down = false),
      onTap: enabled ? widget.onPressed : null,
      child: AnimatedScale(
        scale: _down ? 0.97 : 1,
        duration: const Duration(milliseconds: 120),
        child: AnimatedOpacity(
          opacity: enabled ? 1 : 0.6,
          duration: const Duration(milliseconds: 150),
          child: Container(
            height: widget.height,
            decoration: BoxDecoration(
              gradient: widget.gradient ?? FF.brandGradient,
              borderRadius: BorderRadius.circular(FF.radius),
              boxShadow: [
                BoxShadow(color: FF.darkPrimary.withValues(alpha: 0.4), blurRadius: 22, offset: const Offset(0, 10)),
              ],
            ),
            alignment: Alignment.center,
            child: widget.loading
                ? const SizedBox(height: 22, width: 22, child: CircularProgressIndicator(strokeWidth: 2.4, color: Colors.white))
                : Row(mainAxisSize: MainAxisSize.min, children: [
                    if (widget.icon != null) ...[Icon(widget.icon, color: Colors.white, size: 20), const SizedBox(width: 8)],
                    Text(widget.label, style: const TextStyle(color: Colors.white, fontWeight: FontWeight.w700, fontSize: 16)),
                  ]),
          ),
        ),
      ),
    );
  }
}

/// Floating FinFusion card mockup — a gently bobbing branded payment card.
class BrandCardMockup extends StatefulWidget {
  const BrandCardMockup({super.key, this.width = 300});
  final double width;
  @override
  State<BrandCardMockup> createState() => _BrandCardMockupState();
}

class _BrandCardMockupState extends State<BrandCardMockup> with SingleTickerProviderStateMixin {
  late final AnimationController _c =
      AnimationController(vsync: this, duration: const Duration(seconds: 5));
  bool _started = false;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    // Same reduced-motion contract as AuroraBackground: a looping shimmer must
    // stop when the user has asked the OS for less motion.
    final reduceMotion = MediaQuery.maybeDisableAnimationsOf(context) ?? false;
    if (reduceMotion) {
      if (_c.isAnimating) _c.stop();
      _c.value = 0.5;
      _started = false;
    } else if (!_started) {
      _c.repeat(reverse: true);
      _started = true;
    }
  }

  @override
  void dispose() {
    _c.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return AnimatedBuilder(
      animation: _c,
      builder: (context, child) => Transform.translate(offset: Offset(0, -8 * _c.value), child: child),
      child: Container(
        width: widget.width,
        padding: const EdgeInsets.all(20),
        decoration: BoxDecoration(
          gradient: const LinearGradient(
            begin: Alignment.topLeft,
            end: Alignment.bottomRight,
            colors: [Color(0xFF6366F1), Color(0xFF8B5CF6), Color(0xFFD946EF)],
          ),
          borderRadius: BorderRadius.circular(22),
          boxShadow: [BoxShadow(color: const Color(0xFF6366F1).withValues(alpha: 0.5), blurRadius: 40, offset: const Offset(0, 18))],
        ),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Row(mainAxisAlignment: MainAxisAlignment.spaceBetween, children: [
            const Text('FinFusion', style: TextStyle(color: Colors.white, fontWeight: FontWeight.w700, fontSize: 15, letterSpacing: 0.5)),
            Icon(Icons.wifi, color: Colors.white.withValues(alpha: 0.8), size: 18),
          ]),
          const SizedBox(height: 22),
          Container(width: 44, height: 30, decoration: BoxDecoration(gradient: FF.goldGradient, borderRadius: BorderRadius.circular(6))),
          const SizedBox(height: 18),
          const Text('5241  ••••  ••••  0717', style: TextStyle(color: Colors.white, fontSize: 17, letterSpacing: 2, fontFeatures: [FontFeature.tabularFigures()])),
          const SizedBox(height: 12),
          Row(mainAxisAlignment: MainAxisAlignment.spaceBetween, children: [
            Text('F. USER', style: TextStyle(color: Colors.white.withValues(alpha: 0.85), fontSize: 12, letterSpacing: 1)),
            Text('∞ SANDBOX', style: TextStyle(color: Colors.white.withValues(alpha: 0.85), fontSize: 12, letterSpacing: 1)),
          ]),
        ]),
      ),
    );
  }
}

/// Staggered fade+rise entrance for a list of children.
class FadeInColumn extends StatelessWidget {
  const FadeInColumn({super.key, required this.children, this.crossAxisAlignment = CrossAxisAlignment.stretch});
  final List<Widget> children;
  final CrossAxisAlignment crossAxisAlignment;

  @override
  Widget build(BuildContext context) {
    // Never let an entrance animation decide whether content is visible.
    //
    // `TweenAnimationBuilder` starts at `begin: 0` and advances on a ticker. If
    // the ticker is muted the tween never moves, so every child sits at opacity
    // zero — permanently. That is exactly what happened after a hash-only
    // navigation: instrumenting the transfer screen showed `build t=null` and
    // then `build t=<real id>`, so the body was constructed with real data and
    // simply never painted. Hours went into the data layer for a bug that was
    // one `Opacity(0)` the whole time.
    //
    // A fade is a nicety. Seeing your money is not. When tickers are muted the
    // animation is skipped entirely and the children render as they are.
    if (!TickerMode.valuesOf(context).enabled) {
      return Column(crossAxisAlignment: crossAxisAlignment, children: children);
    }
    return Column(
      crossAxisAlignment: crossAxisAlignment,
      children: [
        for (var i = 0; i < children.length; i++)
          TweenAnimationBuilder<double>(
            tween: Tween(begin: 0, end: 1),
            duration: Duration(milliseconds: 450 + i * 90),
            curve: Curves.easeOutCubic,
            // Slide only. There is no `Opacity` here any more, and that is the
            // whole point.
            //
            // This used to fade from `opacity: 0`, and a stuck tween therefore
            // meant permanently invisible content. It stuck: after a hash-only
            // navigation the transfer screen built with correct data — proven by
            // instrumentation — and painted nothing, because the tween never
            // left zero while `TickerMode` stayed enabled, so no guard caught
            // it. Bisecting this widget out made the screen appear instantly.
            //
            // A slide cannot do that. If the tween never advances the content
            // renders 16 logical pixels low, which nobody will ever notice, and
            // the screen still shows the user their money. An entrance
            // animation is decoration and must never be able to decide whether
            // something is visible at all.
            builder: (context, v, child) =>
                Transform.translate(offset: Offset(0, 16 * (1 - v)), child: child),
            child: children[i],
          ),
      ],
    );
  }
}

/// Brand-gradient headline via ShaderMask.
class GradientTitle extends StatelessWidget {
  const GradientTitle(this.text, {super.key, this.fontSize = 32});
  final String text;
  final double fontSize;
  @override
  Widget build(BuildContext context) {
    return ShaderMask(
      shaderCallback: (b) => FF.brandGradient.createShader(b),
      child: Text(
        text,
        style: TextStyle(fontSize: fontSize, fontWeight: FontWeight.w800, letterSpacing: -0.8, color: Colors.white, height: 1.1),
      ),
    );
  }
}

/// Premium text field wrapper with a leading icon, matching the glass look.
class GlassField extends StatelessWidget {
  const GlassField({
    super.key,
    required this.controller,
    required this.label,
    this.icon,
    this.obscure = false,
    this.keyboardType,
    this.suffix,
    this.onChanged,
    this.autofillHints,
    this.ltr = false,
  });
  final TextEditingController controller;
  final String label;
  final IconData? icon;
  final bool obscure;
  final TextInputType? keyboardType;
  final Widget? suffix;
  final ValueChanged<String>? onChanged;
  final List<String>? autofillHints;

  /// Force left-to-right for fields holding identifiers rather than prose —
  /// handles, emails, IBANs, reference codes.
  ///
  /// In Urdu the label "@tag, email or phone" rendered as "tag, email or phone@"
  /// and typed handles mirrored the same way, because `@` is bidi-neutral and
  /// takes the paragraph direction. A tag the user cannot read back correctly is
  /// worse than useless on the screen that decides who receives money.
  final bool ltr;

  @override
  Widget build(BuildContext context) {
    return TextField(
      controller: controller,
      obscureText: obscure,
      keyboardType: keyboardType,
      onChanged: onChanged,
      autofillHints: autofillHints,
      textDirection: ltr ? TextDirection.ltr : null,
      decoration: InputDecoration(
        // `textDirection` governs the text being typed, not the decoration, so
        // the label mirrored independently: "@tag, email or phone" became
        // "tag, email or phone@" while the field below it behaved. The label
        // needs its own `Directionality` to travel with the value it describes.
        label: ltr
            ? Directionality(textDirection: TextDirection.ltr, child: Text(label))
            : null,
        labelText: ltr ? null : label,
        prefixIcon: icon != null ? Icon(icon) : null,
        suffixIcon: suffix,
      ),
    );
  }
}
