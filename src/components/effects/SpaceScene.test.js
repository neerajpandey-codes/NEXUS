import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createStarPositions, getSpaceSceneMetrics } from './spaceSceneUtils.js'

test('space scene centers the dashboard planet in the responsive content column', () => {
  const desktop = getSpaceSceneMetrics(1440, 900, { sidebarWidth: 264, desktop: true })
  const mobile = getSpaceSceneMetrics(390, 844, { sidebarWidth: 264, desktop: false })

  assert.equal(desktop.planetX, 852)
  assert.equal(desktop.planetY, 387)
  assert.equal(desktop.starCount, 230)
  assert.equal(mobile.planetX, 195)
  assert.equal(mobile.starCount, 90)
  assert.ok(mobile.planetRadius < desktop.planetRadius)
})

test('space scene metrics remain bounded for tiny and invalid viewport values', () => {
  const metrics = getSpaceSceneMetrics(0, Number.NaN)

  assert.equal(metrics.width, 1)
  assert.equal(metrics.height, 1)
  assert.ok(metrics.planetRadius >= 92)
  assert.ok(metrics.pixelRatio <= 1.5)
})

test('planet remains inside its Dashboard anchor so orbital layers do not collide with adjacent copy', () => {
  const desktopAnchor = getSpaceSceneMetrics(1440, 900, {
    desktop: true,
    sidebarWidth: 264,
    anchor: { left: 896, top: 270, width: 360, height: 360 },
  })
  const mobileAnchor = getSpaceSceneMetrics(390, 844, {
    anchor: { left: 45, top: 90, width: 300, height: 300 },
  })

  assert.equal(desktopAnchor.planetX, 1076)
  assert.equal(desktopAnchor.planetY, 450)
  assert.ok(desktopAnchor.planetRadius * 1.438 <= 180)
  assert.ok(mobileAnchor.planetRadius * 1.438 <= 150)
})

test('star positions are deterministic, bounded to the viewport and placed behind the interface', () => {
  const first = createStarPositions(12, 800, 600, 42)
  const second = createStarPositions(12, 800, 600, 42)

  assert.deepEqual(first, second)
  assert.equal(first.length, 36)
  for (let index = 0; index < first.length; index += 3) {
    assert.ok(first[index] >= -400 && first[index] <= 400)
    assert.ok(first[index + 1] >= -300 && first[index + 1] <= 300)
    assert.ok(first[index + 2] <= -40 && first[index + 2] >= -170)
  }
})
