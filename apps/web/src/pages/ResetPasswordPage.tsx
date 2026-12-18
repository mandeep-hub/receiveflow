// Sets a new password with the link from a password reset email
// (/reset-password#token=...).
//
// - The token is read once from the URL fragment, then removed from the
//   address bar before the page is painted. It lives only in this page's
//   state: never in storage, never logged, never shown.
// - While the page is open, the referrer policy is "no-referrer".
// - A successful reset does not log in: the user goes to the login page.
import { useEffect, useLayoutEffect, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { passwordResetApi } from "@/api/passwordReset";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  FORGOT_PASSWORD_PATH,
  LOGIN_PATH,
  newPasswordProblem,
  readResetToken,
  removeTokenFromAddressBar,
  RESET_DONE,
  RESET_LINK_MISSING,
  RESET_LINK_UNUSABLE,
} from "@/passwordReset/passwordResetRules";
import { applyNoReferrerPolicy } from "@/passwordReset/referrerPolicy";
import { MIN_PASSWORD_LENGTH } from "@/users/userRules";

type Status = "form" | "done" | "unusable";

const linkClass = "text-muted-foreground underline-offset-4 hover:text-foreground hover:underline";

function ResetPasswordPage() {
  // Read during the first render, before the effect below clears the address.
  const [token, setToken] = useState(() => readResetToken(window.location.hash));
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [status, setStatus] = useState<Status>("form");

  useLayoutEffect(() => {
    removeTokenFromAddressBar(window);
  }, []);

  useEffect(() => applyNoReferrerPolicy(document), []);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (submitting || !token) {
      return;
    }

    const problem = newPasswordProblem(password, confirmation);

    if (problem) {
      setError(problem);
      return;
    }

    setError("");
    setSubmitting(true);

    try {
      const result = await passwordResetApi.confirmReset(token, password);

      if (result.ok) {
        setToken(null);
        setPassword("");
        setConfirmation("");
        setStatus("done");
      } else if (result.linkUnusable) {
        setToken(null);
        setPassword("");
        setConfirmation("");
        setStatus("unusable");
      } else {
        setError(result.message);
      }
    } catch {
      setError("Changing the password failed. Please try again.");
    } finally {
      setSubmitting(false);
    }
  }

  const showForm = status === "form" && token !== null;

  return (
    <div className="flex min-h-screen items-center justify-center bg-muted/40 p-4">
      <Card className="w-full max-w-sm">
        <CardHeader>
          <CardTitle className="text-2xl">Reset password</CardTitle>
          {showForm && (
            <CardDescription>
              Choose a new password of at least {MIN_PASSWORD_LENGTH} characters.
            </CardDescription>
          )}
        </CardHeader>

        <CardContent className="space-y-4">
          {status === "done" && (
            <>
              <p role="status" className="rounded-md border p-3 text-sm">
                {RESET_DONE}
              </p>
              <Button className="w-full" render={<Link to={LOGIN_PATH} />} nativeButton={false}>
                Go to login
              </Button>
            </>
          )}

          {(status === "unusable" || (status === "form" && token === null)) && (
            <>
              <p role="alert" className="rounded-md border p-3 text-sm">
                {status === "unusable" ? RESET_LINK_UNUSABLE : RESET_LINK_MISSING}
              </p>
              <p className="text-center text-sm">
                <Link to={FORGOT_PASSWORD_PATH} className={linkClass}>
                  Request a new reset link
                </Link>
              </p>
            </>
          )}

          {showForm && (
            <form onSubmit={handleSubmit} className="space-y-4" noValidate>
              <div className="space-y-2">
                <label htmlFor="reset-password" className="block text-sm font-medium">
                  New password
                </label>
                <Input
                  id="reset-password"
                  type="password"
                  autoComplete="new-password"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  disabled={submitting}
                  required
                  autoFocus
                />
              </div>

              <div className="space-y-2">
                <label htmlFor="reset-password-confirm" className="block text-sm font-medium">
                  Confirm new password
                </label>
                <Input
                  id="reset-password-confirm"
                  type="password"
                  autoComplete="new-password"
                  value={confirmation}
                  onChange={(event) => setConfirmation(event.target.value)}
                  disabled={submitting}
                  required
                />
              </div>

              {error && (
                <p role="alert" className="text-sm text-destructive">
                  {error}
                </p>
              )}

              <Button
                type="submit"
                className="w-full"
                disabled={submitting || password === "" || confirmation === ""}
              >
                {submitting ? "Saving..." : "Set new password"}
              </Button>
            </form>
          )}

          {status !== "done" && (
            <p className="text-center text-sm">
              <Link to={LOGIN_PATH} className={linkClass}>
                Back to login
              </Link>
            </p>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

export default ResetPasswordPage;
