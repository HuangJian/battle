import { describe, expect, it } from 'bun:test'
import { loadDom } from '../happydom'
import { PAGE_TAG_KEY, pageTag, randomTag, writerTag } from '../src/notebook-companion/app/identity'

/** W1-3：本标签页身份（页标签 / 写者）跨刷新稳定、页签分离、存储不可用可回退。 */
describe('identity：页标签与写者身份', () => {
  it('randomTag 是 4–6 位 a–z0–9（crypto 缺失退 Math.random）', () => {
    for (let i = 0; i < 20; i++) {
      expect(randomTag({} as Window)).toMatch(/^[a-z0-9]{4,6}$/)
    }
  })

  it('pageTag 写进 sessionStorage 并保持稳定；同页刷新（同 window）沿用同值', () => {
    const w = loadDom('<html><body></body></html>')
    const first = pageTag(w as unknown as Window)
    expect(first).toMatch(/^[a-z0-9]{4,8}$/)
    expect(w.sessionStorage.getItem(PAGE_TAG_KEY)).toBe(first)
    expect(pageTag(w as unknown as Window)).toBe(first)
    expect(pageTag(w as unknown as Window)).toBe(first)
  })

  it('pageTag 两个页签（各自 window）分得开', () => {
    const a = loadDom('<html><body></body></html>')
    const b = loadDom('<html><body></body></html>')
    const ta = pageTag(a as unknown as Window)
    const tb = pageTag(b as unknown as Window)
    expect(ta).not.toBe(tb)
    expect(a.sessionStorage.getItem(PAGE_TAG_KEY)).toBe(ta)
    expect(b.sessionStorage.getItem(PAGE_TAG_KEY)).toBe(tb)
  })

  it('writerTag 按角色分键、刷新稳定、前缀与角色一致', () => {
    const w = loadDom('<html><body></body></html>')
    const host = writerTag(w as unknown as Window, 'host')
    const colab = writerTag(w as unknown as Window, 'colab')
    expect(host).toMatch(/^host-[a-z0-9]{4,8}$/)
    expect(colab).toMatch(/^colab-[a-z0-9]{4,8}$/)
    expect(host).not.toBe(colab)
    expect(writerTag(w as unknown as Window, 'host')).toBe(host)
    expect(writerTag(w as unknown as Window, 'colab')).toBe(colab)
    expect(w.sessionStorage.getItem('bnc:writer:host')).toBe(host)
    expect(w.sessionStorage.getItem('bnc:writer:colab')).toBe(colab)
  })

  it('存储不可用 ⇒ 回退随机，仍满足形状（不抛）', () => {
    const broken = {
      sessionStorage: {
        getItem(): string | null {
          throw new Error('disabled')
        },
        setItem(): void {
          throw new Error('disabled')
        },
      },
    } as unknown as Window
    expect(pageTag(broken)).toMatch(/^[a-z0-9]{4,8}$/)
    expect(writerTag(broken, 'host')).toMatch(/^host-[a-z0-9]{4,8}$/)
  })

  it('存储里坏值（不含合法形状）不信任，重新生成并覆盖', () => {
    const w = loadDom('<html><body></body></html>')
    w.sessionStorage.setItem(PAGE_TAG_KEY, 'BAD!')
    const tag = pageTag(w as unknown as Window)
    expect(tag).toMatch(/^[a-z0-9]{4,8}$/)
    expect(w.sessionStorage.getItem(PAGE_TAG_KEY)).toBe(tag)
  })
})
