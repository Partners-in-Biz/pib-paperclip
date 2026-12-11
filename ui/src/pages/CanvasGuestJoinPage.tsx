import { useEffect, useState } from "react";
import { useParams } from "react-router-dom";
import { Headphones, Loader2, Lock, Users } from "lucide-react";
import type {
  PlanningCanvasGuestInvitePreview,
  PlanningCanvasGuestJoinResult,
} from "@paperclipai/shared";
import { planningCanvasGuestApi } from "@/api/planningCanvases";
import { GuestBoardView } from "@/components/planning-canvas/guest/GuestBoardView";
import { Button } from "@/components/ui/button";

function storageKey(token: string) {
  return `paperclip:canvas-guest:${token}`;
}

export function CanvasGuestJoinPage() {
  const { token = "" } = useParams<{ token: string }>();
  const [preview, setPreview] = useState<PlanningCanvasGuestInvitePreview | null>(null);
  const [loading, setLoading] = useState(true);
  const [session, setSession] = useState<PlanningCanvasGuestJoinResult | null>(() => {
    if (!token || typeof sessionStorage === "undefined") return null;
    try {
      const raw = sessionStorage.getItem(storageKey(token));
      return raw ? (JSON.parse(raw) as PlanningCanvasGuestJoinResult) : null;
    } catch {
      return null;
    }
  });
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!token) {
      setPreview({ valid: false, reason: "not_found" });
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    void planningCanvasGuestApi
      .inspectInvite(token)
      .then((res) => {
        if (cancelled) return;
        setPreview(res);
        if (!res.valid) {
          setSession(null);
          try {
            sessionStorage.removeItem(storageKey(token));
          } catch {
            // ignore
          }
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    const trimmedName = name.trim();
    const trimmedEmail = email.trim();
    if (!trimmedName) {
      setError("Please enter your name.");
      return;
    }
    if (!trimmedEmail || !trimmedEmail.includes("@")) {
      setError("Please enter a valid email address.");
      return;
    }
    setSubmitting(true);
    try {
      const joined = await planningCanvasGuestApi.join(token, {
        name: trimmedName,
        email: trimmedEmail,
      });
      try {
        sessionStorage.setItem(storageKey(token), JSON.stringify(joined));
      } catch {
        // ignore storage quota
      }
      setSession(joined);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not join session");
    } finally {
      setSubmitting(false);
    }
  }

  if (session) {
    return (
      <GuestBoardView
        session={session}
        onLeave={() => {
          try {
            sessionStorage.removeItem(storageKey(token));
          } catch {
            // ignore
          }
          setSession(null);
        }}
      />
    );
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-background p-4">
      <div className="w-full max-w-md rounded-2xl border border-border bg-card p-6 shadow-lg">
        {loading ? (
          <div className="flex flex-col items-center gap-3 py-8 text-sm text-muted-foreground">
            <Loader2 className="size-6 animate-spin" />
            Checking invite link…
          </div>
        ) : !preview?.valid ? (
          <div className="py-4 text-center">
            <Lock className="mx-auto mb-3 size-8 text-muted-foreground" />
            <h1 className="text-base font-semibold text-foreground">Invite link unavailable</h1>
            <p className="mt-1.5 text-sm text-muted-foreground">
              {preview?.reason === "revoked"
                ? "This invite link was revoked by the host."
                : preview?.reason === "expired"
                  ? "This invite link has expired."
                  : preview?.reason === "archived"
                    ? "This canvas board has been archived."
                    : "This invite link could not be found. Please ask the host for a fresh link."}
            </p>
          </div>
        ) : (
          <>
            <div className="mb-5">
              <div className="mb-2 inline-flex items-center gap-1.5 rounded-full bg-primary/10 px-2.5 py-0.5 text-xs font-medium text-primary">
                <Users className="size-3.5" />
                {preview.companyName}
              </div>
              <h1 className="text-lg font-semibold text-foreground">{preview.boardTitle}</h1>
              <p className="mt-1 text-sm text-muted-foreground">
                {preview.label ? `${preview.label} — ` : ""}Enter your name and email to join this live canvas session.
              </p>
              <div className="mt-3 flex flex-wrap gap-2 text-xs text-muted-foreground">
                <span className="rounded-md border border-border bg-muted/50 px-2 py-0.5">
                  Access: <strong className="font-medium text-foreground capitalize">{preview.access}</strong>
                </span>
                {preview.allowVoice ? (
                  <span className="inline-flex items-center gap-1 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-emerald-600 dark:text-emerald-400">
                    <Headphones className="size-3" /> Voice huddle enabled
                  </span>
                ) : null}
              </div>
            </div>

            <form onSubmit={handleSubmit} className="space-y-3.5" data-testid="canvas-guest-join-form">
              <label className="block space-y-1">
                <span className="text-xs font-medium text-foreground">Your name</span>
                <input
                  type="text"
                  required
                  autoFocus
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Jane Smith"
                  className="h-9 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground outline-none focus:border-ring"
                />
              </label>

              <label className="block space-y-1">
                <span className="text-xs font-medium text-foreground">Email address</span>
                <input
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="jane@company.com"
                  className="h-9 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground outline-none focus:border-ring"
                />
              </label>

              {error ? (
                <p role="alert" className="text-xs text-destructive">
                  {error}
                </p>
              ) : null}

              <Button type="submit" className="w-full" disabled={submitting}>
                {submitting ? (
                  <>
                    <Loader2 className="mr-2 size-4 animate-spin" /> Joining session…
                  </>
                ) : (
                  "Join Live Session"
                )}
              </Button>
            </form>
          </>
        )}
      </div>
    </div>
  );
}
