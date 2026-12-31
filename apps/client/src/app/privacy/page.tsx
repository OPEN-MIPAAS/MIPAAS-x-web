import type { Metadata } from 'next';
import Link from 'next/link';
import '@/components/home/tokens.css';
import SmoothScroll from '@/components/home/SmoothScroll';
import HomeNav from '@/components/home/HomeNav';
import RevealFooter from '@/components/home/RevealFooter';

export const metadata: Metadata = {
  title: 'Privacy Policy · MIPAAS',
  description: 'Template privacy policy describing how MIPAAS handles personal and health data.',
};

const SECTIONS = [
  {
    id: 'overview',
    title: '1. Overview',
    body: [
      'This Privacy Policy explains how [Organisation Legal Name] ("MIPAAS", "we", "us") collects, uses, stores, shares, and protects personal and sensitive health data when you use the MIPAAS web portal, clinician workstation, APIs, and related services.',
      'This page is an operational template created to unblock deployment review. It must be reviewed, completed, and approved by qualified legal counsel before MIPAAS serves real patients under applicable privacy laws (including India’s Digital Personal Data Protection Act, 2023, the EU GDPR, or HIPAA where applicable).',
    ],
  },
  {
    id: 'data-collected',
    title: '2. Data We Collect',
    body: [
      'Account and identity data: name, email address, hashed password, verification status, two-factor authentication metadata, and active session details. Clinicians also provide medical registration number, specialty, and optional clinic/organisation details.',
      'Patient-entered health data: profile fields, daily vitals check-ins, symptoms, medication lists and dose logs, uploaded documents, and imaging studies (such as DICOM radiographs, PNG/JPEG/WEBP images).',
      'Clinical workflow data: care-link consents, messages between connected patients and doctors, consultation requests, clinician notes, signed diagnostic reports, and audit logs recording security-relevant events.',
    ],
  },
  {
    id: 'use-of-data',
    title: '3. How We Use Data',
    body: [
      'We store and process the information you provide strictly to operate the service: maintaining your health record, running imaging triage models when requested, enabling clinician review, sending account/notification emails, and enforcing security controls.',
      'Where optional AI assistance is enabled, patient records are only sent to third-party language model providers if you have explicitly granted AI processing consent in your account settings. You may withdraw that consent at any time.',
    ],
  },
  {
    id: 'sharing',
    title: '4. Sharing & Third-Party Processors',
    body: [
      'Care connections: a doctor can only view the specific record areas you choose to share while your care link is active. Either party may revoke a connection at any time.',
      'Sub-processors: infrastructure hosting, transactional email (SMTP), optional SMS delivery, and consented AI providers (such as [List Approved LLM Vendors]) process data strictly under written Data Processing Agreements (DPAs).',
      'We do not sell personal or health data.',
    ],
  },
  {
    id: 'rights',
    title: '5. Your Rights & Controls',
    body: [
      'Export: patients can download a machine-readable copy of their health record from their account at any time.',
      'Erasure: patients can permanently delete their account and associated data self-service. Clinician and staff accounts may be retained where signed clinical reports must be preserved by law.',
      'Correction & grievance redressal: to request correction, lodge a complaint, or exercise statutory rights, contact our Grievance / Data Protection Officer at [privacy@example.org].',
    ],
  },
  {
    id: 'security',
    title: '6. Security & Retention',
    body: [
      'MIPAAS uses transport encryption (HTTPS/TLS), HttpOnly session cookies, role-based access control, optional two-step verification with recovery codes, shared rate limiting, and audit logging. Data retention schedules and breach-notification timelines will be published here by [Organisation Legal Name] prior to launch.',
    ],
  },
];

export default function PrivacyPage() {
  return (
    <div id="top" className="home-root min-h-screen">
      <SmoothScroll />
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[60] focus:rounded-lg focus:bg-[var(--h-text)] focus:px-4 focus:py-2 focus:text-[var(--h-ink)]"
      >
        Skip to content
      </a>
      <HomeNav />
      <main id="main-content" tabIndex={-1} className="relative z-10 bg-[var(--h-page)] pb-[var(--h-section-y)] pt-32">
        <article className="h-container mx-auto max-w-4xl">
          <p className="text-[13px] font-medium uppercase tracking-[0.12em] text-[var(--h-muted)]">Legal</p>
          <h1 className="h-display-l mt-4 text-[var(--h-text)]">Privacy Policy</h1>
          <p className="mt-4 text-[15px] text-[var(--h-muted)]">
            Template status: draft pending legal review · Replace bracketed placeholders before production launch.
          </p>

          <div
            role="note"
            className="mt-8 rounded-2xl border border-amber-400/30 bg-amber-400/[0.06] px-6 py-4 text-[14px] leading-relaxed text-amber-100"
          >
            <strong className="font-semibold text-amber-200">Draft legal template:</strong> This document is provided as a
            structural placeholder for the MIPAAS launch checklist and does not constitute legal advice. It must be finalized
            with your organisation’s legal counsel and named Data Protection / Grievance Officer before serving real patients.
          </div>

          <div className="mt-12 space-y-10">
            {SECTIONS.map((section) => (
              <section key={section.id} id={section.id} className="border-t border-[var(--h-hairline)] pt-8">
                <h2 className="text-[22px] font-medium tracking-[-0.015em] text-[var(--h-text)]">{section.title}</h2>
                <div className="mt-4 space-y-3 text-[16px] leading-[1.65] text-[var(--h-text-2)]">
                  {section.body.map((paragraph, i) => (
                    <p key={i}>{paragraph}</p>
                  ))}
                </div>
              </section>
            ))}
          </div>

          <div className="mt-14 flex flex-wrap items-center gap-6 border-t border-[var(--h-hairline)] pt-8 text-[15px] text-[var(--h-muted)]">
            <Link href="/terms" className="text-[var(--h-text)] underline-offset-4 hover:underline">
              Read Terms of Use
            </Link>
            <Link href="/signup" className="hover:text-[var(--h-text)]">
              Create an account
            </Link>
          </div>
        </article>
      </main>
      <RevealFooter />
    </div>
  );
}
