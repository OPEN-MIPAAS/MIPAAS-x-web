import type { Metadata } from "next";
import {
  Geist,
  Geist_Mono,
  Inter,
  Josefin_Sans,
  Noto_Sans_Bengali,
  Noto_Sans_Devanagari,
  Noto_Sans_Tamil,
  Noto_Sans_Telugu,
} from "next/font/google";
import "./globals.css";
import { cookies } from "next/headers";
import ClientProviders from "@/components/providers/ClientProviders";
import { DEFAULT_LOCALE, LANG_COOKIE, isLocale } from "@/lib/i18n/config";

const geistSans = Geist({ subsets: ["latin"], variable: "--font-geist-sans", display: "swap" });
const geistMono = Geist_Mono({ subsets: ["latin"], variable: "--font-geist-mono", display: "swap" });
const inter = Inter({ subsets: ["latin"], variable: "--font-inter", display: "swap" });
const josefinSans = Josefin_Sans({
  subsets: ["latin"],
  weight: "700",
  variable: "--font-josefin-sans",
  display: "swap",
});
const notoDevanagari = Noto_Sans_Devanagari({
  subsets: ["devanagari"],
  weight: ["400", "500", "600"],
  variable: "--font-noto-devanagari",
  display: "swap",
});
const notoBengali = Noto_Sans_Bengali({
  subsets: ["bengali"],
  weight: ["400", "500", "600"],
  variable: "--font-noto-bengali",
  display: "swap",
});
const notoTamil = Noto_Sans_Tamil({
  subsets: ["tamil"],
  weight: ["400", "500", "600"],
  variable: "--font-noto-tamil",
  display: "swap",
});
const notoTelugu = Noto_Sans_Telugu({
  subsets: ["telugu"],
  weight: ["400", "500", "600"],
  variable: "--font-noto-telugu",
  display: "swap",
});

const fontVariables = [
  geistSans.variable,
  geistMono.variable,
  inter.variable,
  josefinSans.variable,
  notoDevanagari.variable,
  notoBengali.variable,
  notoTamil.variable,
  notoTelugu.variable,
].join(" ");

export const metadata: Metadata = {
  title: "MIPAAS | Clinical-grade imaging AI, from scan to signed report",
  description:
    "MiPAAS AI is on a mission to provide accessible, affordable, & timely assistance to healthcare professionals worldwide.",
  keywords: "AI healthcare, radiology AI, chest X-ray AI, stroke AI, lung cancer AI, tuberculosis AI",
  openGraph: {
    title: "MIPAAS | Clinical-grade imaging AI, from scan to signed report",
    description:
      "MiPAAS AI is on a mission to provide accessible, affordable, & timely assistance to healthcare professionals.",
    type: "website",
    url: "https://www.mipaas.ai",
    siteName: "MiPAAS AI",
  },
  twitter: {
    card: "summary_large_image",
    title: "MIPAAS | Clinical-grade imaging AI, from scan to signed report",
    description:
      "MiPAAS AI is on a mission to provide accessible, affordable, & timely assistance to healthcare professionals.",
  },
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const saved = (await cookies()).get(LANG_COOKIE)?.value;
  const locale = isLocale(saved) ? saved : DEFAULT_LOCALE;
  return (
    <html lang={locale} className={`dark h-full ${fontVariables}`}>
      <body className="h-full antialiased">
        <ClientProviders locale={locale}>{children}</ClientProviders>
      </body>
    </html>
  );
}
