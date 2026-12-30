import { createServerClient } from '@supabase/ssr';
import { NextResponse, type NextRequest } from 'next/server';
import { isRefreshPutOff } from '@/lib/platform/supabase-fetch';

/** Refreshes the Supabase session cookie. Pages are guarded on the client (components/auth/auth-guard.tsx). */
export async function updateSession(request: NextRequest) {
  let supabaseResponse = NextResponse.next({
    request,
  })
  let refreshPutOff = false
  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      global: {
        // Not boundedFetch: auth-js would retry for up to 30 s, and the page waits for this.
        fetch: async (input, init) => {
          const response = await fetch(input, init)
          if (isRefreshPutOff(input, response)) refreshPutOff = true
          return response
        },
      },
      cookies: {
        getAll() {
          return request.cookies.getAll()
        },
        setAll(cookiesToSet) {
          // auth-js removes the session, which is still good: the browser renews it later.
          if (refreshPutOff) return
          cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value))
          supabaseResponse = NextResponse.next({
            request,
          })
          // The options carry the lifetime: without them the browser forgets a renewed session when it
          // closes, and keeps an empty cookie instead of deleting a refused one.
          cookiesToSet.forEach(({ name, value, options }) => supabaseResponse.cookies.set(name, value, options))
        },
      },
    }
  )
  await supabase.auth.getClaims()
  return supabaseResponse
}
