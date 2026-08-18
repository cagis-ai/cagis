import { ogImage, ogSize, ogContentType } from "@/lib/og";
export const size = ogSize;
export const contentType = ogContentType;
export const alt = "Make enterprise AI adoption safe — CAGIS.ai";
export default function Image() {
  return ogImage("About", "Make enterprise AI adoption safe");
}
