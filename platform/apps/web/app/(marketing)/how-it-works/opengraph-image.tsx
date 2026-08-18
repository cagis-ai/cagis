import { ogImage, ogSize, ogContentType } from "@/lib/og";
export const size = ogSize;
export const contentType = ogContentType;
export const alt = "One gate between your agents and every risky action — CAGIS.ai";
export default function Image() {
  return ogImage("How it works", "One gate between your agents and every risky action");
}
