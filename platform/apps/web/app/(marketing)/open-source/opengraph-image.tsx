import { ogImage, ogSize, ogContentType } from "@/lib/og";
export const size = ogSize;
export const contentType = ogContentType;
export const alt = "Free, open-source AI agent governance you self-host — CAGIS.ai";
export default function Image() {
  return ogImage("Open source · AGPL-3.0", "Free AI agent governance, on your infrastructure");
}
