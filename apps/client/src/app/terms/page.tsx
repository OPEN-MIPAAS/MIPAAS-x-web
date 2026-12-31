import type { Metadata } from 'next';
import Link from 'next/link';
import '@/components/home/tokens.css';
import SmoothScroll from '@/components/home/SmoothScroll';
import HomeNav from '@/components/home/HomeNav';
import RevealFooter from '@/components/home/RevealFooter';

export const metadata: Metadata = {
  title: 'Terms of Use · MIPAAS',
  description: 'Template terms of use governing patient and clinician access to MIPAAS.',
};

const SECTIONS = [
  {
    id: 'acceptance',
    title: '1. Acceptance of Terms',
    body: [
      'By accessing or creating an account on MIPAAS, operated by [Organisation Legal Name], you agree to these Terms of Use and the accompanying Privacy Policy.',
      'This page is an operational template created for the launch checklist. It must be reviewed and approved by qualified legal counsel before production use.',
    ],
  },
  {
    id: 'clinical-disclaimer',
    title: '2. Not a Medical Diagnosis or Emergency Service',
    body: [
      'AI-generated findings, heatmaps, severity flags, and drafted impressions are decision-support and informational outputs only. They are not a medical diagnosis and do not replace evaluation by a qualified healthcare professional.',
      'MIPAAS is not an emergency response service. If you experience a medical emergency, contact local emergency services immediately (for example, 112 in India).',
    ],
  },
  {
    id: 'accounts',
    title: '3. Accounts & Verification',
    body: [
      'You are responsible for keeping your credentials and recovery codes confidential and for all activity performed under your account.',
      'Clinician accounts require manual verification against the applicable medical council register before diagnostic workflows and patient-record access are unlocked. Misrepresenting clinical credentials is strictly prohibited.',
    ],
  },
  {
    id: 'acceptable-use',
    title: '4. Acceptable Use',
    body: [
      'You may upload only health records and imaging studies that you own or are legally authorised to process. You must not attempt to bypass access controls, probe other users’ records, or interfere with platform availability.',
    ],
  },
  {
    id: 'clinician-responsibility',
    title: '5. Clinician Responsibility',
    body: [
      'Verified clinicians retain sole responsibility for reviewing source imaging, exercising independent clinical judgment, editing any AI-assisted draft wording, and signing final reports. Signed reports are locked as part of the clinical record.',
    ],
  },
  {
    id: 'changes-contact',
    title: '6. Modifications, Liability & Governing Law',
    body: [
      'Service availability warranties, limitation of liability clauses, governing law, and dispute-resolution jurisdiction will be finalised by [Organisation Legal Name] prior to commercial launch. Questions may be directed to [legal@example.org].',
    ],
  },
];

export default function TermsPage() {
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
          <h1 className="h-display-l mt-4 text-[var(--h-text)]">Terms of Use</h1>
          <p className="mt-4 text-[15px] text-[var(--h-muted)]">
            Template status: draft pending legal review · Replace bracketed placeholders before production launch.
          </p>

          <div
            role="note"
            className="mt-8 rounded-2xl border border-amber-400/30 bg-amber-400/[0.06] px-6 py-4 text-[14px] leading-relaxed text-amber-100"
          >
            <strong className="font-semibold text-amber-200">Draft legal template:</strong> This document is provided as a
            structural placeholder for the MIPAAS launch checklist and does not constitute legal advice. It must be finalized
            with your organisation’s legal counsel before serving real patients.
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
            <Link href="/privacy" className="text-[var(--h-text)] underline-offset-4 hover:underline">
              Read Privacy Policy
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
