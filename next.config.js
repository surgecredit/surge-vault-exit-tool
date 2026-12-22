const { readFileSync } = require("fs");
const { join } = require("path");

const isDev = process.env.NODE_ENV === "development";

// This page builds transactions, so scripts and connections are limited to what it
// uses: the APIs in lib/config.ts (read from there, so a self-hosted instance that
// changes them needs no second edit), and Google Fonts for the sats-connect dialog.
// 'unsafe-inline' scripts stay because the page is prerendered and Next inlines its
// bootstrap; connect-src is what stops an injected script sending data out.
const apiOrigins = [
  ...new Set(
    [...readFileSync(join(__dirname, "lib/config.ts"), "utf8").matchAll(/\bbtc(?:Esplora)?Api:\s*["'`](https?:\/\/[^"'`]+)/g)]
      .map((m) => new URL(m[1]).origin),
  ),
];
if (apiOrigins.length === 0) throw new Error("No API URLs found in lib/config.ts for the CSP");

const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  "img-src 'self' data: blob:",
  `connect-src 'self' ${apiOrigins.join(" ")}${isDev ? " ws:" : ""}`,
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

/** @type {import('next').NextConfig} */
const nextConfig = {
  poweredByHeader: false,
  // Set in next.config rather than vercel.json so self-hosted instances get them too.
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Content-Security-Policy", value: csp },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
        ],
      },
    ];
  },
  webpack: (config) => {
    config.resolve.fallback = {
      ...config.resolve.fallback,
      stream: require.resolve("stream-browserify"),
      crypto: false,
      fs: false,
      path: false,
    };
    // Buffer polyfill
    config.resolve.alias = {
      ...config.resolve.alias,
    };
    return config;
  },
};

module.exports = nextConfig;
