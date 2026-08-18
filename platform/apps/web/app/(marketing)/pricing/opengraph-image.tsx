import { ogImage, ogSize, ogContentType } from "@/lib/og";
export const size = ogSize;
export const contentType = ogContentType;
export const alt = "Priced on the risk you remove — not seats — CAGIS.ai";
export default function Image() {
  return ogImage("Pricing", "Priced on the risk you remove — not seats");
}
