/** @type {import('next').NextConfig} */
// Serve under a sub-path (set BASE_PATH=/cagis at build time) or at root if unset.
// basePath also prefixes the _next/* assets, so the reverse proxy forwards the whole
// /cagis prefix unchanged. Leave BASE_PATH unset for local dev (served at /).
const basePath = process.env.BASE_PATH || "";

const nextConfig = {
  reactStrictMode: true,
  basePath,
  // DEV ONLY (ignored by `next build`/`next start`). The dev server answers dev assets + the HMR socket
  // only for the host it was started as (`localhost`) and blocks every other origin. The Playwright suite
  // drives http://127.0.0.1:8090, so without this entry no page hydrates under test and every interactive
  // e2e spec fails. Loopback only — this does not open the dev server to the network.
  allowedDevOrigins: ["127.0.0.1"],
  // CAGIS is fully open source — there is no pricing page. The old URL was public and in the sitemap, so
  // send it (permanently: 308) to its replacement instead of a 404; search engines carry the standing over.
  // basePath is applied to both sides automatically.
  async redirects() {
    return [{ source: "/pricing", destination: "/open-source", permanent: true }];
  },
  // The signed-in app must never be listed by a search engine. The dashboard shell is a client component,
  // so it cannot export `metadata` to say noindex in the page; a response header covers every route under
  // it (basePath is prefixed automatically). robots.txt deliberately does NOT disallow /dashboard: a
  // crawler that may not fetch the URL never sees this header. Public pages are untouched.
  async headers() {
    const noindex = [{ key: "X-Robots-Tag", value: "noindex, nofollow" }];
    return [
      { source: "/dashboard", headers: noindex },
      { source: "/dashboard/:path*", headers: noindex },
    ];
  },
};
export default nextConfig;
