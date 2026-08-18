import { ogImage, ogSize, ogContentType } from "@/lib/og";
export const size = ogSize;
export const contentType = ogContentType;
export const alt = "Bring your AI agents under control — CAGIS.ai";
export default function Image() {
  return ogImage("Request a demo", "Bring your AI agents under control");
}
