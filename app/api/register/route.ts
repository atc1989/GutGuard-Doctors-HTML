import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-admin";
import type { RegistrationPayload } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Partner registration. register_doctor is not callable from the browser: each registration
 * also earns a prize-wheel spin, so sign-ups go through here, where proxy.ts throttles them
 * per IP, and the function runs with the service role.
 */
export async function POST(request: Request) {
  if (!supabaseAdmin) {
    return NextResponse.json({ error: "Registration is not available on this environment." }, { status: 503 });
  }

  let input: Partial<RegistrationPayload>;
  try {
    input = ((await request.json()) ?? {}) as Partial<RegistrationPayload>;
  } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }

  const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
  if (!text(input.fullName) || !text(input.mobile)) {
    return NextResponse.json({ error: "Name and mobile are required." }, { status: 400 });
  }

  const { data, error } = await supabaseAdmin.rpc("register_doctor", {
    p_full_name: text(input.fullName),
    p_name_prefix: text(input.namePrefix),
    p_email: text(input.email),
    p_mobile: text(input.mobile),
    p_specialty: text(input.specialty),
    p_practice_location: text(input.location),
    p_referrer_slug: text(input.referrerSlug) || null,
    p_where_did_you_find_us: text(input.whereDidYouFindUs),
  });
  // The form tells "duplicate email" and "cannot refer themselves" apart by this message.
  if (error) return NextResponse.json({ error: error.message }, { status: 400 });

  return NextResponse.json({ id: data as string });
}
