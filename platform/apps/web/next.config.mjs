/** @type {import('next').NextConfig} */
// Serve under a sub-path (set BASE_PATH=/aireins at build time) or at root if unset.
// basePath also prefixes the _next/* assets, so the reverse proxy forwards the whole
// /aireins prefix unchanged. Leave BASE_PATH unset for local dev (served at /).
const basePath = process.env.BASE_PATH || "";

const nextConfig = {
  reactStrictMode: true,
  basePath,
};
export default nextConfig;
