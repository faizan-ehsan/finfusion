import type { Metadata, Viewport } from 'next';
import { Inter, Plus_Jakarta_Sans } from 'next/font/google';
import './globals.css';
import { Providers } from './providers';
import { DemoBanner } from '@/components/ui/demo-banner';
import { DirectionScript } from '@/lib/direction';

// The font variables go on <html>, not <body>: globals.css builds the
// --font-sans / --font-display stacks on :root from them, and a custom
// property can only use variables defined on the same element or above it.
// On <body> they were invisible to :root, the stacks resolved to nothing,
// and every page fell back to the browser's serif default.
const inter = Inter({ subsets: ['latin'], variable: '--font-inter', display: 'swap' });
const display = Plus_Jakarta_Sans({
  subsets: ['latin'],
  weight: ['500', '600', '700', '800'],
  variable: '--font-jakarta',
  display: 'swap',
});

export const metadata: Metadata = {
  title: 'FinFusion — One app. Every money move.',
  description:
    'Digital bank, global payments, crypto exchange, Web3 and AI — behind one identity. Sandbox mode.',
};

export const viewport: Viewport = {
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#ffffff' },
    { media: '(prefers-color-scheme: dark)', color: '#080b14' },
  ],
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    // `dir` is set here for the LTR default and overridden before paint by
    // DirectionScript when the user has chosen Urdu.
    <html lang="en" dir="ltr" className={`${inter.variable} ${display.variable}`} suppressHydrationWarning>
      <head>
        <DirectionScript />
      </head>
      <body>
        <Providers>
          <DemoBanner />
          {children}
        </Providers>
      </body>
    </html>
  );
}
