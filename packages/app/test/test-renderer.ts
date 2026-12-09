import { flush } from "solid-js"
import { flushMutations, render, type RenderOptions } from "@solo/solid"

export interface MockElement {
  id: number
  type: string
  style: Record<string, unknown>
  text: string | null
  events: Set<string>
  customProps: Record<string, unknown>
  children: number[]
  parentId: number | null
}

export interface RegisteredCommandDescriptor {
  id: string
  label: string
  shortcut?: string
  menu?: string
  enabled: boolean
}

export class TestMockRenderer {
  readonly elements = new Map<number, MockElement>()
  rootId: number | null = null
  registeredCommands: RegisteredCommandDescriptor[] = []

  createElement(id: number, elementType: string): void {
    this.elements.set(id, {
      id,
      type: elementType,
      style: {},
      text: null,
      events: new Set(),
      customProps: {},
      children: [],
      parentId: null,
    })
  }

  destroyElement(id: number): number[] {
    const el = this.elements.get(id)
    if (!el) return []
    const removed: number[] = []
    const visit = (nodeId: number) => {
      const node = this.elements.get(nodeId)
      if (!node) return
      for (const childId of [...node.children]) {
        visit(childId)
      }
      this.elements.delete(nodeId)
      removed.push(nodeId)
    }
    if (el.parentId !== null) {
      const parent = this.elements.get(el.parentId)
      if (parent) {
        parent.children = parent.children.filter((c) => c !== id)
      }
    }
    visit(id)
    return removed
  }

  appendChild(parentId: number, childId: number): void {
    const parent = this.elements.get(parentId)
    const child = this.elements.get(childId)
    if (!parent || !child) return
    if (child.parentId !== null) {
      const prev = this.elements.get(child.parentId)
      if (prev) prev.children = prev.children.filter((c) => c !== childId)
    }
    parent.children.push(childId)
    child.parentId = parentId
  }

  removeChild(parentId: number, childId: number): void {
    const parent = this.elements.get(parentId)
    const child = this.elements.get(childId)
    if (!parent || !child) return
    parent.children = parent.children.filter((c) => c !== childId)
    if (child.parentId === parentId) child.parentId = null
  }

  insertBefore(parentId: number, childId: number, beforeId: number): void {
    const parent = this.elements.get(parentId)
    const child = this.elements.get(childId)
    if (!parent || !child) return
    if (child.parentId !== null) {
      const prev = this.elements.get(child.parentId)
      if (prev) prev.children = prev.children.filter((c) => c !== childId)
    }
    const idx = parent.children.indexOf(beforeId)
    if (idx === -1) {
      parent.children.push(childId)
    } else {
      parent.children.splice(idx, 0, childId)
    }
    child.parentId = parentId
  }

  setStyle(id: number, styleJson: string | Record<string, unknown>): void {
    const el = this.elements.get(id)
    if (!el) return
    const parsed =
      typeof styleJson === "string"
        ? (JSON.parse(styleJson) as Record<string, unknown>)
        : styleJson
    Object.assign(el.style, parsed)
  }

  setText(id: number, content: string): void {
    const el = this.elements.get(id)
    if (el) el.text = content
  }

  setEventListener(id: number, eventType: string, hasHandler: boolean): void {
    const el = this.elements.get(id)
    if (!el) return
    if (hasHandler) el.events.add(eventType)
    else el.events.delete(eventType)
  }

  setRoot(id: number): void {
    this.rootId = id
  }

  setCustomProp(id: number, key: string, valueJson: unknown): void {
    const el = this.elements.get(id)
    if (!el) return
    if (typeof valueJson === "string") {
      try {
        el.customProps[key] = JSON.parse(valueJson)
      } catch {
        el.customProps[key] = valueJson
      }
    } else if (valueJson == null) {
      delete el.customProps[key]
    } else {
      el.customProps[key] = valueJson
    }
  }

  commitMutations(): void {}

  applyBatch(json: string): number[] {
    const ops = JSON.parse(json) as Array<[string, ...unknown[]]>
    const destroyed: number[] = []
    for (const op of ops) {
      const [name, ...args] = op
      switch (name) {
        case "createElement":
          this.createElement(args[0] as number, args[1] as string)
          break
        case "destroyElement":
          destroyed.push(...this.destroyElement(args[0] as number))
          break
        case "appendChild":
          this.appendChild(args[0] as number, args[1] as number)
          break
        case "removeChild":
          this.removeChild(args[0] as number, args[1] as number)
          break
        case "insertBefore":
          this.insertBefore(args[0] as number, args[1] as number, args[2] as number)
          break
        case "setStyle":
          this.setStyle(args[0] as number, args[1] as string)
          break
        case "setText":
          this.setText(args[0] as number, args[1] as string)
          break
        case "setEventListener":
          this.setEventListener(args[0] as number, args[1] as string, args[2] as boolean)
          break
        case "setRoot":
          this.setRoot(args[0] as number)
          break
        case "setCustomProp":
          this.setCustomProp(args[0] as number, args[1] as string, args[2])
          break
        case "setCustomPropValue": {
          const el = this.elements.get(args[0] as number)
          if (el) {
            if (args[2] == null) delete el.customProps[args[1] as string]
            else el.customProps[args[1] as string] = args[2]
          }
          break
        }
      }
    }
    return destroyed
  }

  setApplicationCommands(json: string): void {
    this.registeredCommands = JSON.parse(json) as RegisteredCommandDescriptor[]
  }
}

export function mountApp(code: () => unknown): {
  renderer: TestMockRenderer
  unmount: () => void
} {
  const renderer = new TestMockRenderer()
  const root = render(code as Parameters<typeof render>[0], {
    renderer,
  } as unknown as RenderOptions)
  flush()
  flushMutations()
  return {
    renderer,
    unmount: () => {
      root.unmount()
      flush()
      flushMutations()
    },
  }
}

export function findByTestId(renderer: TestMockRenderer, testId: string): MockElement | undefined {
  flush()
  flushMutations()
  for (const el of renderer.elements.values()) {
    if (el.customProps.testId === testId) {
      return el
    }
  }
  return undefined
}

export function subtreeText(renderer: TestMockRenderer, el: MockElement): string {
  flush()
  flushMutations()
  const parts: string[] = []
  const visit = (node: MockElement) => {
    if (node.text) parts.push(node.text)
    for (const childId of node.children) {
      const child = renderer.elements.get(childId)
      if (child) visit(child)
    }
  }
  visit(el)
  return parts.join(" ")
}
