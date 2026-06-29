/**
 * /chat page. Server component: checks the session cookie is present and
 * non-empty; if not, 302s to the login kickoff. Hands off to the client
 * `ChatShell` for all interactive behaviour.
 */

import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';

import { ChatShell } from '@/components/chat/ChatShell';
import { SESSION_COOKIE } from '@/lib/oidc';

export const dynamic = 'force-dynamic';

export default async function ChatPage() {
  const cookieStore = await cookies();
  const cookie = cookieStore.get(SESSION_COOKIE)?.value;
  if (cookie === undefined || cookie.length === 0) {
    redirect('/api/auth/login');
  }
  return <ChatShell />;
}
