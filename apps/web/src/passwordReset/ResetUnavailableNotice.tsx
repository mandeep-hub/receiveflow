// Shown on the Forgot Password page, in place of the form, when the server
// can't send email (MAIL_TRANSPORT=disabled): the user is told to contact an
// administrator instead of waiting for a link that never comes.
import { RESET_BY_EMAIL_UNAVAILABLE } from "@/passwordReset/passwordResetRules";

function ResetUnavailableNotice() {
  return (
    <p role="status" className="rounded-md border p-3 text-sm text-muted-foreground">
      {RESET_BY_EMAIL_UNAVAILABLE}
    </p>
  );
}

export default ResetUnavailableNotice;
