import { getSessionState } from "@/lib/auth/get-session";
import { loadReminders } from "@/lib/reminders/load";

export const dynamic = "force-dynamic";

// Powers the notification bell: initial fetch, refetch on window focus, and a
// modest poll while visible. Failure is explicit so the bell can show a retry
// state rather than a silent zero badge.
export async function GET() {
  const state = await getSessionState();
  if (state.kind !== "session") {
    return Response.json({ error: "Not signed in" }, { status: 401 });
  }
  try {
    const data = await loadReminders({
      userId: state.data.user.id,
      role: state.data.profile.role,
    });
    return Response.json(data, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch {
    return Response.json(
      { error: "Reminders unavailable" },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}
