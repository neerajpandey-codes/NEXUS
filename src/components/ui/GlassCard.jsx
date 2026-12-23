/** A reusable translucent surface for NEXUS panels and cards. */
export default function GlassCard({ as: Component = 'div', className = '', children, ...props }) {
  return (
    <Component
      className={`glass-card nexus-panel rounded-2xl border border-nexus-subtle bg-nexus-panel/90 shadow-glass ${className}`}
      {...props}
    >
      {children}
    </Component>
  )
}
