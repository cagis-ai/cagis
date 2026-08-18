import { ogImage, ogSize, ogContentType } from "@/lib/og";
export const size = ogSize;
export const contentType = ogContentType;
export const alt = "Everything it takes to run AI agents safely — CAGIS.ai";
export default function Image() {
  return ogImage("Features", "Everything it takes to run AI agents safely");
}
