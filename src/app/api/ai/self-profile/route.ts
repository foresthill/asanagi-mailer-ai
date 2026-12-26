import { NextResponse } from "next/server";
import { getSelfProfile, saveSelfProfile } from "@/lib/store";
import { getIdentity, listIdentities } from "@/lib/email/accounts";

export const dynamic = "force-dynamic";

/** GET → who the user is, per sending address (書き手プロフィール「私について」). */
export async function GET() {
  const accounts = await Promise.all(
    (await listIdentities()).map(async (a) => ({
      key: a.key,
      label: a.label,
      address: a.address,
      profile: await getSelfProfile(a),
    })),
  );
  return NextResponse.json({ accounts });
}

/** POST { account, text } → save it. Injected into reply/compose/suggest/projects. */
export async function POST(req: Request) {
  const { account, text } = (await req.json()) as { account?: string; text?: string };
  const owner = await getIdentity(account);
  if (!owner || (account && owner.key !== account)) {
    return NextResponse.json({ error: "account が不正です" }, { status: 400 });
  }
  await saveSelfProfile(owner, typeof text === "string" ? text : "");
  return NextResponse.json({ ok: true });
}
