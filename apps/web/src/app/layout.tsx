import type { Metadata } from "next";
import "./globals.css";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "LRQAS — Learning Resource Quality Assurance System",
  description:
    "Institutional platform for collaborative learning resource PDF evaluation, blind peer review, editorial governance, and controlled revision approval.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  // Evaluated at request runtime so Railway API_PUBLIC_URL changes take effect
  // without rebuilding the Next.js Docker image.
  const runtimeApiUrl = (
    process.env.API_PUBLIC_URL ??
    process.env.NEXT_PUBLIC_API_URL ??
    ""
  ).replace(/\/+$/, "");

  const configScript = `window.__LRQAS_CONFIG__=${JSON.stringify({ apiUrl: runtimeApiUrl })};`;

  return (
    <html lang="en">
      <head>
        <script dangerouslySetInnerHTML={{ __html: configScript }} />
      </head>
      <body className="antialiased selection:bg-blue-200/70">{children}</body>
    </html>
  );
}
