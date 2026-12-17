import nodemailer from 'nodemailer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { authEmailTransport } from './email';
import { StagingSendRefusedError } from '@/lib/runtime/staging-guard';

// v1.1-a: in staging the SMTP transport refuses any to/cc/bcc not on STAGING_ALLOWED_RECIPIENTS.
// A real nodemailer jsonTransport stands in for SMTP, so the 'compile' plugin runs as in production.

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

function transport() {
  vi.stubEnv('SMTP_URL', 'smtps://test.invalid');
  vi.stubEnv('AUTH_EMAIL_FROM', 'test@example.invalid');
  const real = nodemailer.createTransport.bind(nodemailer);
  vi.spyOn(nodemailer, 'createTransport').mockImplementation((() => real({ jsonTransport: true })) as typeof nodemailer.createTransport);
  return authEmailTransport();
}

describe('authentication email in staging', () => {
  it('refuses to, cc or bcc not on the list', async () => {
    vi.stubEnv('APP_ENV', 'staging');
    vi.stubEnv('STAGING_ALLOWED_RECIPIENTS', 'qa@example.test,@team.example.test');
    const t = transport();
    await expect(t.sendMail({ from: 'a@example.invalid', to: 'stranger@example.com', text: 'x' })).rejects.toBeInstanceOf(StagingSendRefusedError);
    await expect(t.sendMail({ from: 'a@example.invalid', to: 'qa@example.test', cc: 'other@example.com', text: 'x' })).rejects.toBeInstanceOf(StagingSendRefusedError);
    await expect(t.sendMail({ from: 'a@example.invalid', to: 'qa@example.test', bcc: [{ name: 'X', address: 'x@example.com' }], text: 'x' })).rejects.toBeInstanceOf(StagingSendRefusedError);
    await expect(t.sendMail({ from: 'a@example.invalid', text: 'x' })).rejects.toBeInstanceOf(StagingSendRefusedError);
  });

  it('sends to listed addresses (case-insensitive) and listed domains', async () => {
    vi.stubEnv('APP_ENV', 'staging');
    vi.stubEnv('STAGING_ALLOWED_RECIPIENTS', 'qa@example.test,@team.example.test');
    const t = transport();
    await expect(t.sendMail({ from: 'a@example.invalid', to: 'QA <QA@Example.test>', cc: 'dev@team.example.test', text: 'x' })).resolves.toBeTruthy();
  });

  it('APP_ENV unset: no plugin, any recipient is sent as before', async () => {
    vi.stubEnv('APP_ENV', '');
    vi.stubEnv('STAGING_ALLOWED_RECIPIENTS', '');
    const t = transport();
    const use = vi.spyOn(t, 'use');
    await expect(t.sendMail({ from: 'a@example.invalid', to: 'anyone@example.com', text: 'x' })).resolves.toBeTruthy();
    expect(use).not.toHaveBeenCalled();
  });
});
