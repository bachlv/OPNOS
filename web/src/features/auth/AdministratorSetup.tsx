import { useState, type FormEvent } from "react";
import { Field } from "@base-ui/react/field";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

interface PublicIdentity {
  server_pubkey: string;
  server_fingerprint: string;
}

export function AdministratorSetup({ onContinue }: { onContinue: () => Promise<void> }) {
  const [identity, setIdentity] = useState<PublicIdentity | null>(null);
  const [alreadyConfigured, setAlreadyConfigured] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function setup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const { token, login, password, confirmation, identity } = Object.fromEntries(new FormData(form));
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
        body: JSON.stringify({ token, login, password, identity }),
      });
      if (response.status === 409) {
        form.reset();
        setAlreadyConfigured(true);
        return;
      }
      if (!response.ok) {
        const result = await response.json().catch(() => null);
        setError(result?.error ?? "Could not complete setup. Try again.");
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
            <p>Use this public key as <code>AGENT_SERVER_PUBKEY</code> on each agent.</p>
            <Label htmlFor="server-public-key">Server public key</Label>
            <Input
              id="server-public-key"
              className="font-mono"
              value={identity.server_pubkey}
              onFocus={(event) => event.currentTarget.select()}
              readOnly
            />
            <p>Fingerprint <code>{identity.server_fingerprint}</code></p>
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
            <fieldset className="flex flex-col gap-2">
              <legend className="mb-2 font-medium">Server Noise identity</legend>
              <Label><input type="radio" name="identity" value="generate" defaultChecked />Generate on server if needed</Label>
              <Label><input type="radio" name="identity" value="reuse" />Use the key provisioned on the server</Label>
            </fieldset>
          </fieldset>
          {error && <p role="alert" className="text-destructive">{error}</p>}
        </CardContent>
        <CardFooter>
          <Button type="submit" disabled={pending} className="w-full">{pending ? "Creating administrator…" : "Complete setup"}</Button>
        </CardFooter>
      </Card>
    </form>
  );
}
