import { ogImage, ogSize, ogContentType } from "@/lib/og";
export const size = ogSize;
export const contentType = ogContentType;
export const alt = "Talk to the people who build CAGIS — CAGIS.ai";
export default function Image() {
  return ogImage("Contact · Community", "Talk to the people who build CAGIS");
}
