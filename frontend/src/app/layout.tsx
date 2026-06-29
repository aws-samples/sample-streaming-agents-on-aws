/**
 * Root layout. Keeps the tree deliberately lean — no font pipeline, no
 * provider tower. The chat feature owns its own styles via CSS modules.
 */

import type { Metadata } from 'next';

import './globals.css';

export const metadata: Metadata = {
  title: 'Agentic Streaming Pattern',
  description: 'AI-powered healthcare analytics assistant',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <main>{children}</main>
      </body>
    </html>
  );
}
