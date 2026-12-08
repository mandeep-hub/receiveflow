// The two password-reset emails. Plain text only; nothing in them comes from
// the request except through the user's stored email address.
import type { MailMessage } from "../mail/index.js";

// The token goes after "#", so browsers never send it to a server: it stays out
// of web server logs and Referer headers.
export function passwordResetLink(frontendOrigin: string, token: string) {
  return `${frontendOrigin}/reset-password#token=${token}`;
}

export function passwordResetEmail(options: {
  to: string;
  link: string;
  ttlMinutes: number;
}): MailMessage {
  return {
    to: options.to,
    subject: "Reset your ReceiveFlow password",
    text: [
      "Someone asked to reset the password for your ReceiveFlow account.",
      "",
      "To choose a new password, open this link:",
      options.link,
      "",
      `The link works once and expires in ${options.ttlMinutes} minutes.`,
      "",
      "If you didn't ask for this, you can ignore this email: your password will not change.",
    ].join("\n"),
  };
}

export function passwordChangedEmail(options: { to: string }): MailMessage {
  return {
    to: options.to,
    subject: "Your ReceiveFlow password was changed",
    text: [
      "The password for your ReceiveFlow account was just changed using a reset link,",
      "and you were logged out everywhere.",
      "",
      "If you didn't do this, contact your ReceiveFlow administrator straight away.",
    ].join("\n"),
  };
}
