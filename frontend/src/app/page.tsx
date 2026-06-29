/**
 * Landing page.
 *
 * Server component. Checks the session cookie's presence as a cheap gate —
 * a valid signature round-trip happens later in /chat and the stream route.
 * If the cookie is present we optimistically send the user to /chat; a
 * stale cookie there will fail open and be cleared.
 */

import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import Link from 'next/link';

import { SESSION_COOKIE } from '@/lib/oidc';

export const dynamic = 'force-dynamic';

export default async function LandingPage() {
  const cookieStore = await cookies();
  const hasSession = cookieStore.get(SESSION_COOKIE)?.value;
  if (hasSession !== undefined && hasSession.length > 0) {
    redirect('/chat');
  }
  return (
    <div className="min-h-screen bg-gradient-to-br from-gray-50 via-white to-blue-50 flex items-center justify-center px-4">
      <div className="max-w-lg w-full text-center">
        {/* Logo */}
        <div className="mx-auto w-16 h-16 bg-gradient-to-br from-blue-500 to-purple-600 rounded-2xl flex items-center justify-center shadow-lg mb-8">
          <svg className="w-8 h-8 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M9.813 15.904L9 18.75l-.813-2.846a4.5 4.5 0 00-3.09-3.09L2.25 12l2.846-.813a4.5 4.5 0 003.09-3.09L9 5.25l.813 2.846a4.5 4.5 0 003.09 3.09L15.75 12l-2.846.813a4.5 4.5 0 00-3.09 3.09zM18.259 8.715L18 9.75l-.259-1.035a3.375 3.375 0 00-2.455-2.456L14.25 6l1.036-.259a3.375 3.375 0 002.455-2.456L18 2.25l.259 1.035a3.375 3.375 0 002.456 2.456L21.75 6l-1.035.259a3.375 3.375 0 00-2.456 2.456z" />
          </svg>
        </div>

        {/* Title */}
        <h1 className="text-3xl font-bold text-gray-900 mb-3">
          Agentic Streaming Pattern
        </h1>
        <p className="text-gray-600 mb-2 text-lg">
          AI-powered healthcare analytics assistant
        </p>
        <p className="text-gray-500 text-sm mb-8 max-w-md mx-auto">
          A reference streaming-chat application on AWS — Next.js BFF on Fargate, a Strands agent
          streaming from Amazon Bedrock, Cognito-backed auth, and one-command{' '}
          <code className="bg-gray-100 px-1.5 py-0.5 rounded text-xs font-mono">cdk deploy</code>.
        </p>

        {/* Sign in button */}
        <Link
          href="/api/auth/login"
          prefetch={false}
          className="inline-flex items-center gap-2 px-6 py-3 bg-blue-600 text-white font-medium rounded-xl hover:bg-blue-700 transition-colors shadow-md hover:shadow-lg"
        >
          <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 9V5.25A2.25 2.25 0 0013.5 3h-6a2.25 2.25 0 00-2.25 2.25v13.5A2.25 2.25 0 007.5 21h6a2.25 2.25 0 002.25-2.25V15m3 0l3-3m0 0l-3-3m3 3H9" />
          </svg>
          Sign in with Cognito
        </Link>

        {/* Footer */}
        <p className="mt-12 text-xs text-gray-400">
          Built with AWS CDK · ECS Fargate · Amazon Bedrock · Cognito
        </p>
      </div>
    </div>
  );
}
