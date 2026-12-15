import { ogImage, ogSize, ogContentType } from "@/lib/og";
export const size = ogSize;
export const contentType = ogContentType;
export const alt = "Open-source security and governance for AI agents — CAGIS.ai";
export default function Image() {
  return ogImage("Open source · AI agent security", "Govern every move your AI agents make");
}
