import { useEffect, useId, useState, type FormEvent } from "react";
import { Field } from "@base-ui/react/field";
import { CircleHelp } from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

import { minimumPasswordLength, minimumPasswordPattern, passwordInputLimit } from "./password-policy";

interface PublicIdentity {
  server_pubkey: string;
  server_fingerprint: string;
}

type KeyAction = "generate" | "reuse";


async function getKeyAction(signal: AbortSignal): Promise<KeyAction | "complete"> {
  const response = await fetch("/api/auth/setup", { cache: "no-store", signal });
  if (response.status === 409) return "complete";

  if (!response.ok) throw new Error("Server key status is unavailable.");
  const result = await response.json();
  if (typeof result?.has_server_key !== "boolean") throw new Error("Invalid server key status.");
  return result.has_server_key ? "reuse" : "generate";
}

function ServerKeyHelp() {
  const [open, setOpen] = useState(false);
  const triggerId = useId();
  const contentId = `${triggerId}-help`;
  return (
    <Tooltip open={open} onOpenChange={setOpen} triggerId={triggerId}>
      <TooltipTrigger id={triggerId} closeOnClick={false} render={
        <Button
          type="button"
          variant="ghost"
          size="icon-lg"
          aria-label="Server key help"
          aria-describedby={open ? contentId : undefined}
          onFocus={event => {
            if (event.currentTarget.matches(":focus-visible")) setOpen(true);
          }}
          onClick={() => setOpen(open => !open)}
        />
      }>
        <CircleHelp />
      </TooltipTrigger>
      <TooltipContent id={contentId} role="tooltip" side="bottom">
        Agents use the server public key to verify the server over Noise. If you replace the key, update each agent’s pin to the new public key.
      </TooltipContent>
    </Tooltip>
  );
}

export function AdministratorSetup({ onContinue }: { onContinue: () => Promise<void> }) {
  const [identity, setIdentity] = useState<PublicIdentity | null>(null);
  const [alreadyConfigured, setAlreadyConfigured] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [keyAction, setKeyAction] = useState<KeyAction | null>(null);
  const [hasServerKey, setHasServerKey] = useState(false);
  const [keyStatusError, setKeyStatusError] = useState(false);
  const [keyStatusAttempt, setKeyStatusAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    void getKeyAction(controller.signal).then(action => {
      if (controller.signal.aborted) return;
      if (action === "complete") setAlreadyConfigured(true);
      else {
        setHasServerKey(action === "reuse");
        setKeyAction(action);
      }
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
        body: JSON.stringify({
          token,
          login,
          password,
          identity: hasServerKey && keyAction === "generate" ? "replace" : keyAction,
        }),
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
            <p>Copy this public key to each agent’s server key setting.</p>
            <Label htmlFor="server-public-key">Server public key</Label>
            <Input
              id="server-public-key"
              className="font-mono"
              value={identity.server_pubkey}
              onFocus={(event) => event.currentTarget.select()}
              readOnly
            />
            <p>Agent setting <code className="font-mono">AGENT_SERVER_PUBKEY</code></p>
            <p>Fingerprint <code className="font-mono">{identity.server_fingerprint}</code></p>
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
          <code className="font-mono break-words">opnos-server admin bootstrap-token</code>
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
              <Input id="setup-password" name="password" type="password" autoComplete="new-password" required minLength={minimumPasswordLength} pattern={minimumPasswordPattern} maxLength={passwordInputLimit} aria-describedby="setup-password-hint" />
              <p id="setup-password-hint" className="text-muted-foreground">Use at least {minimumPasswordLength} characters.</p>
            </Field.Root>
            <Field.Root className="flex flex-col gap-2">
              <Label htmlFor="setup-confirmation">Confirm password</Label>
              <Input id="setup-confirmation" name="confirmation" type="password" autoComplete="new-password" required minLength={minimumPasswordLength} pattern={minimumPasswordPattern} maxLength={passwordInputLimit} />
            </Field.Root>
          </fieldset>
          <fieldset className="flex flex-col gap-2" disabled={pending}>
            <legend className="mb-1 font-medium">
              <span className="inline-flex items-center gap-1">Server key <ServerKeyHelp /></span>
            </legend>
            {keyAction ? (
              <>
                {hasServerKey && (
                  <Label>
                    <input type="radio" name="server-key" checked={keyAction === "reuse"} onChange={() => setKeyAction("reuse")} />
                    Use existing key
                  </Label>
                )}
                <Label>
                  <input
                    type="radio"
                    name="server-key"
                    checked={keyAction === "generate"}
                    onChange={() => setKeyAction("generate")}
                    aria-describedby={hasServerKey && keyAction === "generate" ? "server-key-replacement" : undefined}
                  />
                  Generate new key
                </Label>
                {hasServerKey && keyAction === "generate" && (
                  <p id="server-key-replacement" className="text-muted-foreground">Update each agent’s pin after replacing the server key.</p>
                )}
              </>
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
          </fieldset>
          {error && <p role="alert" className="text-destructive">{error}</p>}
        </CardContent>
        <CardFooter>
          <Button type="submit" disabled={pending || !keyAction} className="w-full">{pending ? "Creating administrator…" : "Complete setup"}</Button>
        </CardFooter>
      </Card>
    </form>
  );
}
