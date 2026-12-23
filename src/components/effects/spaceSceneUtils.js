export function getSpaceSceneMetrics(width, height, { sidebarWidth = 0, desktop = false, anchor = null } = {}) {
  const safeWidth = Math.max(1, Number(width) || 1)
  const safeHeight = Math.max(1, Number(height) || 1)
  const contentWidth = Math.max(1, safeWidth - (desktop ? Math.max(0, sidebarWidth) : 0))
  const hasAnchor = anchor && Number(anchor.width) > 0 && Number(anchor.height) > 0
  const radius = hasAnchor
    ? Math.max(80, Math.min(148, Number(anchor.width) * 0.34, Number(anchor.height) * 0.34))
    : Math.max(92, Math.min(148, contentWidth * (desktop ? 0.245 : 0.30), safeHeight * 0.205))

  return {
    width: safeWidth,
    height: safeHeight,
    planetX: hasAnchor ? Number(anchor.left) + Number(anchor.width) / 2 : safeWidth / 2 + (desktop ? Math.max(0, sidebarWidth) / 2 : 0),
    planetY: hasAnchor ? Number(anchor.top) + Number(anchor.height) / 2 : safeHeight * 0.43,
    planetRadius: radius,
    starCount: safeWidth < 640 ? 90 : safeWidth < 1024 ? 150 : 230,
    pixelRatio: Math.min(1.5, Math.max(1, Number(globalThis.devicePixelRatio) || 1)),
  }
}

export function createStarPositions(count, width, height, seed = 17) {
  const safeCount = Math.max(0, Math.floor(count))
  const safeWidth = Math.max(1, Number(width) || 1)
  const safeHeight = Math.max(1, Number(height) || 1)
  const positions = new Float32Array(safeCount * 3)
  let state = seed >>> 0

  const random = () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 0x100000000
  }

  for (let index = 0; index < safeCount; index += 1) {
    positions[index * 3] = (random() - 0.5) * safeWidth
    positions[index * 3 + 1] = (random() - 0.5) * safeHeight
    positions[index * 3 + 2] = -40 - random() * 130
  }

  return positions
}
