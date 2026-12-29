/// <reference lib="dom" />

// The infinite canvas that web/plane.css paints. The integrator hands over ready cards
// (272px wide) and only their [data-grip] header moves them; the rest of a card stays interactive.
// Node coordinates are the card's top-left corner in plane units. The camera lives through
// update(): the card under a live drag is never rebuilt, and nothing here adds buttons or text.

export interface PlaneNode { id: string, x: number, y: number, element: HTMLElement }
export interface PlaneEdge { from: string, to: string, label?: string }
export interface Plane {
  update(nodes: PlaneNode[], edges: PlaneEdge[]): void
  fit(): void
  focus(id: string): void
  zoom(factor: number): void
  destroy(): void
}

interface Held { node: PlaneNode, box: HTMLDivElement, w: number, h: number }
interface Link { a: Held, b: Held, path: SVGPathElement, text: SVGTextElement | null }
interface Drag {
  held: Held
  id: number // the pointer dragging the card
  x: number
  y: number // the card corner in plane units while the pointer rides
  sx: number
  sy: number // where the pointer went down, client units
  ox: number
  oy: number // the card corner when the pointer went down
  px: number
  py: number // the last pointer place, for the speed
  vx: number
  vy: number
  gone: boolean // update() dropped this node while it was dragged
  pending: PlaneNode | null // what update() offered for the card meanwhile
}
interface Pan {
  id: number
  sx: number
  sy: number // where the pointer went down, client units
  ox: number
  oy: number // the camera when the pointer went down
  px: number
  py: number
  vx: number
  vy: number // the pointer speed, so the view glides on after the release
}
interface Pinch { x: number, y: number, k: number } // the world point between the fingers and the base scale

const MIN_K = 0.15, MAX_K = 4, GRID = 28, GLIDE = 0.9
let mounts = 0

const clamp = (value: number, low: number, high: number): number => Math.min(high, Math.max(low, value))
const mod = (value: number, base: number): number => ((value % base) + base) % base

function block(name: string): HTMLDivElement {
  const node = document.createElement('div')
  node.className = name
  return node
}

function drawn<T extends SVGElement>(tag: string, name = ''): T {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag) as T
  if (name) node.classList.add(name)
  return node
}

export function mountPlane(root: HTMLElement, moved: (id: string, x: number, y: number) => void): Plane {
  const arrow = `plane-arrow-${++mounts}`
  const head = drawn<SVGMarkerElement>('marker')
  head.id = arrow
  head.setAttribute('viewBox', '0 0 10 10')
  head.setAttribute('refX', '9.5')
  head.setAttribute('refY', '5')
  head.setAttribute('markerWidth', '7.5')
  head.setAttribute('markerHeight', '7.5')
  head.setAttribute('orient', 'auto')
  const tip = drawn<SVGPathElement>('path', 'plane-arrow-head')
  tip.setAttribute('d', 'M0 0 L10 5 L0 10 Z')
  head.append(tip)
  const defs = drawn<SVGDefsElement>('defs')
  defs.append(head)
  const cords = drawn<SVGGElement>('g', 'plane-cords')
  const wires = drawn<SVGSVGElement>('svg', 'plane-wires')
  wires.append(defs, cords)
  const world = block('plane-world')
  const surface = block('plane-surface')
  surface.append(wires, world)
  root.classList.add('plane')
  root.append(surface)

  const items = new Map<string, Held>()
  const touches = new Map<number, { x: number, y: number }>()
  const view = { x: 0, y: 0, k: 1 } // what the screen shows
  const goal = { x: 0, y: 0, k: 1 } // where the camera eases to
  let links: Link[] = []
  let drag: Drag | null = null
  let pan: Pan | null = null
  let pinch: Pinch | null = null
  let glide: { vx: number, vy: number } | null = null
  let raf = 0
  const ro = new ResizeObserver(() => {
    for (const held of items.values()) size(held)
    paint()
  })

  const busy = (): boolean => Boolean(drag || pan || glide) || goal.x !== view.x || goal.y !== view.y || goal.k !== view.k
  const kick = (): void => { if (!raf) raf = requestAnimationFrame(flow) }

  function flow(): void {
    raf = 0
    if (glide) {
      goal.x += glide.vx
      goal.y += glide.vy
      glide.vx *= GLIDE
      glide.vy *= GLIDE
      if (Math.hypot(glide.vx, glide.vy) < 0.15) glide = null
    }
    for (const key of ['x', 'y', 'k'] as const) {
      const gap = goal[key] - view[key]
      view[key] = Math.abs(gap) < (key === 'k' ? 0.001 : 0.3) ? goal[key] : view[key] + gap * 0.26
    }
    paint()
    if (busy()) kick()
  }

  function paint(): void {
    world.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.k})`
    // The Miro dot grid: the spacing rides the zoom but stays readable when it crowds out.
    const fine = GRID * view.k
    let step = fine
    while (step < 14) step *= 2
    while (step > 112) step /= 2
    surface.style.backgroundSize = `${step}px ${step}px`
    surface.style.backgroundPosition = `${mod(view.x, step)}px ${mod(view.y, step)}px`
    for (const link of links) draw(link)
  }

  // A held card answers with the live drag place while the finger is on it.
  const at = (held: Held): { x: number, y: number } => drag?.held === held ? drag : held.node
  const size = (held: Held): void => { held.w = held.box.offsetWidth || 272; held.h = held.box.offsetHeight || 0 }

  function draw(link: Link): void {
    const a = at(link.a), b = at(link.b)
    const ax = a.x + link.a.w / 2, ay = a.y + link.a.h / 2, bx = b.x + link.b.w / 2, by = b.y + link.b.h / 2
    let s: number[], e: number[], c1: number[], c2: number[]
    if (Math.abs(bx - ax) >= Math.abs(by - ay)) {
      const right = bx >= ax, gap = clamp(Math.abs(bx - ax) * 0.45, 28, 180)
      s = [right ? a.x + link.a.w : a.x, ay]
      e = [right ? b.x : b.x + link.b.w, by]
      c1 = [s[0] + (right ? gap : -gap), s[1]]
      c2 = [e[0] + (right ? -gap : gap), e[1]]
    } else {
      const down = by >= ay, gap = clamp(Math.abs(by - ay) * 0.45, 24, 160)
      s = [ax, down ? a.y + link.a.h : a.y]
      e = [bx, down ? b.y : b.y + link.b.h]
      c1 = [s[0], s[1] + (down ? gap : -gap)]
      c2 = [e[0], e[1] + (down ? -gap : gap)]
    }
    const to = (point: number[]): [number, number] => [point[0] * view.k + view.x, point[1] * view.k + view.y]
    const [sx, sy] = to(s), [ex, ey] = to(e), [c1x, c1y] = to(c1), [c2x, c2y] = to(c2)
    link.path.setAttribute('d', `M${sx.toFixed(1)} ${sy.toFixed(1)} C${c1x.toFixed(1)} ${c1y.toFixed(1)} ${c2x.toFixed(1)} ${c2y.toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}`)
    link.text?.setAttribute('transform', `translate(${((sx + 3 * c1x + 3 * c2x + ex) / 8).toFixed(1)} ${((sy + 3 * c1y + 3 * c2y + ey) / 8).toFixed(1)})`)
  }

  // A card the integrator re-sent: the element goes in, the corner goes where it belongs.
  function syncBox(held: Held): void {
    if (held.box.firstElementChild !== held.node.element) held.box.replaceChildren(held.node.element)
    held.box.style.transform = `translate3d(${held.node.x}px, ${held.node.y}px, 0)`
    size(held)
  }

  function update(nodes: PlaneNode[], edges: PlaneEdge[]): void {
    const seen = new Set<string>()
    for (const node of nodes) {
      seen.add(node.id)
      let held = items.get(node.id)
      if (!held) {
        const box = block('plane-node')
        box.dataset.id = node.id
        held = { node, box, w: 272, h: 0 }
        items.set(node.id, held)
        world.append(box)
        ro.observe(box)
      }
      held.node = node
      // The card under the finger must not be rebuilt: its grip holds the pointer capture.
      if (drag?.held === held) { drag.gone = false; drag.pending = node; continue }
      syncBox(held)
    }
    for (const [id, held] of [...items]) {
      if (seen.has(id)) continue
      if (drag?.held === held) { drag.gone = true; continue } // the drag itself ends the removal
      ro.unobserve(held.box)
      held.box.remove()
      items.delete(id)
    }
    cords.replaceChildren()
    links = edges.flatMap(edge => {
      const a = items.get(edge.from), b = items.get(edge.to)
      if (!a || !b || a === b) return []
      const path = drawn<SVGPathElement>('path', 'plane-wire')
      path.setAttribute('marker-end', `url(#${arrow})`)
      path.setAttribute('d', 'M0 0')
      let text: SVGTextElement | null = null
      if (edge.label) {
        text = drawn<SVGTextElement>('text', 'plane-cord-label')
        text.textContent = edge.label
        cords.append(path, text)
      } else cords.append(path)
      return [{ a, b, path, text }]
    })
    paint()
  }

  function zoomAt(x: number, y: number, factor: number): void {
    const k = clamp(goal.k * factor, MIN_K, MAX_K)
    if (k === goal.k) return
    goal.x = x - (x - goal.x) * (k / goal.k)
    goal.y = y - (y - goal.y) * (k / goal.k)
    goal.k = k
    glide = null
    kick()
  }

  surface.addEventListener('wheel', event => {
    const scroll = (event.target as Element).closest('.st-people')
    if (scroll && !event.ctrlKey && scroll.scrollHeight > scroll.clientHeight) return
    event.preventDefault()
    const box = surface.getBoundingClientRect()
    const ticks = event.deltaY * (event.deltaMode === 1 ? 0.05 : 0.0016) * (event.ctrlKey ? 1.8 : 1)
    zoomAt(event.clientX - box.left, event.clientY - box.top, Math.exp(-ticks))
  }, { passive: false })

  surface.addEventListener('pointerdown', event => {
    const target = event.target as HTMLElement
    const grip = target.closest('[data-grip]')
    const card = target.closest('.plane-node') as HTMLElement | null
    const held = card ? items.get(card.dataset.id ?? '') : undefined
    if (event.pointerType === 'touch' && !(held && grip)) {
      touches.set(event.pointerId, { x: event.clientX, y: event.clientY })
      startPinch()
    }
    if (held) {
      // Everything that is not the grip, and any control even inside the grip, is the integrator's.
      if (!grip || !held.box.contains(grip) || target.closest('button, input, textarea, select, a')) return
      if (drag || pan || pinch || event.button !== 0) return
      event.preventDefault()
      drag = { held, id: event.pointerId, x: held.node.x, y: held.node.y, sx: event.clientX, sy: event.clientY, ox: held.node.x, oy: held.node.y, px: event.clientX, py: event.clientY, vx: 0, vy: 0, gone: false, pending: null }
      held.box.classList.add('plane-lift')
      root.classList.add('plane-busy')
      try { grip.setPointerCapture(event.pointerId) } catch { /* without the capture the window keeps the drag */ }
      return
    }
    if (event.button !== 0 || drag || pan || pinch) return
    event.preventDefault()
    pan = { id: event.pointerId, sx: event.clientX, sy: event.clientY, ox: goal.x, oy: goal.y, px: event.clientX, py: event.clientY, vx: 0, vy: 0 }
    glide = null
    surface.classList.add('plane-panning')
    try { surface.setPointerCapture(event.pointerId) } catch { /* the window still hears the moves */ }
  })

  function startPinch(): void {
    if (touches.size < 2 || drag) return
    pan = null
    glide = null
    surface.classList.remove('plane-panning')
    const [a, b] = [...touches.values()]
    const box = surface.getBoundingClientRect()
    pinch = {
      x: ((a.x + b.x) / 2 - box.left - goal.x) / goal.k,
      y: ((a.y + b.y) / 2 - box.top - goal.y) / goal.k,
      k: goal.k / Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
    }
  }

  function movePinch(): void {
    if (!pinch || touches.size < 2) return
    const [a, b] = [...touches.values()]
    const box = surface.getBoundingClientRect()
    const k = clamp(pinch.k * Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)), MIN_K, MAX_K)
    goal.k = view.k = k
    goal.x = view.x = (a.x + b.x) / 2 - box.left - pinch.x * k
    goal.y = view.y = (a.y + b.y) / 2 - box.top - pinch.y * k
    paint()
  }

  function move(event: PointerEvent): void {
    if (drag && event.pointerId === drag.id) {
      drag.vx = drag.vx * 0.6 + (event.clientX - drag.px) * 0.4
      drag.vy = drag.vy * 0.6 + (event.clientY - drag.py) * 0.4
      drag.px = event.clientX
      drag.py = event.clientY
      drag.x = drag.ox + (event.clientX - drag.sx) / view.k
      drag.y = drag.oy + (event.clientY - drag.sy) / view.k
      drag.held.box.style.transform = `translate3d(${drag.x}px, ${drag.y}px, 0)`
      paint() // the wires chase the card while it rides
      return
    }
    if (touches.has(event.pointerId)) touches.set(event.pointerId, { x: event.clientX, y: event.clientY })
    if (pinch && touches.size >= 2) return void movePinch()
    if (pan && event.pointerId === pan.id) {
      pan.vx = pan.vx * 0.6 + (event.clientX - pan.px) * 0.4
      pan.vy = pan.vy * 0.6 + (event.clientY - pan.py) * 0.4
      pan.px = event.clientX
      pan.py = event.clientY
      view.x = goal.x = pan.ox + (event.clientX - pan.sx)
      view.y = goal.y = pan.oy + (event.clientY - pan.sy)
      paint()
    }
  }

  function endDrag(commit: boolean): void {
    const d = drag
    if (!d) return
    drag = null
    d.held.box.classList.remove('plane-lift')
    root.classList.remove('plane-busy')
    if (d.gone) { items.delete(d.held.node.id); d.held.box.remove(); ro.unobserve(d.held.box) }
    else {
      d.held.node = d.pending ?? d.held.node
      if (d.held.box.firstElementChild !== d.held.node.element) d.held.box.replaceChildren(d.held.node.element)
      if (commit) { d.held.node.x = d.x; d.held.node.y = d.y } else { d.x = d.held.node.x; d.y = d.held.node.y }
      d.held.box.style.transform = `translate3d(${d.x}px, ${d.y}px, 0)`
      size(d.held)
    }
    paint()
    if (d.gone || !commit || (d.x === d.ox && d.y === d.oy)) return
    try { moved(d.held.node.id, Math.round(d.x), Math.round(d.y)) } catch { /* the integrator's save must not kill the plane */ }
  }

  function release(event: PointerEvent): void {
    touches.delete(event.pointerId)
    if (touches.size < 2) pinch = null
    if (drag && event.pointerId === drag.id) return void endDrag(event.type === 'pointerup')
    if (pan && event.pointerId === pan.id) {
      glide = Math.hypot(pan.vx, pan.vy) > 1.5 ? { vx: pan.vx, vy: pan.vy } : null
      pan = null
      surface.classList.remove('plane-panning')
      kick()
    }
  }

  addEventListener('pointermove', move)
  addEventListener('pointerup', release)
  addEventListener('pointercancel', release)

  const repaint = (): void => paint()
  addEventListener('resize', repaint)
  // Back from a hidden tab the easing starts from where the camera really is.
  const settle = (): void => {
    if (document.visibilityState !== 'hidden') return
    glide = null
    view.x = goal.x
    view.y = goal.y
    view.k = goal.k
    paint()
  }
  document.addEventListener('visibilitychange', settle)
  paint()

  function fit(): void {
    if (!items.size) return
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
    for (const held of items.values()) {
      size(held)
      const p = at(held)
      x0 = Math.min(x0, p.x)
      y0 = Math.min(y0, p.y)
      x1 = Math.max(x1, p.x + held.w)
      y1 = Math.max(y1, p.y + held.h)
    }
    const pad = 48, w = Math.max(1, x1 - x0), h = Math.max(1, y1 - y0)
    const k = clamp(Math.min((root.clientWidth - pad * 2) / w, (root.clientHeight - pad * 2) / h), MIN_K, 1.4)
    goal.k = k
    goal.x = root.clientWidth / 2 - (x0 + x1) / 2 * k
    goal.y = root.clientHeight / 2 - (y0 + y1) / 2 * k
    kick()
  }

  function focus(id: string): void {
    const held = items.get(id)
    if (!held) return
    size(held)
    const k = clamp(view.k, .85, MAX_K)
    goal.k = k
    goal.x = root.clientWidth / 2 - (held.node.x + held.w / 2) * k
    goal.y = root.clientHeight / 2 - (held.node.y + held.h / 2) * k
    kick()
  }

  function destroy(): void {
    cancelAnimationFrame(raf)
    raf = 0
    drag = null
    pan = null
    pinch = null
    glide = null
    ro.disconnect()
    removeEventListener('pointermove', move)
    removeEventListener('pointerup', release)
    removeEventListener('pointercancel', release)
    removeEventListener('resize', repaint)
    document.removeEventListener('visibilitychange', settle)
    root.classList.remove('plane', 'plane-busy')
    surface.remove()
  }

  return { update, fit, focus, zoom: factor => zoomAt(root.clientWidth / 2, root.clientHeight / 2, factor), destroy }
}
