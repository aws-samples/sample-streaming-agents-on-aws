/**
 * /login page. Single button to kick off the OIDC flow. Renders an error
 * banner when `?error=` is present so failed callbacks have a landing pad
 * that never shows raw exception detail (Requirement 5.5).
 */

import Link from 'next/link';

export const dynamic = 'force-dynamic';

type LoginPageProps = {
  searchParams?: Promise<{ error?: string }>;
};

export default async function LoginPage({ searchParams }: LoginPageProps) {
  const params = await searchParams;
  const err = params?.error;
  return (
    <div className="min-h-screen bg-gradient-to-br from-gray-50 via-white to-blue-50 flex items-center justify-center px-4">
      <div className="max-w-md w-full">
        <div className="bg-white rounded-2xl shadow-xl p-8 border border-gray-100">
          {/* Logo */}
          <div className="mx-auto w-12 h-12 bg-gradient-to-br from-blue-500 to-purple-600 rounded-xl flex items-center justify-center shadow-md mb-6">
            <span className="text-white text-lg font-bold">A</span>
          </div>

          <h1 className="text-2xl font-bold text-gray-900 text-center mb-2">Welcome back</h1>
          <p className="text-gray-500 text-center text-sm mb-6">
            Sign in with your Cognito identity to start chatting with the agent.
          </p>

          {/* Error banner */}
          {err !== undefined && err.length > 0 && (
            <div
              role="alert"
              className="mb-6 px-4 py-3 rounded-lg bg-red-50 border border-red-200 text-red-700 text-sm flex items-center gap-2"
            >
              <svg className="w-5 h-5 flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m9-.75a9 9 0 11-18 0 9 9 0 0118 0zm-9 3.75h.008v.008H12v-.008z" />
              </svg>
              Sign-in could not be completed. Please try again.
            </div>
          )}

          {/* Sign in button */}
          <Link
            href="/api/auth/login"
            prefetch={false}
            className="w-full flex items-center justify-center gap-2 px-5 py-3 bg-blue-600 text-white font-medium rounded-xl hover:bg-blue-700 transition-colors shadow-sm"
          >
            <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 9V5.25A2.25 2.25 0 0013.5 3h-6a2.25 2.25 0 00-2.25 2.25v13.5A2.25 2.25 0 007.5 21h6a2.25 2.25 0 002.25-2.25V15m3 0l3-3m0 0l-3-3m3 3H9" />
            </svg>
            Continue with Cognito
          </Link>

          <p className="mt-4 text-center text-xs text-gray-400">
            Secured with Amazon Cognito OIDC + PKCE
          </p>
        </div>
      </div>
    </div>
  );
}
