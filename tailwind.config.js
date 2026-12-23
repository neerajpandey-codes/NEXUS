/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{js,jsx}'],
  theme: {
    extend: {
      colors: {
        nexus: {
          background: 'rgb(var(--nexus-background) / <alpha-value>)',
          navy: 'rgb(var(--nexus-sidebar) / <alpha-value>)',
          topbar: 'rgb(var(--nexus-topbar) / <alpha-value>)',
          surface: 'rgb(var(--nexus-panel) / <alpha-value>)',
          panel: 'rgb(var(--nexus-panel) / <alpha-value>)',
          elevated: 'rgb(var(--nexus-elevated) / <alpha-value>)',
          hover: 'rgb(var(--nexus-hover) / <alpha-value>)',
          border: 'rgb(var(--nexus-border) / <alpha-value>)',
          subtle: 'rgb(var(--nexus-border-subtle) / <alpha-value>)',
          input: 'rgb(var(--nexus-input) / <alpha-value>)',
          purple: 'rgb(var(--nexus-purple) / <alpha-value>)',
          cyan: 'rgb(var(--nexus-cyan) / <alpha-value>)',
          glow: 'rgb(var(--nexus-glow) / <alpha-value>)',
          text: 'rgb(var(--nexus-text) / <alpha-value>)',
          muted: 'rgb(var(--nexus-secondary-text) / <alpha-value>)',
        },
      },
      fontFamily: { sans: ['Inter', 'ui-sans-serif', 'system-ui', 'sans-serif'] },
      boxShadow: {
        glass: '0 16px 40px rgba(0, 0, 0, 0.20), inset 0 1px rgba(255, 255, 255, 0.02)',
      },
    },
  },
  plugins: [],
}
