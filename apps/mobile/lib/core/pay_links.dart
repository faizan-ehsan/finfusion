/// Where a FinFusion pay link leads inside the app (P6.11), or null.
///
/// A business's checkout, payment link or counter QR, invoice and subscription
/// offer are web addresses the merchant service builds from its `WEB_URL`:
/// `/checkout/<id>`, `/checkout/l/<slug>`, `/invoice/<token>`,
/// `/subscribe/<token>`. The phone serves the same paths, so a link pasted into
/// the scanner — or, when a camera lands, scanned — opens the same page here.
///
/// Only the **shape** of the path is honoured, never the host: the app does not
/// navigate anywhere a link names, it opens its own screen and asks its own API
/// for what that id or token is. A foreign host with a FinFusion-shaped path
/// therefore shows a real FinFusion business (or "not found"), and anything else
/// is refused — so the scanner cannot be made an open redirect. Each segment is
/// checked against the alphabet its id actually uses, so nothing can bend the
/// path (`..`, `%2F`).
library;

final _uuid = RegExp(r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$', caseSensitive: false);
final _token = RegExp(r'^[A-Za-z0-9]{6,64}$');

String? payLinkRoute(String raw) {
  final uri = Uri.tryParse(raw.trim());
  if (uri == null || (uri.scheme != 'https' && uri.scheme != 'http')) return null;
  final s = uri.pathSegments.where((p) => p.isNotEmpty).toList();
  if (s.length == 3 && s[0] == 'checkout' && s[1] == 'l' && _token.hasMatch(s[2])) return '/checkout/l/${s[2]}';
  if (s.length == 2 && s[0] == 'checkout' && _uuid.hasMatch(s[1])) return '/checkout/${s[1]}';
  if (s.length == 2 && s[0] == 'invoice' && _token.hasMatch(s[1])) return '/invoice/${s[1]}';
  if (s.length == 2 && s[0] == 'subscribe' && _token.hasMatch(s[1])) return '/subscribe/${s[1]}';
  return null;
}
