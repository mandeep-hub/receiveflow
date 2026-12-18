// Terminal helpers for the interactive commands. They contain no database
// code, so a command can check its arguments and terminal before loading
// Prisma. (create-admin, manage-users and reset-admin-password still carry
// their own copies of these.)

// A refusal with a message that is safe to print as is.
export class Stop extends Error {}

// Reads one line from the terminal in raw mode. With hidden = true nothing is
// echoed. Enter finishes; Backspace deletes; Ctrl+C (or Ctrl+D on an empty
// line) cancels; other control keys and escape sequences are ignored.
export function prompt(question: string, hidden = false): Promise<string> {
  return new Promise((resolve, reject) => {
    const input = process.stdin;
    const output = process.stdout;
    let value = "";

    const finish = (error?: Error) => {
      input.off("data", onData);
      input.setRawMode(false);
      input.pause();
      output.write("\n");

      if (error) {
        reject(error);
      } else {
        resolve(value);
      }
    };

    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === "\r" || char === "\n") {
          finish();
          return;
        }

        if (char === "\u0003" || (char === "\u0004" && value === "")) {
          finish(new Stop("cancelled"));
          return;
        }

        // Escape sequences (arrow keys and so on): ignore the rest of this input.
        if (char === "\u001b") {
          return;
        }

        if (char === "\u007f" || char === "\b") {
          if (value.length > 0) {
            value = Array.from(value).slice(0, -1).join("");
            if (!hidden) output.write("\b \b");
          }
          continue;
        }

        if (char < " ") {
          continue;
        }

        value += char;
        if (!hidden) output.write(char);
      }
    };

    output.write(question);
    input.setEncoding("utf8");
    input.setRawMode(true);
    input.resume();
    input.on("data", onData);
  });
}

// Refuses piped input and output, so a password can never be piped in or
// captured from a script.
export function assertInteractiveTerminal() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Stop("run this script in an interactive terminal (input cannot be piped in)");
  }
}

// Host, port and database name only: never the user name or password.
export function describeTarget(databaseUrl: string) {
  let url: URL;

  try {
    url = new URL(databaseUrl);
  } catch {
    throw new Stop("DATABASE_URL is not a valid URL");
  }

  return {
    host: url.hostname,
    port: url.port || "5432",
    database: decodeURIComponent(url.pathname.replace(/^\//, "")),
  };
}

// A short error code such as P2002, or undefined. Never the error message,
// which can quote a query and its values.
export function errorCode(error: unknown) {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Za-z0-9_]{1,32}$/.test(code) ? code : undefined;
}
