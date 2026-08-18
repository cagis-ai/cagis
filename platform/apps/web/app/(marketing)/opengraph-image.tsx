import { ogImage, ogSize, ogContentType } from "@/lib/og";
export const size = ogSize;
export const contentType = ogContentType;
export const alt = "Govern every move your AI agents make — CAGIS.ai";
export default function Image() {
  return ogImage("AI Security · Governance · Cost", "Govern every move your AI agents make");
}
