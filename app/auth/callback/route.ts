import { NextRequest, NextResponse } from 'next/server'
import { createServerClient } from '@supabase/ssr'
import { cookies } from 'next/headers'
import type { EmailOtpType } from '@supabase/supabase-js'

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url)
  const code = searchParams.get('code')
  const token = searchParams.get('token')
  const type = searchParams.get('type')

  const cookieStore = await cookies()

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() { return cookieStore.getAll() },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value, options }) =>
            cookieStore.set(name, value, options)
          )
        },
      },
    }
  )

  if (code) {
    await supabase.auth.exchangeCodeForSession(code)
  }

  // Seuls les types d'OTP e-mail attendus sont acceptés (plus de cast `any`).
  const OTP_TYPES: EmailOtpType[] = ['magiclink', 'email', 'signup', 'recovery', 'invite', 'email_change']
  if (token && type && (OTP_TYPES as string[]).includes(type)) {
    await supabase.auth.verifyOtp({
      token_hash: token,
      type: type as EmailOtpType
    })
  }

  const { data: { user } } = await supabase.auth.getUser()

  if (!user) {
    return NextResponse.redirect(new URL('/login', request.url))
  }

  const { data: profile } = await supabase
    .from('profiles')
    .select('onboarding_done')
    .eq('id', user.id)
    .single()

  if (profile?.onboarding_done) {
    return NextResponse.redirect(new URL('/app-main', request.url))
  } else {
    return NextResponse.redirect(new URL('/onboarding', request.url))
  }
}