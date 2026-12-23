/** Resolve a saved per-user model choice against the current server registry. */
export function resolveSelectedChatModel(registry, preferenceId) {
  const configuredModels = (registry?.models ?? []).filter((model) => model.configured)
  if (preferenceId) {
    const selected = configuredModels.find((model) => model.selectionId === preferenceId)
    return selected
      ? { model: selected, selectionId: selected.selectionId, unavailable: false }
      : { model: null, selectionId: null, unavailable: true }
  }
  const defaultModel = configuredModels.find((model) => model.selectionId === registry?.defaultModelId)
  return defaultModel
    ? { model: defaultModel, selectionId: defaultModel.selectionId, unavailable: false }
    : { model: null, selectionId: null, unavailable: false }
}
