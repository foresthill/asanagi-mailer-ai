import { NextResponse } from "next/server";
import { getSelfProfile, saveSelfProfile } from "@/lib/store";

export const dynamic = "force-dynamic";

/** GET → who the user is (書き手プロフィール「私について」). */
export async function GET() {
  return NextResponse.json({ profile: await getSelfProfile() });
}

/** POST { text } → save it. Injected into reply/compose/suggest/projects. */
export async function POST(req: Request) {
  const { text } = (await req.json()) as { text?: string };
  await saveSelfProfile(typeof text === "string" ? text : "");
  return NextResponse.json({ ok: true });
}
