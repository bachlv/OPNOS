import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Field } from "@base-ui/react/field";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

interface PublicIdentity {
  server_pubkey: string;
  server_fingerprint: string;
}

type KeyAction = "generate" | "reuse";

async function getKeyAction(signal: AbortSignal): Promise<KeyAction | "complete"> {
  const response = await fetch("/api/auth/setup", { cache: "no-store", signal });
  if (response.status === 409) return "complete";

  // Older collectors can serve a key status file supplied with the frontend release.
  const status = response.status === 404 || response.status === 405
    ? await fetch("/setup-server-key.json", { cache: "no-store", signal })
    : response;
  if (!status.ok) throw new Error("Server key status is unavailable.");
  const result = await status.json();
  if (typeof result?.has_server_key !== "boolean") throw new Error("Invalid server key status.");
  return result.has_server_key ? "reuse" : "generate";
}

function TechnicalDetails({ children }: { children: ReactNode }) {
  return (
    <details className="text-muted-foreground">
      <summary className="cursor-pointer font-medium">Technical details</summary>
      <div className="mt-2 flex flex-col gap-2">{children}</div>
    </details>
  );
}

export function AdministratorSetup({ onContinue }: { onContinue: () => Promise<void> }) {
  const [identity, setIdentity] = useState<PublicIdentity | null>(null);
  const [alreadyConfigured, setAlreadyConfigured] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [keyAction, setKeyAction] = useState<KeyAction | null>(null);
  const [keyStatusError, setKeyStatusError] = useState(false);
  const [keyStatusAttempt, setKeyStatusAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    void getKeyAction(controller.signal).then(action => {
      if (controller.signal.aborted) return;
      if (action === "complete") setAlreadyConfigured(true);
      else setKeyAction(action);
    }).catch(() => {
      if (!controller.signal.aborted) setKeyStatusError(true);
    });
    return () => controller.abort();
  }, [keyStatusAttempt]);

  async function setup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!keyAction) return;
    const form = event.currentTarget;
    const { token, login, password, confirmation } = Object.fromEntries(new FormData(form));
    if (password !== confirmation) {
      setError("Passwords do not match.");
      return;
    }

    setPending(true);
    setError(null);
    try {
      const response = await fetch("/api/auth/setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, login, password, identity: keyAction }),
      });
      if (response.status === 409) {
        form.reset();
        setAlreadyConfigured(true);
        return;
      }
      if (!response.ok) {
        const result = await response.json().catch(() => null);
        const message = result?.error;
        setError(
          message === "Provision the server Noise key first, or select Generate on server."
            ? "The existing server key is unavailable. Check that it’s in place, then try again."
            : message ?? "Could not complete setup. Try again.",
        );
        return;
      }
      const publicIdentity: PublicIdentity = await response.json();
      form.reset();
      setIdentity(publicIdentity);
    } catch {
      setError("Could not reach the setup service. Try again.");
    } finally {
      setPending(false);
    }
  }

  async function continueToSignIn() {
    setPending(true);
    setError(null);
    try {
      await onContinue();
    } catch {
      setError("Could not reach the sign-in service. Try again.");
    } finally {
      setPending(false);
    }
  }

  if (identity || alreadyConfigured) {
    return (
      <Card>
        <CardHeader>
          <CardTitle><h1>Administrator setup complete</h1></CardTitle>
        </CardHeader>
        {identity && (
          <CardContent className="flex flex-col gap-3">
            <p>Copy this public key to each agent’s server key setting.</p>
            <Label htmlFor="server-public-key">Server public key</Label>
            <Input
              id="server-public-key"
              className="font-mono"
              value={identity.server_pubkey}
              onFocus={(event) => event.currentTarget.select()}
              readOnly
            />
            <TechnicalDetails>
              <p>Agents use this public key to verify the server over Noise. Set it as <code>AGENT_SERVER_PUBKEY</code>.</p>
              <p>Fingerprint <code>{identity.server_fingerprint}</code></p>
            </TechnicalDetails>
          </CardContent>
        )}
        {error && <CardContent><p role="alert" className="text-destructive">{error}</p></CardContent>}
        <CardFooter>
          <Button type="button" className="w-full" disabled={pending} onClick={continueToSignIn}>
            Continue to sign in
          </Button>
        </CardFooter>
      </Card>
    );
  }

  return (
    <form onSubmit={setup}>
      <Card>
        <CardHeader>
          <CardTitle><h1>Set up OPNOS</h1></CardTitle>
          <CardDescription>Get a one-time token from a terminal on the OPNOS server.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <code className="break-words">opnsense-server admin bootstrap-token</code>
          <fieldset className="flex flex-col gap-4" disabled={pending}>
            <Field.Root className="flex flex-col gap-2">
              <Label htmlFor="bootstrap-token">Bootstrap token</Label>
              <Input id="bootstrap-token" name="token" type="password" autoComplete="off" required />
            </Field.Root>
            <Field.Root className="flex flex-col gap-2">
              <Label htmlFor="setup-login">Username or email</Label>
              <Input id="setup-login" name="login" autoComplete="username" required maxLength={254} />
            </Field.Root>
            <Field.Root className="flex flex-col gap-2">
              <Label htmlFor="setup-password">Password</Label>
              <Input id="setup-password" name="password" type="password" autoComplete="new-password" required minLength={15} maxLength={1024} />
            </Field.Root>
            <Field.Root className="flex flex-col gap-2">
              <Label htmlFor="setup-confirmation">Confirm password</Label>
              <Input id="setup-confirmation" name="confirmation" type="password" autoComplete="new-password" required minLength={15} maxLength={1024} />
            </Field.Root>
          </fieldset>
          <section aria-labelledby="setup-server-key" className="flex flex-col gap-2">
            <h2 id="setup-server-key" className="font-medium">Server key</h2>
            {keyAction ? (
              <p>{keyAction === "reuse" ? "Use existing key" : "Generate new key"}</p>
            ) : keyStatusError ? (
              <>
                <p role="alert" className="text-destructive">Could not check the server key.</p>
                <Button type="button" variant="outline" className="self-start" onClick={() => {
                  setKeyStatusError(false);
                  setKeyStatusAttempt(attempt => attempt + 1);
                }}>
                  Retry
                </Button>
              </>
            ) : (
              <p role="status">Checking for a server key…</p>
            )}
          </section>
          <TechnicalDetails>
            <p>OPNOS agents use the Noise protocol to connect securely. The server stores the private key at <code>SERVER_KEY_PATH</code> and shares the public key for agent setup.</p>
          </TechnicalDetails>
          {error && <p role="alert" className="text-destructive">{error}</p>}
        </CardContent>
        <CardFooter>
          <Button type="submit" disabled={pending || !keyAction} className="w-full">{pending ? "Creating administrator…" : "Complete setup"}</Button>
        </CardFooter>
      </Card>
    </form>
  );
}
