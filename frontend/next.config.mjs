/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // Standalone output lets the Dockerfile copy a self-contained server.js
  // and its minimal node_modules — no system-wide npm install at runtime.
  // Design §5.5 container hardening calls for read-only root fs; standalone
  // mode plays nicely with that because it writes nowhere outside /tmp.
  output: 'standalone',
  // Trim build artefacts for reference-pattern deploys.
  productionBrowserSourceMaps: false,
  poweredByHeader: false,
  // next build walks the dep graph and picks up the shared SSE contract by
  // relative path. Mark shared/ as an external trace root so tracing doesn't
  // break when the frontend is built from outside the repo root.
  experimental: {
    outputFileTracingRoot: undefined,
  },
};

export default nextConfig;
