import { useState, type FormEvent } from "react";
import { Field } from "@base-ui/react/field";
import { BrandMark } from "@/components/ui/brand-mark";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { AdministratorSetup } from "./administrator-setup";

export type AdministratorSession = "setup_required" | "signed_out" | "authenticated";
type SignInStatus = Exclude<AdministratorSession, "authenticated"> | "loading" | "unavailable";

export async function getAdministratorSession(signal?: AbortSignal): Promise<AdministratorSession> {
  const response = await fetch("/api/auth/session", { cache: "no-store", signal });
  if (!response.ok) throw new Error("Could not check administrator sign-in.");
  const status: unknown = await response.json();
  if (status === "setup_required" || status === "signed_out" || status === "authenticated") {
    return status;
  }
  throw new Error("Unexpected response from the sign-in service.");
}

export function AdministratorSignIn({
  status,
  passwordChanged,
  onCheckSession,
}: {
  status: SignInStatus;
  passwordChanged: boolean;
  onCheckSession: () => Promise<AdministratorSession>;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function checkSession() {
    setPending(true);
    setError(null);
    try {
      await onCheckSession();
    } catch {
      setError("Could not reach the sign-in service. Try again.");
    } finally {
      setPending(false);
    }
  }

  async function signIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const { login, password } = Object.fromEntries(new FormData(form));
    setPending(true);
    setError(null);

    try {
      const response = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ login, password }),
      });
      const passwordInput = form.elements.namedItem("password");
      if (passwordInput instanceof HTMLInputElement) passwordInput.value = "";

      if (!response.ok) {
        if (response.status === 401) setError("Invalid username, email or password.");
        else if (response.status === 429) setError("Too many attempts. Try again in a minute.");
        else if (response.status === 403) setError("Open OPNOS at its configured web address.");
        else if (response.status === 409) await onCheckSession();
        else setError("Sign-in failed. Try again.");
        return;
      }

      if ((await onCheckSession()) !== "authenticated") {
        setError("OPNOS could not establish a browser session. Check that cookies are allowed.");
      }
    } catch {
      setError("Could not reach the sign-in service. Try again.");
    } finally {
      setPending(false);
    }
  }

  return (
    <main className="grid min-h-dvh place-items-center bg-canvas px-4 py-12 text-ink">
      <div className="flex w-full max-w-sm flex-col gap-4">
        <div className="flex items-center gap-2 self-center text-sm font-medium">
          <BrandMark size={24} />
          <span>OPNOS</span>
        </div>
        {status === "setup_required" ? (
          <AdministratorSetup onContinue={async () => {
            await onCheckSession();
          }} />
        ) : (
          <form onSubmit={signIn}>
            <Card>
              <CardHeader>
                <CardTitle><h1>Administrator sign-in</h1></CardTitle>
              </CardHeader>
              <CardContent className="flex flex-col gap-4">
                {status === "signed_out" && (
                  <fieldset className="flex flex-col gap-4" disabled={pending}>
                    {passwordChanged && <p role="status">Password changed. Sign in with your new password.</p>}
                    <Field.Root className="flex flex-col gap-2">
                      <Label htmlFor="login">Username or email</Label>
                      <Input id="login" name="login" autoComplete="username" required maxLength={254} />
                    </Field.Root>
                    <Field.Root className="flex flex-col gap-2">
                      <Label htmlFor="password">Password</Label>
                      <Input id="password" name="password" type="password" autoComplete="current-password" required maxLength={1024} />
                    </Field.Root>
                  </fieldset>
                )}
                {status === "loading" && <p role="status">Checking session…</p>}
                {status === "unavailable" && <p role="status">The sign-in service is unavailable.</p>}
                {error && <p role="alert" className="text-destructive">{error}</p>}
              </CardContent>
              {status !== "loading" && (
                <CardFooter>
                  {status === "signed_out" ? (
                    <Button type="submit" disabled={pending} className="w-full">{pending ? "Signing in…" : "Sign in"}</Button>
                  ) : (
                    <Button type="button" onClick={checkSession} disabled={pending} className="w-full">Retry</Button>
                  )}
                </CardFooter>
              )}
            </Card>
          </form>
        )}
      </div>
    </main>
  );
}
