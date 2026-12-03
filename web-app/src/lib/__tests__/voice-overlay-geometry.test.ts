import { describe, expect, it } from 'vitest'
import { adjustVoiceOverlayGeometry } from '../window-surface'

const geometry = { x: 200, y: 100, width: 420, height: 600, usableWidth: 1920, usableHeight: 1036, revision: 0 }
describe('实际浮窗几何', () => {
  it.each([
    ['East', 200, 100, 470, 600], ['West', 250, 100, 370, 600],
    ['North', 200, 160, 420, 540], ['South', 200, 100, 420, 660],
    ['NorthWest', 250, 160, 370, 540], ['NorthEast', 200, 160, 470, 540],
    ['SouthWest', 250, 100, 370, 660], ['SouthEast', 200, 100, 470, 660],
  ] as const)('%s 保持对边与角点锚定', (direction, x, y, width, height) => {
    expect(adjustVoiceOverlayGeometry(geometry, direction, 50, 60)).toEqual({ ...geometry, x, y, width, height })
  })
  it('约束产品上下限并取整缩放下的指针坐标', () => {
    expect(adjustVoiceOverlayGeometry(geometry, 'SouthEast', 1000, 1000)).toEqual({ ...geometry, width: 600, height: 800 })
    expect(adjustVoiceOverlayGeometry(geometry, 'SouthEast', -1000, -1000)).toEqual({ ...geometry, width: 300, height: 400 })
    expect(adjustVoiceOverlayGeometry(geometry, 'Move', 50.4, 60.6)).toEqual({ ...geometry, x: 250, y: 161 })
  })
  it('屏幕边缘缩放不越界，标题拖动按实际尺寸夹紧', () => {
    const edge = { ...geometry, x: 1500, y: 436 }
    expect(adjustVoiceOverlayGeometry(edge, 'SouthEast', 1000, 1000)).toEqual(edge)
    expect(adjustVoiceOverlayGeometry(geometry, 'Move', 3000, 3000)).toEqual({ ...geometry, x: 1500, y: 436 })
    expect(adjustVoiceOverlayGeometry(geometry, 'Move', -3000, -3000)).toEqual({ ...geometry, x: 0, y: 0 })
  })
  it('不足最小尺寸的小屏不产生负坐标或溢出', () => {
    const small = { x: 0, y: 0, width: 240, height: 320, usableWidth: 240, usableHeight: 320, revision: 0 }
    expect(adjustVoiceOverlayGeometry(small, 'NorthWest', -1000, -1000)).toEqual(small)
    expect(adjustVoiceOverlayGeometry(small, 'SouthEast', 1000, 1000)).toEqual(small)
    expect(adjustVoiceOverlayGeometry(small, 'Move', 1000, 1000)).toEqual(small)
  })
})
