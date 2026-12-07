"use client";

import * as React from "react";

import { GaugeIcon } from "lucide-react";

import { Card } from "@/components/ui/card";
import { intlLocale, t } from "@/i18n";
import { api } from "@/lib/api";
import { setVisibleInterval } from "@/lib/polling";
import type { ClaudeUsage, ClaudeUsageReason, ClaudeUsageWindow } from "@/lib/types";
import { cn } from "@/lib/utils";

// The backend caches the upstream answer for 60 s and backs off when the usage
// endpoint rate-limits, so polling every 30 s (plus on focus) shows a new
// reading within half a minute of the server taking it.
const POLL_MS = 30_000;
// Re-render the relative times ("updated 12s ago", "resets in 2h 5m").
const TICK_MS = 5_000;

const REASON_TEXT: Record<ClaudeUsageReason, string> = {
  no_credentials: t(
    "No Claude subscription login on the server. Set CLAUDE_CODE_OAUTH_TOKEN or log in with the claude CLI.",
  ),
  login_expired: t("The Claude CLI login has expired. The claude CLI refreshes it the next time it runs on the host."),
  unauthorized: t("Claude rejected the login (HTTP 401)."),
  forbidden: t(
    "This login may not read usage (HTTP 403). A claude setup-token token lacks the user:profile scope: set ARTEX_CLAUDE_LOGIN_FILE to a Claude CLI login file.",
  ),
  rate_limited: t("The usage endpoint is rate-limited."),
  upstream_error: t("The usage endpoint returned an error."),
  network_error: t("Could not reach the usage endpoint."),
};

function ago(iso: string | null | undefined, now: number): string | null {
  if (!iso) return null;
  const s = Math.max(0, Math.floor((now - Date.parse(iso)) / 1000));
  if (s < 60) return t("{n}s ago", { n: s });
  const m = Math.floor(s / 60);
  if (m < 60) return t("{n}m ago", { n: m });
  const h = Math.floor(m / 60);
  if (h < 24) return t("{n}h ago", { n: h });
  return t("{n}d ago", { n: Math.floor(h / 24) });
}

function until(iso: string, now: number): string {
  const mins = Math.max(0, Math.ceil((Date.parse(iso) - now) / 60_000));
  const d = Math.floor(mins / 1440);
  const h = Math.floor((mins % 1440) / 60);
  const m = mins % 60;
  return d > 0 ? t("{d}d {h}h", { d, h }) : t("{h}h {m}m", { h, m });
}

function absolute(iso: string): string {
  return new Date(iso).toLocaleString(intlLocale, {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function barColor(pct: number): string {
  if (pct >= 90) return "bg-red-400";
  if (pct >= 70) return "bg-amber-400";
  return "bg-emerald-500";
}

function UsageRow({ title, w, now }: { title: string; w: ClaudeUsageWindow | undefined; now: number }) {
  const pct = w?.available && typeof w.utilization === "number" ? w.utilization : null;
  let reset: React.ReactNode = t("Not reported by Claude");
  if (pct !== null && w?.resets_at) {
    reset = (
      <span title={w.resets_at}>
        {t("Resets in {time}", { time: until(w.resets_at, now) })} · {absolute(w.resets_at)}
      </span>
    );
  } else if (pct !== null) {
    reset = t("Reset time not reported");
  }
  return (
    <div className="flex flex-col gap-1.5 rounded-lg border bg-muted/20 px-3 py-2.5">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[10px] text-muted-foreground">{title}</span>
        <span className={cn("text-lg font-semibold tabular-nums", pct === null && "text-muted-foreground")}>
          {pct === null ? "—" : t("{pct}% used", { pct: Math.round(pct) })}
        </span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-muted">
        {pct !== null && (
          <div
            className={cn("h-full rounded-full transition-all", barColor(pct))}
            style={{ width: `${Math.min(100, Math.max(0, pct))}%` }}
          />
        )}
      </div>
      <div className="text-[10px] text-muted-foreground">{reset}</div>
    </div>
  );
}

export function ClaudeUsageCard() {
  const [usage, setUsage] = React.useState<ClaudeUsage | null>(null);
  const [failed, setFailed] = React.useState(false);
  const [now, setNow] = React.useState(() => Date.now());

  React.useEffect(() => {
    let alive = true;
    let loading = false;
    const load = async () => {
      if (loading) return;
      loading = true;
      try {
        const u = await api.claudeUsage();
        if (!alive) return;
        setUsage(u);
        setFailed(false);
      } catch {
        // Keep the last reading; the header says the backend could not be reached.
        if (alive) setFailed(true);
      } finally {
        loading = false;
        if (alive) setNow(Date.now());
      }
    };
    void load();
    const stopPolling = setVisibleInterval(load, POLL_MS);
    const onFocus = () => void load();
    window.addEventListener("focus", onFocus);
    const tick = window.setInterval(() => setNow(Date.now()), TICK_MS);
    return () => {
      alive = false;
      stopPolling();
      window.removeEventListener("focus", onFocus);
      window.clearInterval(tick);
    };
  }, []);

  const windows = usage?.windows;
  const hasData = usage?.status === "ok" && !!windows;
  const reason = usage?.reason ? (REASON_TEXT[usage.reason] ?? usage.reason) : null;
  const updated = ago(usage?.fetched_at, now);
  const fable = windows?.fable;

  let status = t("Not updated yet");
  if (usage === null && !failed) status = t("Loading");
  else if (updated) status = t("Updated {time}", { time: updated });

  const notes: string[] = [];
  if (failed) {
    notes.push(t("Could not reach the ARTEX backend."));
  } else if (usage) {
    if (hasData && usage.stale && reason) notes.push(t("Last update failed: {reason}", { reason }));
    if (usage.next_refresh_at && (usage.stale || !hasData)) {
      const time = new Date(usage.next_refresh_at).toLocaleTimeString(intlLocale, {
        hour: "2-digit",
        minute: "2-digit",
      });
      notes.push(t("Next attempt {time}", { time }));
    }
  }

  return (
    <Card className="p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold">
          <GaugeIcon className="size-3.5 text-muted-foreground" />
          {t("Claude subscription usage")}
        </div>
        <span
          className={cn(
            "flex items-center gap-1.5 text-[10px] text-muted-foreground",
            (usage?.stale || failed) && "text-amber-500",
          )}
          title={usage?.fetched_at ?? undefined}
        >
          {hasData && !usage?.stale && !failed && (
            <span className="inline-block size-1.5 shrink-0 animate-pulse rounded-full bg-blue-400" />
          )}
          {status}
        </span>
      </div>

      {hasData && windows ? (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
          <UsageRow title={t("5-hour limit")} w={windows.five_hour} now={now} />
          <UsageRow title={t("Weekly limit")} w={windows.seven_day} now={now} />
          <UsageRow title={t("{model} weekly limit", { model: fable?.label || "Fable" })} w={fable} now={now} />
        </div>
      ) : (
        usage !== null && (
          <div
            className="rounded-lg border bg-muted/10 px-3 py-3 text-center text-[10px] text-muted-foreground"
            title={usage.error ?? undefined}
          >
            {reason ?? t("The usage endpoint returned an error.")}
          </div>
        )
      )}

      {notes.length > 0 && (
        <div className="mt-2 text-[10px] text-amber-500" title={usage?.error ?? undefined}>
          {notes.join(" ")}
        </div>
      )}
    </Card>
  );
}
