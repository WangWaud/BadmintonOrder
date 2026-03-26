import { execFile } from "node:child_process";
import { promisify } from "node:util";

import nodemailer from "nodemailer";

import type { Logger } from "./logger.js";

const execFileAsync = promisify(execFile);

export async function notifyUser(
  logger: Logger,
  title: string,
  message: string,
  options: {
    desktopNotification: boolean;
    sound: boolean;
    email?: {
      enabled: boolean;
      recipient: string;
    };
  }
): Promise<void> {
  await logger.info("User notification requested", {
    title,
    desktopNotification: options.desktopNotification,
    sound: options.sound,
    emailEnabled: options.email?.enabled ?? false,
    emailRecipient: options.email?.recipient
  });

  if (options.email?.enabled) {
    await sendEmailNotification(logger, title, message, options.email.recipient);
  }

  if (process.platform !== "darwin") {
    return;
  }

  if (options.desktopNotification) {
    const script = `display notification ${toAppleScriptString(message)} with title ${toAppleScriptString(
      title
    )}`;
    await execFileAsync("osascript", ["-e", script]).catch(async (error) => {
      await logger.warn("Desktop notification failed", {
        error: error instanceof Error ? error.message : String(error)
      });
    });
  }

  if (options.sound) {
    await execFileAsync("afplay", ["/System/Library/Sounds/Glass.aiff"]).catch(async (error) => {
      await logger.warn("Sound notification failed", {
        error: error instanceof Error ? error.message : String(error)
      });
    });
  }
}

function toAppleScriptString(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

async function sendEmailNotification(
  logger: Logger,
  title: string,
  message: string,
  recipient: string
): Promise<void> {
  const host = process.env.SMTP_HOST;
  const port = Number(process.env.SMTP_PORT ?? "465");
  const secure = process.env.SMTP_SECURE ? process.env.SMTP_SECURE === "true" : port === 465;
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  const from = process.env.SMTP_FROM ?? user;

  if (!host || !user || !pass || !from) {
    await logger.warn("Email notification skipped because SMTP environment variables are incomplete", {
      required: ["SMTP_HOST", "SMTP_USER", "SMTP_PASS", "SMTP_FROM"],
      recipient
    });
    return;
  }

  try {
    const transporter = nodemailer.createTransport({
      host,
      port,
      secure,
      auth: {
        user,
        pass
      }
    });

    await transporter.sendMail({
      from,
      to: recipient,
      subject: title,
      text: message
    });

    await logger.info("Email notification sent", {
      recipient,
      subject: title
    });
  } catch (error) {
    await logger.warn("Email notification failed", {
      recipient,
      error: error instanceof Error ? error.message : String(error)
    });
  }
}
