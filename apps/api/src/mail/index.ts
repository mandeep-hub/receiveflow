// Outgoing email. The rest of the API only sees the Mailer interface, so the
// delivery service can be swapped without touching the auth code.
//
//   MAIL_TRANSPORT=console   development default: prints each message, with
//                            its links, to the API's console. Refused in
//                            production.
//   MAIL_TRANSPORT=memory    keeps messages in memory (mailer.sent), for
//                            automated tests. Refused in production.
//   MAIL_TRANSPORT=disabled  sends nothing and logs only that a message was
//                            dropped (no recipient, no content).
//
// In production MAIL_TRANSPORT must be set explicitly, so a deployment never
// prints reset links to its logs by default. Azure Communication Services
// Email will be added here as another transport.

export type MailMessage = {
  to: string;
  subject: string;
  text: string;
};

export interface Mailer {
  // Resolves once the message has been handed to the delivery service.
  send(message: MailMessage): Promise<void>;
}

export const MAIL_TRANSPORTS = ["console", "memory", "disabled"] as const;

export type MailTransport = (typeof MAIL_TRANSPORTS)[number];

export type MailConfig = { transport: MailTransport };

// Transports that keep or print message content; never allowed in production.
const DEVELOPMENT_ONLY: MailTransport[] = ["console", "memory"];

export function loadMailConfig(env: NodeJS.ProcessEnv = process.env): MailConfig {
  const production = env.NODE_ENV === "production";
  const configured = env.MAIL_TRANSPORT?.trim().toLowerCase();

  if (!configured) {
    if (production) {
      throw new Error(
        `MAIL_TRANSPORT must be set in production (one of: ${MAIL_TRANSPORTS.filter((t) => !DEVELOPMENT_ONLY.includes(t)).join(", ")})`,
      );
    }

    return { transport: "console" };
  }

  if (!(MAIL_TRANSPORTS as readonly string[]).includes(configured)) {
    throw new Error(`MAIL_TRANSPORT must be one of: ${MAIL_TRANSPORTS.join(", ")}`);
  }

  const transport = configured as MailTransport;

  if (production && DEVELOPMENT_ONLY.includes(transport)) {
    throw new Error(`MAIL_TRANSPORT=${transport} is for development and tests only; it is refused in production`);
  }

  return { transport };
}

// Whether users can receive email from this transport, and so whether password
// reset by email is offered. "console" counts: in development the link is read
// from the API's console.
export function deliversEmail(config: MailConfig): boolean {
  return config.transport !== "disabled";
}

export type MemoryMailer = Mailer & { transport: "memory"; sent: MailMessage[] };

export function createMemoryMailer(): MemoryMailer {
  const sent: MailMessage[] = [];

  return {
    transport: "memory",
    sent,
    async send(message) {
      sent.push({ ...message });
    },
  };
}

export function createConsoleMailer(write: (text: string) => void = console.log): Mailer {
  return {
    async send(message) {
      write(
        [
          "----- [dev mail] not sent; printed for local development -----",
          `To: ${message.to}`,
          `Subject: ${message.subject}`,
          "",
          message.text,
          "----- [dev mail] end -----",
        ].join("\n"),
      );
    },
  };
}

export function createDisabledMailer(write: (text: string) => void = console.warn): Mailer {
  return {
    async send() {
      write("[mail] MAIL_TRANSPORT=disabled: an email was not sent");
    },
  };
}

export function createMailer(config: MailConfig): Mailer {
  switch (config.transport) {
    case "console":
      return createConsoleMailer();
    case "memory":
      return createMemoryMailer();
    case "disabled":
      return createDisabledMailer();
  }
}
