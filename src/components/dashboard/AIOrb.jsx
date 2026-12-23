import { motion, useReducedMotion } from 'framer-motion'

const stateLabels = {
  idle: 'Ready when you are',
  thinking: 'Thinking through it',
  responding: 'Response ready',
}

export default function AIOrb({ state = 'idle' }) {
  const reduceMotion = useReducedMotion()
  const thinking = state === 'thinking'
  const responding = state === 'responding'

  return (
    <div className="relative mx-auto grid h-[230px] w-[230px] place-items-center sm:h-[280px] sm:w-[280px]" role="img" aria-label={`NEXUS AI is ${stateLabels[state].toLowerCase()}`}>
      <motion.div
        className="absolute inset-[2%] rounded-full border border-nexus-border"
        animate={reduceMotion ? undefined : { rotate: 360 }}
        transition={{ duration: thinking ? 42 : 68, repeat: Infinity, ease: 'linear' }}
      >
        <span className="absolute left-[17%] top-[6%] h-1.5 w-1.5 rounded-full bg-nexus-cyan shadow-[0_0_12px_#22D3EE]" />
      </motion.div>
      <motion.div
        className="absolute inset-[9%] rounded-full border border-dashed border-nexus-purple/25"
        animate={reduceMotion ? undefined : { rotate: -360 }}
        transition={{ duration: thinking ? 52 : 82, repeat: Infinity, ease: 'linear' }}
      >
        <span className="absolute right-[12%] top-[20%] h-1.5 w-1.5 rounded-full bg-nexus-purple shadow-[0_0_12px_#8B5CF6]" />
      </motion.div>
      <motion.div
        className={`absolute inset-[15%] rounded-full border ${responding ? 'border-nexus-cyan/35' : 'border-nexus-cyan/15'}`}
        animate={reduceMotion ? undefined : { scale: thinking ? [0.98, 1.035, 0.98] : [1, 1.015, 1] }}
        transition={{ duration: thinking ? 2.2 : 6, repeat: Infinity, ease: 'easeInOut' }}
      />
      <span className="sr-only" aria-live="polite">{stateLabels[state]}</span>
    </div>
  )
}
