// Tailwind CSS v4 uses a dedicated PostCSS plugin (@tailwindcss/postcss); it handles vendor
// prefixing + import inlining itself, so autoprefixer/postcss-import are no longer needed.
module.exports = {
  plugins: {
    "@tailwindcss/postcss": {},
  },
};
