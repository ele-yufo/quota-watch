import type { Metadata } from "next";
import localFont from "next/font/local";
import "./globals.css";
import "./overview.css";
import "./usage.css";
import "./pages.css";

const hanken = localFont({
  src: "../../node_modules/@fontsource-variable/hanken-grotesk/files/hanken-grotesk-latin-wght-normal.woff2",
  weight: "100 900",
  variable: "--latin",
  display: "swap",
});

const noto = localFont({
  src: "../fonts/noto-sc.woff2",
  weight: "100 900",
  variable: "--cjk",
  display: "swap",
});

// Titles and large numbers, by weight and optical size; Chinese only in titles.
const display = localFont({
  src: "../fonts/display.woff2",
  weight: "300 600",
  variable: "--display",
  display: "swap",
});
const serif = localFont({
  src: "../fonts/noto-serif-sc.woff2",
  weight: "500",
  variable: "--serif",
  display: "swap",
});

export const metadata: Metadata = {
  title: "Quota Watch",
  description: "AI 服务配额与用量",
  robots: { index: false, follow: false },
};

// Resolve the OS preference before painting, including on /login.
const boot = `(()=>{let m;try{m=localStorage.getItem('theme-mode')}catch{};const d=document.documentElement.dataset;d.theme=['light','dark'].includes(m)?m:'system'})()`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html
      lang="zh-CN"
      className={[hanken, noto, display, serif].map((f) => f.variable).join(" ")}
      suppressHydrationWarning
    >
      <head>
        <script dangerouslySetInnerHTML={{ __html: boot }} />
      </head>
      <body>{children}</body>
    </html>
  );
}
