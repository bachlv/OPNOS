import { useEffect, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { minimumPasswordLength, minimumPasswordPattern, passwordInputLimit } from "@/modules/auth/password-policy";

export function AuthenticationSettings({ onPasswordChanged }: { onPasswordChanged: () => void }) {
  const [login, setLogin] = useState<string>();
  const [accountError, setAccountError] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<{ message: string; field?: "current" | "confirmation" }>();

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch("/api/auth/account", { signal: controller.signal });
        if (!response.ok) throw new Error("Account lookup failed.");
        const account = await response.json();
        if (typeof account.login !== "string") throw new Error("Invalid account response.");
        setLogin(account.login);
      } catch {
        if (!controller.signal.aborted) setAccountError(true);
      }
    })();
    return () => controller.abort();
  }, []);

  async function changePassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const current = fields.get("current_password");
    const next = fields.get("new_password");
    if (next !== fields.get("confirmation")) {
      setError({ message: "New passwords do not match.", field: "confirmation" });
      return;
    }

    setPending(true);
    setError(undefined);
    try {
      const response = await fetch("/api/auth/password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ current_password: current, new_password: next }),
      });
      if (response.ok) {
        form.reset();
        onPasswordChanged();
        return;
      }
      const failure = await response.json().catch(() => null);
      const message = typeof failure?.error === "string" ? failure.error : "Could not change the password.";
      setError({
        message,
        field: message === "The current password is incorrect." ? "current" : undefined,
      });
    } catch {
      setError({ message: "Could not reach the server. Try again." });
    } finally {
      setPending(false);
    }
  }

  return (
    <form onSubmit={changePassword}>
      <Card className="md:max-w-lg">
        <CardHeader>
          <CardTitle><h2>Authentication</h2></CardTitle>
          <CardDescription className="wrap-anywhere">
            {accountError ? "Could not load the signed-in account." : login ? <>Signed in as <strong>{login}</strong></> : "Loading account…"}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <fieldset disabled={pending || !login}>
            <FieldGroup>
              <Field data-invalid={error?.field === "current"}>
                <FieldLabel htmlFor="current-password">Current password</FieldLabel>
                <Input id="current-password" name="current_password" type="password" autoComplete="current-password" required maxLength={passwordInputLimit} aria-invalid={error?.field === "current"} aria-describedby={error?.field === "current" ? "password-change-error" : undefined} />
              </Field>
              <Field>
                <FieldLabel htmlFor="new-password">New password</FieldLabel>
                <Input id="new-password" name="new_password" type="password" autoComplete="new-password" required minLength={minimumPasswordLength} pattern={minimumPasswordPattern} maxLength={passwordInputLimit} aria-describedby="new-password-hint" />
                <FieldDescription id="new-password-hint">Use at least {minimumPasswordLength} characters.</FieldDescription>
              </Field>
              <Field data-invalid={error?.field === "confirmation"}>
                <FieldLabel htmlFor="confirm-new-password">Confirm new password</FieldLabel>
                <Input id="confirm-new-password" name="confirmation" type="password" autoComplete="new-password" required minLength={minimumPasswordLength} pattern={minimumPasswordPattern} maxLength={passwordInputLimit} aria-invalid={error?.field === "confirmation"} aria-describedby={error?.field === "confirmation" ? "password-change-error" : undefined} />
              </Field>
            </FieldGroup>
          </fieldset>
          {error && <p id="password-change-error" role="alert" className="mt-3 text-destructive">{error.message}</p>}
        </CardContent>
        <CardFooter className="flex flex-wrap gap-3">
          <Button type="submit" disabled={pending || !login}>{pending ? "Changing password…" : "Change password"}</Button>
          <FieldDescription>Changing your password signs you out on all devices.</FieldDescription>
        </CardFooter>
      </Card>
    </form>
  );
}
