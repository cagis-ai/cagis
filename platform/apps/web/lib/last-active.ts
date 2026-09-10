// Friendly "last interaction with an LLM/agent" for user lists. `active` = seen within the last 7 days,
// so an admin can tell at a glance who is active vs idle. Input is the ISO ts from the API (null = never).
export function lastActive(iso: string | null | undefined): { label: string; active: boolean } {
  if (!iso) return { label: "never", active: false };
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms)) return { label: "never", active: false };
  const active = ms < 7 * 86400000;
  const mins = Math.floor(ms / 60000);
  if (mins < 1) return { label: "just now", active };
  if (mins < 60) return { label: `${mins}m ago`, active };
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return { label: `${hrs}h ago`, active };
  const days = Math.floor(hrs / 24);
  if (days < 30) return { label: `${days}d ago`, active };
  return { label: `${Math.floor(days / 30)}mo ago`, active };
}
