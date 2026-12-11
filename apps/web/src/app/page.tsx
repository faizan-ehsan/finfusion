import type { Metadata } from 'next';
import { Landing } from '@/components/landing/landing';

/**
 * Landing #1 — the public home page (the M00 shell). A server component so
 * the page is pre-rendered for search engines in English, the default
 * locale; the content itself is the client `Landing`, which re-renders in
 * Urdu when the visitor has chosen it.
 */
export const metadata: Metadata = {
  title: 'FinFusion — One app. Every money move.',
  description:
    'Payments, bills, cards, savings, a merchant suite and agent cash services behind one sign-in, in English and Urdu. Sandbox mode: no real money.',
};

export default function HomePage() {
  return <Landing />;
}
