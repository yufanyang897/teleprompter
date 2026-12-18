/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ['./src/**/*.{html,js}'],
  theme: {
    extend: {
      colors: {
        accent: '#447cff',
        card: '#202033',
        dark: '#0c0c1a',
        muted: '#a0a0b8',
      },
    },
  },
  plugins: [],
};
