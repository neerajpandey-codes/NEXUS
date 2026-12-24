import { AudioLines, BrainCircuit, Code2, Image, MessageSquareText, ShieldCheck, Sparkles, Zap } from 'lucide-react'

export const aiModels = [
  { id: 'gpt-4o', name: 'GPT-4o', provider: 'OpenAI', description: 'A versatile model for fast, capable reasoning across text, code, and images.', context: '128K context', latency: '420 ms', category: 'General', icon: Sparkles, color: 'cyan', capabilities: ['Reasoning', 'Vision', 'Code'] },
  { id: 'claude-sonnet', name: 'Claude 3.5 Sonnet', provider: 'Anthropic', description: 'Thoughtful analysis and natural writing for complex tasks and long documents.', context: '200K context', latency: '510 ms', category: 'Reasoning', icon: BrainCircuit, color: 'purple', capabilities: ['Analysis', 'Writing', 'Long context'] },
  { id: 'gemini-pro', name: 'Gemini 2.5 Pro', provider: 'Google', description: 'Multimodal intelligence built for research, synthesis, and creative exploration.', context: '1M context', latency: '380 ms', category: 'Reasoning', icon: AudioLines, color: 'blue', capabilities: ['Multimodal', 'Research', 'Long context'] },
  { id: 'gpt-4o-mini', name: 'GPT-4o mini', provider: 'OpenAI', description: 'A lightweight assistant for quick answers and everyday productivity.', context: '128K context', latency: '210 ms', category: 'General', icon: Zap, color: 'green', capabilities: ['Fast', 'Summaries', 'Everyday'] },
  { id: 'dall-e', name: 'DALL·E 3', provider: 'OpenAI', description: 'Turn detailed creative direction into polished visual concepts.', context: 'Image model', latency: '2.4 sec', category: 'Creative', icon: Image, color: 'pink', capabilities: ['Image generation', 'Creative'] },
  { id: 'code-assistant', name: 'Code Assistant', provider: 'NEXUS', description: 'A focused coding companion for explaining, drafting, and reviewing code.', context: '64K context', latency: '340 ms', category: 'Code', icon: Code2, color: 'amber', capabilities: ['Code', 'Debugging', 'Docs'] },
]

export const settingsDefaults = {
  appearance: 'midnight',
  notifications: { product: true, activity: true, tips: false },
  reminders: { enabled: true, leadMinutes: 60 },
  voice: { inputEnabled: true, outputEnabled: true },
  general: { compact: false, enterToSend: true, language: 'English (US)', chatModelId: null },
  personalization: { responseStyle: 'balanced', language: 'english', focusStartHour: 7, focusEndHour: 10 },
}
