// Asks for an email address and requests a password reset link. The reply is
// the same whether or not the address belongs to an account, so the page shows
// the same confirmation for every accepted request.
//
// When the server can't send email, the form is replaced by a request to
// contact an administrator: as soon as the page learns this from the API, or
// when a request is refused for that reason.
import { useEffect, useState, type FormEvent } from "react";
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
  PasswordResetRequestError,
  PasswordResetUnavailableError,
} from "@/passwordReset/passwordResetApi";
import {
  emailProblem,
  LOGIN_PATH,
  RESET_REQUEST_SENT,
} from "@/passwordReset/passwordResetRules";
import ResetUnavailableNotice from "@/passwordReset/ResetUnavailableNotice";

function ForgotPasswordPage() {
  const [email, setEmail] = useState("");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [sent, setSent] = useState(false);
  const [unavailable, setUnavailable] = useState(false);

  useEffect(() => {
    let active = true;

    void passwordResetApi.isAvailable().then((available) => {
      if (active && !available) {
        setUnavailable(true);
      }
    });

    return () => {
      active = false;
    };
  }, []);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (submitting) {
      return;
    }

    const problem = emailProblem(email);

    if (problem) {
      setError(problem);
      return;
    }

    setError("");
    setSubmitting(true);

    try {
      await passwordResetApi.requestReset(email);
      setSent(true);
    } catch (err) {
      if (err instanceof PasswordResetUnavailableError) {
        setUnavailable(true);
        return;
      }

      setError(
        err instanceof PasswordResetRequestError
          ? err.message
          : "Sending the reset link failed. Please try again.",
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-muted/40 p-4">
      <Card className="w-full max-w-sm">
        <CardHeader>
          <CardTitle className="text-2xl">Forgot password</CardTitle>
          <CardDescription>
            {unavailable
              ? "Your administrator can reset your password."
              : sent
                ? "Check your email."
                : "Enter your email address and we will send you a link to reset your password."}
          </CardDescription>
        </CardHeader>

        <CardContent className="space-y-4">
          {unavailable ? (
            <ResetUnavailableNotice />
          ) : sent ? (
            <p role="status" className="rounded-md border p-3 text-sm text-muted-foreground">
              {RESET_REQUEST_SENT}
            </p>
          ) : (
            <form onSubmit={handleSubmit} className="space-y-4" noValidate>
              <div className="space-y-2">
                <label htmlFor="forgot-email" className="block text-sm font-medium">
                  Email
                </label>
                <Input
                  id="forgot-email"
                  type="email"
                  autoComplete="username"
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  disabled={submitting}
                  aria-invalid={error !== "" || undefined}
                  required
                  autoFocus
                />
              </div>

              {error && (
                <p role="alert" className="text-sm text-destructive">
                  {error}
                </p>
              )}

              <Button type="submit" className="w-full" disabled={submitting || email.trim() === ""}>
                {submitting ? "Sending..." : "Send reset link"}
              </Button>
            </form>
          )}

          <p className="text-center text-sm">
            <Link
              to={LOGIN_PATH}
              className="text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
            >
              Back to login
            </Link>
          </p>
        </CardContent>
      </Card>
    </div>
  );
}

export default ForgotPasswordPage;
