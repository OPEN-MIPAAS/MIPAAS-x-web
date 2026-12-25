/**
 * Twilio provider for one-time codes (Twilio Verify) and short updates (Programmable Messaging),
 * over SMS or WhatsApp. Ported from the former Python add-on (apps/addons/twilio_phone); requests
 * use the documented REST endpoints with HTTP Basic authentication and form-encoded bodies.
 *   Verify:   POST https://verify.twilio.com/v2/Services/{ServiceSid}/Verifications | /VerificationCheck
 *   Messages: POST https://api.twilio.com/2010-04-01/Accounts/{AccountSid}/Messages.json
 */
import { AppError } from '../../lib/errors.ts';

export interface TwilioSettings {
  accountSid: string;
  authToken: string;
  verifyServiceSid: string;
  messagingServiceSid: string;
  smsFrom: string;
  whatsappFrom: string;
}

export type Channel = 'sms' | 'whatsapp';

const TIMEOUT_MS = 15_000;

class TwilioRejected extends Error {
  readonly status: number;
  readonly detail: string;

  constructor(status: number, detail: string) {
    super(`Twilio rejected the request (${status})`);
    this.status = status;
    this.detail = detail;
  }
}

export function twilioConfigured(settings: TwilioSettings): boolean {
  return Boolean(settings.accountSid && settings.authToken && settings.verifyServiceSid);
}


async function post(settings: TwilioSettings, url: string, fields: Record<string, string>): Promise<unknown> {
  const auth = Buffer.from(`${settings.accountSid}:${settings.authToken}`).toString('base64');
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { authorization: `Basic ${auth}`, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new AppError("Couldn't reach the messaging service. Please try again.", 503, 'unreachable');
  }
  const body: unknown = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = typeof body === 'object' && body !== null && 'message' in body ? String(body.message) : '';
    throw new TwilioRejected(response.status, detail);
  }
  return body;
}


export async function startVerification(
  settings: TwilioSettings,
  phone: string,
  channel: Channel,
): Promise<void> {
  try {
    await post(settings, `https://verify.twilio.com/v2/Services/${settings.verifyServiceSid}/Verifications`, {
      To: phone,
      Channel: channel,
    });
  } catch (error) {
    if (!(error instanceof TwilioRejected)) {
      throw error;
    }
    if (error.status === 429) {
      throw new AppError('Too many codes requested. Please wait a few minutes.', 429, 'locked');
    }
    const detail = error.detail.toLowerCase();
    if (detail.includes('verified tester') || detail.includes('unverified')) {
      throw new AppError(
        "This number isn't allowed yet: the Twilio trial can only text numbers verified in the Twilio console.",
        502,
        'trial_unverified',
      );
    }
    throw new AppError("We couldn't send a code to that number.", 502, 'send_failed');
  }
}


export async function checkVerification(
  settings: TwilioSettings,
  phone: string,
  code: string,
): Promise<boolean> {
  try {
    const body = await post(
      settings,
      `https://verify.twilio.com/v2/Services/${settings.verifyServiceSid}/VerificationCheck`,
      { To: phone, Code: code },
    );
    return typeof body === 'object' && body !== null && 'status' in body && body.status === 'approved';
  } catch (error) {
    // 404: no pending verification (expired, used, or too many attempts); 429: locked out.
    if (error instanceof TwilioRejected && (error.status === 404 || error.status === 429)) {
      return false;
    }
    if (error instanceof TwilioRejected) {
      throw new AppError("We couldn't check that code right now.", 502, `twilio_${error.status}`);
    }
    throw error;
  }
}


function messageFields(
  settings: TwilioSettings,
  phone: string,
  body: string,
  channel: Channel,
): Record<string, string> | null {
  if (channel === 'whatsapp') {
    if (!settings.whatsappFrom) {
      return null;
    }
    const from = settings.whatsappFrom.startsWith('whatsapp:')
      ? settings.whatsappFrom
      : `whatsapp:${settings.whatsappFrom}`;
    return { From: from, To: `whatsapp:${phone}`, Body: body };
  }
  if (settings.messagingServiceSid) {
    return { MessagingServiceSid: settings.messagingServiceSid, To: phone, Body: body };
  }
  return settings.smsFrom ? { From: settings.smsFrom, To: phone, Body: body } : null;
}


export function twilioCanSendUpdates(settings: TwilioSettings, channel: Channel): boolean {
  return twilioConfigured(settings) && messageFields(settings, '+10000000000', '', channel) !== null;
}


export async function sendText(
  settings: TwilioSettings,
  phone: string,
  body: string,
  channel: Channel,
): Promise<void> {
  const fields = messageFields(settings, phone, body.slice(0, 1000), channel);
  if (!fields) {
    throw new AppError('No sender is configured for this channel.', 503, 'no_sender');
  }
  try {
    await post(
      settings,
      `https://api.twilio.com/2010-04-01/Accounts/${settings.accountSid}/Messages.json`,
      fields,
    );
  } catch (error) {
    if (error instanceof TwilioRejected) {
      throw new AppError('The message could not be sent.', 502, `twilio_${error.status}`);
    }
    throw error;
  }
}
