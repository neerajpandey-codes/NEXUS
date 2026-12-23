import { useEffect, useRef } from 'react'
import { createStarPositions, getSpaceSceneMetrics } from './spaceSceneUtils.js'

const planetVertexShader = `
  varying vec3 vNormal;
  varying vec3 vViewPosition;
  varying vec2 vUv;
  void main() {
    vUv = uv;
    vec4 viewPosition = modelViewMatrix * vec4(position, 1.0);
    vNormal = normalize(normalMatrix * normal);
    vViewPosition = -viewPosition.xyz;
    gl_Position = projectionMatrix * viewPosition;
  }
`

const planetFragmentShader = `
  varying vec3 vNormal;
  varying vec3 vViewPosition;
  varying vec2 vUv;
  uniform float uTime;
  void main() {
    vec3 normal = normalize(vNormal);
    vec3 viewDirection = normalize(vViewPosition);
    float light = max(dot(normal, normalize(vec3(-0.45, 0.34, 0.82))), 0.0);
    float warp = sin(vUv.y * 17.0 + sin(vUv.x * 11.0 + uTime * 0.08) * 1.8);
    float islands = sin(vUv.x * 24.0 + cos(vUv.y * 13.0) * 2.2) * cos(vUv.y * 29.0 + sin(vUv.x * 8.0));
    float land = smoothstep(0.17, 0.42, islands + warp * 0.28);
    float striation = 0.5 + 0.5 * sin(vUv.y * 72.0 + sin(vUv.x * 21.0) * 2.0);
    vec3 ocean = mix(vec3(0.012, 0.055, 0.14), vec3(0.018, 0.18, 0.28), striation * 0.27);
    vec3 landColor = mix(vec3(0.018, 0.23, 0.32), vec3(0.10, 0.49, 0.55), smoothstep(0.15, 0.85, striation));
    vec3 surface = mix(ocean, landColor, land * 0.82);
    surface *= 0.30 + light * 0.92;
    float fresnel = pow(1.0 - max(dot(normal, viewDirection), 0.0), 3.0);
    surface += vec3(0.035, 0.42, 0.67) * fresnel * 0.82;
    float nightGlow = pow(max(dot(normal, normalize(vec3(-0.45, 0.34, 0.82))), 0.0), 5.0);
    surface += vec3(0.08, 0.64, 0.78) * nightGlow * 0.16;
    gl_FragColor = vec4(surface, 1.0);
  }
`

const atmosphereFragmentShader = `
  varying vec3 vNormal;
  varying vec3 vViewPosition;
  uniform float uTime;
  void main() {
    vec3 normal = normalize(vNormal);
    vec3 viewDirection = normalize(vViewPosition);
    float rim = pow(1.0 - max(dot(normal, viewDirection), 0.0), 2.25);
    float pulse = 0.88 + 0.12 * sin(uTime * 0.34);
    gl_FragColor = vec4(vec3(0.12, 0.67, 0.95), rim * 0.57 * pulse);
  }
`

const cloudFragmentShader = `
  varying vec3 vNormal;
  varying vec3 vViewPosition;
  varying vec2 vUv;
  uniform float uTime;
  void main() {
    float flow = sin(vUv.x * 27.0 + sin(vUv.y * 16.0 + uTime * 0.025) * 2.0)
      * cos(vUv.y * 39.0 - vUv.x * 8.0 + uTime * 0.018);
    float veil = smoothstep(0.28, 0.78, flow) * 0.26;
    float rim = pow(1.0 - max(dot(normalize(vNormal), normalize(vViewPosition)), 0.0), 1.5);
    gl_FragColor = vec4(vec3(0.31, 0.82, 0.94), veil + rim * 0.12);
  }
`

function makeShaderMaterial(THREE, fragmentShader, uniforms, options = {}) {
  return new THREE.ShaderMaterial({
    uniforms,
    vertexShader: planetVertexShader,
    fragmentShader,
    transparent: options.transparent ?? false,
    depthWrite: options.depthWrite ?? true,
    blending: options.blending ?? THREE.NormalBlending,
    side: options.side ?? THREE.FrontSide,
  })
}

function createPlanet(THREE, uniforms) {
  const root = new THREE.Group()
  const surfaceGeometry = new THREE.SphereGeometry(1, 96, 72)
  const surface = new THREE.Mesh(surfaceGeometry, makeShaderMaterial(THREE, planetFragmentShader, uniforms))
  surface.renderOrder = 1
  root.add(surface)

  const cloudGeometry = new THREE.SphereGeometry(1.018, 72, 56)
  const clouds = new THREE.Mesh(cloudGeometry, makeShaderMaterial(THREE, cloudFragmentShader, uniforms, {
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  }))
  clouds.renderOrder = 2
  root.add(clouds)

  const atmosphere = new THREE.Mesh(
    new THREE.SphereGeometry(1.12, 72, 56),
    makeShaderMaterial(THREE, atmosphereFragmentShader, uniforms, {
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.BackSide,
    }),
  )
  atmosphere.renderOrder = 3
  root.add(atmosphere)

  const ringMaterial = new THREE.MeshBasicMaterial({
    color: 0x52dff5,
    transparent: true,
    opacity: 0.20,
    side: THREE.DoubleSide,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  })
  const ring = new THREE.Mesh(new THREE.RingGeometry(1.27, 1.282, 144), ringMaterial)
  ring.rotation.set(1.16, -0.22, -0.1)
  ring.renderOrder = 4
  root.add(ring)

  const orbitMaterial = new THREE.MeshBasicMaterial({
    color: 0x9374ff,
    transparent: true,
    opacity: 0.16,
    side: THREE.DoubleSide,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  })
  const orbit = new THREE.Mesh(new THREE.RingGeometry(1.43, 1.438, 144), orbitMaterial)
  orbit.rotation.set(0.68, 0.42, 0.24)
  orbit.renderOrder = 5
  root.add(orbit)

  return root
}

export default function SpaceScene({ showPlanet = false }) {
  const rootRef = useRef(null)
  const canvasRef = useRef(null)
  const fallbackRef = useRef(null)
  const planetRef = useRef(null)
  const drawRef = useRef(() => {})
  const layoutRef = useRef(() => {})

  useEffect(() => {
    const root = rootRef.current
    const canvas = canvasRef.current
    if (!root || !canvas) return undefined

    const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
    const pointer = { x: 0, y: 0, scroll: 0 }
    let THREE
    let renderer
    let animationFrame = 0
    let lastFrame = 0
    let disposed = false
    let observer
    let attributeObserver
    let observedAnchor
    let metrics
    let scene
    let camera
    let planet
    let stars
    let starGeometry
    let starMaterial
    let clock
    const uniforms = { uTime: { value: 0 } }

    const setFallback = () => {
      root.dataset.webgl = 'unavailable'
    }

    const updateSize = () => {
      const width = root.clientWidth || window.innerWidth
      const height = root.clientHeight || window.innerHeight
      const desktop = window.matchMedia?.('(min-width: 768px)').matches ?? false
      const sidebarWidth = Number.parseFloat(getComputedStyle(root).getPropertyValue('--nexus-sidebar-width')) || 0
      const rootRect = root.getBoundingClientRect()
      const anchorElement = root.parentElement?.querySelector('[data-space-planet-anchor]')
      if (observer && anchorElement !== observedAnchor) {
        if (observedAnchor) observer.unobserve(observedAnchor)
        if (anchorElement) observer.observe(anchorElement)
        observedAnchor = anchorElement
      }
      const anchorRect = anchorElement?.getBoundingClientRect()
      const anchor = anchorRect ? {
        left: anchorRect.left - rootRect.left,
        top: anchorRect.top - rootRect.top,
        width: anchorRect.width,
        height: anchorRect.height,
      } : null
      metrics = getSpaceSceneMetrics(width, height, { sidebarWidth, desktop, anchor })
      if (fallbackRef.current) {
        fallbackRef.current.style.setProperty('--planet-x', `${metrics.planetX}px`)
        fallbackRef.current.style.setProperty('--planet-y', `${metrics.planetY}px`)
        fallbackRef.current.style.setProperty('--planet-size', `${metrics.planetRadius * 2}px`)
      }
      if (!renderer || !camera) return

      renderer.setPixelRatio(metrics.pixelRatio)
      renderer.setSize(metrics.width, metrics.height, false)
      camera.left = -metrics.width / 2
      camera.right = metrics.width / 2
      camera.top = metrics.height / 2
      camera.bottom = -metrics.height / 2
      camera.updateProjectionMatrix()
      if (planet) {
        planet.position.set(metrics.planetX - metrics.width / 2, metrics.height / 2 - metrics.planetY, 0)
        planet.scale.setScalar(metrics.planetRadius)
        planet.visible = root.dataset.planet === 'true'
      }
      if (starGeometry) {
        starGeometry.setAttribute('position', new THREE.BufferAttribute(
          createStarPositions(metrics.starCount, metrics.width, metrics.height), 3,
        ))
        starGeometry.attributes.position.needsUpdate = true
      }
      if (stars) stars.visible = true
      renderer.render(scene, camera)
    }
    layoutRef.current = updateSize

    const renderFrame = (now) => {
      if (!renderer || disposed || document.hidden) return
      animationFrame = window.requestAnimationFrame(renderFrame)
      if (now - lastFrame < 1000 / 30) return
      const delta = Math.min(clock.getDelta(), 0.04)
      lastFrame = now
      uniforms.uTime.value += delta
      if (planet) {
        planet.visible = root.dataset.planet === 'true'
        planet.rotation.y += delta * 0.075
        planet.rotation.x = pointer.y * 0.045 + Math.sin(uniforms.uTime.value * 0.11) * 0.012
        planet.position.x = metrics.planetX - metrics.width / 2 + pointer.x * 13
        planet.position.y = metrics.height / 2 - metrics.planetY - pointer.y * 9 + Math.sin(uniforms.uTime.value * 0.22) * 3 - pointer.scroll * 0.012
      }
      renderer.render(scene, camera)
    }

    const start = () => {
      if (!renderer || reducedMotion || document.hidden || animationFrame || disposed) return
      clock.start()
      animationFrame = window.requestAnimationFrame(renderFrame)
    }

    const stop = () => {
      if (animationFrame) window.cancelAnimationFrame(animationFrame)
      animationFrame = 0
    }

    const handleVisibility = () => {
      if (document.hidden) stop()
      else if (reducedMotion) updateSize()
      else start()
    }

    const handlePointer = (event) => {
      pointer.x = (event.clientX / Math.max(window.innerWidth, 1) - 0.5) * 2
      pointer.y = (event.clientY / Math.max(window.innerHeight, 1) - 0.5) * 2
    }
    const handleScroll = () => {
      const main = root.querySelector('main')
      const scrollPosition = main?.scrollTop || window.scrollY || 0
      pointer.scroll = Math.min(2000, Math.max(-2000, scrollPosition))
    }
    const handleContextLost = (event) => {
      event.preventDefault()
      stop()
      setFallback()
    }

    const initialize = async () => {
      try {
      THREE = await import('three')
      if (disposed) return
      renderer = new THREE.WebGLRenderer({
        canvas,
        alpha: true,
        antialias: false,
        powerPreference: 'low-power',
        depth: true,
        stencil: false,
        premultipliedAlpha: true,
      })
      renderer.setClearColor(0x000000, 0)
      renderer.outputColorSpace = THREE.SRGBColorSpace
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5))
      scene = new THREE.Scene()
      camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 1000)
      camera.position.z = 500
      clock = new THREE.Clock()

      starGeometry = new THREE.BufferGeometry()
      starMaterial = new THREE.PointsMaterial({
        color: 0xb2d9ff,
        size: 1.35,
        sizeAttenuation: false,
        transparent: true,
        opacity: 0.52,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      })
      stars = new THREE.Points(starGeometry, starMaterial)
      stars.renderOrder = 0
      scene.add(stars)
      planet = createPlanet(THREE, uniforms)
      planet.visible = showPlanet
      planetRef.current = planet
      scene.add(planet)
      root.dataset.webgl = 'ready'
      drawRef.current = () => renderer?.render(scene, camera)

      if (typeof ResizeObserver !== 'undefined') {
        observer = new ResizeObserver(updateSize)
        observer.observe(root)
      } else {
        window.addEventListener('resize', updateSize, { passive: true })
      }
      if (typeof MutationObserver !== 'undefined') {
        attributeObserver = new MutationObserver(updateSize)
        if (root.parentElement) attributeObserver.observe(root.parentElement, { attributes: true, attributeFilter: ['style'] })
      }
      updateSize()
      canvas.addEventListener('webglcontextlost', handleContextLost, false)
      document.addEventListener('visibilitychange', handleVisibility)
      if (!reducedMotion) {
        window.addEventListener('pointermove', handlePointer, { passive: true })
        root.addEventListener('scroll', handleScroll, { passive: true, capture: true })
        start()
      }
      } catch {
        if (!disposed) setFallback()
      }
    }

    void initialize()

    return () => {
      disposed = true
      stop()
      observer?.disconnect()
      attributeObserver?.disconnect()
      window.removeEventListener('resize', updateSize)
      window.removeEventListener('pointermove', handlePointer)
      root.removeEventListener('scroll', handleScroll, true)
      document.removeEventListener('visibilitychange', handleVisibility)
      canvas.removeEventListener('webglcontextlost', handleContextLost)
      scene?.traverse((object) => {
        object.geometry?.dispose()
        if (Array.isArray(object.material)) object.material.forEach((material) => material.dispose())
        else object.material?.dispose()
      })
      starGeometry?.dispose()
      starMaterial?.dispose()
      renderer?.dispose()
      renderer?.forceContextLoss()
      planetRef.current = null
      drawRef.current = () => {}
      layoutRef.current = () => {}
    }
  }, [])

  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    root.dataset.planet = showPlanet ? 'true' : 'false'
    layoutRef.current()
    if (planetRef.current) planetRef.current.visible = showPlanet
    drawRef.current()
  }, [showPlanet])

  return (
    <div ref={rootRef} className="space-scene" data-webgl="loading" data-planet={showPlanet ? 'true' : 'false'} aria-hidden="true">
      <canvas ref={canvasRef} className="space-scene__canvas" />
      <div ref={fallbackRef} className="space-scene__planet-fallback" />
    </div>
  )
}
