'use client';
import Link from 'next/link';

export function ChatShellHeader() {
  return (
    <header className="flex items-center justify-between px-6 py-4 border-b border-gray-200 bg-white shadow-sm">
      <div className="flex items-center gap-3">
        <div className="w-8 h-8 bg-gradient-to-br from-blue-500 to-purple-600 rounded-lg flex items-center justify-center">
          <span className="text-white text-sm font-bold">A</span>
        </div>
        <h1 className="text-lg font-semibold text-gray-900">Agentic Streaming Pattern</h1>
      </div>
      <Link href="/api/auth/logout" prefetch={false} className="text-sm text-gray-500 hover:text-gray-900 transition-colors">
        Sign out
      </Link>
    </header>
  );
}
