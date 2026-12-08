/** @type {import('tailwindcss').Config} */
export default {
  darkMode: 'class',
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        terminal: {
          950: '#06080c',
          900: '#0a0e15',
          850: '#0e131c',
          800: '#121824',
          750: '#171f2e',
          700: '#1d2739',
          600: '#2a374d',
          500: '#3b4a63',
        },
        bull: '#22c55e',
        bear: '#ef4444',
        accent: '#38bdf8',
        amberish: '#f59e0b',
      },
      fontFamily: {
        mono: ['"JetBrains Mono"', 'ui-monospace', 'SFMono-Regular', 'Menlo', 'monospace'],
        sans: ['Inter', 'ui-sans-serif', 'system-ui', 'sans-serif'],
      },
      keyframes: {
        pulseDot: {
          '0%, 100%': { opacity: '1' },
          '50%': { opacity: '0.35' },
        },
        flashUp: {
          '0%': { backgroundColor: 'rgba(34,197,94,0.28)' },
          '100%': { backgroundColor: 'transparent' },
        },
        flashDown: {
          '0%': { backgroundColor: 'rgba(239,68,68,0.28)' },
          '100%': { backgroundColor: 'transparent' },
        },
      },
      animation: {
        'pulse-dot': 'pulseDot 1.6s ease-in-out infinite',
        'flash-up': 'flashUp 0.5s ease-out',
        'flash-down': 'flashDown 0.5s ease-out',
      },
    },
  },
  plugins: [],
};
