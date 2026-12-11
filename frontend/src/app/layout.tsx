import type { Metadata } from 'next';
import { Public_Sans } from 'next/font/google';
import { Providers } from '@/components/app/providers';
import './globals.css';

const sans = Public_Sans({ subsets: ['latin'], variable: '--font-public-sans', display: 'swap' });

export const metadata: Metadata = { title: 'Loan Ledger console', description: 'Loan servicing and double-entry ledger console' };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en-IN" className={sans.variable}>
      <body>
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
