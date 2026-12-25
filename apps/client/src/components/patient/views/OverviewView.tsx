'use client';

import React, { useMemo, useState } from 'react';
import Link from 'next/link';
import {
  ActivityIcon,
  ArrowRightIcon,
  CalendarCheckIcon,
  CalendarDaysIcon,
  ChartNoAxesColumnIncreasingIcon,
  ChevronRightIcon,
  HeartPulseIcon,
  LayersIcon,
  MailIcon,
  MessageSquareIcon,
  PillIcon,
  PlusIcon,
  ScanLineIcon,
  StethoscopeIcon,
  UserPlusIcon,
  UserSearchIcon,
} from 'lucide-react';
import { authApi } from '@/lib/auth/api';
import { useSession } from '@/lib/auth/SessionProvider';
import { useI18n } from '@/lib/i18n/I18nProvider';
import { localISODate, patientApi, type LatestReading, type LogMetric, type Overview } from '@/lib/patient/api';
import { cn } from '@/lib/utils';
import { Alert, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardAction, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Item, ItemActions, ItemContent, ItemDescription, ItemGroup, ItemMedia, ItemTitle } from '@/components/ui/item';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import DoseList from '../DoseList';
import { ErrorBox, PageHeader, useFormat, useLoader, useToast } from '../ui';
import { SeverityDot, StatusPill, bpStatus, glucoseStatus, heartRateStatus, spo2Status, temperatureStatus, type VitalStatus } from '../vitals';

/** Any lucide icon component. */
type IconType = React.ComponentType<{ className?: string; strokeWidth?: number }>;

const READING_ORDER: LogMetric[] = ['systolic', 'heart_rate', 'glucose', 'spo2', 'temperature_c', 'weight_kg', 'sleep_hours', 'steps'];

/** Which trend on the Daily log a reading opens (see LogView's chart ids). */
const TREND_ID: Partial<Record<LogMetric, string>> = {
  systolic: 'bp',
  heart_rate: 'hr',
  glucose: 'glu',
  spo2: 'spo2',
  temperature_c: 'temp',
  weight_kg: 'wt',
  sleep_hours: 'sleep',
  steps: 'steps',
};

function useReading() {
  const { t } = useI18n();
  const f = useFormat();
  return (metric: LogMetric, r: LatestReading): { label: string; value: string; unit: string; status?: VitalStatus } => {
    const u = (k: string) => t(`patient.units.${k}`);
    switch (metric) {
      case 'systolic':
        return {
          label: t('patient.metrics.bp'),
          value: `${f.num(r.value)}/${r.diastolic != null ? f.num(r.diastolic) : '—'}`,
          unit: u('mmhg'),
          status: r.diastolic != null ? bpStatus(r.value, r.diastolic) : undefined,
        };
      case 'heart_rate':
        return { label: t('patient.metrics.heart_rate'), value: f.num(r.value), unit: u('bpm'), status: heartRateStatus(r.value) };
      case 'glucose':
        return { label: t('patient.metrics.glucose'), value: f.num(r.value), unit: u('mgdl'), status: glucoseStatus(r.value, r.context) };
      case 'spo2':
        return { label: t('patient.metrics.spo2'), value: f.num(r.value), unit: u('pct'), status: spo2Status(r.value) };
      case 'temperature_c':
        return { label: t('patient.metrics.temperature_c'), value: f.num(r.value, 1), unit: u('c'), status: temperatureStatus(r.value) };
      case 'weight_kg':
        return { label: t('patient.metrics.weight_kg'), value: f.num(r.value, 1), unit: u('kg') };
      case 'sleep_hours':
        return { label: t('patient.metrics.sleep_hours'), value: f.num(r.value, 1), unit: u('h') };
      case 'steps':
        return { label: t('patient.metrics.steps'), value: f.num(r.value), unit: u('steps') };
      default:
        return { label: metric, value: f.num(r.value), unit: '' };
    }
  };
}

/** A link styled as a shadcn Button (Base UI: render + nativeButton={false}). */
function LinkButton({
  href,
  children,
  variant = 'outline',
  size,
  className,
}: {
  href: string;
  children: React.ReactNode;
  variant?: 'default' | 'outline' | 'ghost';
  size?: 'sm' | 'default';
  className?: string;
}) {
  return (
    <Button variant={variant} size={size} className={className} nativeButton={false} render={<Link href={href} />}>
      {children}
    </Button>
  );
}

function ViewAll({ href, label }: { href: string; label: string }) {
  return (
    <Button variant="ghost" size="sm" className="-mr-2 text-muted-foreground hover:text-foreground" nativeButton={false} render={<Link href={href} />}>
      {label}
      <ArrowRightIcon data-icon="inline-end" aria-hidden="true" />
    </Button>
  );
}

/** Empty state inside a card: an icon, a sentence and one action, centred in the space the card has. */
function CardEmpty({ text, action, icon: Icon }: { text: string; action?: React.ReactNode; icon?: IconType }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-4 py-6 text-center">
      {Icon && (
        <span aria-hidden="true" className="h-illus">
          <Icon className="size-9" strokeWidth={1.5} />
        </span>
      )}
      <p className="max-w-[40ch] text-body text-pretty text-foreground/80">{text}</p>
      {action}
    </div>
  );
}

/* --------------------------------------------------------------------- header */

function Greeting({ data }: { data: Overview }) {
  const { user } = useSession();
  const { t } = useI18n();
  const f = useFormat();
  const hour = new Date().getHours();
  const first = (user?.name || '').split(/\s+/)[0] || '';
  const key = hour < 12 ? 'morning' : hour < 17 ? 'afternoon' : 'evening';

  return (
    <PageHeader
      eyebrow={
        <span className="inline-flex items-center gap-1.5">
          <CalendarDaysIcon aria-hidden="true" className="size-3.5" />
          {f.date(data.date, { weekday: 'long', day: 'numeric', month: 'long' })}
        </span>
      }
      title={t(`patient.greeting.${key}`, { name: first })}
      subtitle={data.streak_days > 0 ? t('patient.overview.streak', { n: f.num(data.streak_days) }) : t('patient.overview.streakNone')}
      action={
        <>
          <LinkButton href="/patient/log" variant="default" className="h-key h-pill">
            <PlusIcon data-icon="inline-start" aria-hidden="true" />
            {t('patient.overview.logCta')}
          </LinkButton>
          <LinkButton href="/patient/xrays" className="h-pill h-pill-outline">
            <ScanLineIcon data-icon="inline-start" aria-hidden="true" />
            {t('patient.overview.uploadXray')}
          </LinkButton>
        </>
      }
    />
  );
}

/**
 * One cell of the "today" strip: an icon, a label, the figure, and a small graphic on the right.
 * The graphics that look like charts are drawn from the patient's own data (see TodayStrip).
 */
function Stat({ label, value, sub, art, icon: Icon }: { label: string; value: string; sub?: string; art?: React.ReactNode; icon: IconType }) {
  return (
    <Card size="sm" className="h-stat relative gap-0 overflow-hidden">
      <div className="flex min-w-0 flex-1 items-start gap-3 px-(--card-spacing)">
        <span aria-hidden="true" className="h-icon-tile size-10 rounded-[11px]">
          <Icon className="size-5" strokeWidth={1.75} />
        </span>
        <div className="relative z-10 flex min-w-0 flex-col">
          <p className="line-clamp-2 text-sm leading-snug font-medium text-foreground/85">{label}</p>
          <p className="mt-1 font-heading text-[1.875rem] leading-9 font-semibold tracking-[-0.03em] tabular-nums">{value}</p>
          {sub && <p className="text-meta text-muted-foreground">{sub}</p>}
        </div>
      </div>
      {art && (
        <div aria-hidden="true" className="pointer-events-none absolute right-3 bottom-2.5 hidden h-14 w-[42%] max-w-36 sm:block">
          {art}
        </div>
      )}
    </Card>
  );
}

const ART_W = 140;
const ART_H = 56;

/** Smooth area through the given values (Catmull-Rom as cubic Béziers); flat when every value is 0. */
function AreaArt({ values }: { values: number[] }) {
  const max = Math.max(...values, 0);
  const pts = values.map((v, i): [number, number] => [
    (i * ART_W) / Math.max(1, values.length - 1),
    max === 0 ? ART_H - 3 : ART_H - 3 - (v / max) * (ART_H - 10),
  ]);
  let d = `M${pts[0][0]},${pts[0][1]}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)];
    const [p1, p2] = [pts[i], pts[i + 1]];
    const p3 = pts[Math.min(pts.length - 1, i + 2)];
    d += ` C${p1[0] + (p2[0] - p0[0]) / 6},${p1[1] + (p2[1] - p0[1]) / 6} ${p2[0] - (p3[0] - p1[0]) / 6},${p2[1] - (p3[1] - p1[1]) / 6} ${p2[0]},${p2[1]}`;
  }
  return (
    <svg viewBox={`0 0 ${ART_W} ${ART_H}`} preserveAspectRatio="none" className="size-full overflow-visible">
      <defs>
        <linearGradient id="h-area-fill" x1="0" x2="0" y1="0" y2="1">
          <stop offset="0" stopColor="#fff" stopOpacity=".22" />
          <stop offset="1" stopColor="#fff" stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={`${d} L${ART_W},${ART_H} L0,${ART_H} Z`} fill="url(#h-area-fill)" />
      <path d={d} fill="none" stroke="#fff" strokeOpacity=".7" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}


/** A hill whose outline fills from left to right with the share of today's doses taken. */
function HillArt({ share }: { share: number }) {
  const d = `M0,${ART_H - 3} C${ART_W * 0.3},${ART_H - 3} ${ART_W * 0.38},8 ${ART_W * 0.55},8 S${ART_W * 0.8},${ART_H - 3} ${ART_W},${ART_H - 3}`;
  return (
    <svg viewBox={`0 0 ${ART_W} ${ART_H}`} preserveAspectRatio="none" className="size-full overflow-visible">
      <path d={d} fill="none" stroke="#fff" strokeOpacity=".16" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
      {share > 0 && (
        <path d={d} pathLength={1} strokeDasharray={`${share} 1`} fill="none" stroke="#fff" strokeOpacity=".8" strokeWidth="1.75" vectorEffect="non-scaling-stroke" />
      )}
    </svg>
  );
}


/** Four rising bars, lit up to the 7-day adherence rate. */
function BarsArt({ rate }: { rate: number | null }) {
  const lit = rate == null ? 0 : Math.round(rate * 4);
  return (
    <div className="flex h-full items-end justify-end gap-2">
      {[0.35, 0.55, 0.78, 1].map((h, i) => (
        <span key={h} className={cn('w-2.5 rounded-[3px]', i < lit ? 'bg-white/85' : 'bg-white/12')} style={{ height: `${h * 100}%` }} />
      ))}
    </div>
  );
}


/** Decorative stack of layered sheets for the records tile (not data). */
function StackArt() {
  return (
    <svg viewBox="0 0 80 56" className="ml-auto h-full">
      {[30, 20, 10].map((y, i) => (
        <path
          key={y}
          d={`M40 ${y} L72 ${y + 10} L40 ${y + 20} L8 ${y + 10} Z`}
          fill="#fff"
          fillOpacity={0.06 + i * 0.05}
          stroke="#fff"
          strokeOpacity={0.35 + i * 0.2}
          strokeWidth="1"
        />
      ))}
    </svg>
  );
}


function TodayStrip({ data, checkInsByDay }: { data: Overview; checkInsByDay: number[] }) {
  const { t } = useI18n();
  const f = useFormat();
  const adherence = data.adherence_7d;
  const { doses_taken: taken, doses_scheduled: scheduled } = data.today;
  return (
    <section aria-labelledby="overview-today">
      <h2 id="overview-today" className="sr-only">{t('common.today')}</h2>
      <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
        <Stat icon={CalendarCheckIcon} label={t('patient.overview.checkIns')} value={f.num(data.today.check_ins)} art={<AreaArt values={checkInsByDay} />} />
        <Stat
          icon={PillIcon}
          label={t('patient.overview.doses')}
          value={scheduled ? `${f.num(taken)}/${f.num(scheduled)}` : '—'}
          art={<HillArt share={scheduled ? Math.min(1, taken / scheduled) : 0} />}
        />
        <Stat
          icon={ChartNoAxesColumnIncreasingIcon}
          label={t('patient.overview.adherence')}
          value={adherence ? f.pct(adherence.rate) : '—'}
          art={<BarsArt rate={adherence ? adherence.rate : null} />}
        />
        <Stat icon={LayersIcon} label={t('patient.nav.records')} value={f.num(data.counts.documents + data.counts.xrays)} art={<StackArt />} />
      </div>
    </section>
  );
}

/* ------------------------------------------------------------- getting set up */

/**
 * Banners for the two set-up steps that need the patient: confirming the e-mail address (amber: an
 * unconfirmed address blocks account recovery and doctor connections) and completing the profile.
 * Each reads a real field and disappears once done; the other first steps live in the cards' empty states.
 */
function Notices({ data, email }: { data: Overview; email: string }) {
  const { t } = useI18n();
  const [resend, setResend] = useState<'idle' | 'pending' | 'sent'>('idle');

  async function onResend() {
    setResend('pending');
    try {
      await authApi.requestVerification();
      setResend('sent');
    } catch {
      setResend('idle');
    }
  }

  const showEmail = !data.email_verified;
  const showProfile = data.profile.completeness < 1;
  if (!showEmail && !showProfile) return null;

  return (
    <section aria-label={t('ux.setup.title')} className="flex flex-col gap-3">
      {showEmail && (
        <div className="h-notice h-notice-warn">
          <MailIcon aria-hidden="true" className="size-6 text-foreground/90" strokeWidth={1.6} />
          <div className="flex min-w-0 flex-col gap-0.5">
            <p className="font-medium">{t('care.overview.verifyTitle')}</p>
            <p className="text-sm text-foreground/80" role="status">
              {resend === 'sent' ? t('care.overview.verifySent') : t('care.overview.verifyBody', { email })}
            </p>
          </div>
          {resend !== 'sent' && (
            <Button variant="outline" className="h-pill h-pill-warn col-start-2 h-10 w-fit sm:col-start-auto" disabled={resend === 'pending'} onClick={onResend}>
              {resend === 'pending' && <Spinner data-icon="inline-start" />}
              {t('care.overview.verifyResend')}
            </Button>
          )}
        </div>
      )}
      {showProfile && (
        <div className="h-notice">
          <UserSearchIcon aria-hidden="true" className="size-6 text-foreground/90" strokeWidth={1.6} />
          <div className="flex min-w-0 flex-col gap-0.5">
            <p className="font-medium">{t('patient.overview.completeProfile')}</p>
            <p className="text-sm text-foreground/80">{t('patient.overview.completeProfileBody')}</p>
          </div>
          <LinkButton href="/patient/profile" className="h-pill h-pill-outline col-start-2 h-10 w-fit sm:col-start-auto">
            {t('patient.overview.completeProfileCta')}
          </LinkButton>
        </div>
      )}
    </section>
  );
}

/** Things another person is waiting on: doctors asking to connect and unread messages. */
function Waiting({ data }: { data: Overview }) {
  const { t } = useI18n();
  const f = useFormat();
  const { care } = data;
  if (care.pending_invites.length === 0 && care.unread_messages === 0) return null;

  return (
    <section aria-label={t('care.overview.title')} className="flex flex-col gap-2">
      {care.pending_invites.map((link) => (
        <Alert key={link.id} className="flex items-center gap-3 border-[var(--glass-border)] py-2.5 backdrop-blur-md *:[svg]:translate-y-0">
          <UserPlusIcon className="text-ring" />
          <AlertTitle className="min-w-0 flex-1 truncate">
            {t('care.overview.wantsToConnect', { name: link.doctor ? t('care.drName', { name: link.doctor.name }) : t('care.formerDoctor') })}
            {link.doctor?.specialty && <span className="font-normal text-muted-foreground"> · {link.doctor.specialty}</span>}
          </AlertTitle>
          <LinkButton href="/patient/care" size="sm">
            {t('care.overview.review')}
          </LinkButton>
        </Alert>
      ))}
      {care.unread_messages > 0 && (
        <Alert className="flex items-center gap-3 border-[var(--glass-border)] py-2.5 backdrop-blur-md *:[svg]:translate-y-0">
          <MessageSquareIcon className="text-ring" />
          <AlertTitle className="min-w-0 flex-1 truncate">
            {care.unread_messages === 1 ? t('care.overview.unreadOne') : t('care.overview.unreadMany', { n: f.num(care.unread_messages) })}
          </AlertTitle>
          <LinkButton href="/patient/care?tab=messages" size="sm">
            {t('care.overview.read')}
          </LinkButton>
        </Alert>
      )}
    </section>
  );
}

/* ------------------------------------------------------------------- readings */

/** Tiny trend line drawn from the patient's own recent check-ins. */
function Sparkline({ values }: { values: number[] }) {
  if (values.length < 3) return <span aria-hidden="true" className="hidden w-[72px] sm:block" />;
  const w = 72;
  const h = 24;
  const pad = 3;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const pts = values.map((v, i) => [pad + (i * (w - pad * 2)) / (values.length - 1), max === min ? h / 2 : h - pad - ((v - min) / (max - min)) * (h - pad * 2)]);
  const d = pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join('');
  const [lx, ly] = pts[pts.length - 1];
  return (
    <svg viewBox={`0 0 ${w} ${h}`} width={w} height={h} aria-hidden="true" className="hidden shrink-0 text-chart-1 sm:block">
      <path d={d} fill="none" stroke="currentColor" strokeOpacity={0.5} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx={lx} cy={ly} r="2.25" fill="currentColor" />
    </svg>
  );
}

function ReadingsCard({ data, trend }: { data: Overview; trend: (m: LogMetric) => number[] }) {
  const { t } = useI18n();
  const f = useFormat();
  const reading = useReading();
  const rows = READING_ORDER.filter((m) => data.latest[m]);

  return (
    <Card className="h-full lg:col-span-7">
      <CardHeader>
        <CardTitle className="flex items-center gap-3">
          <span aria-hidden="true" className="h-badge-icon">
            <ActivityIcon className="size-5" strokeWidth={1.6} />
          </span>
          <h2 className="text-[1.1875rem]">{t('patient.overview.latestReadings')}</h2>
        </CardTitle>
        <CardAction>
          <ViewAll href="/patient/log" label={t('common.viewAll')} />
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-1 flex-col">
        {rows.length === 0 ? (
          <CardEmpty
            icon={HeartPulseIcon}
            text={t('patient.overview.noReadings')}
            action={
              <LinkButton href="/patient/log" variant="default" className="h-key h-pill px-10">
                {t('patient.overview.logCta')}
              </LinkButton>
            }
          />
        ) : (
          <ul className="-mx-2 flex flex-col">
            {rows.map((m, i) => {
              const r = data.latest[m]!;
              const view = reading(m, r);
              const id = TREND_ID[m];
              return (
                <li key={m} className={cn(i > 0 && 'border-t')}>
                  <Link
                    href={id ? `/patient/log?metric=${id}` : '/patient/log'}
                    aria-label={`${view.label}: ${view.value} ${view.unit}. ${t('ux.seeTrend', { metric: view.label })}`}
                    className="group flex items-center gap-4 rounded-control px-2 py-3 transition-colors hover:bg-white/[0.04] focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
                  >
                    <div className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate text-body">{view.label}</span>
                      <span className="text-meta text-muted-foreground">{f.relDay(r.log_date)}</span>
                    </div>
                    <Sparkline values={trend(m)} />
                    <div className="flex w-[7.5rem] shrink-0 flex-col items-end gap-1 sm:w-36">
                      <p className="flex items-baseline gap-1">
                        <span className="font-heading text-title font-semibold tabular-nums">{view.value}</span>
                        <span className="text-meta text-muted-foreground">{view.unit}</span>
                      </p>
                      {view.status && <StatusPill status={view.status} />}
                    </div>
                    <ChevronRightIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground/60 transition-transform group-hover:translate-x-0.5" />
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

/* ---------------------------------------------------------------- side cards */

function MedicinesCard({ data, today, onChanged, onError }: { data: Overview; today: string; onChanged: () => void; onError: (m: string) => void }) {
  const { t } = useI18n();
  return (
    <Card className="h-full lg:col-span-5">
      <CardHeader>
        <CardTitle className="flex items-center gap-3">
          <span aria-hidden="true" className="h-badge-icon">
            <PillIcon className="size-5" strokeWidth={1.6} />
          </span>
          <h2 className="text-[1.1875rem]">{t('patient.overview.medsToday')}</h2>
        </CardTitle>
        <CardAction>
          <ViewAll href="/patient/medications" label={t('common.viewAll')} />
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-1 flex-col">
        {data.medications_today.length === 0 ? (
          <CardEmpty
            icon={PillIcon}
            text={t('patient.overview.noMeds')}
            action={
              <LinkButton href="/patient/medications" className="h-pill h-pill-outline px-8">
                <PlusIcon data-icon="inline-start" aria-hidden="true" />
                {t('patient.overview.addMed')}
              </LinkButton>
            }
          />
        ) : (
          <DoseList items={data.medications_today} date={today} onChanged={onChanged} onError={onError} />
        )}
      </CardContent>
    </Card>
  );
}

function CareCard({ care }: { care: Overview['care'] }) {
  const { t } = useI18n();
  const f = useFormat();
  const doctors = care.doctors.filter((d) => d != null);
  const next = care.next_consult;

  return (
    <Card className="h-full lg:col-span-7">
      <CardHeader>
        <CardTitle className="flex items-center gap-3">
          <span aria-hidden="true" className="h-badge-icon">
            <StethoscopeIcon className="size-5" strokeWidth={1.6} />
          </span>
          <h2 className="text-[1.1875rem]">{t('care.overview.title')}</h2>
        </CardTitle>
        <CardAction>
          <ViewAll href="/patient/care" label={t('care.overview.open')} />
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-1 flex-col">
        {doctors.length === 0 ? (
          <CardEmpty
            icon={StethoscopeIcon}
            text={t('care.overview.empty')}
            action={
              <LinkButton href="/patient/care" className="h-pill h-pill-outline px-8">
                {t('care.overview.connect')}
              </LinkButton>
            }
          />
        ) : (
          <ItemGroup className="-mx-2 gap-0.5">
            {next?.scheduled_at && (
              <Item size="sm" className="px-2" render={<Link href="/patient/care?tab=consults" />}>
                <ItemContent>
                  <ItemDescription className="text-meta">{t('care.overview.nextConsult')}</ItemDescription>
                  <ItemTitle>{f.date(next.scheduled_at, { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}</ItemTitle>
                  <ItemDescription>
                    {[next.doctor?.name ? t('care.drName', { name: next.doctor.name }) : null, t(`care.mode.${next.mode}`)].filter(Boolean).join(' · ')}
                  </ItemDescription>
                </ItemContent>
                <ItemActions>
                  <ChevronRightIcon aria-hidden="true" className="size-4 text-muted-foreground" />
                </ItemActions>
              </Item>
            )}
            {doctors.map((d) => (
              <Item key={d.id} size="sm" className="px-2" render={<Link href="/patient/care" />}>
                <ItemContent className="min-w-0">
                  <ItemTitle className="truncate">{t('care.drName', { name: d.name })}</ItemTitle>
                  <ItemDescription className="truncate">{[d.specialty, d.organization].filter(Boolean).join(' · ')}</ItemDescription>
                </ItemContent>
                <ItemActions>
                  <Badge variant="success">{t('care.statusActive')}</Badge>
                </ItemActions>
              </Item>
            ))}
          </ItemGroup>
        )}
      </CardContent>
    </Card>
  );
}

function XrayCard({ xray }: { xray: Overview['latest_xray'] }) {
  const { t } = useI18n();
  const f = useFormat();
  return (
    <Card className="h-full lg:col-span-5">
      <CardHeader>
        <CardTitle className="flex items-center gap-3">
          <span aria-hidden="true" className="h-badge-icon">
            <ScanLineIcon className="size-5" strokeWidth={1.6} />
          </span>
          <h2 className="text-[1.1875rem]">{t('patient.overview.latestXray')}</h2>
        </CardTitle>
        {xray && (
          <CardAction>
            <ViewAll href="/patient/xrays" label={t('common.viewAll')} />
          </CardAction>
        )}
      </CardHeader>
      <CardContent className="flex flex-1 flex-col">
        {xray ? (
          <Item variant="outline" className="px-3" render={<Link href={`/patient/xrays?id=${xray.id}`} />}>
            <ItemMedia className="size-16 overflow-hidden rounded-[8px] bg-black">
              {xray.has_preview && (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={patientApi.xrayImageUrl(xray.id, 'preview')} alt="" className="size-full object-cover" />
              )}
            </ItemMedia>
            <ItemContent className="min-w-0">
              <ItemTitle className="flex items-center gap-2">
                <SeverityDot severity={xray.severity} />
                <span className="truncate">
                  {xray.status === 'completed' && xray.severity ? t(`patient.xray.severity.${xray.severity}.title`) : t('patient.xray.failed')}
                </span>
              </ItemTitle>
              <ItemDescription className="truncate">
                {xray.title || xray.original_filename} · {f.relDay(xray.taken_on || xray.created_at)}
              </ItemDescription>
            </ItemContent>
            <ItemActions>
              <ChevronRightIcon aria-hidden="true" className="size-4 text-muted-foreground" />
            </ItemActions>
          </Item>
        ) : (
          <CardEmpty icon={ScanLineIcon} text={t('patient.overview.noXray')} />
        )}
      </CardContent>
    </Card>
  );
}

/* ---------------------------------------------------------------------- view */

export default function OverviewView() {
  const { user } = useSession();
  const toast = useToast();
  const today = useMemo(() => localISODate(), []);
  const { data, error, loading, reload } = useLoader(() => patientApi.overview(today), [today]);
  // Two weeks of check-ins for the small trend lines; the rows work without them.
  const recent = useLoader(() => patientApi.logs(14, today), [today]);
  const trend = useMemo(() => {
    const logs = [...(recent.data?.logs ?? [])].sort((a, b) => a.log_date.localeCompare(b.log_date) || a.recorded_at.localeCompare(b.recorded_at));
    return (m: LogMetric) => logs.map((l) => l[m]).filter((v): v is number => v != null);
  }, [recent.data]);
  const checkInsByDay = useMemo(() => {
    const counts = new Map<string, number>();
    for (const l of recent.data?.logs ?? []) counts.set(l.log_date, (counts.get(l.log_date) ?? 0) + 1);
    const days: number[] = [];
    const d = new Date(`${today}T12:00:00`);
    for (let i = 13; i >= 0; i--) {
      const day = new Date(d);
      day.setDate(d.getDate() - i);
      days.push(counts.get(localISODate(day)) ?? 0);
    }
    return days;
  }, [recent.data, today]);

  if (!data) {
    return error ? (
      <ErrorBox error={error} onRetry={reload} />
    ) : (
      <div aria-busy="true" className="flex flex-col gap-6">
        <div className="flex flex-col gap-2">
          <Skeleton className="h-4 w-40" />
          <Skeleton className="h-8 w-72" />
        </div>
        <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-[124px] rounded-surface" />
          ))}
        </div>
        <div className="grid gap-5 lg:grid-cols-12">
          <Skeleton className="h-72 rounded-surface lg:col-span-7" />
          <Skeleton className="h-72 rounded-surface lg:col-span-5" />
        </div>
      </div>
    );
  }

  return (
    <div className={cn('h-stagger flex flex-col gap-6 transition-opacity', loading && 'opacity-90')}>
      <Greeting data={data} />
      <TodayStrip data={data} checkInsByDay={checkInsByDay} />
      <Waiting data={data} />
      <Notices data={data} email={user?.email ?? ''} />

      {/* Cards that share a row share a height, so neither column leaves a hole. */}
      <div className="grid items-stretch gap-5 lg:grid-cols-12">
        <ReadingsCard data={data} trend={trend} />
        <MedicinesCard data={data} today={today} onChanged={reload} onError={toast.show} />
      </div>
      <div className="grid items-stretch gap-5 md:grid-cols-2 lg:grid-cols-12">
        <CareCard care={data.care} />
        <XrayCard xray={data.latest_xray} />
      </div>
    </div>
  );
}
