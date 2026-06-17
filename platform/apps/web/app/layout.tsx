import "./globals.css";
import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "AiActions",
  description: "Approve your AI agents' actions from anywhere.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
